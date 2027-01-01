const db = require("../config/database");
const paystackService = require("./paystackService");
const StoreRefundRecovery = require("./storeRefundRecovery");
// FI-412: what a part refund was for, and how that is saved on the refund.
const refundParts = require("./refundParts");
const { sendPaymentAlertEmail } = require("./emailService");
// FI-382: Paystack's refund payloads carry the customer's name, email and
// phone. Only a whitelist of them is ever stored.
const { safeRefundResponse } = require("../utils/providerResponse");

// Step 1 (#102), founder rule: a refund is tried automatically at most this
// many times. After the last failure an admin is alerted, and only a manual
// retry (admin panel) tries again.
const MAX_AUTOMATIC_REFUND_ATTEMPTS = 3;

// payments.status for a charge that must go back to the customer (Step 1,
// #102): a late payment on a cancelled order, a second payment for an order
// that was already paid, or a payment whose amount didn't match. Such a row
// is never 'paid', so refundOrderPayment and every total ignore it.
const STRAY = "stray";
const STRAY_REFUNDED = "stray_refunded";

// Reasons that only the server writes, and that change how a refund is
// finalized. Free text from a customer or a store can never start with one
// (found in review of #107: a customer could type "admin_partial:" as their
// cancellation reason and stop the order's refund status from updating).
const SERVER_REASON_PREFIX = /^\s*(admin_|stray_charge:)/i;
function userReason(reason) {
  const text = String(reason ?? "");
  return SERVER_REASON_PREFIX.test(text) ? `note:${text}` : text;
}

function capError() {
  const err = new Error(
    `Refund not retried automatically: it already failed ${MAX_AUTOMATIC_REFUND_ATTEMPTS} times. Use a manual retry.`,
  );
  err.code = "REFUND_RETRY_CAP_REACHED";
  return err;
}

class RefundService {
  // Failed refund attempts for an order's own payment (stray charges are
  // counted separately, per payment).
  static async countFailedOrderRefunds(client, orderId) {
    const r = await client.query(
      `SELECT COUNT(*)::int AS n
       FROM payment_refunds pr
       LEFT JOIN payments p ON p.id = pr.payment_id
       WHERE pr.order_id = $1 AND pr.status = 'failed'
         AND COALESCE(p.status, '') NOT IN ('${STRAY}', '${STRAY_REFUNDED}')`,
      [orderId],
    );
    return r.rows[0]?.n || 0;
  }

  static async countFailedStrayRefunds(client, paymentId) {
    const r = await client.query(
      `SELECT COUNT(*)::int AS n FROM payment_refunds WHERE payment_id = $1 AND status = 'failed'`,
      [paymentId],
    );
    return r.rows[0]?.n || 0;
  }

  // Called after every recorded refund failure. Alerts admins once the
  // automatic attempts are used up (the 3rd automatic failure, and any
  // failed manual retry after that). Never throws: an alert problem must not
  // hide the refund failure itself.
  static async alertIfRefundRetriesExhausted({ orderId, paymentId = null, amount = null, stray = false }) {
    try {
      const failures = stray
        ? await RefundService.countFailedStrayRefunds(db, paymentId)
        : await RefundService.countFailedOrderRefunds(db, orderId);
      if (failures < MAX_AUTOMATIC_REFUND_ATTEMPTS) return false;
      console.error(
        `[Refund] CRITICAL: refund for order ${orderId}${stray ? ` (stray payment ${paymentId})` : ""} has failed `
        + `${failures} times. Automatic retries have stopped; it needs a manual retry in the admin panel.`,
      );
      await sendPaymentAlertEmail({
        title: "A refund keeps failing",
        orderId,
        amount,
        details: [
          `Failed attempts: ${failures}`,
          stray ? `This is a refund of an extra payment (payment ${paymentId}).` : "This is the order's refund.",
          "Automatic retries have stopped. Use Retry refund in the admin panel once the cause is fixed.",
        ],
      });
      return true;
    } catch (err) {
      console.error("[Refund] Could not send the refund alert:", err.message);
      return false;
    }
  }


  // FI-029 (#58): Paystack reported a refund as failed (the refund.failed
  // webhook, or the reconciliation job's poll when that webhook was missed).
  // The admin socket room has no listener, so email is the alert channel.
  //   - It describes the exact attempt that failed (refundId from
  //     finalizeRefund), never "the latest failed row" (review of #110).
  //   - The 3rd failure (per order, or per extra payment for a stray charge)
  //     is already emailed by alertIfRefundRetriesExhausted, so it isn't sent
  //     twice.
  //   - It says whether the refund is retried automatically, by asking the
  //     retry jobs' own conditions (paymentReconciliationJob.
  //     willRetryRefundAutomatically), so it never promises a retry they
  //     won't make. If that check fails, it says to check by hand.
  // Alert only; never moves money; never throws.
  static async alertRefundFailed({ orderId, refundId = null, paymentId = null, stray = false }) {
    try {
      if (!orderId) return false;
      const failures = stray
        ? (paymentId ? await RefundService.countFailedStrayRefunds(db, paymentId) : 0)
        : await RefundService.countFailedOrderRefunds(db, orderId);
      if (failures >= MAX_AUTOMATIC_REFUND_ATTEMPTS) return false;

      const found = await db.query(
        refundId
          ? `SELECT pr.amount, pr.refund_reference, pr.reason
             FROM payment_refunds pr
             WHERE pr.id = $1`
          : `SELECT pr.amount, pr.refund_reference, pr.reason
             FROM payment_refunds pr
             WHERE pr.order_id = $1 AND pr.status = 'failed'
             ORDER BY pr.updated_at DESC NULLS LAST LIMIT 1`,
        [refundId || orderId],
      );
      const row = found.rows[0] || {};
      const adminRefund = String(row.reason || "").startsWith("admin_");
      let retried = null; // null: unknown
      try {
        // Required here, not at the top: paymentReconciliationJob requires
        // this module.
        const { willRetryRefundAutomatically } = require("./paymentReconciliationJob");
        retried = await willRetryRefundAutomatically({ orderId, paymentId, stray });
      } catch (checkErr) {
        console.error("[Refund] Could not check whether the refund will be retried:", checkErr.message);
      }
      // Review of #110: another attempt already processing or completed for
      // the same order (or extra payment) is not "needs a manual refund";
      // say so first, and keep every instruction advisory (this is a
      // point-in-time reading, not a schedule).
      let otherAttempt = null;
      try {
        const other = await db.query(
          `SELECT status FROM payment_refunds
           WHERE ${stray ? "payment_id = $1" : "order_id = $1"}
             AND status IN ('processing', 'completed')
             AND ($2::uuid IS NULL OR id <> $2::uuid)
           ORDER BY (status = 'completed') DESC
           LIMIT 1`,
          [stray ? paymentId : orderId, refundId],
        );
        otherAttempt = other.rows[0]?.status || null;
      } catch (otherErr) {
        console.error("[Refund] Could not check for another refund attempt:", otherErr.message);
      }
      let retryLine = "As of now it is unclear whether the automatic retry job will pick this up. Check the order's refunds in the admin panel before refunding again.";
      if (otherAttempt === "completed") {
        retryLine = "Another refund for this has already completed, so the customer may already be paid back. Check the admin panel before doing anything; do not refund again without checking.";
      } else if (otherAttempt === "processing") {
        retryLine = "Another refund for this is already being processed by Paystack. Wait for its result in the admin panel; do not refund again yet.";
      } else if (retried === true) {
        retryLine = `As of now the automatic retry job should pick this up (attempt ${failures} of ${MAX_AUTOMATIC_REFUND_ATTEMPTS} so far). Check the admin panel to confirm it went through.`;
      } else if (retried === false) {
        retryLine = "As of now the automatic retry job will not pick this up. Review it in the admin panel and refund again from there if the customer is still owed money.";
      }
      let kind = "This was the order's refund.";
      if (stray) kind = "This was a refund of an extra payment.";
      else if (adminRefund) kind = "This was a refund an admin made.";
      await sendPaymentAlertEmail({
        title: "A refund failed on Paystack",
        orderId,
        amount: row.amount ?? null,
        details: [
          `Paystack refund id: ${row.refund_reference || "unknown"}`,
          kind,
          retryLine,
        ],
      });
      return true;
    } catch (err) {
      console.error("[Refund] Could not send the refund-failed alert:", err.message);
      return false;
    }
  }

  // PR G1 (#106), found in review: sends a recorded refund attempt to
  // Paystack. If Paystack refuses (or doesn't answer), the attempt is marked
  // failed and the 3-failure alert is checked. Once Paystack has ACCEPTED it,
  // the attempt is never marked failed: if saving the result locally fails,
  // the money is already on its way back, and a "failed" row would invite a
  // second refund. Instead admins are alerted with Paystack's refund id and
  // the error says not to refund again.
  // A refund went through but its store-recovery row did not. The refund is
  // safe (that is what the savepoint guarantees); what is lost is Flash's only
  // record of money it may have to invoice back from a store. Raised AFTER the
  // commit, never inside it -- an alert must not be able to undo a refund.
  static async alertRecoveryRecordFailed({ orderId, refundId, error }) {
    try {
      // Required here, not at the top, which is the pattern Return.js and
      // ChatReport.js already use: refundService is loaded by several modules
      // during start-up and nothing should depend on their load order.
      await require('./alertService').raise({
        event: 'recovery_record_failed',
        title: 'A refund went through, but its store-recovery record did not',
        lines: [
          `Order: ${orderId}`,
          `Refund: ${refundId}`,
          `What went wrong: ${error}`,
          'The customer IS refunded. What is missing is the row saying how much'
          + " of it was the store's share, so it has to be worked out by hand.",
        ],
        link: null,
      });
    } catch (alertErr) {
      console.error('[Recovery] record-failed alert failed:', alertErr.message);
    }
  }

  static async submitToPaystack(refundRow, { transactionId, amountInCents, note, alert }) {
    let providerResult;
    try {
      providerResult = await paystackService.refundTransaction(transactionId, amountInCents, note);
      if (!providerResult?.status) {
        throw new Error(providerResult?.message || "Refund provider request failed");
      }
    } catch (err) {
      await db.query(
        `UPDATE payment_refunds
         SET status = 'failed', provider_response = $2::jsonb, updated_at = NOW()
         WHERE id = $1`,
        [refundRow.id, JSON.stringify({ error: err.message })],
      ).catch(() => null);
      await RefundService.alertIfRefundRetriesExhausted(alert);
      throw err;
    }

    // Paystack's refund id is data.id (its /refund response has no
    // reference field); the refund.processed/failed webhooks carry it too.
    const refundReference = providerResult.data?.id != null ? String(providerResult.data.id) : null;
    try {
      // The provider response is only replaced while the attempt is still
      // processing: if refund.processed/failed already finalized it, its
      // final answer is kept (review of #107).
      await db.query(
        `UPDATE payment_refunds
         SET refund_reference = $2,
             provider_response = CASE WHEN status = 'processing' THEN $3::jsonb ELSE provider_response END,
             updated_at = NOW()
         WHERE id = $1`,
        // FI-382: a whitelist, never the raw payload.
        [refundRow.id, refundReference, JSON.stringify(safeRefundResponse(providerResult))],
      );
    } catch (saveErr) {
      // Best effort, a second, smaller write: a durable "Paystack accepted
      // refund X" marker. reconcileOrphanedProcessingRefunds adopts the id
      // from it instead of failing the attempt, so the money already on its
      // way back is never refunded twice (review of #107).
      await db.query(
        `UPDATE payment_refunds
         SET provider_response = jsonb_build_object('acceptedByPaystack', true, 'refundId', $2::text)
         WHERE id = $1 AND status = 'processing'`,
        [refundRow.id, refundReference],
      ).catch(() => null);
      console.error(
        `[Refund] CRITICAL: Paystack ACCEPTED refund ${refundReference} for order ${alert.orderId} `
        + `(attempt ${refundRow.id}), but saving it failed: ${saveErr.message}. Do not refund this order again.`,
      );
      await sendPaymentAlertEmail({
        title: "A refund was sent but couldn't be saved",
        orderId: alert.orderId,
        amount: refundRow.amount,
        details: [
          `Paystack refund id: ${refundReference}`,
          `Error: ${saveErr.message}`,
          "Paystack accepted this refund. Do not refund the order again; check it in the Paystack dashboard.",
        ],
      }).catch(() => null);
      const err = new Error(
        `Paystack accepted the refund (id ${refundReference}), but saving it failed. `
        + "Don't refund again; check it in the Paystack dashboard.",
      );
      err.code = "REFUND_ACCEPTED_NOT_SAVED";
      throw err;
    }
    return { providerResult, refundReference };
  }

  // After Paystack accepted a FULL refund: the order shows refund_pending
  // until Paystack confirms. Never overwrites 'refunded' (the
  // refund.processed webhook can land before this line runs). Not fatal:
  // the refund itself is already accepted and recorded.
  //
  // Written only while THIS attempt is still processing: if Paystack's
  // refund.failed already finalized it (order 'refund_failed'), this must
  // not put the order back to pending (review of #107).
  static async markOrderRefundPending(orderId, refundId) {
    await db.query(
      `UPDATE orders SET payment_status = 'refund_pending', updated_at = NOW()
       WHERE id = $1 AND payment_status <> 'refunded'
         AND EXISTS (SELECT 1 FROM payment_refunds WHERE id = $2 AND status = 'processing')`,
      [orderId, refundId],
    ).catch((e) => console.error(`[Refund] could not mark order ${orderId} refund_pending:`, e.message));
  }

  // The saved attempt, re-read; falls back to what we know if the read fails.
  static async readAttempt(refundRow, refundReference) {
    try {
      const r = await db.query(`SELECT * FROM payment_refunds WHERE id = $1`, [refundRow.id]);
      return r.rows[0] || { ...refundRow, refund_reference: refundReference };
    } catch (_) {
      return { ...refundRow, refund_reference: refundReference };
    }
  }

  // overrideAmount (optional): refund less than the full payment amount —
  // used by the returns feature to net the return fee out of the refund
  // (refund_amount = subtotal - fee) instead of refunding the full original
  // payment. Every existing caller (order-cancellation refunds) omits this
  // argument entirely, so `overrideAmount == null` preserves the exact
  // original full-amount behavior unchanged.
  //
  // options.manual (Step 1, #102): an admin's manual retry. Automatic callers
  // stop after MAX_AUTOMATIC_REFUND_ATTEMPTS failures; a manual retry doesn't.
  //
  // FI-412: a refund of less than everything also says what it means for a
  // partner shop, because the amount alone can't. One of:
  //   options.storeKeeps     a cancellation: what the Terms let the shop keep.
  //   options.returnedGoods  a return: the value of the goods that came back.
  static async refundOrderPayment(orderId, userId, reason = "customer_cancellation", overrideAmount = null, options = {}) {
    const client = await db.connect();
    let refundRow;
    let order;
    let payment;
    let recovery = null;

    try {
      await client.query("BEGIN");

      const orderResult = await client.query(
        `SELECT id, user_id, payment_method, payment_status, total
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId],
      );

      if (!orderResult.rows.length) {
        throw new Error("Order not found");
      }

      order = orderResult.rows[0];
      if (String(order.user_id) !== String(userId)) {
        throw new Error("Not your order");
      }

      // The order's own charge: the one payments row recorded 'paid' for it
      // (applyOrderCharge and Payment.markOrderPaidByCard are the only places
      // that write one, and never a second for the same order; it stays
      // 'paid' after its own refund). Late, duplicate or wrong-amount charges
      // are recorded 'stray' and refunded separately.
      const paymentResult = await client.query(
        `SELECT id, provider, provider_transaction_id, amount
         FROM payments
         WHERE order_id = $1
           AND status = 'paid'
           AND provider_transaction_id IS NOT NULL
         ORDER BY created_at DESC
         LIMIT 1`,
        [orderId],
      );
      payment = paymentResult.rows[0] || null;

      // Guards against 'processing' too, not just 'completed' — a refund now
      // stays 'processing' for as long as Paystack takes to actually confirm
      // it (real refunds are asynchronous; a live test call came back
      // "pending" with a multi-day expected_at), so a retried cancellation
      // request (client retry, or this same cron tick re-running) hitting
      // this function again while the first attempt is still in flight would
      // otherwise submit a second refund against Paystack for the same
      // order. 'failed' is intentionally excluded so a genuinely failed
      // refund can be retried.
      // FI-218: only a refund of the order's OWN charge counts. A stray
      // charge's refund is filed under the same order_id, and matching it
      // here meant a later cancellation never refunded the order's payment.
      if (payment) {
        const existingRefund = await client.query(
          `SELECT *
           FROM payment_refunds
           WHERE payment_id = $1 AND status IN ('processing', 'completed')
           ORDER BY created_at DESC
           LIMIT 1`,
          [payment.id],
        );
        if (existingRefund.rows.length) {
          await client.query("COMMIT");
          return existingRefund.rows[0];
        }
      }

      if (order.payment_method !== "card") {
        throw new Error("Order payment method does not support automated refund");
      }

      // 'refund_failed': Paystack declined an earlier refund (refund.failed
      // webhook). It can be tried again, within the same attempt cap.
      if (!["paid", "refund_failed"].includes(order.payment_status)) {
        throw new Error("Order is not in a refundable paid state");
      }

      if (!options.manual
        && await RefundService.countFailedOrderRefunds(client, orderId) >= MAX_AUTOMATIC_REFUND_ATTEMPTS) {
        throw capError();
      }

      if (!payment) {
        throw new Error("No provider transaction found for refund");
      }

      // A caller-supplied overrideAmount can only ever reduce the refund
      // below what was actually paid — never increase it. Falls back to the
      // full payment amount when not provided (overrideAmount == null),
      // which is what every existing caller does.
      let refundAmount = parseFloat(payment.amount);
      if (overrideAmount != null) {
        const parsedOverride = parseFloat(overrideAmount);
        if (Number.isNaN(parsedOverride) || parsedOverride <= 0 || parsedOverride > refundAmount) {
          throw new Error("Invalid refund amount");
        }
        refundAmount = parsedOverride;
      }

      // ── THE REFUND CEILING IS OURS (Stage 0 PR 7) ────────────────────
      //
      // Paystack does not enforce one. Measured against the real test API on
      // 2026-12-27: a SECOND partial refund on the same transaction was
      // accepted, and a refund of R150.00 was accepted on a R190.00 charge
      // where Flash had only kept R92.51 -- with no warning and no indication
      // of whose money would cover it. So Flash must never send more back
      // than the customer actually paid.
      //
      // Race-safe two ways over: the order row is already held FOR UPDATE
      // above, and the payment row is locked here as well, so a second
      // refund for the same payment -- even one that never touches the order
      // -- waits, then sees this sum. The existing 'processing'/'completed'
      // short-circuit higher up already blocks the common double-submit; this
      // is the arithmetic underneath it, and it is what keeps multiple
      // PARTIAL refunds (a return of one item, then another) honest.
      await client.query('SELECT id FROM payments WHERE id = $1 FOR UPDATE', [payment.id]);
      const refundedSoFar = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
           FROM payment_refunds
          WHERE payment_id = $1 AND status IN ('processing', 'completed')`,
        [payment.id],
      );
      const paidCents = Math.round(parseFloat(payment.amount) * 100);
      // A SUM always returns a row in Postgres; the fallback is for callers
      // (and tests) that stub the query layer.
      const alreadyCents = Math.round(parseFloat(refundedSoFar.rows[0]?.total ?? 0) * 100);
      const wantedCents = Math.round(refundAmount * 100);
      if (alreadyCents + wantedCents > paidCents) {
        throw new Error(
          `Refund would exceed what the customer paid (${alreadyCents}c already refunded `
          + `+ ${wantedCents}c requested > ${paidCents}c paid)`,
        );
      }

      const createRefund = await client.query(
        `INSERT INTO payment_refunds (order_id, user_id, payment_id, amount, provider, status, reason)
         VALUES ($1, $2, $3, $4, $5, 'processing', $6)
         RETURNING *`,
        [orderId, userId, payment.id, refundAmount, payment.provider, userReason(reason)],
      );

      // Partner stores Stage 0 PR 7: what Flash is out of pocket for, recorded
      // in the SAME transaction as the refund it belongs to. A record only --
      // nothing is deducted from any store, ever (founder decision 8). Writes
      // nothing for a Flash-owned store or a payment with no split.
      //
      // INSIDE A SAVEPOINT, and this is load-bearing: a failed statement
      // aborts the whole transaction in Postgres, so without one a failing
      // bookkeeping INSERT would turn the COMMIT below into a silent ROLLBACK
      // -- losing the payment_refunds row while the refund was still sent to
      // Paystack. See the note on recordOwedSafely.
      recovery = await StoreRefundRecovery.recordOwedSafely(client, {
        orderId,
        paymentId: payment.id,
        refundAmount,
        reason,
        partial: overrideAmount != null,
        storeKeeps: options.storeKeeps ?? null,
        goods: options.returnedGoods ?? null,
      });

      refundRow = createRefund.rows[0];
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    // After COMMIT, never before: the refund row is on disk, so telling
    // somebody about a missing recovery row cannot cost the customer anything.
    if (recovery && recovery.failed) {
      await RefundService.alertRecoveryRecordFailed({
        orderId, refundId: refundRow.id, error: recovery.error,
      });
    }

    // Paystack's refund is asynchronous: accepting the request isn't the
    // refund completing (a live test call came back "pending", days out). So
    // the order shows 'refund_pending' until refund.processed/failed (or the
    // polling fallback) finalizes it.
    const amountInCents = Math.round(parseFloat(refundRow.amount || payment.amount || order.total || 0) * 100);
    const { refundReference } = await RefundService.submitToPaystack(refundRow, {
      transactionId: payment.provider_transaction_id,
      amountInCents,
      note: refundRow.reason,
      alert: { orderId, amount: refundRow.amount },
    });
    await RefundService.markOrderRefundPending(orderId, refundRow.id);
    return RefundService.readAttempt(refundRow, refundReference);
  }

  // Step 1 (#102): refunds a stray charge (payments.status = 'stray') in
  // full. Unlike refundOrderPayment it never changes the order's own
  // payment_status: the order may be cancelled, or genuinely paid by another
  // transaction that must stay paid. Same attempt cap and alert.
  static async refundStrayPayment(paymentId, options = {}) {
    const client = await db.connect();
    let refundRow;
    let payment;
    let recovery = null;
    try {
      await client.query("BEGIN");
      const p = await client.query(
        `SELECT id, order_id, user_id, amount, provider, provider_transaction_id, status, metadata
         FROM payments WHERE id = $1 FOR UPDATE`,
        [paymentId],
      );
      if (!p.rows.length) throw new Error("Payment not found");
      payment = p.rows[0];
      if (payment.status !== STRAY) throw new Error("Payment is not awaiting a refund");
      if (!payment.order_id || !payment.user_id || !payment.provider_transaction_id) {
        throw new Error("Payment cannot be refunded automatically (missing order, user or transaction)");
      }

      const existing = await client.query(
        `SELECT * FROM payment_refunds
         WHERE payment_id = $1 AND status IN ('processing', 'completed')
         ORDER BY created_at DESC LIMIT 1`,
        [paymentId],
      );
      if (existing.rows.length) {
        await client.query("COMMIT");
        return existing.rows[0];
      }

      if (!options.manual
        && await RefundService.countFailedStrayRefunds(client, paymentId) >= MAX_AUTOMATIC_REFUND_ATTEMPTS) {
        throw capError();
      }

      const reason = `stray_charge:${payment.metadata?.strayReason || "unknown"}`;
      const created = await client.query(
        `INSERT INTO payment_refunds (order_id, user_id, payment_id, amount, provider, status, reason)
         VALUES ($1, $2, $3, $4, $5, 'processing', $6)
         RETURNING *`,
        [payment.order_id, payment.user_id, payment.id, payment.amount, payment.provider, reason],
      );

      // Partner stores, founder review of PR 7 (2026-12-28). A stray charge on
      // a partner order IS split by Paystack like any other -- the store got
      // its share -- so refunding it leaves Flash out of pocket for exactly the
      // same money as a normal refund, and it has to be recorded here too.
      // Nothing is deducted from any store; `recordOwed` writes nothing at all
      // when the payment carries no split (Flash Closet, cash, pre-partner).
      // Savepointed, so a bookkeeping failure can never undo the refund row.
      recovery = await StoreRefundRecovery.recordOwedSafely(client, {
        orderId: payment.order_id,
        paymentId: payment.id,
        refundAmount: payment.amount,
        reason,
        partial: false,   // a stray is always refunded in full
      });

      refundRow = created.rows[0];
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (recovery && recovery.failed) {
      await RefundService.alertRecoveryRecordFailed({
        orderId: payment.order_id, refundId: refundRow.id, error: recovery.error,
      });
    }

    // No amount: Paystack refunds the whole transaction.
    const { refundReference } = await RefundService.submitToPaystack(refundRow, {
      transactionId: payment.provider_transaction_id,
      amountInCents: null,
      note: refundRow.reason,
      alert: { orderId: payment.order_id, paymentId: payment.id, amount: payment.amount, stray: true },
    });
    return RefundService.readAttempt(refundRow, refundReference);
  }

  // PR G1 (#106), audit H7: an admin refunds a delivered or cancelled card
  // order, in full (no parts: everything still left) or in part, with a
  // typed reason. Every attempt is a payment_refunds row; a failure counts
  // for the 3-failure alert. Safety:
  //   - never more than what's left of what was paid (completed refunds on
  //     the payment are subtracted, in cents);
  //   - never a second refund while one is still in flight on the payment
  //     (a double click can't refund twice);
  //   - the order is locked for the whole decision.
  // A refund that leaves money unrefunded is recorded as 'admin_partial:' and
  // never changes the order's payment_status; one that clears the balance is
  // 'admin_full:' and behaves like every other full refund.
  //
  // FI-412: a part refund gives its `parts` (goods, delivery, goodwill; all
  // three, 0 if none), saved at the front of the reason (refundParts.js). What
  // the parts say always decides what a partner shop owes, even when they add
  // up to everything left: a full refund typed as goodwill is still Flash's.
  //
  // `returnedGoods` (a return, from Return.decideAfterInspection): the value
  // of the goods that came back. Its parts come from the return's own saved
  // figures, so only the total is checked, as before.
  static async adminRefund(orderId, { parts = null, amount = null, returnedGoods = null, reason, adminId } = {}) {
    const typedReason = String(reason ?? "").trim();
    if (!typedReason) throw new Error("Type a reason for the refund");
    if (typedReason.length > 500) throw new Error("Keep the reason under 500 characters");
    // A bare amount was how a part refund used to be asked for. Refused, never
    // ignored: ignoring it would turn that part refund into a full one.
    if (!parts && amount !== null) {
      throw new Error("Say how much of the refund is goods, delivery and Flash goodwill");
    }
    const split = parts ? refundParts.fromTyped(parts) : null;

    const client = await db.connect();
    let refundRow;
    let payment;
    let isFull;
    let orderRow;
    let recovery = null;
    try {
      await client.query("BEGIN");
      const o = await client.query(
        `SELECT id, user_id, status, payment_method, payment_status,
                subtotal, delivery_fee, premium_discount_applied,
                (updated_at > NOW() - INTERVAL '5 minutes') AS changed_recently
         FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (!o.rows.length) throw new Error("Order not found");
      orderRow = o.rows[0];
      if (!["delivered", "completed", "cancelled"].includes(orderRow.status)) {
        throw new Error("Only delivered or cancelled orders can be refunded here");
      }
      if (orderRow.payment_method !== "card") {
        throw new Error("Only card payments can be refunded here");
      }
      // A just-cancelled order's own refund is sent right after the
      // cancellation commits. An admin refund in that moment would take its
      // place (review of #107), so wait until it has been attempted.
      if (orderRow.status === "cancelled" && orderRow.changed_recently) {
        // FI-218: a stray charge's refund on this order is not the
        // cancellation refund; only an attempt on the order's own 'paid'
        // payment counts.
        const attempted = await client.query(
          `SELECT 1 FROM payment_refunds pr
           JOIN payments p ON p.id = pr.payment_id
           WHERE pr.order_id = $1 AND p.status = 'paid'
           LIMIT 1`,
          [orderId],
        );
        if (!attempted.rows.length) {
          throw new Error("This order's cancellation refund is still being sent automatically. Try again in a few minutes.");
        }
      }

      const p = await client.query(
        `SELECT id, provider, provider_transaction_id, amount
         FROM payments
         WHERE order_id = $1
           AND status = 'paid'
           AND provider_transaction_id IS NOT NULL
         ORDER BY created_at DESC
         LIMIT 1`,
        [orderId],
      );
      if (!p.rows.length) throw new Error("No card payment found for this order");
      payment = p.rows[0];

      const busy = await client.query(
        `SELECT id FROM payment_refunds WHERE payment_id = $1 AND status = 'processing' LIMIT 1`,
        [payment.id],
      );
      if (busy.rows.length) {
        throw new Error("A refund for this order is still being processed. Wait for Paystack to confirm it, then try again.");
      }

      const done = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS refunded
         FROM payment_refunds WHERE payment_id = $1 AND status = 'completed'`,
        [payment.id],
      );
      const paidCents = Math.round(parseFloat(payment.amount) * 100);
      const refundedCents = Math.round(parseFloat(done.rows[0].refunded) * 100);
      const leftCents = paidCents - refundedCents;
      if (leftCents <= 0) throw new Error("This order has already been refunded in full");

      const cents = split ? split.totalC : leftCents;
      if (cents > leftCents) {
        throw new Error(
          `The refund can't be more than R${(leftCents / 100).toFixed(2)} `
          + `(what's left of the R${(paidCents / 100).toFixed(2)} paid)`,
        );
      }
      isFull = cents === leftCents;
      if (split && returnedGoods === null) {
        const earlier = await client.query(
          `SELECT reason FROM payment_refunds WHERE payment_id = $1 AND status = 'completed'`,
          [payment.id],
        );
        refundParts.assertWithinPaid(split, {
          order: orderRow, paidC: paidCents, earlierReasons: earlier.rows.map((r) => r.reason),
        });
      }
      const kind = isFull ? "admin_full" : "admin_partial";

      const created = await client.query(
        `INSERT INTO payment_refunds (order_id, user_id, payment_id, amount, provider, status, reason)
         VALUES ($1, $2, $3, $4, $5, 'processing', $6)
         RETURNING *`,
        [orderId, orderRow.user_id, payment.id, cents / 100, payment.provider,
          split ? refundParts.toSaved(kind, split, typedReason) : `${kind}:${typedReason}`],
      );

      // Partner stores, founder review of PR 7 (2026-12-28). An admin refund
      // moves exactly the same money as an automatic one, so it leaves Flash
      // out of pocket for the store's share in exactly the same way. Without
      // this an admin refund on a partner order recorded nothing owed at all.
      // The admin's typed reason is NOT passed as the cause -- `causeFor` would
      // read words out of free text -- so the cause comes from whether this
      // refund clears the balance, which is what `isFull` already decided, or
      // from it being a return, which the return itself says.
      recovery = await StoreRefundRecovery.recordOwedSafely(client, {
        orderId,
        paymentId: payment.id,
        refundAmount: cents / 100,
        reason: returnedGoods === null ? kind : 'return',
        partial: !isFull,
        goods: returnedGoods ?? (split ? split.goodsC / 100 : null),
      });

      refundRow = created.rows[0];
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (recovery && recovery.failed) {
      await RefundService.alertRecoveryRecordFailed({
        orderId, refundId: refundRow.id, error: recovery.error,
      });
    }

    const { refundReference } = await RefundService.submitToPaystack(refundRow, {
      transactionId: payment.provider_transaction_id,
      amountInCents: Math.round(parseFloat(refundRow.amount) * 100),
      note: refundRow.reason,
      alert: { orderId, amount: refundRow.amount },
    });
    if (isFull) await RefundService.markOrderRefundPending(orderId, refundRow.id);
    console.log(
      `[Refund] Admin ${adminId} refund of R${parseFloat(refundRow.amount).toFixed(2)} `
      + `(${isFull ? "full" : "partial"}) submitted for order ${orderId}`,
    );
    return RefundService.readAttempt(refundRow, refundReference);
  }

  // Shared by webhookController's refund.processed/refund.failed handlers and
  // paymentReconciliationJob's polling fallback — one place that actually
  // moves a refund to its final state, so both paths can't disagree on how
  // that's done. Matches on refund_reference (Paystack's refund id) first,
  // falling back to the underlying payment's provider_transaction_id in case
  // the reference wasn't captured for some reason.
  //
  // outcome must be 'completed' or 'failed'. Idempotent: if the refund row is
  // already in a terminal state, this is a no-op (both the webhook and the
  // polling fallback can end up racing to finalize the same refund).
  //
  // webhookEvent (optional) is { id, event } — when passed, the webhook_events
  // idempotency marker is inserted inside this SAME transaction as the state
  // change, so a failure rolls back both together and a Paystack webhook
  // retry can safely retry the whole thing. Recording the marker in a
  // separate, already-committed query would let a later failure in this
  // function get silently swallowed on retry — the duplicate-event check
  // would skip reprocessing even though finalization never actually happened.
  static async finalizeRefund(refundReference, transactionProviderId, outcome, providerResponsePayload, webhookEvent = null) {
    if (!["completed", "failed"].includes(outcome)) {
      throw new Error(`Invalid refund outcome: ${outcome}`);
    }
    if (!refundReference && !transactionProviderId) {
      return null;
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      if (webhookEvent?.id) {
        try {
          await client.query(
            `INSERT INTO webhook_events (paystack_event_id, event_type) VALUES ($1, $2)`,
            [String(webhookEvent.id), webhookEvent.event || "unknown"],
          );
        } catch (dupErr) {
          if (dupErr.code === "23505") {
            await client.query("ROLLBACK");
            return { alreadyFinalized: true, duplicateEvent: true };
          }
          throw dupErr;
        }
      }

      // FI-163 (review of #110): which attempt does this answer belong to?
      //   1. the row with exactly this Paystack refund id, if there is one;
      //   2. otherwise, by the payment's transaction id, but only a row whose
      //      refund id was never saved. A row that has a DIFFERENT refund id
      //      is another attempt: a delayed webhook for an old attempt must
      //      never mark a newer one (still with Paystack) failed or
      //      completed, or a retry could refund the customer twice.
      //   With no refund id at all (transaction only), any row matches, newest
      //   first, as before.
      const row = await client.query(
        `SELECT pr.id, pr.order_id, pr.status, pr.amount, pr.payment_id, pr.reason, p.status AS payment_status
         FROM payment_refunds pr
         LEFT JOIN payments p ON p.id = pr.payment_id
         WHERE (pr.refund_reference = $1 AND $1::text IS NOT NULL)
            OR (p.provider_transaction_id = $2 AND $2::text IS NOT NULL
                AND ($1::text IS NULL OR pr.refund_reference IS NULL))
         ORDER BY (pr.refund_reference = $1::text) DESC NULLS LAST, pr.created_at DESC
         LIMIT 1
         FOR UPDATE OF pr`, // OF pr (#102): Postgres refuses FOR UPDATE on the nullable side of a LEFT JOIN
        [refundReference, transactionProviderId],
      );

      if (!row.rows.length) {
        await client.query("ROLLBACK");
        return null;
      }

      const {
        id: refundId, order_id: orderId, status: currentStatus, amount, payment_id: paymentId,
        payment_status: paymentStatus,
      } = row.rows[0];
      const stray = paymentStatus === STRAY || paymentStatus === STRAY_REFUNDED;
      // PR G1 (#106): a partial admin refund leaves money with the order, so
      // the order stays paid; only its payment_refunds row is finalized.
      const partialAdminRefund = String(row.rows[0].reason || "").startsWith("admin_partial:");

      if (currentStatus === "completed" || currentStatus === "failed") {
        await client.query("ROLLBACK");
        return { orderId, alreadyFinalized: true };
      }

      await client.query(
        // $2 is cast explicitly (#102): used both as the varchar column and
        // in a text comparison, Postgres refused it ("inconsistent types
        // deduced for parameter $2"), so no refund was ever finalized.
        `UPDATE payment_refunds
         SET status = $2::text,
             provider_response = $3::jsonb,
             updated_at = NOW(),
             completed_at = CASE WHEN $2::text = 'completed' THEN NOW() ELSE completed_at END
         WHERE id = $1`,
        // FI-382: `providerResponsePayload` is a whole webhook body (from
        // webhookController) or a whole GET /refund/:id envelope (from the
        // reconciliation job). Both carry the customer's name, email and
        // phone, so only a whitelist of either is stored.
        [refundId, outcome, JSON.stringify(safeRefundResponse(providerResponsePayload))],
      );

      if (stray) {
        // A stray charge's refund never changes the order (Step 1, #102).
        if (outcome === "completed") {
          await client.query(
            `UPDATE payments SET status = '${STRAY_REFUNDED}' WHERE id = $1`,
            [paymentId],
          );
        }
      } else if (!partialAdminRefund) {
        await client.query(
          `UPDATE orders SET payment_status = $2, updated_at = NOW() WHERE id = $1`,
          [orderId, outcome === "completed" ? "refunded" : "refund_failed"],
        );
      }

      await client.query("COMMIT");
      if (outcome === "failed") {
        // Not awaited (review of #110): the result is committed, so the
        // webhook's 200 and the reconciliation poll never wait for mail.
        // alertIfRefundRetriesExhausted never rejects; the catch is a backstop.
        RefundService.alertIfRefundRetriesExhausted({ orderId, paymentId, amount, stray }).catch(() => {});
      }
      return { orderId, alreadyFinalized: false, stray, refundId, paymentId };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

RefundService.MAX_AUTOMATIC_REFUND_ATTEMPTS = MAX_AUTOMATIC_REFUND_ATTEMPTS;
RefundService.userReason = userReason;
RefundService.STRAY = STRAY;
RefundService.STRAY_REFUNDED = STRAY_REFUNDED;

module.exports = RefundService;
