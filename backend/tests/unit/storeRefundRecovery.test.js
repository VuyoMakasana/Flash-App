'use strict';
/**
 * tests/unit/storeRefundRecovery.test.js — FI-412, the rule itself.
 *
 * What a partner shop owes back after a refund of less than everything: its
 * share of the goods, at the rate stamped on the order, and nothing else. The
 * same numbers run through a real database in
 * tests/integration/partRefundOwed.test.js.
 */
const {
  recordOwed, recordOwedSafely, storePartOfGoodsCents,
} = require('../../src/services/storeRefundRecovery');

// Goods R348.00, commission 10%: the shop was paid R313.20.
const SHARE = 31320;
const part = (over) => storePartOfGoodsCents({ goodsC: 10000, rate: 0.1, storeShareC: SHARE, ...over });

describe("the shop's part of some goods", () => {
  test.each([
    ['R100 at 10%', {}, 9000],
    ['all R348: exactly the share it was paid', { goodsC: 34800 }, SHARE],
    ['R100 when only R50 of its share is left', { alreadyOwedC: 26320 }, 5000],
    ['anything once the whole share is recorded', { alreadyOwedC: SHARE }, 0],
    ['anything when more than its share is already recorded', { alreadyOwedC: SHARE + 1 }, 0],
    ['a 0% rate', { rate: 0 }, 10000],
  ])('%s', (_l, over, cents) => {
    expect(part(over)).toBe(cents);
  });

  test('odd cents are rounded the way the payment was split, so all the goods come to exactly the share', () => {
    for (const rate of [0.1, 0.125, 0.0725]) {
      for (let itemsC = 1; itemsC < 20000; itemsC += 7) {
        const shareC = itemsC - Math.round(itemsC * rate); // storeSplitService's own arithmetic
        if (storePartOfGoodsCents({ goodsC: itemsC, rate, storeShareC: shareC }) !== shareC) {
          throw new Error(`${itemsC}c at ${rate}`);
        }
      }
    }
  });
});

describe('recording it', () => {
  function client({ rate = '0.1000', recorded = '0', split = true } = {}) {
    const inserts = [];
    return {
      inserts,
      query: jest.fn(async (sql, params) => {
        if (/FROM payments WHERE id/.test(sql)) {
          return { rows: [{ metadata: split ? { split: { store_id: 's1', store_share_c: SHARE }, observed: { subaccount_c: SHARE } } : null }] };
        }
        if (/commission_rate_applied FROM orders/.test(sql)) return { rows: [{ commission_rate_applied: rate }] };
        if (/FROM store_refund_recoveries/.test(sql)) return { rows: [{ total: recorded }] };
        if (/INSERT INTO store_refund_recoveries/.test(sql)) inserts.push({ amount: params[2], cause: params[3] });
        return { rows: [] };
      }),
    };
  }
  const refund = (over) => ({ orderId: 'o1', paymentId: 'p1', refundAmount: 100, reason: 'admin_partial', partial: true, ...over });
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test('R100 of goods: R90', async () => {
    const c = client();
    await recordOwed(c, refund({ goods: 100 }));
    expect(c.inserts).toEqual([{ amount: 90, cause: 'partial_refund' }]);
  });

  test('no goods in it: no row, whatever the amount, and even if it clears the balance', async () => {
    for (const over of [{ refundAmount: 40 }, { refundAmount: 388, partial: false, reason: 'admin_full' }]) {
      const c = client();
      expect(await recordOwed(c, refund({ goods: 0, ...over }))).toEqual({ recorded: false, amountC: 0 });
      expect(c.inserts).toEqual([]);
    }
  });

  test('a return owes for all the goods that came back, even when less cash went to the customer', async () => {
    const c = client();
    await recordOwed(c, refund({ refundAmount: 288, goods: 348, reason: 'return' }));
    expect(c.inserts).toEqual([{ amount: 313.2, cause: 'return' }]);
  });

  test('a full refund and a cancellation are worked out as before', async () => {
    const full = client();
    await recordOwed(full, refund({ refundAmount: 388, reason: 'admin_full', partial: false }));
    expect(full.inserts).toEqual([{ amount: 313.2, cause: 'refund' }]);
    const cancelled = client();
    await recordOwed(cancelled, refund({ refundAmount: 335.8, reason: 'customer_cancellation', storeKeeps: 34.8 }));
    expect(cancelled.inserts).toEqual([{ amount: 278.4, cause: 'partial_refund' }]);
  });

  test.each([
    ['a part refund that says nothing about goods', {}, {}, /how much of it was goods/],
    ['an order with no stamped rate', { goods: 100 }, { rate: null }, /no commission rate/],
    ['a stamped rate that is not a rate', { goods: 100 }, { rate: '10' }, /no commission rate/],
  ])('%s: nothing is guessed, and it is reported as failed', async (_l, over, setup, message) => {
    const c = client(setup);
    await expect(recordOwed(c, refund(over))).rejects.toThrow(message);
    const safe = client(setup);
    expect(await recordOwedSafely(safe, refund(over))).toMatchObject({ recorded: false, failed: true, error: expect.stringMatching(message) });
    expect(safe.query).toHaveBeenCalledWith('ROLLBACK TO SAVEPOINT store_recovery');
    expect(safe.inserts).toEqual([]);
  });

  test("Flash's own shop (no split on the payment): nothing recorded, nothing reported", async () => {
    const c = client({ split: false, rate: null });
    expect(await recordOwedSafely(c, refund({}))).toEqual({ recorded: false, amountC: 0, failed: false });
    expect(c.inserts).toEqual([]);
  });
});
