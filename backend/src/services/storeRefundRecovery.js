'use strict';

/**
 * storeRefundRecovery.js — partner stores, Stage 0 PR 7.
 *
 * WHAT THIS IS, AND WHAT IT IS NOT. It writes a RECORD of what Flash is out of
 * pocket for when a partner-store order is refunded. It moves no money, it
 * deducts nothing from anybody, and nothing in Flash ever reads it to adjust a
 * later payment (founder decision 8, 2026-12-27). An admin resolves each row
 * by invoice under the store agreement, marking it 'recovered' or
 * 'written_off'.
 *
 * The two rejected alternatives both put Flash back in the money path:
 * netting a refund off a later order's split makes one customer's order pay
 * for another's refund, and debiting a transfer recipient is the very design
 * PR 6 retired.
 *
 * WHY A RECORD IS NEEDED AT ALL. The store's share of a card payment settles
 * straight to the store's own bank account. When the customer is refunded,
 * Flash refunds the WHOLE amount -- including money Flash never received.
 * Paystack's support thread of 1 December 2026 says a chargeback always comes
 * from Flash's balance, that after the subaccount has been paid out a refund
 * debits Flash's balance, and that before payout the subaccount's share "may
 * be reversed or recovered" -- the exact pre-payout rule was asked in writing
 * and is still unanswered.
 *
 * SO THIS CODE ASSUMES THE WORST CASE, deliberately (founder decision,
 * 2026-12-27): every refund is treated as coming out of Flash's balance, and
 * the store's part is recorded as 'owed'. If Paystack turns out to reverse the
 * store's share itself, an admin marks the row 'recovered' -- which is why the
 * unanswered questions change only what an admin does, never a code path.
 *
 * The customer is always refunded in full and at once, whatever this records.
 */

const toCents = (value) => Math.round((parseFloat(value) || 0) * 100);

// payment_refunds.reason -> store_refund_recoveries.cause (v54's CHECK allows
// exactly these four). A chargeback has no refund row and is recorded by the
// dispute path, not from here.
const RETURN_REASONS = new Set(['return', 'return_approved', 'customer_return']);

function causeFor(reason, { partial }) {
  const r = String(reason || '').toLowerCase();
  if (RETURN_REASONS.has(r) || r.startsWith('return')) return 'return';
  return partial ? 'partial_refund' : 'refund';
}

/**
 * The store's part of this refund, in cents.
 *
 * The store holds `store_share_c` -- items less Flash's commission -- in its
 * own bank account, recorded on the payment when the split was applied. Of the
 * money going back to the customer, the part that is really the store's is
 * whatever the store holds and is not entitled to keep.
 *
 * `storeKeepsC` is what the store KEEPS by policy even though the order was
 * cancelled: on a pre-pickup cancellation the store is entitled to 10% of the
 * item value for the work it had already done (cancellationPolicy's
 * computeCancellationSplit). The caller passes it because the caller is what
 * computed it; defaulting to 0 means a plain refund recovers the whole share.
 *
 * Capped at what is left after anything already recorded for this order, so a
 * second partial refund can never make the total owed exceed what the store
 * was actually paid.
 */
function storePartOfRefundCents({ refundC, storeShareC, storeKeepsC = 0, alreadyOwedC = 0 }) {
  const recoverable = storeShareC - storeKeepsC - alreadyOwedC;
  if (recoverable <= 0) return 0;
  return Math.min(refundC, recoverable);
}

/**
 * Record what the store's part of this refund is, if anything.
 *
 * Called INSIDE the refund's own transaction, so the record cannot be lost
 * between refunding a customer and remembering why. A refund that Paystack
 * later declines leaves a row an admin resolves -- which is the table's whole
 * workflow anyway, and is far safer than a refund that leaves no trace.
 *
 * Writes nothing at all for a Flash-owned store (no split, so nothing settled
 * anywhere but Flash), for a payment with no recorded split, or when the
 * computed part is zero.
 *
 * @returns {Promise<{recorded: boolean, amountC: number, cause?: string}>}
 */
async function recordOwed(client, {
  orderId, paymentId, refundAmount, reason, partial = false,
  storeKeeps = 0, paystackRefundId = null,
}) {
  const paymentRow = await client.query(
    'SELECT order_id, metadata FROM payments WHERE id = $1',
    [paymentId],
  );
  const metadata = paymentRow.rows[0] ? paymentRow.rows[0].metadata : null;
  const split = metadata && metadata.split ? metadata.split : null;
  // No split recorded: a Flash Closet order, a cash order, or a payment taken
  // before partner stores existed. Nothing settled to a store, nothing owed.
  if (!split || !split.store_id || !Number.isFinite(Number(split.store_share_c))) {
    return { recorded: false, amountC: 0 };
  }

  const alreadyOwed = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
       FROM store_refund_recoveries
      WHERE order_id = $1`,
    [orderId],
  );

  const amountC = storePartOfRefundCents({
    refundC: toCents(refundAmount),
    storeShareC: Number(split.store_share_c),
    storeKeepsC: toCents(storeKeeps),
    alreadyOwedC: toCents(alreadyOwed.rows[0]?.total ?? 0),
  });
  if (amountC <= 0) return { recorded: false, amountC: 0 };

  const cause = causeFor(reason, { partial });
  await client.query(
    `INSERT INTO store_refund_recoveries
       (order_id, store_id, amount, cause, status, paystack_refund_id)
     VALUES ($1, $2, $3, $4, 'owed', $5)`,
    [orderId, split.store_id, amountC / 100, cause, paystackRefundId],
  );
  // Cents and ids only -- no store name, no customer, no bank details.
  console.log(
    `[Recovery] order ${orderId}: ${amountC}c recorded owed by store ${split.store_id} (${cause})`,
  );
  return { recorded: true, amountC, cause };
}

module.exports = { recordOwed, storePartOfRefundCents, causeFor };
