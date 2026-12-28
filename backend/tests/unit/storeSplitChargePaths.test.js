'use strict';
/**
 * tests/unit/storeSplitChargePaths.test.js
 *
 * Partner stores Stage 0 PR 7 -- WHAT IS ACTUALLY SENT TO PAYSTACK, on every
 * card path.
 *
 * The split is not a property of the store or of the saved card: it is three
 * fields on one charge. Measured against the real test API on 2026-12-27, a
 * charge_authorization sent WITHOUT them comes back with fees_split null and
 * no subaccount -- Flash would quietly keep the store's share. So what matters
 * is the request body itself, which is what these tests assert:
 *
 *   - a partner-store order carries subaccount + transaction_charge +
 *     bearer: 'account' on the hosted-checkout call AND on the saved-card
 *     call;
 *   - a retry (a fresh reference after the 2-minute supersede) carries them
 *     again -- they are recomputed, never remembered;
 *   - a FLASH-OWNED order's body has none of the three keys at all -- not set
 *     to null, absent -- so Flash Closet's charges are byte-for-byte what they
 *     were before this feature;
 *   - a refused split means NOTHING is sent to Paystack.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/commissionService', () => ({
  resolveCommissionRate: jest.fn().mockResolvedValue({ id: 'rate-1', rate: 0.1, scopeType: 'global' }),
  computeCommissionAmount: jest.fn(),
}));

const pool = require('../../src/config/database');
const paystackService = require('../../src/services/paystackService');
const StoreSubaccount = require('../../src/models/StoreSubaccount');
const { SplitRefusedError } = require('../../src/services/storeSplitService');

const ORDER_ID = 'order-1';
const USER_ID = 'user-1';
const STORE = 'store-partner';
const CODE = 'ACCT_partner001';

// R190.00 = R100.00 items + R90.00 delivery.
function orderRow(over = {}) {
  return {
    id: ORDER_ID, total: '190.00', subtotal: '100.00', delivery_fee: '90.00',
    premium_discount_applied: '0.00', store_id: STORE, user_id: USER_ID,
    payment_status: 'pending', paystack_reference: null, updated_at: new Date(),
    ...over,
  };
}

function txClient(order) {
  return {
    query: jest.fn(async (sql) => {
      if (/SELECT .* FOR UPDATE/.test(sql)) return { rows: [order] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
}

// splitForOrder asks the pool (not the transaction client) whether the store
// is Flash's own.
function poolAnswers({ flashOwned }) {
  pool.query.mockImplementation(async (sql) => {
    if (/FROM stores WHERE id/.test(sql)) return { rows: [{ id: STORE, is_flash_owned: flashOwned }] };
    if (/FROM users/.test(sql)) return { rows: [{ email: 'customer@example.com' }] };
    return { rows: [] };
  });
}

let requestSpy;
beforeEach(() => {
  jest.clearAllMocks();
  requestSpy = jest.spyOn(paystackService, 'request');
  jest.spyOn(StoreSubaccount, 'getActiveCode').mockResolvedValue(CODE);
});
afterEach(() => jest.restoreAllMocks());

describe('hosted checkout (a new card)', () => {
  test('a partner-store order carries the split', async () => {
    pool.connect.mockResolvedValueOnce(txClient(orderRow()));
    poolAnswers({ flashOwned: false });
    requestSpy.mockResolvedValueOnce({
      status: true, data: { authorization_url: 'https://paystack.com/pay/x', reference: 'flash_order-1_a' },
    });

    await paystackService.initializePayment(ORDER_ID, USER_ID, {});

    const [, path, body] = requestSpy.mock.calls[0];
    expect(path).toBe('/transaction/initialize');
    expect(body.amount).toBe(19000);
    expect(body.subaccount).toBe(CODE);
    expect(body.transaction_charge).toBe(10000);
    expect(body.bearer).toBe('account');
  });

  test('a FLASH-OWNED order has no split keys in the body at all', async () => {
    pool.connect.mockResolvedValueOnce(txClient(orderRow()));
    poolAnswers({ flashOwned: true });
    requestSpy.mockResolvedValueOnce({
      status: true, data: { authorization_url: 'https://paystack.com/pay/x', reference: 'flash_order-1_a' },
    });

    await paystackService.initializePayment(ORDER_ID, USER_ID, {});

    const body = requestSpy.mock.calls[0][2];
    expect(Object.keys(body)).not.toContain('subaccount');
    expect(Object.keys(body)).not.toContain('transaction_charge');
    expect(Object.keys(body)).not.toContain('bearer');
    // Unchanged from before the feature.
    expect(Object.keys(body).sort()).toEqual(
      ['amount', 'callback_url', 'currency', 'email', 'metadata', 'reference'],
    );
  });

  test('a RETRY recomputes and re-attaches the split (it is never sticky)', async () => {
    // A stale pending reference older than two minutes is superseded, and the
    // fresh charge must carry the fields again.
    const stale = orderRow({
      payment_status: 'pending', paystack_reference: 'flash_order-1_old',
      updated_at: new Date(Date.now() - 5 * 60 * 1000),
    });
    pool.connect.mockResolvedValueOnce(txClient(stale));
    poolAnswers({ flashOwned: false });
    requestSpy.mockResolvedValueOnce({
      status: true, data: { authorization_url: 'https://paystack.com/pay/y', reference: 'flash_order-1_b' },
    });

    await paystackService.initializePayment(ORDER_ID, USER_ID, {});

    const body = requestSpy.mock.calls[0][2];
    expect(body.subaccount).toBe(CODE);
    expect(body.transaction_charge).toBe(10000);
    expect(body.bearer).toBe('account');
  });

  test('a refused split sends NOTHING to Paystack, and the reference is reverted', async () => {
    StoreSubaccount.getActiveCode.mockResolvedValue(null); // no bank account on file
    pool.connect.mockResolvedValueOnce(txClient(orderRow()));
    poolAnswers({ flashOwned: false });

    await expect(paystackService.initializePayment(ORDER_ID, USER_ID, {}))
      .rejects.toBeInstanceOf(SplitRefusedError);

    expect(requestSpy).not.toHaveBeenCalled();
    // The committed reference is cleared so the customer can try again.
    const revert = pool.query.mock.calls.find(([sql]) => /paystack_reference=NULL/.test(sql));
    expect(revert).toBeTruthy();
  });
});

describe('the saved-card call itself', () => {
  test('chargeAuthorization puts the split params in the body', async () => {
    requestSpy.mockResolvedValueOnce({ status: true, data: { status: 'success' } });
    await paystackService.chargeAuthorization(
      'AUTH_x', 'customer@example.com', 19000, { orderId: ORDER_ID }, 'flash_sc_order-1_a',
      { subaccount: CODE, transaction_charge: 10000, bearer: 'account' },
    );
    const [, path, body] = requestSpy.mock.calls[0];
    expect(path).toBe('/transaction/charge_authorization');
    expect(body).toMatchObject({
      authorization_code: 'AUTH_x', amount: 19000, currency: 'ZAR',
      subaccount: CODE, transaction_charge: 10000, bearer: 'account',
    });
  });

  test('with no split params the body is exactly what it was before (Flash Closet)', async () => {
    requestSpy.mockResolvedValueOnce({ status: true, data: { status: 'success' } });
    await paystackService.chargeAuthorization(
      'AUTH_x', 'customer@example.com', 12000, { orderId: ORDER_ID }, 'flash_sc_order-1_a',
    );
    const body = requestSpy.mock.calls[0][2];
    expect(Object.keys(body).sort()).toEqual(
      ['amount', 'authorization_code', 'currency', 'email', 'metadata', 'reference'],
    );
  });
});
