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
 *
 * WHAT A SHOP OWES FOR A PART REFUND (FI-412, founder, 2026-12-31): only what
 * it actually received for the goods refunded, which is the goods less Flash's
 * commission at the rate stamped on the order. Nothing for a delivery fee, and
 * nothing for Flash's own goodwill (founder, 2027-01-01): the shop never had
 * that money. The first version recorded the whole of a part refund against
 * the shop, because nothing told it what the refund was for.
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
 * The store's part of some GOODS, in cents: what it was paid for them (FI-412).
 *
 * The commission is rounded exactly as storeSplitService rounded it at payment
 * (one Math.round on whole cents), so refunding all the goods comes to exactly
 * the share the store received. Capped like the function above, so several part
 * refunds can never add up to more than that share.
 *
 * NOT capped at the refund itself, on purpose: on a change-of-mind return the
 * customer pays for the collection out of the refund, so less cash goes back
 * than the goods are worth, but the store has all of those goods again and
 * owes its full share of them (founder, 2027-01-01).
 */
function storePartOfGoodsCents({ goodsC, rate, storeShareC, alreadyOwedC = 0 }) {
  const paidForGoodsC = goodsC - Math.round(goodsC * rate);
  return Math.max(0, Math.min(paidForGoodsC, storeShareC - alreadyOwedC));
}

/** The commission rate stamped on the order at payment. Never a default. */
async function stampedRate(client, orderId) {
  const result = await client.query('SELECT commission_rate_applied FROM orders WHERE id = $1', [orderId]);
  const raw = result.rows[0] ? result.rows[0].commission_rate_applied : null;
  const rate = raw == null ? NaN : Number(raw);
  if (!(rate >= 0 && rate <= 1)) throw new Error('the order has no commission rate stamped on it');
  return rate;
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
 * A refund of less than everything must say what it was for, in one of two
 * ways, and this THROWS when it says neither (recordOwedSafely turns that into
 * the "work it out by hand" alert; the customer's refund is not affected):
 *   goods       rands of goods refunded, or returned to the store. 0 is an
 *               answer: a delivery or goodwill refund records nothing.
 *   storeKeeps  a cancellation, where the Terms already fix what it keeps.
 *
 * @returns {Promise<{recorded: boolean, amountC: number, cause?: string}>}
 */
async function recordOwed(client, {
  orderId, paymentId, refundAmount, reason, partial = false,
  storeKeeps = null, goods = null, paystackRefundId = null,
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

  // WHAT THE STORE ACTUALLY GOT, not what Flash meant it to get. `split` is
  // the expectation; `observed` is Paystack's own account of the money. They
  // agree on every healthy payment, and when they do not, only the observed
  // figure is real -- so a debt is never invented for a store that was never
  // paid. In particular `no_split_applied` records an observed object with no
  // `subaccount_c` at all, which means Flash kept everything and the store is
  // owed nothing, even though the expectation says otherwise. A payment row
  // written before this field existed has no `observed` key and falls back to
  // the expectation, which is all there was.
  const observed = metadata && metadata.observed ? metadata.observed : null;
  const settledC = observed
    ? (Number.isFinite(Number(observed.subaccount_c)) ? Number(observed.subaccount_c) : 0)
    : Number(split.store_share_c);
  if (settledC <= 0) return { recorded: false, amountC: 0 };

  const alreadyOwed = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total
       FROM store_refund_recoveries
      WHERE order_id = $1`,
    [orderId],
  );

  const alreadyOwedC = toCents(alreadyOwed.rows[0]?.total ?? 0);

  let amountC;
  if (goods != null) {
    const goodsC = toCents(goods);
    if (goodsC <= 0) return { recorded: false, amountC: 0 };
    amountC = storePartOfGoodsCents({
      goodsC, rate: await stampedRate(client, orderId), storeShareC: settledC, alreadyOwedC,
    });
  } else if (partial && storeKeeps == null) {
    throw new Error('this part refund does not say how much of it was goods');
  } else {
    amountC = storePartOfRefundCents({
      refundC: toCents(refundAmount),
      storeShareC: settledC,
      storeKeepsC: toCents(storeKeeps),
      alreadyOwedC,
    });
  }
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

/**
 * recordOwed, wrapped so that a failure here can NEVER undo the refund it
 * belongs to.
 *
 * THE BUG THIS EXISTS TO PREVENT (founder review of PR 7, 2026-12-28). The
 * first version called `recordOwed(client, ...).catch(log)` straight inside
 * the refund's transaction. Postgres aborts a whole transaction on any failed
 * statement, so a failing INSERT here left the transaction in state 25P02 --
 * and a `.catch` hides only the JavaScript error, not the database's state.
 * The COMMIT that followed then silently behaved as a ROLLBACK, throwing
 * nothing, so the `payment_refunds` row vanished while the code carried on and
 * submitted the refund to Paystack anyway. The customer's money went out with
 * no record of it, the new refund ceiling could not see it, and a second
 * refund of the same money became possible.
 *
 * A SAVEPOINT is the fix, because it is the only thing that makes a failed
 * statement recoverable: ROLLBACK TO SAVEPOINT returns the transaction to the
 * point before this bookkeeping ran, leaving the refund row intact and
 * committable.
 *
 * Returns `{ recorded, amountC, failed, error }` and throws only if the
 * savepoint machinery itself fails -- which means the connection or the
 * transaction is already unusable, so the caller SHOULD roll back rather than
 * commit a half-written refund.
 */
async function recordOwedSafely(client, args) {
  // A fixed identifier: it is nested inside one transaction at a time, and
  // interpolating anything caller-supplied into SQL is not worth it.
  const NAME = 'store_recovery';
  await client.query(`SAVEPOINT ${NAME}`);
  try {
    const out = await recordOwed(client, args);
    await client.query(`RELEASE SAVEPOINT ${NAME}`);
    return { ...out, failed: false };
  } catch (err) {
    // If THIS fails the transaction cannot be saved, and throwing is right:
    // the caller's catch rolls back, so no refund row is committed either.
    await client.query(`ROLLBACK TO SAVEPOINT ${NAME}`);
    await client.query(`RELEASE SAVEPOINT ${NAME}`);
    // Ids and the database's own message only -- no store name, no customer,
    // no bank details.
    console.error(
      `[Recovery] could not record order ${args && args.orderId}: ${err.message}`,
    );
    return { recorded: false, amountC: 0, failed: true, error: err.message };
  }
}

module.exports = {
  recordOwed, recordOwedSafely, storePartOfRefundCents, storePartOfGoodsCents, causeFor,
};
