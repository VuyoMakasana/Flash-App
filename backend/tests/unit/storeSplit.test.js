'use strict';
/**
 * tests/unit/storeSplit.test.js
 *
 * Partner stores Stage 0 PR 7 -- the split at payment time.
 *
 * THE RULE: a partner store's share settles straight into the store's own bank
 * account. Flash receives only its commission and the delivery fee, and a
 * charge that cannot be split safely is REFUSED before any money moves --
 * never charged without a split, never charged on the subaccount's
 * percentage_charge fallback.
 *
 * Every number asserted here was measured against Paystack's real TEST API on
 * 2026-12-27 (design record §7.1), not read from the documentation, which is
 * wrong about the direction of percentage_charge.
 */
const {
  splitForOrder, splitMetadata, checkAppliedSplit, paystackFeeCeilingCents,
  SplitRefusedError, REFUSALS,
} = require('../../src/services/storeSplitService');

const StoreSubaccount = require('../../src/models/StoreSubaccount');

// storeSplitService destructures resolveCommissionRate at load, so the module
// itself is mocked rather than spied on -- the rate is business configuration
// in commission_rates, and these tests are about the arithmetic over it, not
// about resolving it (commissionService has its own tests).
jest.mock('../../src/services/commissionService', () => ({
  resolveCommissionRate: jest.fn(),
  computeCommissionAmount: jest.requireActual('../../src/services/commissionService').computeCommissionAmount,
}));
const commissionService = require('../../src/services/commissionService');

const STORE = 'store-uuid-partner';
const CODE = 'ACCT_partnerstore001';

// A runner whose only job is answering "is this store Flash's own?".
function runner({ flashOwned = false, missing = false } = {}) {
  return {
    query: jest.fn(async () => ({ rows: missing ? [] : [{ id: STORE, is_flash_owned: flashOwned }] })),
  };
}

// Flash's real shape: R190.00 = R100.00 items + R90.00 delivery.
// NUMERIC columns come back from node-postgres as STRINGS, which is how they
// are written here on purpose.
const order = (over = {}) => ({
  id: 'order-1', store_id: STORE,
  subtotal: '100.00', delivery_fee: '90.00', premium_discount_applied: '0.00', total: '190.00',
  ...over,
});

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(StoreSubaccount, 'getActiveCode').mockResolvedValue(CODE);
  // A module mock keeps its call history across tests; the spy above does not.
  commissionService.resolveCommissionRate.mockClear();
  // Production's one active global row: 0.1000, founder-confirmed.
  commissionService.resolveCommissionRate.mockResolvedValue({ id: 'rate-1', rate: 0.1, scopeType: 'global' });
});

describe('the fee floor uses the HIGHEST Paystack rate', () => {
  // Founder decision, 2026-12-27: local cards are 2.9% + R1 and international
  // cards are 3.1% + R1 (both +15% VAT), and Flash cannot know which card will
  // pay until after the charge.
  test('it is computed at 3.1% + R1 + VAT, rounded UP', () => {
    // Paystack itself rounds up: R15.00 was charged R1.66, where a half-cent
    // round would have said R1.65 (measured).
    expect(paystackFeeCeilingCents(19000)).toBe(Math.ceil((0.031 * 19000 + 100) * 1.15)); // 793c
    expect(paystackFeeCeilingCents(1500)).toBe(169);
    expect(paystackFeeCeilingCents(19000)).toBeGreaterThan(749); // the LOCAL fee really charged
  });

  test('THE BRACKET: a cut that clears the local fee but not the international one is REFUSED', async () => {
    // R17.50 of items with no delivery to Flash: the cut is R1.75.
    //   local fee        ceil((2.9% x 1750 + 100) x 1.15) = 174c  -> cut clears it
    //   international    ceil((3.1% x 1750 + 100) x 1.15) = 178c  -> cut does NOT
    // Without this guard the charge would succeed on a local card and silently
    // flip bearer to the store on a foreign one, for that order only.
    const o = order({ subtotal: '17.50', delivery_fee: '0.00', total: '17.50' });
    const localFee = Math.ceil((0.029 * 1750 + 100) * 1.15);
    expect(175).toBeGreaterThanOrEqual(localFee);          // fine at 2.9%
    expect(175).toBeLessThan(paystackFeeCeilingCents(1750)); // refused at 3.1%

    await expect(splitForOrder(runner(), o)).rejects.toMatchObject({
      code: REFUSALS.BELOW_FEE_FLOOR,
    });
  });
});

describe('the amount rule', () => {
  test('R190.00 = R100 items + R90 delivery: Flash R100.00, store exactly R90.00', async () => {
    const split = await splitForOrder(runner(), order());
    expect(split.params).toEqual({
      subaccount: CODE,
      transaction_charge: 10000, // 10% of items (1000) + the whole delivery (9000)
      bearer: 'account',         // sent explicitly: the fee is Flash's
    });
    expect(split.expected.storeShareC).toBe(9000);
    expect(split.expected.commissionC).toBe(1000);
    // The store gets items minus commission, to the cent.
    expect(split.expected.storeShareC).toBe(split.expected.itemsC - split.expected.commissionC);
  });

  test('Flash Premium (25% off delivery) comes out of FLASH\'s share, never the store\'s', async () => {
    // R100 items + R65 delivery, premium takes R16.25 off the delivery.
    const o = order({ subtotal: '100.00', delivery_fee: '65.00', premium_discount_applied: '16.25', total: '148.75' });
    const split = await splitForOrder(runner(), o);
    // Flash's cut absorbs the whole discount: 1000 + (6500 - 1625).
    expect(split.params.transaction_charge).toBe(5875);
    // The store is untouched by it.
    expect(split.expected.storeShareC).toBe(9000);
  });

  test('a store-funded promotion is already in the item prices, so commission follows them down', async () => {
    // The store ran 20% off: subtotal is already R80.00.
    const o = order({ subtotal: '80.00', delivery_fee: '90.00', total: '170.00' });
    const split = await splitForOrder(runner(), o);
    expect(split.expected.commissionC).toBe(800);   // 10% of what was actually charged
    expect(split.expected.storeShareC).toBe(7200);
  });

  test('the commission is one half-up rounding at the cent', async () => {
    // R10.05 of items at 10% = 100.5c -> 101c.
    const o = order({ subtotal: '10.05', delivery_fee: '90.00', total: '100.05' });
    const split = await splitForOrder(runner(), o);
    expect(split.expected.commissionC).toBe(101);
    expect(split.expected.storeShareC).toBe(1005 - 101);
    expect(split.params.transaction_charge).toBe(101 + 9000);
  });

  test('a rate other than 10% is honoured -- it is configuration, not a constant', async () => {
    commissionService.resolveCommissionRate.mockResolvedValue({ id: 'rate-promo', rate: 0.05, scopeType: 'promotional' });
    const split = await splitForOrder(runner(), order());
    expect(split.expected.commissionC).toBe(500);
    expect(split.params.transaction_charge).toBe(9500);
    expect(split.expected.commissionRate).toBe(0.05);
    expect(split.expected.commissionRateId).toBe('rate-promo');
  });
});

describe('Flash Closet and Flash-owned shops are untouched', () => {
  test('a Flash-owned store gets NO split at all', async () => {
    expect(await splitForOrder(runner({ flashOwned: true }), order())).toBeNull();
    // Nothing was even looked up for it.
    expect(StoreSubaccount.getActiveCode).not.toHaveBeenCalled();
    expect(commissionService.resolveCommissionRate).not.toHaveBeenCalled();
  });

  test('an order with no store at all is not a refusal -- it is simply not a partner order', async () => {
    expect(await splitForOrder(runner(), order({ store_id: null }))).toBeNull();
  });

  test('a store row that does not exist IS a refusal -- never an assumption', async () => {
    await expect(splitForOrder(runner({ missing: true }), order()))
      .rejects.toMatchObject({ code: REFUSALS.STORE_MISSING });
  });
});

describe('the guards: refuse before charging, never fall back', () => {
  test('no active subaccount: the store has nowhere to be paid', async () => {
    StoreSubaccount.getActiveCode.mockResolvedValue(null);
    await expect(splitForOrder(runner(), order()))
      .rejects.toMatchObject({ code: REFUSALS.NO_SUBACCOUNT });
  });

  test('no active commission rate: refused here, even though completion tolerates it', async () => {
    commissionService.resolveCommissionRate.mockResolvedValue(null);
    await expect(splitForOrder(runner(), order()))
      .rejects.toMatchObject({ code: REFUSALS.NO_RATE });
  });

  test('a total that does not reconcile is refused before anything is computed from it', async () => {
    await expect(splitForOrder(runner(), order({ total: '200.00' })))
      .rejects.toMatchObject({ code: REFUSALS.TOTAL_MISMATCH });
  });

  test('a 100% store promotion (store share R0.00) is REFUSED, not charged unsplit', async () => {
    // Items free, delivery R90: Flash's cut would be the whole total.
    const o = order({ subtotal: '0.00', delivery_fee: '90.00', total: '90.00' });
    await expect(splitForOrder(runner(), o))
      .rejects.toMatchObject({ code: REFUSALS.CHARGE_OUT_OF_RANGE });
  });

  test('a zero cut is refused -- Paystack silently makes the STORE pay the fee on one', async () => {
    // Measured: transaction_charge 0 came back with bearer 'subaccount'.
    commissionService.resolveCommissionRate.mockResolvedValue({ id: 'r', rate: 0, scopeType: 'global' });
    const o = order({ subtotal: '100.00', delivery_fee: '0.00', total: '100.00' });
    await expect(splitForOrder(runner(), o))
      .rejects.toMatchObject({ code: REFUSALS.CHARGE_OUT_OF_RANGE });
  });

  test.each([
    ['subtotal', { subtotal: null }],
    ['delivery_fee', { delivery_fee: null }],
    ['total', { total: 'not a number' }],
  ])('an unreadable %s is refused, never treated as zero', async (_label, over) => {
    await expect(splitForOrder(runner(), order(over)))
      .rejects.toMatchObject({ code: REFUSALS.BAD_AMOUNT });
  });

  test('a null premium discount really is zero -- that one is not an error', async () => {
    const split = await splitForOrder(runner(), order({ premium_discount_applied: null }));
    expect(split.params.transaction_charge).toBe(10000);
  });

  test('a refusal is an Error with a code, and says nothing about the customer', async () => {
    StoreSubaccount.getActiveCode.mockResolvedValue(null);
    const err = await splitForOrder(runner(), order()).catch((e) => e);
    expect(err).toBeInstanceOf(SplitRefusedError);
    expect(err.code).toBe(REFUSALS.NO_SUBACCOUNT);
    expect(err.message).not.toMatch(/@|\+27/);
  });
});

describe('what is recorded on the payment', () => {
  test('cents and the subaccount code only -- never an account number, a bank or a name', async () => {
    const split = await splitForOrder(runner(), order());
    const meta = splitMetadata(split.expected);
    expect(meta).toEqual({
      store_id: STORE, subaccount_code: CODE,
      items_c: 10000, delivery_c: 9000, premium_c: 0, total_c: 19000,
      commission_c: 1000, commission_rate: 0.1,
      store_share_c: 9000, transaction_charge_c: 10000,
    });
    const asText = JSON.stringify(meta);
    expect(asText).not.toMatch(/account_number|bank|business_name|last4/i);
  });
});

describe('the after-payment check', () => {
  // Exactly what the real API returned for this charge on 2026-12-27:
  // the three amounts are NUMBERS, the params are STRINGS.
  const feesSplit = {
    paystack: 749, integration: 9251, subaccount: 9000,
    params: { bearer: 'account', transaction_charge: '10000', percentage_charge: '10' },
  };
  const expected = {
    storeId: STORE, subaccountCode: CODE, itemsC: 10000, deliveryC: 9000, premiumC: 0,
    totalC: 19000, commissionC: 1000, storeShareC: 9000, transactionChargeC: 10000,
  };
  const check = (over = {}) => checkAppliedSplit({
    feesSplit, appliedSubaccountCode: CODE, expected, storeCodes: [CODE], ...over,
  });

  test('the real response passes, and the observed cents are kept', () => {
    const result = check();
    expect(result.ok).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.observed).toEqual({
      paystack_c: 749, integration_c: 9251, subaccount_c: 9000,
      sent_transaction_charge_c: 10000, bearer: 'account', subaccount_code: CODE,
    });
  });

  test('bearer flipped to the subaccount is caught -- the trap Paystack sets silently', () => {
    const flipped = {
      paystack: 749, integration: 500, subaccount: 17751,
      params: { bearer: 'subaccount', transaction_charge: '500', percentage_charge: '10' },
    };
    const result = check({ feesSplit: flipped });
    expect(result.ok).toBe(false);
    expect(result.reasons).toEqual(expect.arrayContaining([
      'transaction_charge_differs', 'bearer_not_account', 'store_share_differs',
    ]));
  });

  test('a store paid the wrong amount is caught', () => {
    const wrong = { ...feesSplit, subaccount: 8000 };
    expect(check({ feesSplit: wrong }).reasons).toContain('store_share_differs');
  });

  test('no split applied at all is caught -- the not-sticky retry', () => {
    const result = check({ feesSplit: null });
    expect(result.ok).toBe(false);
    expect(result.reasons).toEqual(['no_split_applied']);
  });

  test('money that went to another store\'s account is caught', () => {
    const result = check({ appliedSubaccountCode: 'ACCT_someoneelse', storeCodes: [CODE] });
    expect(result.reasons).toContain('subaccount_not_this_store');
  });

  test('a SUPERSEDED code of this same store is accepted -- a bank change mid-payment is legitimate', () => {
    const result = check({
      appliedSubaccountCode: 'ACCT_oldaccount', storeCodes: [CODE, 'ACCT_oldaccount'],
    });
    expect(result.ok).toBe(true);
  });

  // Founder review of PR 7 (2026-12-28). The caller reads the store's codes on
  // its own pool connection; when that read fails it used to pass an empty
  // list, which made check 5 report every healthy payment as paid to the wrong
  // store -- a false money alarm on a perfectly good split.
  test('UNKNOWN codes do not fake a wrong-store mismatch', () => {
    const result = check({ appliedSubaccountCode: CODE, storeCodes: [], codesKnown: false });
    expect(result.ok).toBe(true);
    expect(result.reasons).not.toContain('subaccount_not_this_store');
  });

  test('but a MISSING code is still caught, because that needs no lookup', () => {
    const result = check({ appliedSubaccountCode: null, storeCodes: [], codesKnown: false });
    expect(result.reasons).toContain('subaccount_not_this_store');
  });

  test('and an empty list that really IS empty still catches a wrong store', () => {
    const result = check({ appliedSubaccountCode: 'ACCT_someoneelse', storeCodes: [], codesKnown: true });
    expect(result.reasons).toContain('subaccount_not_this_store');
  });

  test('Flash keeping the wrong amount is caught', () => {
    const wrong = { ...feesSplit, integration: 9000 }; // should be 10000 - 749
    expect(check({ feesSplit: wrong }).reasons).toContain('flash_share_differs');
  });
});
