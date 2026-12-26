'use strict';

/**
 * orderStateMachineService.js
 *
 * HIGH-12 FIX: After each status update, notifyUserOrderUpdate() is called so
 *   users receive push notifications even when their app is backgrounded.
 *
 * HIGH-3 FIX: assignDriver() uses a FOR UPDATE + NOT EXISTS subquery to check
 *   driver availability atomically, preventing double-assignment race conditions.
 */

const pool        = require('../config/database');
const DriverWallet = require('../models/DriverWallet');
const Order        = require('../models/Order');
const { computeStoreCommission } = require('./commissionService');
const { UNPAID_ORDER_HOLD_MINUTES } = require('../utils/constants');
const { afterUnpaidOrderCancelled } = require('./unpaidOrderCancellation');
// The alert centre (founder plan, 2026-12-24). Required at the top because it
// requires emailService only lazily, inside its channel adapter, so there is
// no cycle back to this file.
const alertService = require('./alertService');

// pending_store_acceptance / preparing: the store-facing accept/reject/
// preparing gate (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §0). A paid order
// previously went straight to waiting_for_driver with no human at the
// store ever confirming it -- these two states insert that confirmation.
// "Ready for pickup" deliberately isn't a third new state: it's the
// existing waiting_for_driver, now reached only via a real store action
// (the new markReadyForPickup transition, preparing -> waiting_for_driver)
// instead of automatically the moment payment clears -- exactly the
// "two new states, not four" collapse the design doc settled on.
const ORDER_STATES = [
  'created',
  'payment_pending',
  'paid',
  'scheduled_for_morning',
  'pending_store_acceptance',
  'preparing',
  'waiting_for_driver',
  'driver_assigned',
  'driver_arrived_store',
  'picked_up',
  'in_transit',
  'delivered',
  'completed',
  'cancelled',
];

const LEGACY_STATE_MAP = {
  en_route: 'driver_arrived_store',
};

const ALLOWED_TRANSITIONS = {
  created:                  ['payment_pending', 'cancelled'],
  payment_pending:          ['paid', 'scheduled_for_morning', 'cancelled'],
  paid:                     ['pending_store_acceptance', 'scheduled_for_morning', 'cancelled'],
  // scheduled_for_morning now releases into pending_store_acceptance, not
  // directly into waiting_for_driver -- an order placed overnight still
  // needs the same store accept/reject gate once the store opens, not a
  // free pass just because of when it was placed.
  scheduled_for_morning:    ['pending_store_acceptance', 'cancelled'],
  pending_store_acceptance: ['preparing', 'cancelled'],
  preparing:                ['waiting_for_driver', 'cancelled'],
  waiting_for_driver:       ['driver_assigned', 'cancelled'],
  driver_assigned:          ['driver_arrived_store', 'cancelled'],
  driver_arrived_store:     ['picked_up', 'cancelled'],
  picked_up:                ['in_transit'],
  in_transit:               ['delivered'],
  delivered:                ['completed'],
  completed:                [],
  cancelled:                [],
};

function normalizeState(status) {
  if (!status) return status;
  return LEGACY_STATE_MAP[status] || status;
}

function canTransition(current, next) {
  const from    = normalizeState(current);
  const to      = normalizeState(next);
  const allowed = ALLOWED_TRANSITIONS[from] || [];
  return allowed.includes(to);
}

function getStateRank(state) {
  return ORDER_STATES.indexOf(normalizeState(state));
}

function logTransition(orderId, fromState, toState, actorRole, actorId) {
  console.log(
    `[OrderStateMachine] orderId=${orderId} from=${fromState} to=${toState} actor=${actorRole}:${actorId || 'n/a'}`,
  );
}

// The states after which a driver no longer belongs in an order's rooms.
// 'delivered' is deliberately absent: delivered -> completed still carries the
// return-review window, and customer and driver may still need the chat.
const TERMINAL_ROOM_STATES = ['completed', 'cancelled'];

// FI-366: how long a customer's trusted (preferred) driver holds an order
// exclusively once it becomes available to drivers. It lived as a local const
// inside Order.create, which is also where it used to be stamped; the state
// machine owns the order lifecycle, so it owns this now. Unchanged at 3.
const TRUSTED_DRIVER_WINDOW_MINUTES = 3;

// FI-329 / FI-335: taking an order away from a driver also takes the order's
// rooms away from them, and clears the 30 s access cache so a stale
// `allowed: true` cannot let them back through the gate. Required lazily
// inside the helper so this module can still be required by anything that
// does not want the socket layer loaded (the socket module opens no
// connections itself, but the lazy require keeps the dependency one-way and
// matches how notificationService is pulled in below).
//
// ALWAYS called AFTER COMMIT, never inside the transaction: if a transaction
// rolled back after an eviction we would have removed a driver from rooms
// they still own, and nothing would put them back.
function releaseOrderRooms(io, orderId, driverId) {
  try {
    const sockets = require('../socket/socketServer');
    if (driverId) sockets.evictDriverFromOrderRooms(io, orderId, driverId);
    sockets.invalidateOrderAccess(orderId);
  } catch (_err) {
    // A failure here must never break a transition that has already
    // committed. Nothing is logged: an order id or driver id does not belong
    // in a log line.
  }
}

// Socket.IO side-effect shared by updateOrderStatus and requeueOrderForDriverSearch.
// Split out so callers that join an existing transaction (externalClient) can
// defer this until after their own COMMIT succeeds, instead of it firing
// inside a transaction that might still roll back.
function emitOrderUpdate(io, orderId, userId, status) {
  if (!io) return;
  io.to(`order:${orderId}`).emit('order_update', {
    orderId,
    status,
    timestamp: new Date().toISOString(),
  });
  if (userId) {
    io.to(`user:${userId}`).emit('order_update', { orderId, status });
  }
}

// Push notification side-effect for updateOrderStatus, split out for the same
// reason as emitOrderUpdate above.
// `message` (optional, E5) replaces the default text for that status.
async function notifyOrderStatusChange(updatedOrder, targetState, message = null) {
  if (!updatedOrder.user_id) return;
  const { notifyUserOrderUpdate } = require('./notificationService');
  // A push must never fail the caller (E5: it runs after committed cancels).
  try {
    await notifyUserOrderUpdate(updatedOrder.user_id, updatedOrder.id, targetState, message);
  } catch (_) {
    // best effort
  }
}

// A return's reverse-delivery order reaching 'completed' is the moment the
// item is physically back at the store — the return itself doesn't move
// past 'approved' automatically (see Return.finalizeRefund's design: a
// human must review before a refund actually fires). Without this, nothing
// would ever tell anyone that review is now possible, and a return could
// sit indefinitely un-finalized.
async function notifyReturnAwaitingReview(updatedOrder) {
  if (!updatedOrder.is_return_order) return;
  try {
    const result = await pool.query(
      `SELECT rr.id, rr.refund_amount, o.order_number
       FROM return_requests rr
       JOIN orders o ON o.id = rr.order_id
       WHERE rr.return_order_id = $1 AND rr.status = 'approved'`,
      [updatedOrder.id],
    );
    if (!result.rows.length) return;
    const { sendReturnAwaitingReviewEmail } = require('./emailService');
    const row = result.rows[0];
    await sendReturnAwaitingReviewEmail({
      returnId: row.id,
      orderNumber: row.order_number,
      refundAmount: row.refund_amount,
    });
  } catch (_err) {
    // Never let a notification failure affect the order-completion result
    // that already succeeded — same rule as notifyOrderStatusChange above.
  }
}

// When context.externalClient is passed, this function joins the caller's
// existing transaction instead of opening its own — the caller owns
// BEGIN/COMMIT/ROLLBACK and is responsible for calling emitOrderUpdate /
// notifyOrderStatusChange itself once its own transaction actually commits.
// This is what lets e.g. a wallet reversal and the resulting order-status
// change share one atomic transaction (see orderController.cancelOrder).
async function updateOrderStatus(orderId, nextState, context = {}) {
  const io        = context.io;
  const actorId   = context.actorId   || null;
  const actorRole = context.actorRole || 'system';
  const externalClient = context.externalClient || null;
  const targetState = normalizeState(nextState);

  if (!ORDER_STATES.includes(targetState)) {
    throw new Error(`Invalid order state: ${targetState}`);
  }

  const client = externalClient || await pool.connect();
  try {
    if (!externalClient) {
      await client.query('BEGIN');
    }

    const orderResult = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );

    if (!orderResult.rows.length) throw new Error('Order not found');

    const order        = orderResult.rows[0];
    const currentState = normalizeState(order.status);

    if (currentState === targetState) {
      logTransition(orderId, currentState, targetState, actorRole, actorId);
      if (!externalClient) {
        await client.query('COMMIT');
      }
      return order;
    }

    if (!canTransition(currentState, targetState)) {
      throw new Error(`Illegal transition from ${currentState} to ${targetState}`);
    }

    logTransition(orderId, currentState, targetState, actorRole, actorId);

    if (actorRole === 'driver') {
      if (!order.driver_id || String(order.driver_id) !== String(actorId)) {
        throw new Error('Driver cannot change this order');
      }
      if (targetState === 'cancelled' && getStateRank(currentState) >= getStateRank('picked_up')) {
        throw new Error('Cannot cancel after pickup without admin override');
      }
    }

    // F-04 remediation — the single, authoritative place every real
    // cancellation path passes through (orderController.cancelOrder,
    // rejectPendingAcceptance, the no-driver-timeout cron), so this covers
    // all of them at once rather than needing a restock call duplicated at
    // every call site. Runs inside this same transaction/client (whether
    // owned here or joined via externalClient) so the restock and the
    // status change it depends on commit or roll back together. Correctly
    // covers cash orders too, unlike gating restock behind an async card
    // refund's confirmation — cash never reaches that path at all, and
    // the items are equally undeliverable either way.
    if (targetState === 'cancelled') {
      await Order.restockItems(orderId, client);
    }

    const updates = { status: targetState };

    if (targetState === 'driver_assigned') {
      updates.delivery_payment_status = 'assigned';
      const payout = parseFloat(order.driver_payout || order.delivery_fee || 0);
      if (order.driver_id && payout > 0) {
        await DriverWallet.addPending(client, order.driver_id, payout, order.id, 'driver_assigned_pending');
      }
    }

    if (['picked_up', 'in_transit', 'delivered'].includes(targetState) && order.payment_method !== 'cash') {
      updates.delivery_payment_status = 'held';
    }

    if (targetState === 'completed') {
      if (order.payment_method !== 'cash') {
        const payout = parseFloat(order.driver_payout || order.delivery_fee || 0);
        if (order.driver_id && payout > 0 && order.driver_paid !== true) {
          await DriverWallet.releasePending(client, order.driver_id, payout, order.id, 'delivery_completed_release');
          updates.driver_paid = true;
        }
        updates.delivery_payment_status = 'released';
      }
      if (order.payment_method === 'cash' && order.payment_status !== 'paid') {
        throw new Error('Cash orders require payment confirmation before completion');
      }

      // STORE COMMISSION (Phase 2b) — resolved and FROZEN here, never
      // recomputed later. A rate change must not retroactively alter what a
      // store earned on an order that already completed under the old rate,
      // which is the same reason driver_payout is computed once at creation
      // and never recalculated.
      //
      // Idempotent on four independent layers, three of which already existed:
      //   1. the SELECT ... FOR UPDATE above serialises concurrent callers
      //   2. currentState === targetState returns early, before this branch
      //   3. 'completed' is terminal (ALLOWED_TRANSITIONS.completed === [])
      //   4. store_commission IS NULL, checked here -- the column is its own
      //      guard, so even a manual status flip in the database could not
      //      cause a second stamp
      //
      // Stamped into `updates`, so it lands in the SAME atomic UPDATE as the
      // status change: an order cannot be completed without its commission, or
      // carry a commission without being completed.
      //
      // Applies to cash orders too. The arithmetic is identical -- Flash earns
      // its share of item value however the customer paid -- but SETTLING it is
      // not, because on a cash order Flash never receives the money: the driver
      // collects it at the door. 2c must branch on payment_method and cannot
      // treat the two alike. Tracked as OPEN_FOLLOWUPS #20, flagged as a
      // blocker for 2c scoping.
      if (order.store_id && order.store_commission == null) {
        try {
          const commission = await computeStoreCommission(client, {
            storeId: order.store_id,
            subtotal: order.subtotal,
          });
          if (commission) {
            updates.store_commission = commission.amount;
            updates.commission_rate_applied = commission.rate;
            updates.commission_rate_id = commission.rateId;
          } else {
            console.warn(
              `[Commission] No active rate resolved for store ${order.store_id} on order ${orderId} — left unstamped`,
            );
          }
        } catch (commissionErr) {
          // Never block a completion on this. The goods are delivered and the
          // order is real; an unstamped commission is recoverable afterwards,
          // whereas a failed completion strands a live delivery.
          console.error(`[Commission] Failed to stamp order ${orderId}:`, commissionErr.message);
        }
      }
    }

    // delivered_at is written exactly once, the first time an order reaches
    // 'delivered' — COALESCE(delivered_at, $5) means a re-entry or a later
    // transition (e.g. delivered -> completed) can never overwrite it. This
    // is the immutable anchor the returns feature's 48-hour eligibility
    // window is computed from; updated_at is unsuitable for that since it's
    // rewritten on every subsequent transition.
    const deliveredAtParam = targetState === 'delivered' ? new Date() : null;

    const updatedResult = await client.query(
      // The commission columns use COALESCE(column, $n) -- the SAME write-once
      // shape as delivered_at directly above, and for the same reason. Note the
      // argument order: the EXISTING value wins, so once a commission is
      // stamped no later pass can overwrite it, even if the JS guard were
      // somehow bypassed. That makes the database the final idempotency layer
      // rather than trusting the branch above to be the only writer.
      `UPDATE orders
       SET status = $1,
           delivery_payment_status = COALESCE($2, delivery_payment_status),
           driver_paid = COALESCE($3, driver_paid),
           delivered_at = COALESCE(delivered_at, $5),
           store_commission = COALESCE(store_commission, $6),
           commission_rate_applied = COALESCE(commission_rate_applied, $7),
           commission_rate_id = COALESCE(commission_rate_id, $8),
           -- FI-366: the trusted-driver exclusivity window STARTS HERE, in the
           -- same statement as the status, and only when the order is entering
           -- waiting_for_driver with a preference on it. It used to be stamped
           -- by Order.create, three states earlier, so it had almost always
           -- expired before a driver could ever see the order: a driver cannot
           -- see it until waiting_for_driver, and getting there means payment
           -- plus a store accepting (15-minute window) plus preparation
           -- (30-minute timeout), against a 3-minute clock.
           --
           -- Why in THIS update and not in markReadyForPickup: every reader
           -- treats a NULL expiry as "open to everybody" (models/Driver.js's
           -- four-branch filter, third branch), so setting it in a second,
           -- later UPDATE would leave a real interval in which
           -- getAvailableOrders hands a reserved order to the whole pool.
           -- Same statement = no such interval, and it cannot be forgotten by
           -- a future caller the way a separate step could.
           --
           -- NOW() is deliberately the DATABASE clock: it is the same clock
           -- that the later "preferred_driver_expires_at <= NOW()" comparisons
           -- run against, so there is no app/database skew to reason about.
           --
           -- It cannot restart a window: ALLOWED_TRANSITIONS has no
           -- waiting_for_driver -> waiting_for_driver, and the only other way
           -- into that state is requeueOrderForDriverSearch, which has its own
           -- UPDATE and CLEARS the preference (FI-362), so its row reaches
           -- this state with preferred_driver_id NULL and the CASE does
           -- nothing. A re-queued order gets no new window, by construction.
           preferred_driver_expires_at = CASE
             WHEN $9::boolean AND preferred_driver_id IS NOT NULL
               THEN NOW() + make_interval(mins => $10::int)
             ELSE preferred_driver_expires_at
           END,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [
        updates.status,
        updates.delivery_payment_status || null,
        updates.driver_paid ?? null,
        orderId,
        deliveredAtParam,
        updates.store_commission ?? null,
        updates.commission_rate_applied ?? null,
        updates.commission_rate_id ?? null,
        targetState === 'waiting_for_driver',
        TRUSTED_DRIVER_WINDOW_MINUTES,
      ],
    );

    if (!externalClient) {
      await client.query('COMMIT');
    }

    const updatedOrder = updatedResult.rows[0];

    // When joining a caller's transaction, side effects are the caller's
    // responsibility — they must only fire after the caller's own COMMIT
    // succeeds (see emitOrderUpdate / notifyOrderStatusChange above).
    if (!externalClient) {
      emitOrderUpdate(io, orderId, updatedOrder.user_id, updatedOrder.status);
      // FI-329 — the order is over, so the driver has no further business in
      // its rooms. 'completed' and 'cancelled' only; deliberately NOT
      // 'delivered', because delivered -> completed still carries the return
      // window and the customer and driver may still need the chat.
      if (TERMINAL_ROOM_STATES.includes(targetState)) {
        releaseOrderRooms(io, orderId, updatedOrder.driver_id);
      }
      await notifyOrderStatusChange(updatedOrder, targetState);
      if (targetState === 'completed') {
        await notifyReturnAwaitingReview(updatedOrder);
      }
      // FI-313 — the store's own new-order alert. Hooked on the TRANSITION
      // rather than at each call site (the way notifyAdminNewOrderPendingAccep-
      // tance was) because the call sites have already missed one: the
      // scheduled_for_morning release in server.js raises no admin alert at
      // all, and an overnight order is the likeliest of all to be missed.
      // Safe to fire exactly once per order: ALLOWED_TRANSITIONS lets
      // pending_store_acceptance be entered only from paid and
      // scheduled_for_morning, and it exits to preparing or cancelled, neither
      // of which leads back -- so no idempotency flag and no schema change.
      //
      // NOT awaited (founder, 2026-12-24): the Paystack webhook and every other
      // caller must not sit waiting on an email provider. notifyStoreNewOrder
      // already swallows its own errors, and the .catch is a second net so an
      // unhandled rejection is impossible even if that ever changes.
      if (targetState === 'pending_store_acceptance') {
        notifyStoreNewOrder(updatedOrder).catch((err) => {
          console.warn('[OrderStateMachine] Store new-order notification rejected:', err.message);
        });
      }
    }

    return updatedOrder;
  } catch (err) {
    if (!externalClient) {
      await client.query('ROLLBACK');
    }
    throw err;
  } finally {
    if (!externalClient) {
      client.release();
    }
  }
}

/**
 * Atomically assign a driver to an order.
 *
 * HIGH-3 FIX: Uses SELECT ... FOR UPDATE with a NOT EXISTS subquery inside
 *   the same transaction that updates the order, preventing double-assignment
 *   when two requests race.
 */
async function assignDriver(orderId, driverId, context = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // CRITICAL FIX: SELECT ... FOR UPDATE below only locks the drivers row —
    // it does NOT lock the orders table the NOT EXISTS subquery reads. Under
    // READ COMMITTED, a transaction blocked waiting for that row lock resumes
    // using the snapshot it already took at the start of THIS statement, so
    // it can still see zero matching orders even after the other transaction
    // has committed one. Confirmed live: two orders fired at a single driver
    // at the exact same instant were BOTH assigned to that driver. A Postgres
    // advisory lock (a separate primitive from row locks, released only on
    // commit/rollback) forces a second concurrent call for the same driver to
    // fully block until the first transaction ends, so its subsequent query
    // is a fresh statement with a fresh snapshot that correctly sees the
    // first assignment.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [driverId]);

    // HIGH-3: Lock driver row AND verify they are still free — all in one
    // atomic operation. If another transaction already assigned this driver,
    // the lock means we'll see the updated is_online / active order state.
    const driverCheck = await client.query(
      `SELECT id FROM drivers
       WHERE id = $1
         AND is_online = true
         AND status = 'approved'
         AND NOT EXISTS (
           SELECT 1 FROM orders o
           WHERE o.driver_id = $1
             AND o.status IN ('driver_assigned','driver_arrived_store','picked_up','in_transit')
         )
       FOR UPDATE`,
      [driverId],
    );
    if (!driverCheck.rows.length) {
      throw new Error('Driver no longer available');
    }

    const orderResult = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    if (!orderResult.rows.length) throw new Error('Order not found');
    const order = orderResult.rows[0];

    const currentState = normalizeState(order.status);
    if (currentState !== 'waiting_for_driver') {
      throw new Error('Order is not ready for assignment');
    }
    if (order.driver_id) throw new Error('Order already assigned');

    // Trusted driver exclusivity check
    if (context.enforceTrustedDriverWindow) {
      const hasUnexpiredPreference =
        order.preferred_driver_id &&
        order.preferred_driver_expires_at &&
        new Date(order.preferred_driver_expires_at).getTime() > Date.now();

      if (hasUnexpiredPreference && String(order.preferred_driver_id) !== String(driverId)) {
        throw new Error(
          "This order is currently reserved for the customer's trusted driver. Please try again shortly.",
        );
      }
    }

    logTransition(orderId, currentState, 'driver_assigned', 'driver', driverId);

    const updatedResult = await client.query(
      `UPDATE orders
       SET driver_id = $1,
           status = 'driver_assigned',
           delivery_payment_status = 'assigned',
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [driverId, orderId],
    );

    const updated = updatedResult.rows[0];
    const payout  = parseFloat(updated.driver_payout || updated.delivery_fee || 0);
    if (payout > 0) {
      await DriverWallet.addPending(client, driverId, payout, orderId, 'driver_assigned_pending');
    }

    await client.query('COMMIT');

    // FI-335: no eviction here -- this path throws above unless driver_id was
    // NULL, so there is nobody in the rooms to remove. The invalidation
    // matters for the opposite reason: a driver who opened the chat slightly
    // too early cached an `allowed: false`, and that stale answer survived
    // for up to 30 s AFTER they were assigned. Clearing it here fixes that,
    // which matters most for a customer's trusted driver accepting inside
    // their exclusivity window.
    releaseOrderRooms(context.io, orderId, null);

    if (context.io) {
      context.io.to(`driver:${driverId}`).emit('new_order_available', {
        orderId,
        assigned: true,
        payout:   payout.toFixed(2),
      });
      context.io.to(`user:${updated.user_id}`).emit('order_update', {
        orderId,
        status: 'driver_assigned',
      });
    }

    // Push notification for backgrounded user (HIGH-12)
    if (updated.user_id) {
      const { notifyUserOrderUpdate } = require('./notificationService');
      await notifyUserOrderUpdate(updated.user_id, orderId, 'driver_assigned').catch(() => {});
    }

    return updated;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function requeueOrderForDriverSearch(orderId, context = {}, externalClient = null) {
  const client  = externalClient || await pool.connect();
  const io      = context.io;
  const actorId   = context.actorId   || null;
  const actorRole = context.actorRole || 'system';

  try {
    if (!externalClient) {
      await client.query('BEGIN');
    }

    const orderResult = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );

    if (!orderResult.rows.length) throw new Error('Order not found');

    const order        = orderResult.rows[0];
    const currentState = normalizeState(order.status);

    if (!['driver_assigned', 'driver_arrived_store'].includes(currentState)) {
      throw new Error(`Order cannot be re-queued from ${currentState}`);
    }

    if (actorRole === 'driver' && String(order.driver_id) !== String(actorId)) {
      throw new Error('Driver cannot re-queue this order');
    }

    logTransition(orderId, currentState, 'waiting_for_driver', actorRole, actorId);

    // FI-362 (founder decision, 2026-12-26): clear the trusted-driver
    // preference as well, so a re-queued order goes to ANY driver. Leaving it
    // set pointed the preferred-driver-only offer push back at the driver who
    // had just given the order back -- and at nobody else -- while
    // offerRequeuedOrder's `driver_pool` broadcast went to everyone, so the
    // order was offered to two different audiences at once. Clearing it makes
    // both paths agree, and (with FI-361) lets auto-match consider the order.
    // Both columns are already nullable; this is a value change, not a schema
    // change, so there is no migration.
    const updatedResult = await client.query(
      `UPDATE orders
       SET driver_id = NULL,
           status = 'waiting_for_driver',
           delivery_payment_status = 'pending_driver',
           preferred_driver_id = NULL,
           preferred_driver_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId],
    );

    if (!externalClient) {
      await client.query('COMMIT');
    }

    // FI-329: `driver_id` is NULL on the returned row, so the id of the
    // driver who just lost the order would otherwise be unrecoverable to
    // callers -- and they are the ones who have to evict after their own
    // COMMIT. Additive: every existing destructure is unaffected.
    const updatedOrder = { ...updatedResult.rows[0], previous_driver_id: order.driver_id };

    // Same rule as updateOrderStatus: when joining a caller's transaction,
    // the caller emits after its own COMMIT succeeds, not us. FI-329's
    // eviction follows exactly the same rule, for the same reason.
    if (!externalClient) {
      emitOrderUpdate(io, orderId, updatedOrder.user_id, updatedOrder.status);
      releaseOrderRooms(io, orderId, order.driver_id);
    }

    return updatedOrder;
  } catch (err) {
    if (!externalClient) {
      await client.query('ROLLBACK');
    }
    throw err;
  } finally {
    if (!externalClient) {
      client.release();
    }
  }
}

// Store rejects a new order while it's still awaiting acceptance --
// mirrors orderController.cancelOrder's 'full_refund' branch exactly
// (same order_cancellations shape, same refund call), deliberately not
// its driver_assigned/driver_arrived_store split branches: a
// pending_store_acceptance order can only ever have reached this state via
// paid -> pending_store_acceptance (see ALLOWED_TRANSITIONS above), never
// through driver_assigned, so there is no driver_id to reverse a wallet
// credit for and no split to compute -- full refund is the only correct
// outcome here, not a simplification that happens to also be correct.
async function rejectPendingAcceptance(orderId, context = {}) {
  const io              = context.io;
  const actorId         = context.actorId         || null;
  const actorRole       = context.actorRole       || 'admin';
  const reason          = context.reason          || null;
  // order_cancellations.cancelled_by_role is a separate business-facing
  // categorization from actorRole (which feeds updateOrderStatus's generic
  // transition log) -- defaults to 'store' to preserve the existing AdminJS
  // reject-action's behavior unchanged; the timeout cron passes 'system'
  // explicitly since nobody actually decided to reject it, it just expired.
  const cancelledByRole = context.cancelledByRole || 'store';

  const client = await pool.connect();
  let order;
  let cancelledOrder;
  try {
    await client.query('BEGIN');

    const orderResult = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    if (!orderResult.rows.length) throw new Error('Order not found');
    order = orderResult.rows[0];

    if (normalizeState(order.status) !== 'pending_store_acceptance') {
      throw new Error('Order is not awaiting store acceptance');
    }

    cancelledOrder = await updateOrderStatus(orderId, 'cancelled', {
      actorId,
      actorRole,
      externalClient: client,
    });

    await client.query(
      `INSERT INTO order_cancellations (
         order_id, cancelled_by_id, cancelled_by_role, reason, refund_mode,
         item_value_at_cancellation, store_amount, driver_amount, customer_item_refund, delivery_fee_refunded
       ) VALUES ($1, $2, $3, $4, 'full_refund', $5, 0, 0, $5, $6)`,
      [orderId, actorId, cancelledByRole, reason, parseFloat(order.subtotal), parseFloat(order.delivery_fee || 0)],
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  emitOrderUpdate(io, orderId, cancelledOrder.user_id, cancelledOrder.status);
  // FI-329 — updateOrderStatus ran on this function's own client, so its
  // terminal-state release was skipped (side effects belong to the caller).
  // order.driver_id is always NULL here: a pending_store_acceptance order can
  // only be reached from paid or scheduled_for_morning, never through
  // driver_assigned (see the comment on this function). The call is kept
  // anyway so that this path cannot silently drift from the rule.
  releaseOrderRooms(io, orderId, order.driver_id);
  await notifyOrderStatusChange(cancelledOrder, 'cancelled');

  // Same isCardPaid gate as orderController.cancelOrder's own refund call --
  // cash orders never had money taken in the first place (nothing is
  // charged until real-world delivery), so there is genuinely nothing to
  // refund; only a card order that's actually paid gets a real Paystack
  // refund call. A refund-submission failure must not undo the
  // cancellation that's already committed above -- same reasoning as
  // cancelOrder's own comment on this exact point.
  let refund = null;
  let refundError = null;
  const isCardPaid = order.payment_method === 'card' && order.payment_status === 'paid';
  if (isCardPaid) {
    try {
      const RefundService = require('./refundService');
      // refundOrderPayment's own ownership check is `order.user_id ===
      // userId` -- it's refunding the customer's money, so this must be
      // the order's real customer id, never the acting admin's id (caught
      // before ever running this: passing actorId here would always throw
      // "Not your order", since an admin's id can never match a real
      // customer's).
      refund = await RefundService.refundOrderPayment(orderId, order.user_id, reason || 'store_rejected');
    } catch (err) {
      console.error('[OrderStateMachine] rejectPendingAcceptance refund submission failed (order already cancelled):', err.message);
      refundError = err.message;
    }
  }

  // §2.12 audit — only for the system-timeout path (cancelledByRole ===
  // 'system'), never a deliberate store reject, which the store obviously
  // already knows about since they're the ones who did it. A timeout
  // means a real order was genuinely missed; best-effort, must never
  // affect the response for a cancellation that has already committed.
  if (cancelledByRole === 'system') {
    try {
      const { sendOrderMissedEmail } = require('./emailService');
      await sendOrderMissedEmail(cancelledOrder, 'acceptance');
    } catch (emailErr) {
      console.warn('[OrderStateMachine] Failed to send missed-order email:', emailErr.message);
    }
  }

  return { order: cancelledOrder, refund, refundError };
}

// Store accepts a new order -- the simple half of the gate, no refund/
// financial logic at all, just the transition plus the same customer
// notification every other status change already gets.
async function acceptOrder(orderId, context = {}) {
  const updatedOrder = await updateOrderStatus(orderId, 'preparing', {
    actorId:   context.actorId   || null,
    actorRole: context.actorRole || 'admin',
    io:        context.io,
  });
  // updateOrderStatus already sent the 'preparing' push. A second call here
  // sent "Your order is being prepared!" twice (G-C finding #11).
  return updatedOrder;
}

// Store marks an order ready for pickup -- this is the real handoff point
// to driver matching, previously fired automatically the moment payment
// cleared (see the now-removed inline blocks in webhookController.js's
// handleChargeSuccess and paymentController.js's cashOnDelivery). Both of
// those blocks are consolidated into this one canonical version rather
// than duplicated a third time -- they were already near-identical (the
// card path additionally handled preferred-driver socket targeting the
// cash path omitted; this version does it uniformly for both, which is
// correct new behavior for a brand-new event, not a risky change to
// either path's existing, already-shipped behavior, since both of those
// inline blocks are being removed, not modified in place).
async function markReadyForPickup(orderId, context = {}) {
  const io = context.io;

  const updatedOrder = await updateOrderStatus(orderId, 'waiting_for_driver', {
    actorId:   context.actorId   || null,
    actorRole: context.actorRole || 'admin',
    io,
  });

  const hasUnexpiredPreference =
    updatedOrder.preferred_driver_id &&
    updatedOrder.preferred_driver_expires_at &&
    new Date(updatedOrder.preferred_driver_expires_at).getTime() > Date.now();

  if (io) {
    io.to(`user:${updatedOrder.user_id}`).emit('order_update', { orderId, status: 'waiting_for_driver' });
    if (hasUnexpiredPreference) {
      io.to(`driver:${updatedOrder.preferred_driver_id}`).emit('new_order_available', {
        orderId,
        isCashDelivery:      updatedOrder.payment_method === 'cash',
        preferredAssignment: true,
      });
    } else {
      io.to('driver_pool').emit('new_order_available', { orderId, isCashDelivery: updatedOrder.payment_method === 'cash' });
    }
  }

  // Lazy require -- autoMatchService.js requires this same file at its own
  // top level (for assignDriver), so a top-level require here would be a
  // real circular-load-order bug (autoMatchService would receive an
  // incomplete, still-initializing export object). A lazy, in-function
  // require resolves correctly since both modules have already finished
  // loading by the time this function actually runs.
  const { autoAssignNearestDriver } = require('./autoMatchService');
  const { notifyDriversNewOrder }   = require('./notificationService');

  const autoAssigned = await autoAssignNearestDriver(orderId, io).catch(() => null);
  // G-C finding #6c: when auto-match has already assigned the order, the
  // chosen driver gets their own "assigned" push (autoMatchService) and no
  // other driver is offered an order that's already taken.
  if (!autoAssigned) {
    notifyDriversNewOrder(
      orderId,
      updatedOrder.payment_method === 'cash',
      updatedOrder.preferred_driver_id || null,
      updatedOrder.preferred_driver_expires_at || null,
    ).catch(() => null);
  }

  // Stage A PR 2: a new paid order alerted nobody (FI-346). This is the one
  // canonical place an order becomes available to drivers, for both the card
  // and the cash path, so one raise here covers both without duplicating it.
  // At most once per order: updateOrderStatus above is the state machine's
  // guarded transition, and waiting_for_driver cannot be re-entered from
  // itself. Order number, amount and payment method only -- no customer, no
  // address.
  alertService.raise({
    event: 'order_new_paid',
    lines: [
      `Order: ${updatedOrder.order_number || orderId}`,
      `Amount: R${Number(updatedOrder.total || 0).toFixed(2)}`,
      `Payment: ${updatedOrder.payment_method === 'cash' ? 'cash on delivery' : 'card (paid)'}`,
      'It is waiting for a driver to accept it.',
    ],
  }).catch((alertErr) => console.warn('[OrderStateMachine] New-paid-order alert rejected:', alertErr.message));

  return updatedOrder;
}

// G-C finding #6a/#6b: an order put back into the driver search (a driver
// dropped it, or the stuck-driver cron took it back) is announced the same
// way as a new one: socket to the open dashboards, auto-match, and, when
// auto-match didn't assign it, a push to the drivers (backgrounded drivers
// previously heard nothing). Call only after the requeue has committed.
async function offerRequeuedOrder(order, io) {
  if (!order || !order.id) return null;
  if (io) {
    io.to('driver_pool').emit('new_order_available', { orderId: order.id, reassigned: true });
  }
  const { autoAssignNearestDriver } = require('./autoMatchService');
  const { notifyDriversNewOrder }   = require('./notificationService');
  const assigned = await autoAssignNearestDriver(order.id, io).catch(() => null);
  if (!assigned) {
    // Sends in the background and never rejects.
    notifyDriversNewOrder(
      order.id,
      order.payment_method === 'cash',
      order.preferred_driver_id || null,
      order.preferred_driver_expires_at || null,
    );
  }
  return assigned;
}

// ─────────────────────────────────────────────────────────────────────────────
// §2.10 audit — stuck-order recovery, called from server.js's timeout
// crons. Extracted as real, independently-testable functions (rather than
// left as inline cron bodies, which nothing in this codebase can unit-test)
// for the same reason paymentReconciliationJob.js's functions are: this is
// real business logic touching real money/inventory, not incidental
// scheduling glue. context.thresholdMinutes overrides the founder-set
// default, purely so tests don't need to backdate rows by the full real
// window to exercise this.
// ─────────────────────────────────────────────────────────────────────────────

// A customer who abandons checkout before ever calling initializePayment
// leaves the order — and the real flash_inventory stock Order.create()
// already decremented for it — stuck at payment_pending forever.
// paymentReconciliationJob.reconcilePendingPayments exists for a DIFFERENT
// case (a payment that WAS attempted but whose webhook was missed) and
// explicitly excludes this one (its own paystack_reference IS NOT NULL
// guard). No refund is needed or attempted — payment_status never reached
// 'paid' here, so there is genuinely nothing to refund.
//
// FI-187: 30 minutes since the last payment attempt (UNPAID_ORDER_HOLD_MINUTES,
// cron every 5 minutes), and each order is re-checked under its row lock
// before cancelling. Without the re-check, a customer who pressed Pay and
// paid between this scan and the cancel could have a PAID order cancelled
// and restocked here (the webhook records payment_status = 'paid' before it
// moves the status on), with nothing on this path refunding them.
async function cancelAbandonedPaymentPendingOrders(context = {}) {
  const io = context.io;
  const thresholdMinutes = context.thresholdMinutes ?? UNPAID_ORDER_HOLD_MINUTES;

  const result = await pool.query(
    `SELECT id, user_id FROM orders
     WHERE status = 'payment_pending'
       AND paystack_reference IS NULL
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let cancelled = 0;
  for (const order of result.rows) {
    try {
      const client = await pool.connect();
      let stillAbandoned = false;
      try {
        await client.query('BEGIN');
        // Still unpaid, still no payment started? A reference means the
        // customer pressed Pay since the scan (the payment-started check
        // handles it from now on); 'paid' means the money is already
        // recorded. Either way, leave it.
        const fresh = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [order.id]);
        const row = fresh.rows[0];
        stillAbandoned = Boolean(row)
          && row.status === 'payment_pending'
          && !row.paystack_reference
          && row.payment_status !== 'paid';
        if (!stillAbandoned) {
          await client.query('ROLLBACK');
        } else {
          await client.query(
            `INSERT INTO order_cancellations (order_id, cancelled_by_role, reason, refund_mode)
             VALUES ($1, 'system', 'payment_never_initiated_timeout', 'full_refund')`,
            [order.id],
          );
          await updateOrderStatus(order.id, 'cancelled', {
            actorId: 'system', actorRole: 'system', io, externalClient: client,
          });
          await client.query('COMMIT');
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      if (!stillAbandoned) continue;

      afterUnpaidOrderCancelled({ orderId: order.id, userId: order.user_id, io });
      console.log(`[OrderStateMachine] Auto-cancelled abandoned payment_pending order ${order.id}`);
      cancelled += 1;
    } catch (orderErr) {
      console.warn(`[OrderStateMachine] Failed to auto-cancel abandoned order ${order.id}:`, orderErr.message);
    }
  }
  return { cancelled, total: result.rows.length };
}

// A store accepting an order (-> 'preparing') but never calling
// markReadyForPickup left it with no timeout at all, unlike
// pending_store_acceptance (rejectPendingAcceptance's own 15-min timeout)
// and waiting_for_driver (30-min timeout). Mirrors the no-driver-timeout
// cron's own shape (inline transaction, refund-after-commit) rather than
// reusing rejectPendingAcceptance, which is hardcoded to the
// pending_store_acceptance stage specifically and means something
// different there (a real store rejection, not a system timeout after the
// store already accepted).
async function cancelStalePreparingOrders(context = {}) {
  const io = context.io;
  const thresholdMinutes = context.thresholdMinutes ?? 30;

  const result = await pool.query(
    `SELECT id, order_number, user_id, payment_method, payment_status, total FROM orders
     WHERE status = 'preparing'
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let cancelled = 0;
  for (const order of result.rows) {
    try {
      const client = await pool.connect();
      let cancelledOrder;
      try {
        await client.query('BEGIN');
        // PR G1 (#106): re-check under the row lock. If the customer (or the
        // store) acted between the scan and now, leave the order alone, so
        // only one cancellation is ever recorded.
        const fresh = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [order.id]);
        if (!fresh.rows.length || fresh.rows[0].status !== 'preparing') {
          await client.query('ROLLBACK');
          continue;
        }
        await client.query(
          `INSERT INTO order_cancellations (order_id, cancelled_by_role, reason, refund_mode)
           VALUES ($1, 'system', 'store_preparation_timeout', 'full_refund')`,
          [order.id],
        );
        cancelledOrder = await updateOrderStatus(order.id, 'cancelled', {
          actorId: 'system', actorRole: 'system', io, externalClient: client,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Same isCardPaid-style gate as every other real cancellation path —
      // a card order that already paid gets a real refund; a cash order
      // (payment_status never reaches 'paid' before delivery) has nothing
      // to refund yet.
      const isCardPaid = order.payment_method === 'card' && order.payment_status === 'paid';
      let refundAccepted = false;
      if (isCardPaid) {
        const RefundService = require('./refundService');
        await RefundService.refundOrderPayment(
          order.id, order.user_id, 'store_preparation_timeout',
        ).then(() => { refundAccepted = true; })
          .catch((e) => console.warn(`[OrderStateMachine] Refund failed for ${order.id}:`, e.message));
      }

      if (io) {
        io.to(`user:${order.user_id}`).emit('order_update', {
          orderId: order.id,
          status: 'cancelled',
          message: 'Your order was cancelled because the store did not confirm it was ready for pickup in time. A refund has been initiated if you were charged.',
        });
      }
      // E5: a push too, only now that the cancel is committed. Not awaited:
      // the push transport has no deadline, and a hung push must never stall
      // this loop (the cron skips its next run while one is still going).
      // It never rejects (notifyOrderStatusChange swallows its own errors).
      // "Refund initiated" only when Paystack accepted the refund.
      const prepPrefix = 'Your order was cancelled because the store did not confirm it was ready for pickup in time.';
      notifyOrderStatusChange(
        cancelledOrder || order,
        'cancelled',
        !isCardPaid
          ? `${prepPrefix} You have not been charged.`
          : refundAccepted
            ? `${prepPrefix} A full refund has been initiated.`
            : `${prepPrefix} We're arranging your full refund.`,
      );
      // §2.12 audit — this function is only ever reached via the system
      // timeout cron, unlike rejectPendingAcceptance (which also serves a
      // real store-initiated reject) -- always a genuinely missed order,
      // so no cancelledByRole gate needed here. Best-effort.
      try {
        const { sendOrderMissedEmail } = require('./emailService');
        await sendOrderMissedEmail(order, 'preparation');
      } catch (emailErr) {
        console.warn('[OrderStateMachine] Failed to send missed-order email:', emailErr.message);
      }

      console.log(`[OrderStateMachine] Auto-cancelled stale preparing order ${order.id}`);
      cancelled += 1;
    } catch (orderErr) {
      console.warn(`[OrderStateMachine] Failed to auto-cancel stale preparing order ${order.id}:`, orderErr.message);
    }
  }
  return { cancelled, total: result.rows.length };
}

// H1 (#94): an order nobody picked up. Moved here from server.js's
// cancel-no-driver-orders cron (now a thin wrapper), so it can be tested like
// the functions around it, and fixed: the old query selected only
// payment_status = 'paid', so a CASH order (payment_status 'pending_cash'
// until the driver collects at the door) with no driver waited forever. The
// launch-blocking bug HANDOFF_OCT_2026.md describes.
//   card, paid   -> cancelled, full refund (unchanged)
//   cash         -> cancelled, nothing to refund (never charged)
//   return order -> cancelled as before (payment_status 'paid', method
//                   'store_account': no refund, as before)
// Stock is restocked by updateOrderStatus's own 'cancelled' branch.
async function cancelNoDriverOrders(context = {}) {
  const io = context.io;
  const thresholdMinutes = context.thresholdMinutes ?? 30;

  const result = await pool.query(
    `SELECT id, order_number, user_id, payment_method, payment_status, total FROM orders
     WHERE status = 'waiting_for_driver'
       AND driver_id IS NULL
       AND (payment_status = 'paid' OR (payment_method = 'cash' AND payment_status = 'pending_cash'))
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let cancelled = 0;
  for (const order of result.rows) {
    try {
      const client = await pool.connect();
      let cancelledOrder;
      try {
        await client.query('BEGIN');
        // PR G1 (#106): re-check under the row lock. Since G1 a customer
        // cancelling a ready order pays a 10% charge, so if the customer
        // cancelled (or a driver accepted) between the scan and now, this
        // must not record a second, full_refund cancellation over it.
        const fresh = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [order.id]);
        if (!fresh.rows.length || fresh.rows[0].status !== 'waiting_for_driver' || fresh.rows[0].driver_id) {
          await client.query('ROLLBACK');
          continue;
        }
        await client.query(
          `INSERT INTO order_cancellations (order_id, cancelled_by_role, reason, refund_mode)
           VALUES ($1, 'system', 'no_driver_available_timeout', 'full_refund')`,
          [order.id],
        );
        cancelledOrder = await updateOrderStatus(order.id, 'cancelled', {
          actorId: 'system', actorRole: 'system', io, externalClient: client,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const isCardPaid = order.payment_method === 'card' && order.payment_status === 'paid';
      let refundAccepted = false;
      if (isCardPaid) {
        const RefundService = require('./refundService');
        await RefundService.refundOrderPayment(order.id, order.user_id, 'no_driver_available_timeout')
          .then(() => { refundAccepted = true; })
          .catch((e) => console.warn(`[OrderStateMachine] Refund failed for ${order.id}:`, e.message));
      }

      // "Refund initiated" only when Paystack accepted the refund.
      const noDriverMessage = !isCardPaid
        ? 'No drivers were available. Your order has been cancelled. You have not been charged.'
        : refundAccepted
          ? 'No drivers were available. Your order has been cancelled and a full refund has been initiated.'
          : "No drivers were available. Your order has been cancelled. We're arranging your full refund.";
      if (io) {
        io.to(`user:${order.user_id}`).emit('order_update', {
          orderId: order.id,
          status: 'cancelled',
          message: noDriverMessage,
        });
      }
      // E5: a push too, only now that the cancel is committed. Not awaited
      // (a hung push must never stall this loop or the next cron run); it
      // never rejects (notifyOrderStatusChange swallows its own errors).
      notifyOrderStatusChange(cancelledOrder || order, 'cancelled', noDriverMessage);
      console.log(`[OrderStateMachine] Auto-cancelled no-driver order ${order.id} (${order.payment_method || 'unknown'})`);

      // ALERT CENTRE event #6 (founder plan, 2026-12-24). Until now this was
      // the worst gap in the whole system: a paid order was cancelled and the
      // customer's money sent back, and NOBODY at Flash was told -- no email,
      // no socket, nothing. It is also the one place that knows whether
      // Paystack actually ACCEPTED the refund, which is the difference
      // between money returned and money still owed.
      //
      // NO DE-DUPLICATION FLAG IS NEEDED HERE, and that is a property of the
      // query above rather than luck: it selects only status =
      // 'waiting_for_driver' and this branch has just moved the order to
      // 'cancelled', which is terminal in ALLOWED_TRANSITIONS. The row can
      // never be selected a second time, so the alert fires at most once per
      // order -- the same argument that let FI-313 ship with no flag and no
      // schema change.
      //
      // Not awaited, with a .catch net: raise() never rejects, and an alert
      // must never stall this loop or the next cron run (FI-313 pattern).
      // Carries the order number, the amount and what happened. No customer,
      // no address, no phone number (founder's condition 6).
      alertService.raise({
        event: 'order_no_driver_cancelled',
        lines: [
          `Order: ${order.order_number || order.id}`,
          `Amount: R${Number(order.total || 0).toFixed(2)}`,
          `Payment: ${order.payment_method === 'cash' ? 'cash (never charged)' : 'card'}`,
          isCardPaid
            ? (refundAccepted
              ? 'Cancelled after 30 minutes with no driver. Paystack accepted the full refund.'
              : 'Cancelled after 30 minutes with no driver. THE REFUND WAS NOT ACCEPTED — this money still has to be returned.')
            : 'Cancelled after 30 minutes with no driver. Nothing was charged, so there is nothing to refund.',
        ],
      }).catch((alertErr) => {
        console.warn('[OrderStateMachine] No-driver alert rejected:', alertErr.message);
      });

      cancelled += 1;
    } catch (orderErr) {
      console.warn(`[OrderStateMachine] Failed to auto-cancel no-driver order ${order.id}:`, orderErr.message);
    }
  }
  return { cancelled, total: result.rows.length };
}

// H6 (#94): a card payment succeeded (payment_status = 'paid') but the status
// change after it failed, leaving the order at 'payment_pending'. The webhook
// commits payment_status first and moves the status in separate steps after
// COMMIT, swallowing a failure; reconcilePendingPayments only selects
// payment_status = 'pending', cancelAbandonedPaymentPendingOrders only
// orders with no reference, and recoverStuckPaidOrders only status = 'paid'.
// So nothing ever finished these: money taken, order never progressed.
// Finishes exactly what the webhook would have done (handleChargeSuccess):
// -> paid, then scheduled_for_morning when closed, else pending_store_acceptance.
async function recoverPaidOrdersStuckAtPaymentPending(context = {}) {
  const io = context.io;
  const thresholdMinutes = context.thresholdMinutes ?? 10;
  const { isClosedNow, getNextOpenTime } = require('./operatingHoursService');

  const result = await pool.query(
    `SELECT id FROM orders
     WHERE status = 'payment_pending'
       AND payment_status = 'paid'
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let recovered = 0;
  for (const order of result.rows) {
    try {
      await updateOrderStatus(order.id, 'paid', { actorId: 'system', actorRole: 'system', io });
      if (isClosedNow()) {
        const openAt = getNextOpenTime();
        await pool.query(
          `UPDATE orders SET scheduled_for = $1, updated_at = NOW() WHERE id = $2`,
          [openAt, order.id],
        );
        await updateOrderStatus(order.id, 'scheduled_for_morning', { actorId: 'system', actorRole: 'system', io });
      } else {
        const updated = await updateOrderStatus(order.id, 'pending_store_acceptance', {
          actorId: 'system', actorRole: 'system', io,
        });
        notifyAdminNewOrderPendingAcceptance(updated, io);
      }
      console.log(`[OrderStateMachine] Recovered paid order ${order.id} stuck at 'payment_pending'`);
      recovered += 1;
    } catch (orderErr) {
      const Sentry = require('@sentry/node');
      const recoveryErr = new Error(`Order ${order.id} paid but still stuck at 'payment_pending' after retry: ${orderErr.message}`);
      console.error(`[OrderStateMachine] ${recoveryErr.message}`);
      Sentry.captureException(recoveryErr);
    }
  }
  return { recovered, total: result.rows.length };
}

// The paid -> pending_store_acceptance transition fires automatically
// right after payment confirms (webhookController.handleChargeSuccess, and
// paymentReconciliationJob.reconcilePendingPayments as its own webhook-
// missed fallback) — but BOTH of those call sites wrap it in a swallow-all
// try/catch, and nothing else ever scans for an order stuck at
// status='paid'. This just retries the same transition; safe, since
// updateOrderStatus's own canTransition guard means it can never do
// anything wrong if the order has genuinely already moved on (the WHERE
// clause naturally stops matching it the moment it succeeds), rather than
// building a second resolution path.
async function recoverStuckPaidOrders(context = {}) {
  const io = context.io;
  const thresholdMinutes = context.thresholdMinutes ?? 10;

  const result = await pool.query(
    `SELECT id FROM orders
     WHERE status = 'paid'
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let recovered = 0;
  for (const order of result.rows) {
    try {
      const updated = await updateOrderStatus(order.id, 'pending_store_acceptance', {
        actorId: 'system', actorRole: 'system', io,
      });
      console.log(`[OrderStateMachine] Recovered order ${order.id} stuck at 'paid' — advanced to pending_store_acceptance`);
      recovered += 1;

      // §2.12 audit — this recovery IS a genuine arrival at
      // pending_store_acceptance (the order was stuck, now it's real and
      // needs the same attention any other new arrival does), so it gets
      // the same immediate admin alert as the three normal call sites.
      notifyAdminNewOrderPendingAcceptance(updated, io);
    } catch (orderErr) {
      const Sentry = require('@sentry/node');
      const recoveryErr = new Error(`Order ${order.id} still stuck at 'paid' after retry: ${orderErr.message}`);
      console.error(`[OrderStateMachine] ${recoveryErr.message}`);
      Sentry.captureException(recoveryErr);
    }
  }
  return { recovered, total: result.rows.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// §2.12 audit — store missed-order reliability.
//
// A new order reaching pending_store_acceptance previously had ZERO
// proactive admin-facing signal: no io.to('admin') socket alert (every
// other real admin alert in this codebase -- SOS, stuck-delivery,
// driver-connection-lost, refund-failed -- has one; this transition never
// did), and no email fallback (emailService.js already has the exact
// proven pattern for "don't rely solely on a live socket connection" --
// nothing equivalent existed here). The only thing that happened: the
// *customer* got a push saying "the store is reviewing your order" -- the
// store got nothing telling them to actually go review it. Worse, when
// the 15-minute (pending_store_acceptance) or 30-minute (preparing)
// timeout cron actually auto-cancelled a genuinely missed order -- a real
// lost sale, a real refund issued -- that too produced nothing but a
// console.log, breaking the "admin can reconstruct what happened"
// principle enforced everywhere else in this audit.
//
// Three-tier fix: an immediate socket alert on arrival (this function),
// a one-time escalation email if still unhandled after a threshold well
// short of the real auto-cancel timeout (the two functions below), and
// the sendOrderMissedEmail calls already added to rejectPendingAcceptance
// (system-timeout path only) and cancelStalePreparingOrders above.
// ─────────────────────────────────────────────────────────────────────────────

// FI-313 — tell the STORE a new order is waiting.
//
// The §2.12 audit built three tiers of alert for this transition and aimed
// every one of them at admins: the socket alert below goes to the 'admin'
// room, and the 5-minute escalation email goes to getAdminEmails(). The store
// itself got nothing, so "the store saw the order" depended entirely on
// somebody having the portal open. On 2026-12-23 a real R400 Flash Closet
// order was auto-cancelled and refunded because nobody did.
//
// The accept-by time is deliberately the CONSERVATIVE one, updated_at + 15
// minutes (founder, 2026-12-23). The cancel-store-acceptance-timeout cron runs
// every 15 minutes against a 15-minute threshold, so an order actually
// survives 15-30 minutes depending on where it lands between runs -- a store
// must never be promised time the order might not have.
//
// Best effort, exactly like notifyOrderStatusChange and
// notifyAdminNewOrderPendingAcceptance: an email problem must never fail or
// roll back an order transition. It never rejects.
const STORE_ACCEPTANCE_WINDOW_MINUTES = 15;

async function notifyStoreNewOrder(order) {
  try {
    if (!order?.store_id) return;

    // Total units, not line count: what the store has to physically pick.
    let itemCount = 0;
    try {
      const items = await pool.query(
        'SELECT COALESCE(SUM(quantity), 0) AS units FROM order_items WHERE order_id = $1',
        [order.id],
      );
      itemCount = Number(items.rows[0]?.units || 0);
    } catch (itemsErr) {
      // A missing item count is not a reason to withhold the whole alert.
      console.warn('[OrderStateMachine] New-order item count lookup failed:', itemsErr.message);
    }

    const updatedAt = order.updated_at ? new Date(order.updated_at) : new Date();
    const acceptBy = new Date(updatedAt.getTime() + STORE_ACCEPTANCE_WINDOW_MINUTES * 60_000);

    const { sendStoreNewOrderEmail } = require('./emailService');
    await sendStoreNewOrderEmail({
      storeId:     order.store_id,
      orderNumber: order.order_number,
      total:       order.total,
      itemCount,
      acceptBy,
    });
  } catch (err) {
    console.warn('[OrderStateMachine] Store new-order notification failed:', err.message);
  }
}

function notifyAdminNewOrderPendingAcceptance(order, io) {
  if (!io) return;
  io.to('admin').emit('fleet_alert', {
    type: 'new_order_pending_acceptance',
    orderId: order.id,
    orderNumber: order.order_number,
    message: `New order ${order.order_number} is awaiting store acceptance.`,
  });
}

// Escalation threshold: 5 minutes (founder-confirmed), leaving a real
// 10-minute buffer before the 15-minute pending_store_acceptance
// auto-cancel -- not fired on every order (that would just become noise
// to ignore at real volume), only once one is genuinely at risk.
// acceptance_escalated_at is an idempotent flag (same shape as
// stuck_delivery_flagged_at/driver_connection_flagged_at) so this never
// re-sends for the same order.
async function escalateStuckPendingAcceptanceOrders(context = {}) {
  const thresholdMinutes = context.thresholdMinutes ?? 5;

  const result = await pool.query(
    `SELECT id, order_number, total FROM orders
     WHERE status = 'pending_store_acceptance'
       AND acceptance_escalated_at IS NULL
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let escalated = 0;
  for (const order of result.rows) {
    try {
      // The UPDATE is the claim (L0.3, #75 / FI-014): only the run that flips
      // acceptance_escalated_at from NULL sends the email, so two overlapping runs
      // (or two instances) can never both send it.
      const claim = await pool.query(
        `UPDATE orders SET acceptance_escalated_at = NOW() WHERE id = $1 AND acceptance_escalated_at IS NULL RETURNING id`,
        [order.id],
      );
      if (!claim.rows || claim.rows.length === 0) continue;
      const { sendOrderEscalationEmail } = require('./emailService');
      await sendOrderEscalationEmail(order, 'acceptance');
      escalated += 1;
    } catch (err) {
      console.warn(`[OrderStateMachine] Failed to escalate pending-acceptance order ${order.id}:`, err.message);
    }
  }
  return { escalated, total: result.rows.length };
}

// Same shape, for preparing -> the 30-minute auto-cancel (§2.10). 20
// minutes keeps the same real 10-minute buffer ratio the founder already
// confirmed for the pending_store_acceptance case above, not a separately
// re-litigated threshold.
async function escalateStuckPreparingOrders(context = {}) {
  const thresholdMinutes = context.thresholdMinutes ?? 20;

  const result = await pool.query(
    `SELECT id, order_number, total FROM orders
     WHERE status = 'preparing'
       AND preparation_escalated_at IS NULL
       AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [thresholdMinutes],
  );

  let escalated = 0;
  for (const order of result.rows) {
    try {
      // The UPDATE is the claim (L0.3, #75 / FI-014): only the run that flips
      // preparation_escalated_at from NULL sends the email, so two overlapping runs
      // (or two instances) can never both send it.
      const claim = await pool.query(
        `UPDATE orders SET preparation_escalated_at = NOW() WHERE id = $1 AND preparation_escalated_at IS NULL RETURNING id`,
        [order.id],
      );
      if (!claim.rows || claim.rows.length === 0) continue;
      const { sendOrderEscalationEmail } = require('./emailService');
      await sendOrderEscalationEmail(order, 'preparation');
      escalated += 1;
    } catch (err) {
      console.warn(`[OrderStateMachine] Failed to escalate stale-preparing order ${order.id}:`, err.message);
    }
  }
  return { escalated, total: result.rows.length };
}

module.exports = {
  ORDER_STATES,
  ALLOWED_TRANSITIONS,
  normalizeState,
  canTransition,
  updateOrderStatus,
  assignDriver,
  TRUSTED_DRIVER_WINDOW_MINUTES,
  requeueOrderForDriverSearch,
  rejectPendingAcceptance,
  acceptOrder,
  markReadyForPickup,
  offerRequeuedOrder,
  emitOrderUpdate,
  // FI-329: exported for the two callers that pass their own externalClient to
  // requeueOrderForDriverSearch and therefore own its side effects --
  // driverController.cancelOrder and the reassign cron in server.js.
  releaseOrderRooms,
  notifyOrderStatusChange,
  // FI-292: confirmCashReceived joins updateOrderStatus's transaction
  // (externalClient), so it fires this side effect itself after COMMIT.
  notifyReturnAwaitingReview,
  cancelAbandonedPaymentPendingOrders,
  cancelStalePreparingOrders,
  recoverStuckPaidOrders,
  cancelNoDriverOrders,
  recoverPaidOrdersStuckAtPaymentPending,
  notifyAdminNewOrderPendingAcceptance,
  notifyStoreNewOrder,
  escalateStuckPendingAcceptanceOrders,
  escalateStuckPreparingOrders,
};
