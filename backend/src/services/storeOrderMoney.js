'use strict';

/**
 * storeOrderMoney.js — partner stores, Stage 0 PR 13.
 *
 * THE ONE DEFINITION of what a shop owner is told about the money on one of
 * their orders. It computes no money rules of its own: the rules live in
 * storeSplitService (the split) and commissionService (the rate), both of
 * which ran at payment time. This file SELECTS, LABELS and REFUSES.
 *
 * ── WHY THIS IS THE FIRST STORE-FACING READER OF A PAYMENTS ROW ─────────────
 *
 * storeSplitService.splitMetadata's own comment used to say, correctly, that
 * nothing it writes "is returned by any customer, store-portal or driver
 * endpoint (no API response reads a payments row; only the admin panel does)".
 * This service makes the store portal the first such reader, so that comment
 * has been corrected rather than left to mislead the next person.
 *
 * payments.metadata.split carries the store's subaccount code, and
 * payments.metadata.observed carries Flash's own economics (what Paystack
 * charged, what Flash kept). Neither may leave the server.
 *
 * ── HOW THAT IS ACTUALLY ENFORCED, AND HOW IT IS NOT ───────────────────────
 *
 * EVERY RESPONSE HERE IS BUILT FIELD BY FIELD. No branch spreads `split` or
 * `observed` into its return value, and that construction -- not a list of
 * allowed keys -- is the whole privacy boundary. A field added to the metadata
 * later is therefore private by default: publishing it takes a deliberate new
 * line in a return statement, which shows up in review and fails the response
 * tests until it is meant.
 *
 * This file briefly had a `pick()` allow-list as well, described right here as
 * "the privacy boundary". It was not one: a mutation check that added
 * `subaccount_code` to that list changed no response and failed no test,
 * because nothing ever spread the picked object. A guard that looks protective
 * and is not is worse than no second guard at all -- the next person adds
 * `...split` believing the list covers them. It was removed rather than
 * wired up, because the explicit construction already does the job and two
 * mechanisms for one rule is how they drift.
 *
 * So: DO NOT SPREAD THE METADATA INTO A RESPONSE. Name each field.
 *
 * ── EXPECTATION vs WHAT ACTUALLY HAPPENED ──────────────────────────────────
 *
 * `split` is what Flash asked Paystack for. `observed` is Paystack's own
 * account of the money. storeRefundRecovery already settled the rule for this
 * codebase: when the two disagree, ONLY THE OBSERVED FIGURE IS REAL. This
 * service follows that rule, with one addition it does not need: where they
 * disagree it shows the owner NOTHING rather than the observed number, because
 * a disagreement means Flash does not yet know what happened, and a shop owner
 * reading a share figure has no way to tell a settled number from a disputed
 * one. The same reasoning as PR 11 refusing to show "live" without the
 * server's own state.
 *
 * ── WHAT IS DELIBERATELY NOT SAID ──────────────────────────────────────────
 *
 * No payout TIMING, anywhere, in any state (founder's rule, 2026-12-29):
 * Paystack's settlement timing for a subaccount has not been confirmed in
 * writing, and PR 7's record says so. "Paystack pays your share into your bank
 * account" is the whole promise.
 */

const { tzRange, utcRange } = require('../utils/sastWindow');

/** Rands from a NUMERIC column, which node-postgres hands back as a string. */
const rand = (value) => Math.round((parseFloat(value) || 0) * 100) / 100;
/** Rands from integer cents. */
const fromCents = (cents) => Math.round(Number(cents) || 0) / 100;

const STATES = Object.freeze({
  PAID: 'paid',
  CHECKING: 'checking',
  NO_SPLIT: 'no_split',
  UNPAID: 'unpaid',
  UNAVAILABLE: 'unavailable',
});

// The metadata fields a shop may be shown, FOR THE READER'S BENEFIT ONLY --
// this is documentation, not a mechanism (see the header). The mechanism is
// that each return statement names its fields.
//
//   shown:  items_c, commission_c, commission_rate, store_share_c,
//           observed.subaccount_c                    (the shop's own money)
//   never:  subaccount_code            - the shop's Paystack account id
//           transaction_charge_c       - what Flash told Paystack to keep
//           sent_transaction_charge_c  - the same, as Paystack echoed it
//           bearer                     - who paid the Paystack fee
//           paystack_c, integration_c  - Paystack's fee and Flash's net cut
// The last two are Flash's economics. A shop is owed its own numbers, not a
// view of Flash's margin.

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

/**
 * Describe the money on one order for its own shop.
 *
 * Takes rows rather than ids so it is pure and testable: the caller does the
 * reading, this decides what any of it means.
 *
 * @param {object}   order        the orders row (needs payment_status, store_commission, commission_rate_applied, subtotal)
 * @param {object?}  payment      the successful payments row, or null
 * @param {object[]} recoveries   store_refund_recoveries rows for this order
 * @returns {object} a store-safe money block
 */
function describeOrderMoney({ order, payment = null, recoveries = [] }) {
  const refunds = describeRecoveries(recoveries);

  if (!order) return { state: STATES.UNAVAILABLE, refunds };

  // Not paid yet. Checked before the split, because an order with no payment
  // has nothing to describe and saying "no split" would read as though the
  // money had arrived and gone somewhere else.
  if (!payment || String(order.payment_status || '').toLowerCase() !== 'paid') {
    return { state: STATES.UNPAID, refunds };
  }

  const metadata = payment.metadata && typeof payment.metadata === 'object' ? payment.metadata : null;
  const split = (metadata && metadata.split) || {};
  const hasSplit = metadata && metadata.split && num(split.store_share_c) !== null;

  // No split recorded: Flash's own stock, or a payment taken before partner
  // stores existed. Nothing settled anywhere but Flash, so there is no store
  // share to report -- and inventing one would be a lie about whose money it
  // is. The stamped commission is still shown if it exists, because that is a
  // real figure about this order either way.
  if (!hasSplit) {
    return {
      state: STATES.NO_SPLIT,
      itemsRand: rand(order.subtotal),
      commissionRand: order.store_commission == null ? null : rand(order.store_commission),
      commissionRate: order.commission_rate_applied == null ? null : Number(order.commission_rate_applied),
      refunds,
    };
  }

  const expectedShareC = num(split.store_share_c);
  const observedShareC = metadata.observed ? num(metadata.observed.subaccount_c) : null;

  // ONE DEFINITION OF "IN DOUBT", and it is not this file's.
  //
  // orderChargeService writes `split_mismatch: !applied.ok` straight from
  // storeSplitService.checkAppliedSplit, and that function already pushes
  // `store_share_differs` whenever the observed subaccount figure is not the
  // share Flash computed. So this flag ALREADY COVERS "observed disagrees
  // with expected" -- re-deriving that comparison here was a second
  // definition of the same thing, free to drift from the one the admin panel
  // and the split_mismatch alert both read. It was removed deliberately.
  //
  // A row written before `observed` existed carries neither key, which is not
  // a disagreement: it is all there ever was (the same fallback
  // storeRefundRecovery makes).
  if (metadata.split_mismatch === true) {
    return { state: STATES.CHECKING, refunds };
  }

  const shareC = metadata.observed && observedShareC !== null ? observedShareC : expectedShareC;

  return {
    state: STATES.PAID,
    itemsRand: fromCents(split.items_c),
    commissionRand: fromCents(split.commission_c),
    // The rate the split actually used. null rather than a guess: the bracket
    // on the screen only renders when this is present.
    commissionRate: num(split.commission_rate),
    shareRand: fromCents(shareC),
    refunds,
  };
}

/**
 * The refund record for this order, in the shop owner's words.
 *
 * Reads store_refund_recoveries, which v54 created and PR 7 writes. Those rows
 * are a RECORD of what Flash is out of pocket for; nothing in Flash ever
 * deducts them from a later payment. The wording therefore promises nothing
 * about how it gets settled -- the recovery method is still an open agreement
 * decision (founder, 2026-12-29), and a screen must not invent one.
 */
function describeRecoveries(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const items = list.map((row) => ({
    amountRand: rand(row.amount),
    status: String(row.status || 'owed'),
    cause: String(row.cause || 'refund'),
  }));
  const owedRand = Math.round(
    items.filter((i) => i.status === 'owed').reduce((sum, i) => sum + i.amountRand, 0) * 100,
  ) / 100;
  return { items, owedRand };
}

// ── WHICH ORDERS COUNT IN A SHOP'S TOTALS ──────────────────────────────────
//
// `payment_status = 'paid'` and nothing else about `status`, which is exactly
// what the existing Analytics screen already used -- so the new week/month
// summary and the tile above it cannot disagree. Two consequences, both
// deliberate and both written down rather than discovered later:
//
//   - A REFUNDED order drops out on its own, because refundService moves
//     payment_status to 'refunded'/'refund_failed'. No clause needed.
//   - A CANCELLED order whose refund has not landed yet still counts. That
//     matches the existing screen and is not changed here.
//
// `is_return_order IS NOT TRUE` is the one addition (FI-407). A return's
// reverse-delivery order is written with payment_status 'paid' and subtotal 0,
// so every return was inflating a shop's order count by one at R0.00. A return
// is not a sale. It stays visible in the Orders list; it leaves the counts and
// the sums only.
const PAID_SALE_SQL = "o.payment_status = 'paid' AND o.is_return_order IS NOT TRUE";

/**
 * Orders, item sales and commission for one store over an inclusive SAST date
 * range, plus how many of those orders are still being checked.
 *
 * orders.created_at is `timestamp` WITHOUT time zone holding UTC digits, so it
 * needs utcRange; store_refund_recoveries.created_at is timestamptz and needs
 * tzRange. Mixing them up moves everything after 22:00 SAST into the
 * neighbouring week -- see utils/sastWindow.js, which is why both expressions
 * come from one place.
 */
function summarySql() {
  return `
    SELECT
      count(*)::int AS orders,
      COALESCE(SUM(o.subtotal), 0) AS item_sales,
      COALESCE(SUM(o.store_commission), 0) AS commission,
      -- The same single flag describeOrderMoney() reads, so a figure here and
      -- the state on the order screen can never disagree.
      count(*) FILTER (WHERE COALESCE((p.metadata ->> 'split_mismatch')::boolean, false))::int AS checking
    FROM orders o
    LEFT JOIN LATERAL (
      SELECT metadata FROM payments
       WHERE order_id = o.id AND status = 'paid'
       ORDER BY created_at DESC LIMIT 1
    ) p ON true
    WHERE o.store_id = $1
      AND ${PAID_SALE_SQL}
      AND ${utcRange('o.created_at', 2, 3)}`;
}

/** Amounts still recorded as owed by this store, over the same SAST range. */
function owedSql() {
  return `
    SELECT COALESCE(SUM(amount), 0) AS owed
      FROM store_refund_recoveries r
     WHERE r.store_id = $1
       AND r.status = 'owed'
       AND ${tzRange('r.created_at', 2, 3)}`;
}

/**
 * Turn the two query results into the numbers the summary shows.
 *
 * The share is item sales less commission -- the same identity the split
 * enforces per order (`storeShareC === itemsC - commissionC`). Orders being
 * checked are excluded from the commission and share totals, because their
 * share is exactly what Flash does not yet know; they stay in the order count
 * and in item sales, which are not in doubt.
 */
function buildSummary({ summaryRow = {}, owedRow = {} } = {}) {
  const orders = Number(summaryRow.orders) || 0;
  const checking = Number(summaryRow.checking) || 0;
  const itemSalesRand = rand(summaryRow.item_sales);
  const commissionRand = rand(summaryRow.commission);
  return {
    orders,
    checking,
    itemSalesRand,
    commissionRand,
    shareRand: Math.round((itemSalesRand - commissionRand) * 100) / 100,
    owedRand: rand(owedRow.owed),
  };
}

module.exports = {
  STATES,
  PAID_SALE_SQL,
  describeOrderMoney,
  describeRecoveries,
  summarySql,
  owedSql,
  buildSummary,
};
