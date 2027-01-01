'use strict';

/**
 * refundParts.js — FI-412 (founder's decisions, 2026-12-31 and 2027-01-01).
 *
 * WHAT A PART REFUND WAS FOR. An admin refunding part of an order says how
 * much of it is goods, how much is delivery and how much is Flash's own
 * goodwill. Only the goods part is money a partner shop ever received, so only
 * the goods part can be owed back by the shop (storeRefundRecovery.js). All
 * three are required, 0 included: an amount nobody explained is exactly what
 * used to be recorded against the shop in full.
 *
 * WHERE IT IS SAVED. In the refund's own row, at the front of
 * payment_refunds.reason, written in the same INSERT as the amount:
 *
 *   admin_partial:goods=100.00,delivery=40.00,goodwill=0.00:One item damaged
 *
 * Three readers depend on that exact shape, so it is built and read only here:
 *   - refundService.finalizeRefund looks for the leading "admin_partial:";
 *   - Return.reconcileRefunding finds an interrupted return's refund with
 *     LIKE 'admin\_%:Return (%', so a colon must come straight before the
 *     admin's own words (without it, that return would be refunded again);
 *   - readSaved() below is anchored to the start and stops at that colon, so
 *     nothing an admin types after it can be mistaken for the split.
 *
 * Pure: no database, no provider. All arithmetic is in integer cents.
 */

const LABELS = Object.freeze({ goods: 'goods', delivery: 'delivery', goodwill: 'Flash goodwill' });

const AMOUNT = /^\d{1,7}(?:\.\d{1,2})?$/;
const SAVED = /^admin_(?:partial|full):goods=(\d+\.\d{2}),delivery=(\d+\.\d{2}),goodwill=(\d+\.\d{2}):([\s\S]*)$/;

const rand = (cents) => (cents / 100).toFixed(2);

function typedCents(part, raw) {
  const text = String(raw ?? '').trim();
  if (text === '') throw new Error(`Fill in the ${LABELS[part]} part (type 0 if none)`);
  if (/^\d+\.\d{3,}$/.test(text)) throw new Error(`The ${LABELS[part]} part can only have rands and cents`);
  if (!AMOUNT.test(text)) throw new Error(`Type the ${LABELS[part]} part as an amount in rand, like 45.00 (0 if none)`);
  return Math.round(Number(text) * 100);
}

/** What the admin typed, in cents. Refuses a missing part: it never guesses. */
function fromTyped({ goods, delivery, goodwill } = {}) {
  const goodsC = typedCents('goods', goods);
  const deliveryC = typedCents('delivery', delivery);
  const goodwillC = typedCents('goodwill', goodwill);
  const totalC = goodsC + deliveryC + goodwillC;
  if (totalC < 1) throw new Error('The refund must be more than R0');
  return { goodsC, deliveryC, goodwillC, totalC };
}

/** The saved text: see the header for who reads it. */
function toSaved(kind, { goodsC, deliveryC, goodwillC }, typedReason) {
  return `${kind}:goods=${rand(goodsC)},delivery=${rand(deliveryC)},goodwill=${rand(goodwillC)}:${typedReason}`;
}

/** The split saved on a refund, or null when that refund has none. */
function readSaved(reason) {
  const m = SAVED.exec(String(reason ?? ''));
  if (!m) return null;
  const cents = (text) => Math.round(Number(text) * 100);
  return { goodsC: cents(m[1]), deliveryC: cents(m[2]), goodwillC: cents(m[3]), typedReason: m[4] };
}

/**
 * Refuses more for goods, or more for delivery, than is left of what the
 * customer paid for that part. Goodwill has no part of its own to run out of:
 * it is held only by the total, like every refund.
 *
 * Says nothing when the parts cannot be known, because refusing on a guess
 * would block an honest refund: an order whose figures don't add up to what
 * was paid, or an earlier refund with no split saved (a cancellation, or one
 * made before FI-412). The total is still checked by the caller either way.
 */
function assertWithinPaid(split, { order, paidC, earlierReasons = [] }) {
  const cents = (value) => Math.round(parseFloat(value) * 100);
  const paid = {
    goods: cents(order.subtotal),
    delivery: cents(order.delivery_fee) - cents(order.premium_discount_applied ?? 0),
  };
  if (paid.goods + paid.delivery !== paidC) return; // also true for NaN
  const earlier = earlierReasons.map(readSaved);
  if (earlier.some((e) => e === null)) return;

  for (const [part, key] of [['goods', 'goodsC'], ['delivery', 'deliveryC']]) {
    const leftC = Math.max(0, paid[part] - earlier.reduce((sum, e) => sum + e[key], 0));
    if (split[key] > leftC) {
      throw new Error(
        `The ${LABELS[part]} part can't be more than R${rand(leftC)} `
        + `(what's left of the R${rand(paid[part])} paid for ${LABELS[part]})`,
      );
    }
  }
}

module.exports = { fromTyped, toSaved, readSaved, assertWithinPaid, rand };
