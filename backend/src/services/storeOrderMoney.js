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
  REFUNDED: 'refunded',
  REFUND_OPEN: 'refund_open',
  RETURN: 'return',
  UNAVAILABLE: 'unavailable',
});

// The payment_status values a refund leaves behind, and what each means to the
// shop (founder's review of PR 13, 2026-12-29). Before this, every one of them
// fell through to UNPAID, so a refunded order told its shop "Not paid yet. The
// breakdown appears once the customer's card payment goes through" -- while the
// refund block sat directly beneath it saying the opposite.
//
//   refunded        the money went back to the customer. Say so plainly.
//   refund_failed   Paystack declined the refund. The shop did nothing wrong
//                   and there is nothing for it to do, so it is told the
//                   refund is not finished, never the word "failed", which
//                   would read as a problem with the shop's own money.
//   refund_pending  Paystack accepted a full refund and the outcome is not in
//                   yet. Same state, same wording, no figures.
//
// These two are their OWN state, not CHECKING: the checking sentence says
// Paystack's record does not match what Flash expected, which is true of a
// mismatched split and false of an unfinished refund (founder, 2026-12-31).
//
// A PARTIAL admin refund is deliberately NOT in this list: refundService
// leaves payment_status at 'paid' for one (the `admin_partial:` branch skips
// the orders UPDATE), so a partially refunded order still reads as `paid` here
// and shows its ORIGINAL share. That is CORRECT BY DESIGN (FI-411, founder,
// 2026-12-31): the shop really was paid that share, and the refund block
// beside it shows what it owes back.
const REFUND_STATUSES = Object.freeze({
  refunded: STATES.REFUNDED,
  refund_failed: STATES.REFUND_OPEN,
  refund_pending: STATES.REFUND_OPEN,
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

  const paymentStatus = String(order.payment_status || '').toLowerCase();

  // A RETURN, checked first and before the payment status, because a return's
  // reverse-delivery order is written with payment_status 'paid', subtotal 0,
  // payment_method 'store_account' and NO card payment row -- so every other
  // branch below would get it wrong. It used to fall through to UNPAID, which
  // told the shop its paid return was waiting for a card payment that is never
  // coming. There is no money on it for the shop either way: Flash carries the
  // reverse delivery.
  if (order.is_return_order === true) {
    return { state: STATES.RETURN, refunds };
  }

  // What a refund left behind. Also before the payment-row check: the payments
  // row of a refunded order is still `status = 'paid'` (refunds live in
  // payment_refunds, and only a STRAY charge's row is restatused), so without
  // this the split branch below would happily show the original share of money
  // that has since gone back to the customer.
  if (REFUND_STATUSES[paymentStatus]) {
    return { state: REFUND_STATUSES[paymentStatus], refunds };
  }

  // Not paid yet. Checked before the split, because an order with no payment
  // has nothing to describe and saying "no split" would read as though the
  // money had arrived and gone somewhere else.
  if (!payment || paymentStatus !== 'paid') {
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

// ── WHICH ORDERS' MONEY IS ACTUALLY KNOWN ──────────────────────────────────
//
// An order is "being checked" -- excluded from the commission and the share,
// kept in the order count and in item sales -- when either is true:
//
//   1. `split_mismatch`, the one existing definition of "in doubt", the same
//      flag describeOrderMoney() reads, so a figure here and the state on the
//      order screen can never disagree; or
//   2. the order is paid but carries NO stamped commission, at a PARTNER
//      store. SUM() reads a NULL as nothing, so such an order used to
//      contribute its full item value to the share and overstate it by exactly
//      Flash's cut (founder's review, 2026-12-29). It is reachable: when the
//      split cannot be recomputed at webhook time -- the subaccount was
//      deactivated, the rate withdrawn -- orderChargeService marks the order
//      paid with `store_commission = COALESCE(store_commission, NULL)`.
//
// `s.is_flash_owned IS NOT TRUE` scopes (2) to partner stores on purpose.
// Flash's OWN shop stamps its commission at COMPLETION, not at payment, so
// every paid-but-not-yet-completed Flash Closet order has a NULL commission as
// a matter of course; without this clause Flash Closet's own screen would
// report most of its week as "being checked", which would be false.
const CHECKING_SQL = `(
        COALESCE((p.metadata ->> 'split_mismatch')::boolean, false)
        OR (o.store_commission IS NULL AND s.is_flash_owned IS NOT TRUE)
      )`;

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
      -- The commission and the share are built ONLY from the orders whose
      -- money is known (see CHECKING_SQL). The two sums must therefore be
      -- filtered THE SAME WAY: filtering the commission alone would leave the
      -- checked order's full item value in the share and overstate it further
      -- than doing nothing at all.
      COALESCE(SUM(o.subtotal) FILTER (WHERE NOT ${CHECKING_SQL}), 0) AS settled_item_sales,
      COALESCE(SUM(o.store_commission) FILTER (WHERE NOT ${CHECKING_SQL}), 0) AS commission,
      -- The rate behind that commission, over the same orders, so it can be
      -- printed beside it. buildSummary decides whether one rate is true.
      MIN(o.commission_rate_applied) FILTER (WHERE NOT ${CHECKING_SQL}) AS min_rate,
      MAX(o.commission_rate_applied) FILTER (WHERE NOT ${CHECKING_SQL}) AS max_rate,
      count(*) FILTER (WHERE o.commission_rate_applied IS NULL AND NOT ${CHECKING_SQL})::int AS unrated,
      count(*) FILTER (WHERE ${CHECKING_SQL})::int AS checking
    FROM orders o
    LEFT JOIN stores s ON s.id = o.store_id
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
 * The commission rate, only if every settled order used the same one. One
 * percentage cannot honestly describe two rates, or an order with none.
 */
function sharedRate({ min_rate: min, max_rate: max, unrated }) {
  if (min == null || max == null || Number(unrated) > 0) return null;
  return Number(min) === Number(max) ? Number(min) : null;
}

/**
 * Turn the two query results into the numbers the summary shows.
 *
 * The share is item sales less commission -- the same identity the split
 * enforces per order (`storeShareC === itemsC - commissionC`) -- but computed
 * over the SETTLED orders only, which is why `settled_item_sales` exists as
 * its own column rather than reusing `item_sales`.
 *
 * Orders being checked are excluded from the commission and the share, because
 * their share is exactly what Flash does not yet know. They stay in the order
 * count and in item sales, which are not in doubt (the founder's condition).
 *
 * So when `checking > 0`, `itemSalesRand - commissionRand` deliberately does
 * NOT equal `shareRand`, and the screen says why in words. That is the honest
 * shape: the alternative, subtracting a commission Flash has not established
 * from item sales it has, prints a share that is wrong by Flash's whole cut on
 * the checked order.
 */
function buildSummary({ summaryRow = {}, owedRow = {} } = {}) {
  const orders = Number(summaryRow.orders) || 0;
  const checking = Number(summaryRow.checking) || 0;
  const itemSalesRand = rand(summaryRow.item_sales);
  const settledItemSalesRand = rand(summaryRow.settled_item_sales);
  const commissionRand = rand(summaryRow.commission);
  return {
    orders,
    checking,
    itemSalesRand,
    // Published so the figures on the screen can be reconciled without
    // guesswork when something is being checked.
    settledItemSalesRand,
    commissionRand,
    commissionRate: sharedRate(summaryRow),
    shareRand: Math.round((settledItemSalesRand - commissionRand) * 100) / 100,
    owedRand: rand(owedRow.owed),
  };
}

module.exports = {
  STATES,
  REFUND_STATUSES,
  PAID_SALE_SQL,
  CHECKING_SQL,
  describeOrderMoney,
  describeRecoveries,
  summarySql,
  owedSql,
  buildSummary,
};
