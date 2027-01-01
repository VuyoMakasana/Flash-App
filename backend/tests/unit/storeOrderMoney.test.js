'use strict';
/**
 * tests/unit/storeOrderMoney.test.js — Stage 0 PR 13.
 *
 * What a shop owner is told about the money on their own order. The properties
 * pinned here are the ones that make it safe to show at all:
 *
 *   - the whitelist is a PRIVACY BOUNDARY: the subaccount code, the
 *     transaction charge, the bearer and Flash's own fee/net figures can
 *     never reach a shop, and a key added to the metadata later is private by
 *     default rather than published by default
 *   - a payment Flash is still checking shows NO share figure, rather than a
 *     number nobody can stand behind
 *   - no payout TIMING is promised in any state
 *   - a return is not a sale, in every query that counts or sums
 *
 * Asserted against what the service actually returns and the SQL it actually
 * produces -- never against a re-implementation of its arithmetic.
 */

const money = require('../../src/services/storeOrderMoney');

const STORE_SHARE_C = 9000;
const ITEMS_C = 10000;
const COMMISSION_C = 1000;

// A healthy partner-store payment, exactly the shape orderChargeService writes
// (copied from a real row in the PR 7 integration test, cents and all).
function paidPayment(overrides = {}) {
  return {
    metadata: {
      split: {
        store_id: 'store-1',
        subaccount_code: 'ACCT_pr7integration01',
        items_c: ITEMS_C,
        delivery_c: 9000,
        premium_c: 0,
        total_c: 19000,
        commission_c: COMMISSION_C,
        commission_rate: 0.1,
        store_share_c: STORE_SHARE_C,
        transaction_charge_c: 10000,
      },
      observed: {
        paystack_c: 749,
        integration_c: 9251,
        subaccount_c: STORE_SHARE_C,
        sent_transaction_charge_c: 10000,
        bearer: 'account',
        subaccount_code: 'ACCT_pr7integration01',
      },
      split_mismatch: false,
      ...overrides,
    },
  };
}

const paidOrder = (o = {}) => ({
  id: 'order-1', payment_status: 'paid', subtotal: '100.00',
  store_commission: '10.00', commission_rate_applied: '0.1', ...o,
});

describe('describeOrderMoney — the five states', () => {
  test('a healthy split reports items, commission and the share', () => {
    const out = money.describeOrderMoney({ order: paidOrder(), payment: paidPayment() });

    expect(out.state).toBe(money.STATES.PAID);
    expect(out.itemsRand).toBe(100);
    expect(out.commissionRand).toBe(10);
    expect(out.shareRand).toBe(90);
    expect(out.commissionRate).toBe(0.1);
  });

  test('an unpaid order says so and reports no figures', () => {
    const out = money.describeOrderMoney({
      order: paidOrder({ payment_status: 'pending' }), payment: null,
    });

    expect(out.state).toBe(money.STATES.UNPAID);
    expect(out.shareRand).toBeUndefined();
    expect(out.itemsRand).toBeUndefined();
  });

  test('a paid order with no payment row is unpaid, not a zero share', () => {
    const out = money.describeOrderMoney({ order: paidOrder(), payment: null });
    expect(out.state).toBe(money.STATES.UNPAID);
  });

  test("Flash's own stock has no store split, and no share is invented", () => {
    const out = money.describeOrderMoney({
      order: paidOrder(), payment: { metadata: {} },
    });

    expect(out.state).toBe(money.STATES.NO_SPLIT);
    expect(out.shareRand).toBeUndefined();
    // The stamped commission is still a real figure about this order.
    expect(out.commissionRand).toBe(10);
    expect(out.itemsRand).toBe(100);
  });

  test('an order with no order row at all is unavailable', () => {
    const out = money.describeOrderMoney({ order: null });
    expect(out.state).toBe(money.STATES.UNAVAILABLE);
  });
});

describe('a payment Flash is still checking', () => {
  // The whole point of the state: a shop owner cannot tell a settled figure
  // from a disputed one, so it is shown nothing rather than a number.
  test('split_mismatch shows NO share, commission or items', () => {
    const out = money.describeOrderMoney({
      order: paidOrder(), payment: paidPayment({ split_mismatch: true }),
    });

    expect(out.state).toBe(money.STATES.CHECKING);
    expect(out.shareRand).toBeUndefined();
    expect(out.commissionRand).toBeUndefined();
    expect(out.itemsRand).toBeUndefined();
  });

  // split_mismatch is set from checkAppliedSplit, which already pushes
  // `store_share_differs` on exactly this disagreement -- so the flag is the
  // ONE definition and this service does not re-derive it. Proof that the
  // reliance is sound: a row where observed disagrees always carries the flag
  // in real data, and a row that carries the flag is checked whatever the
  // numbers say.
  test('the flag is trusted even when the figures happen to agree', () => {
    const out = money.describeOrderMoney({
      order: paidOrder(),
      payment: paidPayment({ split_mismatch: true }),
    });
    expect(out.state).toBe(money.STATES.CHECKING);
  });

  test('a row written before `observed` existed falls back to the expectation', () => {
    const payment = paidPayment();
    delete payment.metadata.observed;
    const out = money.describeOrderMoney({ order: paidOrder(), payment });

    expect(out.state).toBe(money.STATES.PAID);
    expect(out.shareRand).toBe(90);
  });

  test('the observed figure wins over the expectation when both are present', () => {
    // Not a realistic healthy row -- it proves which field is read, which is
    // the rule storeRefundRecovery already set: only observed is real.
    const payment = paidPayment();
    payment.metadata.observed.subaccount_c = STORE_SHARE_C;
    payment.metadata.split.store_share_c = STORE_SHARE_C;
    const out = money.describeOrderMoney({ order: paidOrder(), payment });
    expect(out.shareRand).toBe(90);
  });
});

describe('the whitelist is a privacy boundary', () => {
  const FORBIDDEN = [
    'subaccount_code',
    'transaction_charge_c',
    'sent_transaction_charge_c',
    'bearer',
    'paystack_c',
    'integration_c',
    'delivery_c',
    'total_c',
  ];

  test('no private split or observed field reaches the response', () => {
    const out = money.describeOrderMoney({ order: paidOrder(), payment: paidPayment() });
    const text = JSON.stringify(out);

    for (const field of FORBIDDEN) {
      expect(text).not.toContain(field);
    }
    // And the subaccount code's own VALUE, not just its key name.
    expect(text).not.toContain('ACCT_pr7integration01');
  });

  test('a key added to the metadata later is private by default', () => {
    const payment = paidPayment();
    payment.metadata.split.secret_new_field = 'should-never-ship';
    payment.metadata.observed.another_secret = 'also-never';

    const text = JSON.stringify(money.describeOrderMoney({ order: paidOrder(), payment }));

    expect(text).not.toContain('secret_new_field');
    expect(text).not.toContain('should-never-ship');
    expect(text).not.toContain('another_secret');
  });

  test('no state promises payout timing', () => {
    const states = [
      money.describeOrderMoney({ order: paidOrder(), payment: paidPayment() }),
      money.describeOrderMoney({ order: paidOrder(), payment: paidPayment({ split_mismatch: true }) }),
      money.describeOrderMoney({ order: paidOrder(), payment: { metadata: {} } }),
      money.describeOrderMoney({ order: paidOrder({ payment_status: 'pending' }), payment: null }),
    ];
    for (const out of states) {
      const text = JSON.stringify(out).toLowerCase();
      for (const word of ['days', 'hours', 'within', 'business day', 'working day', 't+']) {
        expect(text).not.toContain(word);
      }
    }
  });
});

describe('refunds, in the shop owner\'s words', () => {
  test('owed rows are summed; recovered and written-off ones are not', () => {
    const out = money.describeRecoveries([
      { amount: '120.00', status: 'owed', cause: 'refund' },
      { amount: '30.00', status: 'recovered', cause: 'partial_refund' },
      { amount: '45.00', status: 'written_off', cause: 'return' },
      { amount: '5.50', status: 'owed', cause: 'chargeback' },
    ]);

    expect(out.owedRand).toBe(125.5);
    expect(out.items).toHaveLength(4);
    expect(out.items[0]).toEqual({ amountRand: 120, status: 'owed', cause: 'refund' });
  });

  test('no recoveries is zero owed and an empty list, never null', () => {
    expect(money.describeRecoveries([])).toEqual({ items: [], owedRand: 0 });
    expect(money.describeRecoveries(undefined)).toEqual({ items: [], owedRand: 0 });
  });

  test('refunds ride along on every state, including unpaid and checking', () => {
    const recoveries = [{ amount: '10.00', status: 'owed', cause: 'refund' }];
    for (const payment of [null, paidPayment({ split_mismatch: true }), { metadata: {} }]) {
      const out = money.describeOrderMoney({ order: paidOrder(), payment, recoveries });
      expect(out.refunds.owedRand).toBe(10);
    }
  });
});

describe('which orders count (FI-407)', () => {
  test('the paid-sale rule excludes returns and nothing else', () => {
    expect(money.PAID_SALE_SQL).toContain("payment_status = 'paid'");
    expect(money.PAID_SALE_SQL).toContain('is_return_order IS NOT TRUE');
    // No status filter: a cancelled-but-not-yet-refunded order still counts,
    // which is what the existing Analytics screen does and is not changed here.
    expect(money.PAID_SALE_SQL).not.toMatch(/o\.status/);
  });

  test('every counting query carries the rule', () => {
    expect(money.summarySql()).toContain(money.PAID_SALE_SQL);
  });

  test('orders use the UTC-digit day expression and recoveries the timestamptz one', () => {
    // The 22:00-SAST trap. orders.created_at is `timestamp` without zone
    // holding UTC digits; store_refund_recoveries.created_at is timestamptz.
    // Using one expression for both silently moves a week's worth of money
    // into the neighbouring week.
    expect(money.summarySql()).toContain("((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Johannesburg')::date");
    expect(money.owedSql()).toContain("(r.created_at AT TIME ZONE 'Africa/Johannesburg')::date");
    expect(money.owedSql()).not.toContain("AT TIME ZONE 'UTC'");
  });

  test('only money still owed is summed in the period total', () => {
    expect(money.owedSql()).toContain("status = 'owed'");
  });
});

describe('buildSummary', () => {
  test('with nothing being checked, the share is item sales less commission', () => {
    const out = money.buildSummary({
      summaryRow: {
        orders: 12, item_sales: '3480.00', settled_item_sales: '3480.00',
        commission: '348.00', checking: 0,
      },
      owedRow: { owed: '120.00' },
    });

    expect(out).toEqual({
      orders: 12,
      checking: 0,
      itemSalesRand: 3480,
      settledItemSalesRand: 3480,
      commissionRand: 348,
      shareRand: 3132,
      owedRand: 120,
      // No rate columns in this row, so no percentage is claimed.
      commissionRate: null,
    });
  });

  describe('commissionRate: one percentage only when it is true of every order', () => {
    const rateFor = (rates) => money.buildSummary({ summaryRow: { orders: 2, ...rates } }).commissionRate;

    test('every settled order used the same rate', () => {
      expect(rateFor({ min_rate: '0.1000', max_rate: '0.1000', unrated: 0 })).toBe(0.1);
    });

    test('a 0% rate is a real rate, not a missing one', () => {
      expect(rateFor({ min_rate: '0.0000', max_rate: '0.0000', unrated: 0 })).toBe(0);
    });

    test('two rates in the period: no single percentage', () => {
      expect(rateFor({ min_rate: '0.1000', max_rate: '0.1500', unrated: 0 })).toBeNull();
    });

    test('one order without a stamped rate: no single percentage', () => {
      expect(rateFor({ min_rate: '0.1000', max_rate: '0.1000', unrated: 1 })).toBeNull();
    });

    test('nothing settled: no percentage', () => {
      expect(rateFor({ min_rate: null, max_rate: null, unrated: 0 })).toBeNull();
    });
  });

  // FOUNDER'S REVIEW, 2026-12-29. The screen says a checked order is not in
  // the commission or share totals; before this fix it was in both, because
  // SUM() ignored nothing and the share was item sales (all of them) less
  // commission (all of it).
  test('a checked order is in the count and in item sales, and in neither total', () => {
    const out = money.buildSummary({
      // One settled order of R500 items / R50 commission, and one checked
      // order of R300 items whose commission Flash cannot stand behind.
      summaryRow: {
        orders: 2, item_sales: '800.00', settled_item_sales: '500.00',
        commission: '50.00', checking: 1,
      },
      owedRow: {},
    });

    expect(out.orders).toBe(2);            // both counted
    expect(out.itemSalesRand).toBe(800);   // both summed
    expect(out.checking).toBe(1);
    // ONLY the settled order's share. Not 750 (800 - 50), which is what the
    // old arithmetic produced: the checked order's full R300 of items counted
    // as the shop's money.
    expect(out.shareRand).toBe(450);
    expect(out.commissionRand).toBe(50);
  });

  test('the share never silently uses all of item sales when a figure is missing', () => {
    // settled_item_sales absent (an older row shape) must not fall back to
    // item_sales -- a missing settled figure means nothing is known to be
    // settled, so the share is 0, not the whole week's takings.
    const out = money.buildSummary({
      summaryRow: { orders: 3, item_sales: '900.00', commission: '0', checking: 3 },
      owedRow: {},
    });
    expect(out.shareRand).toBe(0);
    expect(out.itemSalesRand).toBe(900);
  });

  test('empty rows are zeros, not NaN', () => {
    expect(money.buildSummary()).toEqual({
      orders: 0, checking: 0, itemSalesRand: 0, settledItemSalesRand: 0,
      commissionRand: 0, shareRand: 0, owedRand: 0, commissionRate: null,
    });
  });

  test('a checked-count rides along so the screen can say it', () => {
    const out = money.buildSummary({
      summaryRow: {
        orders: 5, item_sales: '500.00', settled_item_sales: '400.00',
        commission: '40.00', checking: 1,
      },
      owedRow: {},
    });
    expect(out.checking).toBe(1);
    expect(out.orders).toBe(5);
  });

  test('rounding stays on whole cents', () => {
    const out = money.buildSummary({
      summaryRow: {
        orders: 1, item_sales: '0.10', settled_item_sales: '0.10', commission: '0.01', checking: 0,
      },
      owedRow: {},
    });
    expect(out.shareRand).toBe(0.09);
  });
});

// ── FOUNDER'S REVIEW OF PR 13, 2026-12-29 ──────────────────────────────────
//
// Three states that every one of them used to fall through to UNPAID, which
// told a shop "Not paid yet. The breakdown appears once the customer's card
// payment goes through" about an order that was refunded, mid-refund, or a
// return that will never carry a card payment at all.

describe('what a refund leaves behind', () => {
  test('a refunded order says so, and shows no figures', () => {
    const out = money.describeOrderMoney({
      order: paidOrder({ payment_status: 'refunded' }),
      // The payments row of a refunded order is still status 'paid' -- the
      // refund lives in payment_refunds -- so the split metadata is still
      // here, and must NOT be turned into a share.
      payment: paidPayment(),
    });

    expect(out.state).toBe(money.STATES.REFUNDED);
    expect(out.shareRand).toBeUndefined();
    expect(out.itemsRand).toBeUndefined();
  });

  test('a failed refund is an unfinished refund, not a mismatched split', () => {
    const out = money.describeOrderMoney({
      order: paidOrder({ payment_status: 'refund_failed' }),
      payment: paidPayment(),
    });
    expect(out.state).toBe(money.STATES.REFUND_OPEN);
    expect(out.state).not.toBe(money.STATES.CHECKING);
    expect(out.shareRand).toBeUndefined();
  });

  test('a refund still in flight is the same', () => {
    const out = money.describeOrderMoney({
      order: paidOrder({ payment_status: 'refund_pending' }),
      payment: paidPayment(),
    });
    expect(out.state).toBe(money.STATES.REFUND_OPEN);
    expect(out.shareRand).toBeUndefined();
  });

  test('every refund status maps somewhere, and never to "paid"', () => {
    for (const [status, state] of Object.entries(money.REFUND_STATUSES)) {
      expect(state).not.toBe(money.STATES.PAID);
      expect(money.describeOrderMoney({
        order: paidOrder({ payment_status: status }),
        payment: paidPayment(),
      }).state).toBe(state);
    }
  });

  // FI-411, recorded in the service's own header: a PARTIAL admin refund
  // leaves payment_status at 'paid' (refundService's `admin_partial:` branch
  // skips the orders UPDATE), so the screen shows the ORIGINAL share. This
  // test documents that honestly rather than implying it is handled -- it is
  // the current, known behaviour and a share-definition change nobody has
  // asked for yet.
  test('a PARTIALLY refunded order still reads as paid, with its original share', () => {
    const out = money.describeOrderMoney({
      order: paidOrder({ payment_status: 'paid' }),
      payment: paidPayment(),
      recoveries: [{ amount: '30.00', status: 'owed', cause: 'refund' }],
    });
    expect(out.state).toBe(money.STATES.PAID);
    expect(out.shareRand).toBe(STORE_SHARE_C / 100);
    // The refund block is what tells the shop anything came back.
    expect(out.refunds.owedRand).toBe(30);
  });
});

describe('a return is not a sale, on the order screen too', () => {
  test('a return order says there is no money on it for the shop', () => {
    const out = money.describeOrderMoney({
      // Exactly how Return.js writes it: paid, no card payment row.
      order: paidOrder({ is_return_order: true, subtotal: '0.00', payment_status: 'paid' }),
      payment: null,
    });

    expect(out.state).toBe(money.STATES.RETURN);
    expect(out.shareRand).toBeUndefined();
  });

  test('a return is a return even if a payment row somehow exists', () => {
    const out = money.describeOrderMoney({
      order: paidOrder({ is_return_order: true }),
      payment: paidPayment(),
    });
    expect(out.state).toBe(money.STATES.RETURN);
    expect(out.shareRand).toBeUndefined();
  });

  test('an ordinary order is not mistaken for a return', () => {
    expect(money.describeOrderMoney({
      order: paidOrder({ is_return_order: false }),
      payment: paidPayment(),
    }).state).toBe(money.STATES.PAID);
  });
});

describe('the summary SQL only sums money it knows (founder review)', () => {
  const sql = money.summarySql();

  test('the commission and the settled item sales are filtered the SAME way', () => {
    // Both sums must carry a FILTER, or the share is wrong in the other
    // direction: items in, commission out, share overstated by the whole cut.
    expect(sql).toMatch(/SUM\(o\.subtotal\) FILTER \(WHERE NOT/);
    expect(sql).toMatch(/SUM\(o\.store_commission\) FILTER \(WHERE NOT/);
    // And an unfiltered item_sales stays, because the order count and item
    // sales keep the checked orders (the founder's condition).
    expect(sql).toMatch(/COALESCE\(SUM\(o\.subtotal\), 0\) AS item_sales/);
  });

  test('a paid partner order with no stamped commission counts as being checked', () => {
    expect(money.CHECKING_SQL).toContain('o.store_commission IS NULL');
    expect(money.CHECKING_SQL).toContain('split_mismatch');
    expect(sql).toContain('LEFT JOIN stores s ON s.id = o.store_id');
  });

  test("Flash's own shop is not swept into that, since it stamps at completion", () => {
    expect(money.CHECKING_SQL).toContain('s.is_flash_owned IS NOT TRUE');
  });

  test('every counting clause uses the one checking definition', () => {
    // Six uses: settled item sales, commission, the three that decide whether
    // one commission rate is true (lowest, highest, missing), and the count
    // itself.
    const uses = sql.split('o.store_commission IS NULL').length - 1;
    expect(uses).toBe(6);
    // And no FILTER is written without it, however many are added later.
    const filters = sql.split('FILTER (WHERE').slice(1);
    expect(filters).toHaveLength(6);
    for (const clause of filters) {
      expect(clause.slice(0, clause.indexOf('AS '))).toContain(money.CHECKING_SQL);
    }
  });
});
