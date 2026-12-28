'use strict';

/**
 * paymentController.js
 *
 * CRITICAL-3 FIX: All Payflex references removed.
 *   - initiatePayflex() method removed
 *   - No new Payflex writes
 *   - Existing payflex_order_id column and payflex_webhook_events table are
 *     left in the DB to preserve history, but no code writes to them here.
 */

const crypto            = require('crypto');
const Payment           = require('../models/Payment');
const Order             = require('../models/Order');
const paystackService   = require('../services/paystackService');
const db                = require('../config/database');
const { updateOrderStatus, emitOrderUpdate, releaseOrderRooms, notifyOrderStatusChange, notifyReturnAwaitingReview, notifyAdminNewOrderPendingAcceptance, notifyStoreNewOrder } = require('../services/orderStateMachineService');
const { splitForOrder, SplitRefusedError, CUSTOMER_REFUSAL_MESSAGE } = require('../services/storeSplitService');
const alertService                 = require('../services/alertService');
const cashOtpService               = require('../services/cashOtpService');
const { pushInBackground } = require('../services/notificationService');
const { isClosedNow, getNextOpenTime } = require('../services/operatingHoursService');
const { recordCashCommission, checkCommissionBlock } = require('../services/driverCommissionService');
const { sendPaymentAlertEmail, sendAdminAlertEmail } = require('../services/emailService');
const { UUID_RE } = require('../middleware/validation');
const {
  orderIsCardOnly, CardOnlyError, CARD_ONLY_MESSAGE, CARD_ONLY_CODE,
} = require('../services/partnerStores');

// FI-292 (founder-approved wording, 2026-12-20). The driver app shows the
// server's `error` text as is, so no driver-app update is needed. The
// wrong-code text ("That code is wrong. N tries left.") is built where used.
const DELIVERY_CODE_MESSAGES = Object.freeze({
  required:  'Enter the code the customer reads out.',
  format:    'Enter the 6-digit code the customer reads out.',
  cancelled: 'Too many wrong codes. Send the customer a new code.',
  expired:   'This code has expired. Send the customer a new code.',
  missing:   'There is no active code for this order. Send the customer a new code.',
  failed:    "Couldn't confirm the delivery. Please try again. Nothing was charged or paid out.",
});

// FI-292 decision C: both admin addresses (#132) are emailed when a code is
// cancelled after 5 wrong tries: a typo streak, or someone guessing. Only the
// order number, order ID, driver ID and payment method are sent; never the
// code or anything about the customer. Never awaited: it must not delay or
// change the driver's answer, and a failure is only logged.
function alertAdminsCodeCancelled(order) {
  try {
    sendAdminAlertEmail({
      subject: 'a delivery code was cancelled after 5 wrong tries',
      lines: [
        `Order: ${order.order_number || '(no number)'}`,
        `Order ID: ${order.id}`,
        `Driver ID: ${order.driver_id}`,
        `Payment: ${order.payment_method === 'cash' ? 'cash' : 'card'}`,
        'The driver must send the customer a new code to complete this order. Five wrong codes in a row can be a typo streak, or someone guessing. Check the order before it is completed.',
      ],
    }).catch((e) => console.error('[Payment] code-cancelled alert email failed:', e.message));
  } catch (e) {
    console.error('[Payment] code-cancelled alert email failed:', e.message);
  }
}

// FI-187 follow-up (CodeRabbit on #118): an unpaid order is cancelled after
// 30 minutes and its stock goes back. A customer still on the payment screen
// must not be able to start a new payment on it: the money would have to be
// refunded, and if Paystack's webhook were lost it would only be caught by
// the cancelled-order safety net (paymentReconciliationJob).
const CANCELLED_ORDER_MESSAGE = 'This order was cancelled. Please place a new order.';

// Coming-soon products (founder-approved payment-logic change, 2026-12-17):
// an order holding an item that is coming soon is never paid for. Every
// payment start (card, saved card, cash) answers 409 ITEM_COMING_SOON before
// Paystack is called or anything is written. See Order.comingSoonItemNames
// for why this can't happen today and is only the last line of defence.
function comingSoonBody(names) {
  const list = names.map((n) => `"${String(n).slice(0, 80)}"`).join(', ');
  return {
    error: `${list} ${names.length === 1 ? 'is' : 'are'} coming soon and can't be bought yet. Please cancel this order and order again without ${names.length === 1 ? 'it' : 'them'}.`,
    code: 'ITEM_COMING_SOON',
  };
}

// FI-312 (partner stores Stage 0 PR 4): the answer when an order holds a
// partner store's goods and cash was asked for. Shaped exactly like
// comingSoonBody above -- a 409 with `error` (which every app build already
// shows in its alert) and a machine-readable `code`. The wording is fixed in
// code and founder-approved (2026-12-27).
function cardOnlyBody() {
  return { error: CARD_ONLY_MESSAGE, code: CARD_ONLY_CODE };
}

// E2 (pre-TestFlight): the answer for an order that is already paid. A 200,
// not an error: every app build turns an error into "Payment Failed", while
// `awaitingWebhook: true` makes older builds check the order (and find it
// paid). The current app reads `alreadyPaid` and shows the paid result.
// No Paystack call is ever made for a paid order.
function alreadyPaidBody(orderId, extra = {}) {
  return { alreadyPaid: true, paid: true, awaitingWebhook: true, orderId, ...extra };
}

// E6 (pre-TestFlight): a saved-card charge Paystack didn't answer (timeout,
// network error) may still have charged the card, so its reference is kept
// for the reconciliation job and admins are told. Only the order number and
// the reference are sent. Never awaited: it must not delay or change the
// customer's answer, and a failure is only logged.
function alertUnansweredSavedCardCharge(orderNumber, reference) {
  try {
    sendPaymentAlertEmail({
      title: 'A saved-card charge got no answer from Paystack',
      orderId: orderNumber,
      amount: null,
      details: [
        `Paystack reference: ${reference}`,
        'The reference was kept. The payment check (every 5 minutes) asks Paystack about it and records or refunds it.',
      ],
    }).catch((e) => console.error('[Paystack] saved-card alert email failed:', e.message));
  } catch (e) {
    console.error('[Paystack] saved-card alert email failed:', e.message);
  }
}

// Partner stores Stage 0 PR 7 -- one answer for a refused split, shared by
// both card paths.
//
// A refusal means NO money moved: the split could not be formed safely, so
// nothing was sent to Paystack at all. The customer is told in plain words,
// and the founder is alerted at once with the refusal code -- because until
// it is fixed, that order cannot be paid by anyone.
//
// The alert body carries the order number and the code only. No name, no
// address, no bank details: the refusal detail is logged server-side, not
// emailed.
async function refusedSplitResponse(res, err, order) {
  console.error(
    `[Split] Partner-store charge refused for order ${order && order.id}: ${err.code}`
    + (err.detail ? ` (${err.detail})` : ''),
  );
  // Same link shape orderController already uses for store_location_missing:
  // the real admin panel in production, no link anywhere else. No new env var.
  const adminLink = process.env.NODE_ENV === 'production' && order && order.id
    ? `https://api.flashdelivery.co.za/admin-panel/resources/orders/records/${order.id}/show`
    : null;
  try {
    await alertService.raise({
      event: 'split_refused',
      title: 'A partner-store payment was refused before anything was charged',
      lines: [
        `Order: ${(order && order.order_number) || (order && order.id) || 'unknown'}`,
        `Reason: ${err.code}`,
        'Nothing was charged. The customer cannot pay this order until this is fixed.',
      ],
      link: adminLink,
    });
  } catch (alertErr) {
    console.error('[Split] refusal alert failed:', alertErr.message);
  }
  return res.status(409).json({
    error: CUSTOMER_REFUSAL_MESSAGE,
    code: 'PAYMENT_UNAVAILABLE',
  });
}

class PaymentController {
  static async initializePayment(req, res) {
    const { orderId } = req.body;
    if (!orderId) {
      return res.status(400).json({ error: 'orderId is required' });
    }
    // E7: the card is saved only if the customer ticked "Save this card for
    // next time" (a real boolean true; anything else means no).
    const saveCard = req.body.saveCard === true;
    try {
      // Checked before Paystack is called. An order cancelled in the moment
      // between this check and initializePayment's locked write can still
      // get a reference, and a payment on it is then caught by the safety
      // net and refunded (paymentReconciliationJob.reconcileCancelledOrderPayments).
      const current = await db.query(
        'SELECT status, payment_status FROM orders WHERE id = $1 AND user_id = $2',
        [orderId, req.userId],
      );
      const row = current.rows[0];
      if (row && row.status === 'cancelled') {
        return res.status(409).json({ error: CANCELLED_ORDER_MESSAGE, code: 'ORDER_CANCELLED' });
      }
      if (row && row.payment_status === 'paid') {
        return res.json(alreadyPaidBody(orderId));
      }
      if (row) {
        const comingSoon = await Order.comingSoonItemNames(orderId, req.userId);
        if (comingSoon.length) return res.status(409).json(comingSoonBody(comingSoon));
      }
      const result = await paystackService.initializePayment(orderId, req.userId, { saveCard });
      res.json(result);
    } catch (err) {
      // Partner stores Stage 0 PR 7: no safe split, so no charge. The
      // reference initializePayment committed has already been reverted by
      // its own cleanup, so the customer can retry once it is fixed.
      if (err instanceof SplitRefusedError) {
        return refusedSplitResponse(res, err, { id: orderId });
      }
      // Paid in the moment after the check above: initializePayment refuses
      // under its row lock (only after confirming the order is this user's).
      if (err.message === 'Order already paid') {
        return res.json(alreadyPaidBody(orderId));
      }
      console.error('[Paystack] Initialize error:', err.message);
      res.status(500).json({ error: 'Failed to initialize payment' });
    }
  }

  static async verifyPayment(req, res) {
    const { reference } = req.params;
    const io = req.app.get('io');
    try {
      const result = await paystackService.verifyPayment(reference, io, req.userId);
      res.json(result);
    } catch (err) {
      console.error('[Paystack] Verify error:', err.message);
      res.status(500).json({ error: 'Failed to verify payment' });
    }
  }

  static async cashOnDelivery(req, res) {
    const { orderId } = req.body;
    const io = req.app.get('io');

    if (!orderId) {
      return res.status(400).json({ error: 'orderId is required' });
    }

    // CRITICAL FIX: this used to run as three-to-four independently
    // committed DB round trips (Payment.cashOnDelivery's own transaction,
    // then a separate updateOrderStatus('paid') transaction, then a third
    // updateOrderStatus('scheduled_for_morning' | 'waiting_for_driver')
    // transaction). A failure partway through — confirmed live under load
    // testing, where DB pool exhaustion threw mid-sequence — left orders
    // permanently stuck in 'paid' with cash_to_collect set: no driver could
    // ever see or accept them, and no cron/recovery job revisits an order
    // stuck at 'paid'. Wrapping the whole sequence in one transaction means
    // any failure rolls everything back to 'payment_pending' instead, which
    // the existing paymentReconciliationJob (every 5 min) and the customer's
    // own retry can both still act on.
    const client = await db.connect();
    let result;
    let finalOrder;
    let scheduled = false;
    let openAt = null;

    try {
      await client.query('BEGIN');

      // Coming-soon items: before anything about the order changes.
      const comingSoon = await Order.comingSoonItemNames(orderId, req.userId, client);
      if (comingSoon.length) {
        await client.query('ROLLBACK');
        return res.status(409).json(comingSoonBody(comingSoon));
      }

      // FI-312, partner stores Stage 0 PR 4: a partner store's goods are
      // card-only. Checked here, before anything about the order changes, in
      // the same place and the same way as the coming-soon check above, and
      // scoped to this customer's own order. models/Payment.js carries the
      // second, independent guard; see services/partnerStores.js.
      const { cardOnly } = await orderIsCardOnly(orderId, client, { userId: req.userId });
      if (cardOnly) {
        await client.query('ROLLBACK');
        return res.status(409).json(cardOnlyBody());
      }

      result = await Payment.cashOnDelivery(orderId, req.userId, io, client);

      await updateOrderStatus(orderId, 'paid', {
        actorId:       req.userId,
        actorRole:     'user',
        externalClient: client,
      });

      if (isClosedNow()) {
        scheduled = true;
        openAt = getNextOpenTime();
        await client.query(
          `UPDATE orders SET scheduled_for = $1, updated_at = NOW() WHERE id = $2`,
          [openAt, orderId],
        );
        finalOrder = await updateOrderStatus(orderId, 'scheduled_for_morning', {
          actorId:       req.userId,
          actorRole:     'user',
          externalClient: client,
        });
      } else {
        // No longer transitions straight to waiting_for_driver / notifies
        // drivers below -- a paid order now waits for a real store
        // accept/reject (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §0) before
        // driver matching begins. That handoff now lives in
        // orderStateMachineService.markReadyForPickup(), triggered by the
        // store's own "Mark Ready for Pickup" admin action.
        finalOrder = await updateOrderStatus(orderId, 'pending_store_acceptance', {
          actorId:       req.userId,
          actorRole:     'user',
          externalClient: client,
        });
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      // The model's own card-only guard (models/Payment.js). Unreachable while
      // the check above runs first, so it is never the customer's normal path
      // -- but if it ever does fire it must answer the same 409 and the same
      // message, not a bare 500 saying nothing. The store id is logged, never
      // a name, address or bank detail.
      if (err instanceof CardOnlyError) {
        console.warn(`[Payment] cash refused: store ${err.storeId || 'unknown'} is card-only`);
        return res.status(409).json(cardOnlyBody());
      }
      console.error('[Payment] cashOnDelivery error:', err.message);
      return res.status(500).json({ error: 'Failed to set cash delivery' });
    } finally {
      client.release();
    }

    // Side effects only fire after the transaction above has actually
    // committed — same convention updateOrderStatus itself uses for its own
    // externalClient callers (see orderController.cancelOrder).
    emitOrderUpdate(io, orderId, finalOrder.user_id, finalOrder.status);
    await notifyOrderStatusChange(finalOrder, finalOrder.status);

    if (scheduled) {
      if (io) {
        io.to(`user:${req.userId}`).emit('order_scheduled', {
          orderId,
          openAt: openAt.toISOString(),
          message: `Flash opens at 07:00. Your order will be assigned to a driver then.`,
        });
      }
      return res.json({ ...result, scheduled: true, openAt });
    }

    // §2.12 audit — same reasoning as the card webhook/reconciliation call
    // sites for this exact transition: a new order reaching
    // pending_store_acceptance previously had zero admin-facing signal.
    // Only reached here when !scheduled (finalOrder.status is genuinely
    // 'pending_store_acceptance', not 'scheduled_for_morning').
    notifyAdminNewOrderPendingAcceptance(finalOrder, io);

    // FI-313: this call site passes externalClient, so updateOrderStatus's own
    // post-COMMIT hook deliberately does not fire here -- side effects are the
    // caller's responsibility once its transaction has committed (the
    // convention stated above). Same reason the admin alert sits on this line.
    // Not awaited, for the same reason as the hook in updateOrderStatus: the
    // customer's response must not wait on an email provider. It already
    // swallows its own errors; the .catch is a second net.
    notifyStoreNewOrder(finalOrder).catch((err) => {
      console.warn('[Payment] Store new-order notification rejected:', err.message);
    });

    return res.json(result);
  }

  static async getPaymentStatus(req, res) {
    const { orderId } = req.params;
    try {
      const status = await Order.getPaymentStatus(orderId, req.userId);
      if (!status) {
        return res.status(404).json({ error: 'Order not found' });
      }
      res.json(status);
    } catch (err) {
      console.error('[Payment] getPaymentStatus error:', err.message);
      res.status(500).json({ error: 'Failed to fetch payment status' });
    }
  }

  static async getSavedCards(req, res) {
    try {
      const cards = await Payment.getSavedCards(req.userId);
      res.json({ cards });
    } catch (err) {
      console.error('[Payment] getSavedCards error:', err.message);
      res.status(500).json({ error: 'Failed to fetch cards' });
    }
  }

  static async removeCard(req, res) {
    const { cardId } = req.params;
    try {
      await Payment.removeCard(cardId, req.userId);
      res.json({ success: true });
    } catch (err) {
      console.error('[Payment] removeCard error:', err.message);
      res.status(500).json({ error: 'Failed to remove card' });
    }
  }

  static async setDefaultCard(req, res) {
    const { cardId } = req.params;
    try {
      await Payment.setDefaultCard(cardId, req.userId);
      res.json({ success: true });
    } catch (err) {
      console.error('[Payment] setDefaultCard error:', err.message);
      res.status(500).json({ error: 'Failed to set default card' });
    }
  }

  static async chargeSavedCard(req, res) {
    const { orderId, cardId } = req.body;
    let reference;

    if (!orderId || !cardId) {
      return res.status(400).json({ error: 'orderId and cardId are required' });
    }

    try {
      const card = await Payment.getSavedCardById(cardId, req.userId);
      if (!card) {
        return res.status(404).json({ error: 'Saved card not found' });
      }
      const userResult = await db.query('SELECT email FROM users WHERE id=$1', [req.userId]);
      const email      = userResult.rows[0]?.email;

      const client = await db.connect();
      let order;
      let split = null;
      try {
        await client.query('BEGIN');

        const lockedResult = await client.query(
          `SELECT id, order_number, total, subtotal, delivery_fee, premium_discount_applied,
                  store_id, status, payment_status, paystack_reference, user_id
           FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [orderId, req.userId],
        );

        if (!lockedResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Order not found' });
        }

        order = lockedResult.rows[0];

        // FI-187 follow-up: under the row lock, so a cancel can't slip in.
        if (order.status === 'cancelled') {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: CANCELLED_ORDER_MESSAGE, code: 'ORDER_CANCELLED' });
        }

        // E2: already paid. Same answer as initializePayment; Paystack is
        // never called.
        if (order.payment_status === 'paid') {
          await client.query('ROLLBACK');
          return res.json(alreadyPaidBody(orderId, { success: true }));
        }

        if (order.payment_status === 'pending' && order.paystack_reference) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error:           'Payment already pending confirmation',
            awaitingWebhook: true,
            reference:       order.paystack_reference,
          });
        }

        // Coming-soon items: under the order lock, before any reference is
        // written or Paystack is called.
        const comingSoon = await Order.comingSoonItemNames(orderId, req.userId, client);
        if (comingSoon.length) {
          await client.query('ROLLBACK');
          return res.status(409).json(comingSoonBody(comingSoon));
        }

        // Partner stores Stage 0 PR 7 -- the split, computed under the SAME
        // row lock that reserves the reference, so the amounts it is derived
        // from cannot change underneath it. A refusal rolls the whole thing
        // back: no reference, no pending state, nothing sent to Paystack.
        //
        // Recomputed on every attempt, never carried with the saved card: a
        // charge_authorization WITHOUT these fields comes back with
        // fees_split null and Flash keeping the store's share (measured
        // against the real test API, 2026-12-27).
        split = await splitForOrder(client, order);

        reference = `flash_sc_${orderId}_${crypto.randomBytes(8).toString('hex')}`;
        await client.query(
          `UPDATE orders
           SET paystack_reference = $1, payment_status = 'pending', updated_at = NOW()
           WHERE id = $2`,
          [reference, orderId],
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        if (err instanceof SplitRefusedError) {
          // Released by `finally` below and NOWHERE else. Releasing here as
          // well (found in the founder's review of PR 7, 2026-12-28) made pg
          // throw "Release called on client which has already been released"
          // out of `finally`, which replaced this return: the customer got a
          // 500 from the outer catch instead of the 409 and the plain-words
          // message, and the 409 then tried to send after the headers.
          return await refusedSplitResponse(res, err, order);
        }
        throw err;
      } finally {
        client.release();
      }

      const amountInCents = Math.round(parseFloat(order.total) * 100);

      let paystackRes;
      try {
        paystackRes = await paystackService.chargeAuthorization(
          card.authorization_code,
          email,
          amountInCents,
          { orderId, userId: req.userId, cardId: card.id, source: 'saved_card' },
          reference,
          split ? split.params : null,
        );
      } catch (chargeErr) {
        // E6: no answer from Paystack (timeout, network, unreadable reply).
        // The card may have been charged, so the reference and 'pending'
        // stay for reconcilePendingPayments, which asks Paystack and records
        // a success (or the 30-minute check cancels on a definite failure).
        // The app gets the same "pending" answer as below and keeps checking.
        console.error('[Paystack] Saved card charge got no answer; reference kept for the payment check:', chargeErr.message);
        alertUnansweredSavedCardCharge(order.order_number, reference);
        return res.status(202).json({
          success:         false,
          status:          'pending',
          message:         'Payment pending',
          reference,
          awaitingWebhook: true,
        });
      }

      // A definite refusal from Paystack (no charge was created): the
      // reference is cleared so the customer can try again.
      if (!paystackRes?.status) {
        await db.query(
          `UPDATE orders
           SET payment_status = 'pending', paystack_reference = NULL, updated_at = NOW()
           WHERE id = $1`,
          [orderId],
        );
        return res.status(400).json({ error: paystackRes?.message || 'Card charge failed' });
      }

      // CodeRabbit on #120: Paystack answered and the transaction itself
      // failed (e.g. the card was declined). That reference can never
      // succeed, so the order is marked payment_status 'failed', exactly as
      // the charge.failed webhook does (reference kept, only while it is
      // still this attempt's, never over 'paid'). Then:
      //  - this request gets 400 with Paystack's reason, and anyone already
      //    waiting on confirmation (an app that got the pending 409) sees
      //    'failed' instead of "Still confirming" with Pay disabled;
      //  - a retry is allowed (both endpoints only block on 'pending');
      //  - the 30-minute check gets Paystack's definite "failed" for this
      //    reference, as after the webhook.
      if (paystackRes.data?.status === 'failed') {
        await db.query(
          `UPDATE orders
           SET payment_status = 'failed', updated_at = NOW()
           WHERE id = $1 AND paystack_reference = $2 AND payment_status <> 'paid'`,
          [orderId, reference],
        );
        return res.status(400).json({ error: paystackRes.data?.gateway_response || 'Card charge failed' });
      }

      if (paystackRes.data?.status !== 'success') {
        return res.status(202).json({
          success:         false,
          status:          paystackRes.data?.status || 'pending',
          message:         paystackRes.data?.gateway_response || 'Payment pending',
          reference,
          awaitingWebhook: true,
        });
      }

      res.status(202).json({
        success:         true,
        orderId,
        reference,
        message:         'Charge accepted. Awaiting webhook confirmation.',
        awaitingWebhook: true,
      });
    } catch (err) {
      console.error('[Paystack] Saved card charge error:', err.message);
      if (reference) {
        await db.query(
          `UPDATE orders
           SET payment_status = 'pending', paystack_reference = NULL, updated_at = NOW()
           WHERE id = $1 AND paystack_reference = $2`,
          [orderId, reference],
        ).catch((e) => console.error('[Paystack] Cleanup revert failed:', e.message));
      }
      res.status(500).json({ error: 'Failed to charge saved card' });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // confirmCashReceived
  //
  // PACKAGE PROTECTION FIX: this is now the shared delivery-confirmation
  // endpoint for BOTH cash and card orders, not cash-only. Previously, a
  // card order had no equivalent to this OTP gate at all — a driver could
  // call the generic PUT /orders/:id/status with status:'completed' directly
  // once 'delivered', with zero customer confirmation, and their payout
  // released immediately. Cash keeps its existing behavior (mark paid,
  // record the R20 commission) inside the same transaction that marks the
  // order paid + completed; card orders are already paid, so this only
  // verifies the OTP and completes the order — updateOrderStatus's existing
  // 'completed' branch already releases the full payout for non-cash orders.
  //
  // FI-292 / FI-294 (founder-approved 2026-12-20): ONE transaction, in this
  // order, so nothing is half done:
  //   1. lock the order; it must be this driver's (403), in the right payment
  //      state (409) and marked delivered (409). Until all of that passes the
  //      code is not even looked at: a stranger can't use it up or lock it,
  //      and confirming too early doesn't burn it.
  //   2. check the code under the same lock (cashOtpService.
  //      checkOtpInTransaction). A wrong code is COMMITTED as one wrong try;
  //      the 5th wrong try cancels the code and emails the admins.
  //   3. right code: the cash steps (paid + commission) AND the completion
  //      (updateOrderStatus with externalClient: the card payout release and
  //      the store commission) commit together. If anything fails, everything
  //      rolls back, the same code still works, and nothing was paid twice.
  //      Before, the code and the cash steps committed first and the
  //      completion ran after: if it failed, a cash order was left paid but
  //      never completed, with no way for the driver to retry.
  //   4. socket and push side effects only after COMMIT (what
  //      updateOrderStatus itself does when it owns the transaction).
  // A repeat call by the same driver on an order that is already completed
  // (e.g. the first answer was lost on a bad connection) answers success
  // and moves nothing.
  // ─────────────────────────────────────────────────────────────────────────
  static async confirmCashReceived(req, res) {
    const { orderId } = req.body;
    const otp = typeof req.body.otp === 'string' || typeof req.body.otp === 'number'
      ? String(req.body.otp).trim()
      : '';
    const io = req.app.get('io');

    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    if (!UUID_RE.test(String(orderId))) return res.status(400).json({ error: 'Invalid orderId' });
    if (!otp)     return res.status(400).json({ error: DELIVERY_CODE_MESSAGES.required });
    // A code that can't be right isn't counted as a wrong try (a typo of the
    // wrong length shouldn't cost one of the five).
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: DELIVERY_CODE_MESSAGES.format, code: 'DELIVERY_CODE_FORMAT' });
    }

    const client = await db.connect();
    let committed = false;
    try {
      await client.query('BEGIN');

      const result = await client.query(
        `SELECT id, order_number, driver_id, user_id, payment_method, payment_status, status
         FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );

      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Order not found' });
      }

      const order = result.rows[0];
      const isCash = order.payment_method === 'cash';

      if (String(order.driver_id) !== String(req.userId)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Not your order' });
      }
      if (order.status === 'completed') {
        await client.query('ROLLBACK');
        return res.json({
          success: true, payment_status: order.payment_status, status: 'completed', already_completed: true,
        });
      }
      if (isCash && order.payment_status !== 'pending_cash') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Order is not awaiting cash confirmation' });
      }
      if (!isCash && order.payment_status !== 'paid') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Order is not in a confirmable paid state' });
      }
      if (order.status !== 'delivered') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Delivery can only be confirmed after the order is marked delivered' });
      }

      const check = await cashOtpService.checkOtpInTransaction(client, orderId, otp);
      if (check.status === 'wrong') {
        // Persist the wrong try (FI-292); nothing else changed.
        await client.query('COMMIT');
        if (check.cancelled) {
          alertAdminsCodeCancelled(order);
          return res.status(400).json({ error: DELIVERY_CODE_MESSAGES.cancelled, code: 'DELIVERY_CODE_CANCELLED' });
        }
        const n = check.triesLeft;
        return res.status(400).json({
          error: `That code is wrong. ${n} ${n === 1 ? 'try' : 'tries'} left.`,
          code: 'DELIVERY_CODE_WRONG',
          triesLeft: n,
        });
      }
      if (check.status !== 'valid') {
        await client.query('ROLLBACK');
        return check.status === 'expired'
          ? res.status(400).json({ error: DELIVERY_CODE_MESSAGES.expired, code: 'DELIVERY_CODE_EXPIRED' })
          : res.status(400).json({ error: DELIVERY_CODE_MESSAGES.missing, code: 'DELIVERY_CODE_MISSING' });
      }

      let commissionAmount;
      if (isCash) {
        await client.query(
          `UPDATE orders
           SET payment_status = 'paid', cash_received_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [orderId],
        );
        commissionAmount = await recordCashCommission(client, order.driver_id, orderId);
      }

      const completedOrder = await updateOrderStatus(orderId, 'completed', {
        actorId:   req.userId,
        actorRole: 'driver',
        io,
        externalClient: client,
      });

      await client.query('COMMIT');
      committed = true;

      // Joined the transaction, so these are ours to fire, after COMMIT only
      // (updateOrderStatus does exactly this when it owns the transaction).
      // From here on the order IS completed: a failure below is logged and
      // never turns into an error answer.
      try {
        emitOrderUpdate(io, orderId, completedOrder.user_id, completedOrder.status);
        // FI-329 (founder review of #169) — same reason as the emit above:
        // this joined the transaction, so updateOrderStatus's own
        // terminal-state release was skipped and this is ours. The order is
        // completed, so the driver has no further business in its rooms.
        releaseOrderRooms(io, orderId, completedOrder.driver_id);
        await notifyOrderStatusChange(completedOrder, 'completed');
        await notifyReturnAwaitingReview(completedOrder);
      } catch (sideErr) {
        console.warn('[Payment] confirmCashReceived: completed, but a notification failed:', sideErr.message);
      }

      if (!isCash) {
        return res.json({ success: true, payment_status: 'paid', status: 'completed' });
      }

      let commissionStatus = { blocked: false };
      try {
        commissionStatus = await checkCommissionBlock(order.driver_id);
        if (commissionStatus.blocked && io) {
          io.to(`driver:${order.driver_id}`).emit('commission_blocked', {
            message:           `You have been blocked due to R${commissionStatus.debtAmount.toFixed(2)} outstanding commission debt. Pay to go back online.`,
            debtAmount:        commissionStatus.debtAmount,
            unpaidDeliveries:  commissionStatus.unpaidDeliveries,
          });
        }
      } catch (blockErr) {
        console.warn('[Payment] confirmCashReceived: completed, but the commission-block check failed:', blockErr.message);
      }

      return res.json({
        success:        true,
        payment_status: 'paid',
        status:         'completed',
        commission: {
          recorded: true,
          amount:   commissionAmount,
          blocked:  commissionStatus.blocked,
        },
      });
    } catch (err) {
      if (committed) {
        // Can't happen with the guards above; never report a completed
        // order as failed.
        console.error('[Payment] confirmCashReceived: error after COMMIT:', err.message);
        return res.json({ success: true, status: 'completed' });
      }
      // Every expected refusal returned above; this is a real failure. The
      // whole confirmation rolled back, so the same code works on a retry.
      await client.query('ROLLBACK').catch(() => {});
      console.error('[Payment] confirmCashReceived error:', err.message);
      return res.status(500).json({ error: DELIVERY_CODE_MESSAGES.failed });
    } finally {
      client.release();
    }
  }

  static async sendCashOtp(req, res) {
    const { orderId } = req.body;
    const io          = req.app.get('io');

    if (!orderId) return res.status(400).json({ error: 'orderId is required' });

    try {
      const orderResult = await db.query(
        `SELECT id, user_id, driver_id, payment_method, payment_status, status
         FROM orders WHERE id = $1`,
        [orderId],
      );

      if (!orderResult.rows.length) return res.status(404).json({ error: 'Order not found' });

      const order = orderResult.rows[0];
      const isCash = order.payment_method === 'cash';
      if (String(order.driver_id) !== String(req.userId)) {
        return res.status(403).json({ error: 'Not your order' });
      }
      // PACKAGE PROTECTION FIX: this OTP is now the shared delivery-
      // confirmation gate for cash AND card orders (see confirmCashReceived).
      // Cash orders are awaiting collection (pending_cash); card orders are
      // already paid and just need a real customer confirmation of receipt.
      if (isCash && order.payment_status !== 'pending_cash') {
        return res.status(409).json({ error: 'Order is not awaiting cash payment' });
      }
      if (!isCash && order.payment_status !== 'paid') {
        return res.status(409).json({ error: 'Order is not in a confirmable paid state' });
      }
      if (!['in_transit', 'delivered'].includes(order.status)) {
        return res.status(409).json({ error: 'Delivery confirmation OTP can only be sent once the order is in transit or delivered' });
      }

      const otpResult = await cashOtpService.generateOtp(orderId);

      if (io) {
        io.to(`user:${order.user_id}`).emit('cash_otp_requested', {
          orderId,
          expiresAt: otpResult.order.cash_otp_expires_at,
          message:   isCash
            ? 'Your Flash driver requested a cash confirmation OTP.'
            : 'Your Flash driver asked for your delivery code.',
        });
      }

      // Push fallback for a backgrounded customer app — deliberately does not
      // include the code itself (lock-screen notifications aren't private),
      // consistent with this code never appearing in a response body or log
      // anywhere else. The customer opens the app and fetches it via
      // getCashOtp below, same ownership check as every other cash endpoint.
      try {
        const userResult = await db.query('SELECT push_token FROM users WHERE id=$1', [order.user_id]);
        const pushToken = userResult.rows[0]?.push_token;
        if (pushToken) {
          // G-C: sent in the background, never holds up the response.
          pushInBackground({
            tokens: pushToken,
            // FI-291: card orders use the same code to confirm delivery;
            // "cash" there would confuse a customer who paid by card.
            title:  isCash ? 'Cash Confirmation Code' : 'Your Delivery Code',
            body:   isCash
              ? 'Open Flash to view your code and give it to your driver.'
              : 'Open your order in Flash, tap View Delivery Code and read it to your driver.',
            data:   { type: 'cash_otp_requested', orderId },
          }, { orderId, userId: order.user_id, notificationType: 'cash_otp_requested' });
        }
      } catch (pushErr) {
        console.warn('[Payment] Cash OTP push notification failed:', pushErr.message);
      }

      const response = {
        success:   true,
        orderId,
        expiresAt: otpResult.order.cash_otp_expires_at,
      };

      if (process.env.NODE_ENV !== 'production') {
        response.devOtp = otpResult.otp;
      }

      return res.json(response);
    } catch (err) {
      console.error('[Payment] sendCashOtp error:', err.message);
      return res.status(400).json({ error: err.message || 'Failed to send cash OTP' });
    }
  }

  // Customer-facing fetch-on-demand for the code sendCashOtp generated —
  // the code never appears in that endpoint's response or in the socket/push
  // events in production, so this is the only place a customer can see it.
  static async getCashOtp(req, res) {
    const { orderId } = req.params;
    try {
      const orderResult = await db.query('SELECT user_id FROM orders WHERE id = $1', [orderId]);
      if (!orderResult.rows.length) return res.status(404).json({ error: 'Order not found' });
      if (String(orderResult.rows[0].user_id) !== String(req.userId)) {
        return res.status(403).json({ error: 'Not your order' });
      }

      const { otp, expiresAt } = await cashOtpService.getPlainOtp(orderId);
      return res.json({ otp, expiresAt });
    } catch (err) {
      console.error('[Payment] getCashOtp error:', err.message);
      return res.status(400).json({ error: err.message || 'Could not retrieve cash OTP' });
    }
  }

  static async markCashFailed(req, res) {
    const { orderId, reason } = req.body;

    if (!orderId) return res.status(400).json({ error: 'orderId is required' });

    try {
      const result = await db.query(
        `SELECT id, driver_id, user_id, payment_method, payment_status, status
         FROM orders WHERE id = $1`,
        [orderId],
      );

      if (!result.rows.length) return res.status(404).json({ error: 'Order not found' });

      const order = result.rows[0];
      if (order.driver_id !== req.userId) {
        return res.status(403).json({ error: 'Not your order' });
      }
      if (order.payment_method !== 'cash') {
        return res.status(409).json({ error: 'Not a cash order' });
      }
      // H-6 FIX: mirrors confirmCashReceived's precondition. Without this,
      // a driver who actually collected cash could call this instead of
      // the real OTP-gated confirmation flow, keep the money, skip the R20
      // commission entirely, and after 2 occurrences get the innocent
      // *customer* auto-flagged for cash abuse.
      if (order.status !== 'delivered') {
        return res.status(409).json({ error: 'Cash failure can only be reported after delivery' });
      }

      await db.query(
        `UPDATE orders SET payment_status = 'failed', updated_at = NOW() WHERE id = $1`,
        [orderId],
      );

      await db.query(
        `UPDATE users
         SET cash_refusal_count = COALESCE(cash_refusal_count, 0) + 1,
             flagged_for_cash_abuse = CASE
               WHEN COALESCE(cash_refusal_count, 0) + 1 >= 2 THEN true
               ELSE flagged_for_cash_abuse
             END,
             updated_at = NOW()
         WHERE id = $1`,
        [order.user_id],
      );

      await db.query(
        `INSERT INTO payments (order_id, user_id, amount, method, provider, status, type, metadata)
         VALUES ($1, $2, 0, 'cash', 'cash_on_delivery', 'failed', 'delivery', $3::jsonb)`,
        [orderId, order.user_id, JSON.stringify({ reason: reason || 'customer_refused_cash' })],
      );

      return res.json({ success: true, payment_status: 'failed' });
    } catch (err) {
      console.error('[Payment] markCashFailed error:', err.message);
      return res.status(400).json({ error: err.message || 'Failed to mark cash failure' });
    }
  }
}

module.exports = PaymentController;
