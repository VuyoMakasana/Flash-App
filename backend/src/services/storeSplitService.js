'use strict';

/**
 * storeSplitService.js — partner stores, Stage 0 PR 7.
 *
 * THE RULE THIS EXISTS FOR: Flash never receives, holds or pays out a partner
 * store's money. A partner store's share of a card payment settles STRAIGHT
 * INTO THE STORE'S OWN BANK ACCOUNT, as a Paystack transaction split against
 * the store's own subaccount (registered in PR 6). Flash receives only its
 * commission and the delivery fee.
 *
 * This service owns the arithmetic and the refusals. It moves no money and
 * calls no provider: it returns the three fields a charge must carry, or it
 * refuses. paystackService attaches them; orderChargeService checks afterwards
 * that Paystack really applied them.
 *
 * ── WHAT WAS PROVEN AGAINST PAYSTACK'S REAL TEST API (2026-12-27) ───────────
 * Every rule below is a measured fact, not a reading of the documentation
 * (which is wrong about the first one). Full numbers in
 * docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md §7.1.
 *
 *  1. `transaction_charge` is what the MAIN account (Flash) keeps, in cents,
 *     and it COMPLETELY OVERRIDES the subaccount's percentage_charge.
 *       R190.00 total, transaction_charge 10000 -> Paystack R7.49,
 *       Flash R92.51, store exactly R90.00.
 *  2. `bearer: 'account'` puts the Paystack fee on Flash.
 *  3. THE TRAP. If `transaction_charge` is even ONE CENT below the Paystack
 *     fee, Paystack SILENTLY OVERRIDES bearer to 'subaccount' and the STORE
 *     pays the whole fee:
 *       cut R7.48, fee R7.49 -> bearer came back 'subaccount', store short by
 *       the full R7.49; cut R7.49 -> bearer 'account', store exact.
 *     Hence FEE FLOOR below, and hence the after-payment bearer check.
 *  4. `transaction_charge: 0` does the same thing (store pays the fee), and
 *     `transaction_charge > amount` is refused outright ("Invalid split
 *     transaction values"). So the range is checked STRICTLY.
 *  5. A split is NOT STICKY: a saved-card charge with the fields omitted
 *     comes back with fees_split null and no subaccount -- Flash would keep
 *     everything. Every charge, including every retry, must carry them.
 *  6. An unknown or DEACTIVATED subaccount code is refused by Paystack (400 /
 *     404), never charged without a split -- so PR 6's deactivate-on-bank-
 *     change cannot silently divert a store's money to Flash.
 *
 * ── THE AMOUNT RULE ─────────────────────────────────────────────────────────
 *   transaction_charge = commission on the items + the delivery the customer
 *                        actually paid
 *   store's share      = items - commission, exactly
 *
 * Flash-funded discounts therefore come out of FLASH's share, never the
 * store's: Flash Premium's 25% off delivery reduces the total and the cut by
 * the same number of cents, and `storeShareC === itemsC - commissionC` is
 * asserted on every charge. A store-funded discount (store_promotions'
 * discount_percent) has already reduced the item prices before `subtotal`, so
 * commission is taken on what the store actually charged.
 *
 * All arithmetic is in INTEGER CENTS. The money columns are NUMERIC, which
 * node-postgres hands back as STRINGS ("190.00"), so every one of them goes
 * through toCents() -- never `a + b` on the raw values.
 */

const { resolveCommissionRate } = require('./commissionService');
const StoreSubaccount = require('../models/StoreSubaccount');

// Paystack South Africa, inc VAT. THE INTERNATIONAL RATE IS USED ON PURPOSE
// (founder decision, 2026-12-27): local cards are 2.9% + R1 and international
// cards are 3.1% + R1, and Flash cannot know which card will be used until
// after the charge. A cut that clears the local fee but not the international
// one would flip `bearer` to the store the moment a foreign card paid --
// silently, and only for that order. The floor is therefore computed at the
// HIGHEST rate Paystack can charge, so the fee is on Flash whatever card
// arrives. The real fee observed is always <= this floor.
const PAYSTACK_FEE_PERCENT_MAX = 0.031;   // international card rate
const PAYSTACK_FEE_FLAT_CENTS = 100;      // R1.00
const PAYSTACK_FEE_VAT = 1.15;            // 15% VAT, charged on the fee

/**
 * The most Paystack can take in fees on a charge of this size, in cents.
 * Rounded UP: Paystack itself rounds up (R15.00 -> R1.66, where a half-cent
 * round would have said R1.65, measured 2026-12-27), and a floor that
 * under-estimates by one cent is exactly the trap in note 3 above.
 */
function paystackFeeCeilingCents(totalC) {
  return Math.ceil((PAYSTACK_FEE_PERCENT_MAX * totalC + PAYSTACK_FEE_FLAT_CENTS) * PAYSTACK_FEE_VAT);
}

// Why a charge was refused. The customer never sees these; they go to the
// founder alert and the log.
const REFUSALS = Object.freeze({
  NO_STORE: 'no_store_on_order',
  STORE_MISSING: 'store_row_missing',
  NO_SUBACCOUNT: 'store_has_no_active_subaccount',
  NO_RATE: 'no_active_commission_rate',
  BAD_AMOUNT: 'order_amount_unreadable',
  TOTAL_MISMATCH: 'total_does_not_reconcile',
  CHARGE_OUT_OF_RANGE: 'flash_cut_outside_0_to_total',
  BELOW_FEE_FLOOR: 'flash_cut_below_paystack_fee',
  SHARE_MISMATCH: 'store_share_is_not_items_less_commission',
});

class SplitRefusedError extends Error {
  constructor(code, detail = null) {
    super(`Partner-store split refused: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'SplitRefusedError';
    this.code = code;
    this.detail = detail;
  }
}

// Plain words, nothing technical, and it says plainly that no money moved.
const CUSTOMER_REFUSAL_MESSAGE =
  "We can't take payment for this order right now. Nothing has been charged. "
  + 'Please try again shortly, or contact Flash support.';

/**
 * A NUMERIC column (or a number) to integer cents. Refuses anything that is
 * not a finite number -- it must never quietly become 0, because a zero
 * delivery fee or a zero total is exactly the shape that mis-pays a store.
 * null/undefined is accepted ONLY for premium_discount_applied, via
 * `allowNull`, where "no discount" really is zero.
 */
function toCents(value, label, { allowNull = false } = {}) {
  if (value == null) {
    if (allowNull) return 0;
    throw new SplitRefusedError(REFUSALS.BAD_AMOUNT, `${label} is null`);
  }
  const n = typeof value === 'number' ? value : parseFloat(value);
  if (!Number.isFinite(n)) throw new SplitRefusedError(REFUSALS.BAD_AMOUNT, `${label} is not a number`);
  const cents = Math.round(n * 100);
  if (!Number.isSafeInteger(cents)) throw new SplitRefusedError(REFUSALS.BAD_AMOUNT, `${label} is out of range`);
  return cents;
}

/**
 * Is this order's store one of Flash's own? Flash Closet and every other
 * Flash-owned shop keep today's path exactly: no subaccount, no
 * transaction_charge, no bearer, nothing added to the request at all.
 *
 * stores.is_flash_owned is NOT NULL DEFAULT false (v54), so there is no third
 * state. A missing store row is a refusal, not an assumption -- guessing
 * "Flash's own" there would hand a partner store's money to Flash.
 */
async function storeOwnership(runner, storeId) {
  const result = await runner.query('SELECT id, is_flash_owned FROM stores WHERE id = $1', [storeId]);
  if (!result.rows.length) throw new SplitRefusedError(REFUSALS.STORE_MISSING, storeId);
  return result.rows[0].is_flash_owned === true;
}

/**
 * The split for one order, or null when no split applies.
 *
 * @returns {Promise<null | {
 *   params: { subaccount: string, transaction_charge: number, bearer: 'account' },
 *   expected: { itemsC, deliveryC, premiumC, totalC, commissionC, storeShareC,
 *               transactionChargeC, feeCeilingC, commissionRate, commissionRateId,
 *               subaccountCode, storeId }
 * }>}
 *   null  = a Flash-owned store: charge exactly as before, no split fields.
 * @throws {SplitRefusedError} the charge must be REFUSED before any money
 *   moves. Never falls back to charging without a split, and never falls back
 *   to the subaccount's percentage_charge.
 */
async function splitForOrder(runner, order) {
  if (!order) throw new SplitRefusedError(REFUSALS.NO_STORE, null);

  // No store on the order: no split, and NOT a refusal.
  //
  // A partner-store order always has one -- Order.create derives store_id from
  // the same FOR UPDATE-locked inventory rows that validate the prices, and it
  // refuses the whole basket if that store has no coordinates. So a null here
  // is a legacy order from before stores were attached, which cannot be a
  // partner-store order. Refusing those would break ordinary Flash orders to
  // guard against a state that cannot exist.
  if (!order.store_id) return null;

  if (await storeOwnership(runner, order.store_id)) return null; // Flash's own: unchanged

  // ── the numbers, all in cents ──────────────────────────────────────────
  const itemsC = toCents(order.subtotal, 'subtotal');
  const deliveryC = toCents(order.delivery_fee, 'delivery_fee');
  const premiumC = toCents(order.premium_discount_applied, 'premium_discount_applied', { allowNull: true });
  const totalC = toCents(order.total, 'total');

  // Guard 4: the order's own total must reconcile. If it does not, something
  // upstream is wrong and a split computed from it would be wrong too.
  if (totalC !== itemsC + deliveryC - premiumC) {
    throw new SplitRefusedError(
      REFUSALS.TOTAL_MISMATCH,
      `total ${totalC} != items ${itemsC} + delivery ${deliveryC} - premium ${premiumC}`,
    );
  }

  // Guard 3: the rate is business configuration (commission_rates), never a
  // constant. No active rate means REFUSE -- unlike the completion path,
  // which may leave the stamp for later, a charge cannot be split without it.
  const rate = await resolveCommissionRate(runner, order.store_id);
  if (!rate) throw new SplitRefusedError(REFUSALS.NO_RATE, order.store_id);

  // One Math.round, half-up, on an integer number of cents -- the same value
  // commissionService.computeCommissionAmount produces in rands, so the split
  // and the stamped store_commission are the same number by construction.
  const commissionC = Math.round(itemsC * rate.rate);
  const transactionChargeC = commissionC + (deliveryC - premiumC);
  const storeShareC = totalC - transactionChargeC;

  // Guard 2: the store must have somewhere to be paid.
  const subaccountCode = await StoreSubaccount.getActiveCode(order.store_id);
  if (!subaccountCode) throw new SplitRefusedError(REFUSALS.NO_SUBACCOUNT, order.store_id);

  // Guard 5: strictly inside the total. 0 would make the store pay the fee;
  // == total means the store is owed nothing (a 100% store promotion), which
  // the founder decided to refuse rather than charge unsplit (2026-12-27).
  if (!(transactionChargeC > 0 && transactionChargeC < totalC)) {
    throw new SplitRefusedError(
      REFUSALS.CHARGE_OUT_OF_RANGE,
      `cut ${transactionChargeC} of total ${totalC}`,
    );
  }

  // Guard 6: the fee floor (note 3). At or above it, bearer stays 'account'.
  const feeCeilingC = paystackFeeCeilingCents(totalC);
  if (transactionChargeC < feeCeilingC) {
    throw new SplitRefusedError(
      REFUSALS.BELOW_FEE_FLOOR,
      `cut ${transactionChargeC} < fee ceiling ${feeCeilingC} on total ${totalC}`,
    );
  }

  // Guard 7: the whole point, restated as arithmetic.
  if (storeShareC !== itemsC - commissionC) {
    throw new SplitRefusedError(
      REFUSALS.SHARE_MISMATCH,
      `store share ${storeShareC} != items ${itemsC} - commission ${commissionC}`,
    );
  }

  return {
    params: {
      subaccount: subaccountCode,
      transaction_charge: transactionChargeC,
      bearer: 'account',
    },
    expected: {
      storeId: order.store_id,
      subaccountCode,
      itemsC,
      deliveryC,
      premiumC,
      totalC,
      commissionC,
      storeShareC,
      transactionChargeC,
      feeCeilingC,
      commissionRate: rate.rate,
      commissionRateId: rate.id,
    },
  };
}

/**
 * What goes into payments.metadata. Cents only, plus the subaccount code --
 * never the account number, the bank or the store's name.
 *
 * WHO READS IT BACK (corrected in Stage 0 PR 13). This used to say that no API
 * response reads a payments row and only the admin panel does. That stopped
 * being true when the store portal gained the money block on an order:
 * services/storeOrderMoney.js reads this metadata and serves part of it to the
 * shop it belongs to.
 *
 * What it serves is items_c, commission_c, commission_rate, store_share_c and
 * observed.subaccount_c -- the shop's own numbers. The subaccount code, the
 * transaction charge, the bearer and Flash's own paystack_c/integration_c
 * figures still never leave the server.
 *
 * THAT IS ENFORCED BY CONSTRUCTION, NOT BY A LIST. Every response in
 * storeOrderMoney is built field by field and nothing spreads this object, so
 * a key added here is private by default: publishing it takes a new line in a
 * return statement, which shows up in review and fails that service's response
 * tests until it is meant. (It briefly had an allow-list as well, described as
 * the privacy boundary; a mutation check proved the list decorative -- adding
 * `subaccount_code` to it changed no response -- so it was removed rather than
 * left to give false cover. See that file's header.)
 */
function splitMetadata(expected) {
  return {
    store_id: expected.storeId,
    subaccount_code: expected.subaccountCode,
    items_c: expected.itemsC,
    delivery_c: expected.deliveryC,
    premium_c: expected.premiumC,
    total_c: expected.totalC,
    commission_c: expected.commissionC,
    commission_rate: expected.commissionRate,
    store_share_c: expected.storeShareC,
    transaction_charge_c: expected.transactionChargeC,
  };
}

/**
 * After the money has been taken: did Paystack apply the split we sent?
 *
 * Paystack echoes what we sent in fees_split.params, so the comparison is
 * against its own record rather than against anything we remember. The three
 * amounts come back as NUMBERS and the params as STRINGS (measured), so every
 * value goes through Number().
 *
 * This NEVER refuses a payment -- the money is already taken, and refusing
 * would strand the customer. A mismatch raises an alert and flags the order.
 *
 * @param {object} feesSplit  verify/webhook `data.fees_split`
 * @param {string|null} appliedSubaccountCode  verify/webhook `data.subaccount.subaccount_code`
 * @param {object} expected  from splitForOrder
 * @param {string[]} storeCodes  every subaccount code this store has ever had
 * @returns {{ ok: boolean, reasons: string[], observed: object }}
 */
function checkAppliedSplit({ feesSplit, appliedSubaccountCode, expected, storeCodes = [], codesKnown = true }) {
  const reasons = [];
  const num = (v) => (v == null ? null : Number(v));

  if (!feesSplit) {
    return {
      ok: false,
      reasons: ['no_split_applied'],
      observed: { subaccount_code: appliedSubaccountCode || null },
    };
  }

  const paystackC = num(feesSplit.paystack);
  const integrationC = num(feesSplit.integration);
  const subaccountC = num(feesSplit.subaccount);
  const params = feesSplit.params || {};
  const sentChargeC = num(params.transaction_charge);
  const bearer = params.bearer || null;

  const observed = {
    paystack_c: paystackC,
    integration_c: integrationC,
    subaccount_c: subaccountC,
    sent_transaction_charge_c: sentChargeC,
    bearer,
    subaccount_code: appliedSubaccountCode || null,
  };

  // 1. Paystack's record of what we sent must be what we computed.
  if (sentChargeC !== expected.transactionChargeC) reasons.push('transaction_charge_differs');
  // 2. The fee must be on Flash -- the one Paystack silently overrides.
  if (bearer !== 'account') reasons.push('bearer_not_account');
  // 3. The store got exactly items minus commission.
  if (subaccountC !== expected.storeShareC) reasons.push('store_share_differs');
  // 4. Flash kept its cut less the fee.
  if (Number.isFinite(paystackC) && Number.isFinite(integrationC)
      && integrationC !== expected.transactionChargeC - paystackC) {
    reasons.push('flash_share_differs');
  }
  // 5. The money went to an account belonging to THIS store. A bank change
  //    between the charge and the webhook is legitimate (the code we charged
  //    is then the superseded one), so every code this store has ever had is
  //    accepted -- but nothing else is.
  //
  //    `codesKnown: false` means the caller could not read the list at all.
  //    Unknown is not the same as wrong: checking against an empty list would
  //    report every healthy payment as paid to the wrong store, so the check
  //    is skipped and the caller logs why. An absent code is still reported,
  //    because that comes from the payload itself and needs no lookup.
  if (!appliedSubaccountCode) {
    reasons.push('subaccount_not_this_store');
  } else if (codesKnown && !storeCodes.includes(appliedSubaccountCode)) {
    reasons.push('subaccount_not_this_store');
  }

  return { ok: reasons.length === 0, reasons, observed };
}

module.exports = {
  splitForOrder,
  splitMetadata,
  checkAppliedSplit,
  paystackFeeCeilingCents,
  SplitRefusedError,
  REFUSALS,
  CUSTOMER_REFUSAL_MESSAGE,
  PAYSTACK_FEE_PERCENT_MAX,
  PAYSTACK_FEE_FLAT_CENTS,
  PAYSTACK_FEE_VAT,
};
