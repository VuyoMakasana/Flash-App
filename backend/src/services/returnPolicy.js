'use strict';

/**
 * returnPolicy.js — PR G2 (#108)
 *
 * The live Terms, Part B (flashdelivery.co.za/terms, read 2026-11-28), as
 * pure rules with no database access, so every rule can be tested directly.
 *
 *   Change of mind: within 7 days of delivery. The customer pays the return
 *     collection fee, shown before they confirm. The item price is refunded
 *     after inspection, less that fee. The delivery fee is not refunded. The
 *     B2 conditions and the B3 hygiene exclusions apply.
 *   Wrong item / damaged on arrival: reported with photos, ideally within 48
 *     hours (a guideline, not a cut-off: later reports are flagged for the
 *     admin, never refused). Flash pays the collection. A full refund,
 *     including the delivery fee, or a replacement.
 *   Faulty (a defect that appears later): within 6 months of delivery, with
 *     photos, reviewed by an admin. Flash pays the collection. Repair,
 *     replacement or refund (the customer chooses, as the CPA allows).
 *
 * Time windows are worked out in Postgres (`delivered_at + interval '6
 * months'` handles month ends correctly); this file receives the results.
 */

const RETURN_TYPES = ['change_of_mind', 'wrong_item', 'damaged', 'faulty'];

const RESOLUTIONS_BY_TYPE = {
  change_of_mind: ['refund'],
  wrong_item: ['refund', 'replacement'],
  damaged: ['refund', 'replacement'],
  faulty: ['repair', 'replacement', 'refund'],
};

const MAX_PHOTOS = 5;
const PHOTOS_REQUIRED = { change_of_mind: false, wrong_item: true, damaged: true, faulty: true };

// B3, the items that can never be returned for a change of mind (only if
// wrong or faulty): underwear and lingerie; earrings and body jewellery.
// Matched on the product's name and category, whole words only.
const HYGIENE_EXCLUDED = /\b(underwear|lingerie|bras?|bralettes?|panty|panties|briefs|boxers|boxer\s+(shorts|briefs)|thongs?|g-?strings?|knickers|earrings?|piercings?|body\s*jewel(le)?ry)\b/i;

// B3, the items that can be returned for a change of mind only in some
// conditions, which inspection checks: swimwear (hygiene strip still on),
// beauty and fragrance (unopened), made or altered to the customer's
// instructions (never). Shown to the customer as a note, never blocked here:
// blocking all swimwear would be stricter than the Terms.
const HYGIENE_CONDITIONAL = [
  { re: /\b(swim\s*wear|swimsuits?|bikinis?|swim\s*(shorts|trunks)|one-?piece)\b/i, note: 'Swimwear can only be returned with the hygiene strip still in place.' },
  { re: /\b(perfumes?|fragrances?|colognes?|eau\s+de|make-?up|cosmetics?|lipsticks?|mascara|beauty)\b/i, note: 'Beauty and fragrance products can only be returned unopened.' },
  { re: /\b(custom(ised|ized)?|personali[sz]ed|made[\s-]to[\s-](order|measure)|monogram(med)?)\b/i, note: 'Items made or altered to your instructions can only be returned if wrong or faulty.' },
];

function hygieneFor(item) {
  const text = `${item.product_name || ''} ${item.category || ''}`;
  return {
    excluded: HYGIENE_EXCLUDED.test(text),
    note: (HYGIENE_CONDITIONAL.find((c) => c.re.test(text)) || {}).note || null,
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * @param {string} type
 * @param {{ changeOfMindOpen: boolean, claimOpen: boolean, reportedSoon: boolean }} windows
 */
function eligibility(type, windows) {
  if (!RETURN_TYPES.includes(type)) return { allowed: false, reason: 'Choose a valid reason for the return.' };
  if (type === 'change_of_mind') {
    return windows.changeOfMindOpen
      ? { allowed: true }
      : { allowed: false, reason: 'Change-of-mind returns close 7 days after delivery.' };
  }
  if (type === 'faulty') {
    return windows.claimOpen
      ? { allowed: true, reportedLate: false }
      : { allowed: false, reason: 'Faulty-item claims close 6 months after delivery.' };
  }
  // Wrong or damaged: "ideally within 48 hours" (B1), with no outer limit
  // (founder decision FI-155, second review of #109): never refused for
  // lateness; after 48 hours it is flagged for the admin.
  return { allowed: true, reportedLate: !windows.reportedSoon };
}

// Who pays the collection: the customer for a change of mind (the distance-
// based fee, the same calculation as the delivery fee); Flash otherwise.
function collectionFeeFor(type, distanceFee) {
  return type === 'change_of_mind' ? round2(Number(distanceFee) || 0) : 0;
}

// What goes back to the customer if the return is approved (B4).
//   change of mind: the item price, less the collection fee; the delivery fee
//     is not refunded;
//   wrong / damaged / faulty, refund chosen: the item price plus the delivery
//     fee, no collection fee;
//   replacement or repair: no money.
function refundAmountFor({ type, resolution, itemsSubtotal, deliveryFee, collectionFee }) {
  const items = round2(Number(itemsSubtotal) || 0);
  if (type === 'change_of_mind') return round2(Math.max(0, items - (Number(collectionFee) || 0)));
  if (resolution === 'refund') return round2(items + (Number(deliveryFee) || 0));
  return 0;
}

// The other way round (FI-412): what a saved refund amount is made of, and the
// value of the goods that came back. A partner shop owes its share of those
// goods, the collection fee included (founder, 2027-01-01): the fee pays for
// Flash's trip, and the shop has its stock again.
function refundPartsFor({ type, refundAmount, collectionFee, deliveryFee }) {
  const delivery = type === 'change_of_mind' ? 0 : round2(Number(deliveryFee) || 0);
  const goods = round2((Number(refundAmount) || 0) - delivery);
  return {
    parts: { goods: goods.toFixed(2), delivery: delivery.toFixed(2), goodwill: '0.00' },
    returnedGoods: round2(goods + (Number(collectionFee) || 0)),
  };
}

function resolutionAllowed(type, resolution) {
  return (RESOLUTIONS_BY_TYPE[type] || []).includes(resolution);
}

module.exports = {
  RETURN_TYPES,
  RESOLUTIONS_BY_TYPE,
  MAX_PHOTOS,
  PHOTOS_REQUIRED,
  hygieneFor,
  eligibility,
  collectionFeeFor,
  refundAmountFor,
  refundPartsFor,
  resolutionAllowed,
};
