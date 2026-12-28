'use strict';

/**
 * orderChargeService.js — Step 1 (#102)
 *
 * Founder rule: a successful Paystack charge for an order is ALWAYS either
 * recorded against the order or refunded automatically. Never a charge with
 * nothing recorded.
 *
 * Before this, charge.success only marked an order paid when the charge's
 * reference was the one currently stored on the order. Paying an older
 * Paystack page (the app issues a new reference after 2 minutes) matched
 * nothing: the webhook rolled back, logged nothing and answered 200, so the
 * customer was charged and Flash had no record (audit P0-3).
 *
 * Every charge now ends in exactly one outcome:
 *   paid       the order was unpaid and alive, the reference is one of this
 *              order's references (any of them, old or new), and Paystack
 *              collected exactly the order total in ZAR: the order is marked
 *              paid and a payments row is written.
 *   stray      anything else that took money: a late payment on a cancelled
 *              order, a second payment for an order that's already paid, a
 *              wrong amount, or a reference that isn't this order's. The
 *              charge is recorded (payments.status = 'stray'), refunded in
 *              full automatically, and admins are alerted.
 *   duplicate  this exact Paystack transaction (or webhook event) was
 *              already handled: nothing changes.
 *
 * Shared by the charge.success webhook and the reconciliation job (a missed
 * webhook), so both paths always agree.
 */

const pool = require('../config/database');
const paystackService = require('./paystackService');
const RefundService = require('./refundService');
const StoreSubaccount = require('../models/StoreSubaccount');
const { splitForOrder, splitMetadata, checkAppliedSplit, SplitRefusedError } = require('./storeSplitService');
const alertService = require('./alertService');

const STRAY_REASONS = {
  CANCELLED_ORDER: 'late_charge_cancelled_order',
  ALREADY_PAID: 'duplicate_charge',
  AMOUNT_MISMATCH: 'amount_mismatch',
  WRONG_REFERENCE: 'reference_not_for_this_order',
};

const STRAY_TITLES = {
  [STRAY_REASONS.CANCELLED_ORDER]: 'A cancelled order was paid; the payment is being refunded',
  [STRAY_REASONS.ALREADY_PAID]: 'An order was paid twice; the extra payment is being refunded',
  [STRAY_REASONS.AMOUNT_MISMATCH]: 'A payment did not match the order total; it is being refunded',
  [STRAY_REASONS.WRONG_REFERENCE]: 'A payment did not belong to its order; it is being refunded',
};

const UNPAID_ORDER_STATES = ['created', 'payment_pending'];
const UNPAID_PAYMENT_STATES = ['pending', 'failed'];

// Every reference Flash creates for an order payment: hosted checkout
// (paystackService.initializePayment) and saved card
// (paymentController.chargeSavedCard).
function referenceBelongsToOrder(reference, orderId) {
  const ref = String(reference || '');
  return ref.startsWith(`flash_${orderId}_`) || ref.startsWith(`flash_sc_${orderId}_`);
}

function classify(order, charge) {
  if (order.status === 'cancelled') return STRAY_REASONS.CANCELLED_ORDER;
  if (!referenceBelongsToOrder(charge.reference, order.id)) return STRAY_REASONS.WRONG_REFERENCE;
  const unpaid = UNPAID_ORDER_STATES.includes(order.status)
    && (order.payment_status == null || UNPAID_PAYMENT_STATES.includes(order.payment_status));
  if (!unpaid) return STRAY_REASONS.ALREADY_PAID;
  if (!paystackService.amountMatchesOrder(charge, order.total)) return STRAY_REASONS.AMOUNT_MISMATCH;
  return null;
}

/**
 * Partner stores Stage 0 PR 7 -- what to record about this charge's split, and
 * whether Paystack applied the one Flash sent.
 *
 * Returns the payments.metadata OBJECT (or null -- callers stringify, so that
 * "no split" stays a SQL NULL and never the JSON literal null), the commission
 * to freeze onto the order, and whether anything mismatched. It NEVER throws for
 * anything recoverable: the money is already taken by the time this runs, so
 * every problem here is something to record and alert, not something to fail a
 * payment over.
 *
 * AND "NEVER THROWS" IS NOT ENOUGH ON ITS OWN (founder review of PR 7, round 3,
 * 2026-12-28). `splitForOrder` runs real queries on the CHARGE TRANSACTION's
 * client -- `storeOwnership` and `resolveCommissionRate` both take the runner
 * it is given. A statement timeout or a connection blip on either one aborts
 * the whole transaction in Postgres, and catching the JavaScript error does
 * nothing about that.
 *
 * What that cost, measured against the real database rather than assumed (the
 * first write-up of FI-389 got this wrong and said the COMMIT would silently
 * roll back): because a query FOLLOWS the recompute here -- the paid UPDATE,
 * then the payments INSERT -- that query is the one that fails, with
 * `25P02 current transaction is aborted`. So applyOrderCharge THREW rather than
 * reporting a false `outcome: 'paid'`, and the caller rolled back. The money
 * was taken and the charge was left to a webhook retry or the reconciliation
 * job. A silent ROLLBACK is what happens only when COMMIT is the very next
 * statement, which is what FI-384 did in refundService. Both are wrong; only
 * that one loses the row. A successful charge should not depend on a retry.
 *
 * So the recompute runs inside a SAVEPOINT. A SplitRefusedError is a verdict,
 * not a database failure, and is recorded as `cannot_recompute:<code>` exactly
 * as before; anything else rolls back to the savepoint and is recorded as
 * `cannot_recompute:db_error`, leaving the transaction committable. Either way
 * THE PAYMENT IS ALWAYS COMMITTED and the mismatch alert follows after it.
 *
 * The one thing that still propagates is a failure of the savepoint machinery
 * itself, which means the connection or transaction is already beyond saving --
 * and then the payment genuinely cannot be recorded, so the caller must roll
 * back and must NOT report success. The webhook retries.
 *
 * Flash-owned stores (Flash Closet) return nothing at all -- no metadata, no
 * commission stamp, no check -- so their orders keep exactly the behaviour they
 * had before this feature, including leaving the commission to the completion
 * path.
 */
async function describeSplit(client, order, charge) {
  const none = {
    metadata: null, commissionRand: null, commissionRate: null, commissionRateId: null,
    mismatch: false, reasons: [], observed: null, expected: null,
  };
  // A legacy order with no store attached: nothing to split, nothing to check.
  if (!order.store_id) return none;

  let split;
  const SP = 'split_recompute';
  await client.query(`SAVEPOINT ${SP}`);
  try {
    split = await splitForOrder(client, order);
    await client.query(`RELEASE SAVEPOINT ${SP}`);
  } catch (err) {
    // Rolls the transaction back to just before the recompute, so a database
    // failure inside it cannot take the payment down with it. If THIS throws,
    // the transaction is unrecoverable and the error propagates on purpose --
    // see the note above.
    await client.query(`ROLLBACK TO SAVEPOINT ${SP}`);
    await client.query(`RELEASE SAVEPOINT ${SP}`);

    // A refusal is a verdict about this order: the charge succeeded, so a
    // split WAS formed when it was sent, and if one can no longer be formed
    // then something changed in between (the subaccount was deactivated, the
    // rate was withdrawn). Anything else is the database failing, which says
    // nothing about the split and must not be reported as if it did.
    const why = err instanceof SplitRefusedError
      ? (err.code || err.name)
      : 'db_error';
    if (why === 'db_error') {
      console.error(`[Split] could not recompute order ${order.id}: ${err.message}`);
    }
    return {
      ...none,
      mismatch: true,
      reasons: [`cannot_recompute:${why}`],
      observed: { subaccount_code: charge.subaccountCode || null },
      metadata: {
        split_mismatch: true,
        mismatch_reasons: [`cannot_recompute:${why}`],
        observed: { subaccount_code: charge.subaccountCode || null },
      },
    };
  }

  if (!split) return none; // Flash's own shop

  // Reading the store's codes can fail on its own connection (this does NOT
  // run on the transaction's client, so it cannot abort anything). When it
  // does, the codes are unknown rather than wrong -- so the subaccount check
  // is skipped instead of reporting a perfectly good payment as paid to the
  // wrong store, which is what an empty list used to do.
  let storeCodes = [];
  let codesKnown = true;
  try {
    storeCodes = await StoreSubaccount.allCodesForStore(order.store_id);
  } catch (err) {
    codesKnown = false;
    console.error(`[Split] could not read subaccount codes for store ${order.store_id}: ${err.message}`);
  }
  const applied = checkAppliedSplit({
    feesSplit: charge.feesSplit || null,
    appliedSubaccountCode: charge.subaccountCode || null,
    expected: split.expected,
    storeCodes,
    codesKnown,
  });

  return {
    metadata: {
      split: splitMetadata(split.expected),
      observed: applied.observed,
      split_mismatch: !applied.ok,
      ...(applied.ok ? {} : { mismatch_reasons: applied.reasons }),
    },
    // Rands, to match the NUMERIC(10,2) column and commissionService's own
    // rounding -- derived from the same cents the split was built from.
    commissionRand: split.expected.commissionC / 100,
    commissionRate: split.expected.commissionRate,
    commissionRateId: split.expected.commissionRateId,
    mismatch: !applied.ok,
    reasons: applied.reasons,
    observed: applied.observed,
    expected: split.expected,
  };
}

/**
 * The money moved and the split is not what Flash sent -- which can mean a
 * store was paid the wrong amount. Instant alert, cents only: the order
 * number, the amounts and which checks failed. No name, no address, no
 * account number, and never the Paystack payload itself.
 */
async function alertSplitMismatch(order, splitCheck) {
  const link = process.env.NODE_ENV === 'production'
    ? `https://api.flashdelivery.co.za/admin-panel/resources/orders/records/${order.id}/show`
    : null;
  const expected = splitCheck.expected;
  const observed = splitCheck.observed || {};
  try {
    await alertService.raise({
      event: 'split_mismatch',
      title: 'A payment split does not match what Flash sent',
      lines: [
        `Order: ${order.order_number || order.id}`,
        `Failed checks: ${splitCheck.reasons.join(', ')}`,
        expected
          ? `Flash sent: store ${expected.storeShareC}c, Flash cut ${expected.transactionChargeC}c of ${expected.totalC}c`
          : 'Flash could not recompute what it sent.',
        `Paystack applied: store ${observed.subaccount_c ?? 'none'}c, `
          + `Flash ${observed.integration_c ?? 'none'}c, fee ${observed.paystack_c ?? 'none'}c, `
          + `bearer ${observed.bearer ?? 'none'}`,
        'The payment is recorded and the order is flagged on its payment row.',
      ],
      link,
    });
  } catch (err) {
    console.error(`[Split] mismatch alert failed for order ${order.id}: ${err.message}`);
  }
  console.error(
    `[Split] MISMATCH orderId=${order.id} reasons=${splitCheck.reasons.join(',')}`,
  );
}

/**
 * @param {object} charge  { orderId, reference, transactionId, amount (cents), currency }
 * @param {object} context { eventId, eventType, source ('webhook' | 'reconciliation') }
 * @returns {Promise<{ outcome: 'paid'|'stray'|'duplicate'|'unknown_order', userId?, reason?, paymentId? }>}
 */
async function applyOrderCharge(charge, context = {}) {
  const { eventId = null, eventType = 'charge.success', source = 'webhook' } = context;
  const { orderId, reference } = charge;
  const transactionId = charge.transactionId != null ? String(charge.transactionId) : null;
  const amountRand = Number.isFinite(Number(charge.amount)) ? Number(charge.amount) / 100 : null;

  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');

    // Webhook idempotency marker, inside this transaction: a rollback also
    // removes it, so a Paystack retry can safely redo the work.
    if (eventId) {
      try {
        await client.query(
          'INSERT INTO webhook_events (paystack_event_id, event_type) VALUES ($1, $2)',
          [String(eventId), eventType],
        );
      } catch (dupErr) {
        if (dupErr.code === '23505') {
          await client.query('ROLLBACK');
          return { outcome: 'duplicate' };
        }
        throw dupErr;
      }
    }

    // This exact transaction was already recorded (paid or stray), e.g. the
    // webhook and the reconciliation job both saw it.
    if (transactionId) {
      const seen = await client.query(
        'SELECT 1 FROM payments WHERE provider_transaction_id = $1',
        [transactionId],
      );
      if (seen.rows.length) {
        await client.query('COMMIT');
        return { outcome: 'duplicate' };
      }
    }

    const orderResult = await client.query(
      `SELECT id, order_number, user_id, status, payment_status, total, subtotal,
              delivery_fee, premium_discount_applied, store_id, store_commission,
              paystack_reference
       FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );

    if (!orderResult.rows.length) {
      // Practically impossible (orderId comes from Flash's own metadata and
      // orders are never deleted), but money arrived: record it with no
      // order, and alert. It can't be refunded automatically without an
      // order (payment_refunds needs one), so an admin refunds it in Paystack.
      await client.query(
        `INSERT INTO payments
           (order_id, user_id, amount, method, provider, provider_transaction_id, status, type, metadata)
         VALUES (NULL, NULL, $1, 'card', 'paystack', $2, $3, 'store', $4::jsonb)
         ON CONFLICT (provider_transaction_id) DO NOTHING`,
        [amountRand, transactionId, RefundService.STRAY,
          JSON.stringify({ strayReason: 'unknown_order', orderId, reference, source })],
      );
      await client.query('COMMIT');
      result = { outcome: 'unknown_order' };
    } else {
      const order = orderResult.rows[0];
      const strayReason = classify(order, charge);

      if (!strayReason) {
        // ── Partner stores Stage 0 PR 7: the split, recorded and checked ──
        //
        // The money is already taken, so NOTHING here can refuse the payment:
        // refusing a charge that has succeeded would strand the customer with
        // their money gone. A split that does not match what Flash sent is
        // recorded, alerted and flagged instead.
        //
        // The expectation is recomputed from the order's own columns rather
        // than remembered, and then compared against Paystack's own echo of
        // what we sent (fees_split.params), so the comparison does not depend
        // on Flash's memory of the charge at all.
        const splitCheck = await describeSplit(client, order, charge);

        await client.query(
          `UPDATE orders
           SET payment_status = 'paid', payment_method = 'card', paystack_reference = $2,
               delivery_payment_status = 'pending_driver', store_paid = true,
               -- Write-once, exactly like delivered_at and like the completion
               -- path's own stamp: the EXISTING value wins. For a partner-store
               -- order the commission is frozen HERE, at payment, because that
               -- is the number Paystack actually split on -- so a later rate
               -- change can never make orders.store_commission disagree with
               -- the rands that really moved. The completion path's
               -- store_commission IS NULL guard then leaves it alone.
               store_commission = COALESCE(store_commission, $3),
               commission_rate_applied = COALESCE(commission_rate_applied, $4),
               commission_rate_id = COALESCE(commission_rate_id, $5),
               updated_at = NOW()
           WHERE id = $1`,
          [
            order.id,
            reference,
            splitCheck.commissionRand,
            splitCheck.commissionRate,
            splitCheck.commissionRateId,
          ],
        );
        await client.query(
          `INSERT INTO payments
             (order_id, user_id, amount, method, provider, provider_transaction_id, status, type, metadata)
           VALUES ($1, $2, $3, 'card', 'paystack', $4, 'paid', 'store', $5::jsonb)
           ON CONFLICT (provider_transaction_id) DO NOTHING`,
          [order.id, order.user_id, amountRand, transactionId,
            splitCheck.metadata ? JSON.stringify(splitCheck.metadata) : null],
        );
        await client.query('COMMIT');
        // After COMMIT, never before: an alert must not be able to roll the
        // payment back, and a flagged order must be on disk before anyone is
        // told about it.
        if (splitCheck.mismatch) await alertSplitMismatch(order, splitCheck);
        const olderPage = order.paystack_reference && order.paystack_reference !== reference;
        console.log(
          `[Charge] Payment transition pending->paid orderId=${order.id} reference=${reference} source=${source}`
          + (olderPage ? ' (an older payment page was paid; recorded against the order)' : ''),
        );
        return { outcome: 'paid', userId: order.user_id };
      }

      // Partner stores, founder review of PR 7 (2026-12-28). A stray charge on
      // a partner order was still SPLIT by Paystack -- the store really did get
      // its share -- so this row needs the same split record the paid branch
      // writes. Without it, refundStrayPayment finds no split and records
      // nothing owed, and Flash silently eats the store's share.
      //
      // Same contract as the paid branch: describeSplit never throws, and it
      // returns nothing at all for a Flash-owned store or an order with no
      // store, so a Flash Closet stray keeps exactly its old metadata.
      const strayCheck = await describeSplit(client, order, charge);
      const inserted = await client.query(
        `INSERT INTO payments
           (order_id, user_id, amount, method, provider, provider_transaction_id, status, type, metadata)
         VALUES ($1, $2, $3, 'card', 'paystack', $4, $5, 'store', $6::jsonb)
         ON CONFLICT (provider_transaction_id) DO NOTHING
         RETURNING id`,
        [order.id, order.user_id, amountRand, transactionId, RefundService.STRAY,
          JSON.stringify({
            strayReason, reference, source,
            orderStatus: order.status, orderPaymentStatus: order.payment_status, orderTotal: order.total,
            currency: charge.currency || null,
            ...(strayCheck.metadata || {}),
          })],
      );
      await client.query('COMMIT');
      // FI-187: the webhook and the reconciliation job can see the same
      // success at the same moment. Both pass the "already recorded?" check
      // above before either holds the order lock; the second then finds the
      // order paid and lands here, but its INSERT hits the first one's row
      // for this exact Paystack transaction and inserts nothing. That is the
      // same charge, already recorded, not a second payment: no stray alert
      // and no refund. (With no transaction id there is nothing to conflict
      // on, so a row is always inserted and this never applies.)
      if (transactionId && !inserted.rows.length) {
        return { outcome: 'duplicate' };
      }
      result = { outcome: 'stray', reason: strayReason, paymentId: inserted.rows[0]?.id || null, userId: order.user_id };
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // After the commit: refund and alert. The charge is already recorded, so
  // a failure here is retried by the reconciliation job (up to the cap).
  if (result.outcome === 'unknown_order') {
    console.error(
      `[Charge] CRITICAL: Paystack charge for unknown order ${orderId}, reference=${reference}, `
      + `transaction=${transactionId}. Recorded with no order; refund it in the Paystack dashboard.`,
    );
    // Stage A PR 2: through alertService.raise() instead of the email sender
    // directly, so Stage B adds WhatsApp in one place. Same wording, same
    // recipients -- raise() hands off to the same admin-alert send. Nothing
    // personal here: an order id, an amount and a Paystack reference.
    await require('./alertService').raise({
      event: 'payment_stray',
      title: 'A payment arrived for an order that does not exist',
      lines: [
        `Order: ${orderId || 'unknown'}`,
        `Amount: ${amountRand != null ? `R${parseFloat(amountRand).toFixed(2)}` : 'unknown amount'}`,
        `Paystack reference: ${reference}`,
        'Refund it manually in the Paystack dashboard.',
      ],
    }).catch((e) => console.error('[Charge] stray-payment alert failed:', e.message));
    return result;
  }

  console.error(
    `[Charge] CRITICAL: stray charge (${result.reason}) on order ${orderId}: reference=${reference}, `
    + `amount=${charge.amount} ${charge.currency || 'no-currency'}, source=${source}. `
    + 'Recorded and being refunded in full automatically. The order was NOT changed.',
  );
  let refundNote = 'The automatic refund has been started.';
  if (result.paymentId) {
    try {
      await RefundService.refundStrayPayment(result.paymentId);
    } catch (refundErr) {
      refundNote = `The automatic refund failed (${refundErr.message}); it is retried automatically, up to `
        + `${RefundService.MAX_AUTOMATIC_REFUND_ATTEMPTS} attempts.`;
      console.error(`[Charge] stray refund failed for payment ${result.paymentId}:`, refundErr.message);
    }
  }
  await require('./alertService').raise({
    event: 'payment_stray',
    title: STRAY_TITLES[result.reason],
    lines: [
      `Order: ${orderId || 'unknown'}`,
      `Amount: ${amountRand != null ? `R${parseFloat(amountRand).toFixed(2)}` : 'unknown amount'}`,
      `Paystack reference: ${reference}`,
      refundNote,
    ],
  }).catch((e) => console.error('[Charge] stray-payment alert failed:', e.message));
  return result;
}

/**
 * FI-187: the steps after a card payment is recorded as 'paid' (outcome
 * 'paid' above). Moved here unchanged from webhookController.handleChargeSuccess
 * so the webhook and the reconciliation job (a missed webhook) finish a paid
 * order the same way: -> 'paid', then 'scheduled_for_morning' when the store
 * is closed, otherwise 'pending_store_acceptance' plus the admin alert, and
 * the customer's payment_confirmed socket events.
 *
 * Each status change is best effort, exactly as in the webhook: a failure is
 * logged and the next step still runs (recover-stuck-paid finishes it later).
 * Only the scheduled_for UPDATE can throw, as before.
 *
 * The state machine and operating hours are looked up when called, not at
 * load time: orderStateMachineService is required by modules this file's
 * callers load, and tests replace both modules.
 *
 * @param {string} orderId
 * @param {object} opts { userId, io, actorId, actorRole, logPrefix }
 * @returns {Promise<{ scheduled: boolean, openAt?: Date }>}
 */
async function finishCardPayment(orderId, {
  userId, io = null, actorId, actorRole, logPrefix = '[Webhook]',
} = {}) {
  const { updateOrderStatus, notifyAdminNewOrderPendingAcceptance } = require('./orderStateMachineService');
  const { isClosedNow, getNextOpenTime } = require('./operatingHoursService');

  try {
    await updateOrderStatus(orderId, 'paid', { actorId, actorRole, io });
  } catch (transitionErr) {
    console.warn(`${logPrefix} paid transition skipped:`, transitionErr.message);
  }

  // The clock is read once (CodeRabbit on #118): read twice, a payment in the
  // millisecond around 07:00 could be judged "closed" and then given
  // TOMORROW's opening time, waiting a day.
  const now = new Date();
  if (isClosedNow(now)) {
    const openAt = getNextOpenTime(now);
    await pool.query(
      `UPDATE orders SET scheduled_for = $1, updated_at = NOW() WHERE id = $2`,
      [openAt, orderId],
    );
    try {
      await updateOrderStatus(orderId, 'scheduled_for_morning', { actorId, actorRole, io });
    } catch (e) {
      console.warn(`${logPrefix} scheduled_for_morning transition skipped:`, e.message);
    }
    if (io) {
      io.to(`user:${userId}`).emit('payment_confirmed', { orderId, scheduled: true, openAt });
      io.to(`user:${userId}`).emit('order_scheduled', {
        orderId,
        openAt:  openAt.toISOString(),
        message: `Flash opens at 07:00. Your order will be assigned to a driver then.`,
      });
    }
    console.log(`${logPrefix} Card order ${orderId} scheduled for morning — outside operating hours`);
    return { scheduled: true, openAt };
  }

  // A paid order waits for a real store accept/reject
  // (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §0) before driver matching.
  try {
    const updated = await updateOrderStatus(orderId, 'pending_store_acceptance', { actorId, actorRole, io });
    // §2.12 audit: a new order reaching pending_store_acceptance alerts
    // admins. Best effort.
    notifyAdminNewOrderPendingAcceptance(updated, io);
  } catch (transitionErr) {
    console.warn(`${logPrefix} pending_store_acceptance transition skipped:`, transitionErr.message);
  }

  if (io) {
    io.to(`user:${userId}`).emit('payment_confirmed', { orderId });
  }
  return { scheduled: false };
}

module.exports = { applyOrderCharge, finishCardPayment, referenceBelongsToOrder, STRAY_REASONS };
