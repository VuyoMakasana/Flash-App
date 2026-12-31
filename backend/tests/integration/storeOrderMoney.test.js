'use strict';
/**
 * tests/integration/storeOrderMoney.test.js — Stage 0 PR 13.
 *
 * The money on an order, against a REAL local Postgres, through the real
 * Express app over HTTP: real signed store tokens, the real auth chain, the
 * real routers, real `payments.metadata` written in the shape
 * orderChargeService writes it, and real `store_refund_recoveries` rows.
 *
 *   FI-409        the serialized RESPONSE carries no customer address, no
 *                 phone, no driver payout and no cancellation penalty. A unit
 *                 test guards the SQL; this guards what actually goes out,
 *                 which is the thing that would leak.
 *   THE WHITELIST the subaccount code and Flash's own fee/net figures are not
 *                 in the response, by value as well as by key name.
 *   ISOLATION     store A gets 404 -- never 403, never a figure -- for store
 *                 B's order, on the detail AND on the money block. (The
 *                 founder's required test, 2026-12-29.)
 *   ROLES         owner and store_manager see the money; sales_staff sees the
 *                 order and no money at all.
 *   FI-407        a return order changes neither the count nor the totals,
 *                 while staying visible in the Orders list.
 *   THE BOUNDARY  an order placed at 22:30 UTC belongs to the NEXT SAST day,
 *                 and therefore to the right week -- the trap that made
 *                 utils/sastWindow.js one file instead of two copies.
 *
 * Email is mocked; no network call is made. Every row is tagged and deleted in
 * afterAll. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/emailService', () => {
  const fns = {};
  return new Proxy({}, {
    get: (_t, key) => {
      if (!fns[key]) fns[key] = jest.fn().mockResolvedValue(null);
      return fns[key];
    },
  });
});

process.env.STORE_JWT_SECRET = process.env.STORE_JWT_SECRET || 'store-money-test-store-secret-not-real';

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// Full field names, as the founder asked for. Not fragments: a four-character
// needle is how FI-406 happened.
const FORBIDDEN_FIELDS = Object.freeze([
  'dropoff_address',
  'dropoff_lat',
  'dropoff_lng',
  'customer_phone',
  'driver_phone',
  'driver_payout',
  'cancellation_penalty',
]);

// From payments.metadata: the store's own Paystack account id and Flash's
// economics. None of it may reach a shop.
const FORBIDDEN_MONEY_FIELDS = Object.freeze([
  'subaccount_code',
  'transaction_charge_c',
  'sent_transaction_charge_c',
  'bearer',
  'paystack_c',
  'integration_c',
]);

d('Stage 0 PR 13: the money on an order', () => {
  let pool;
  let app;
  const tag = `money-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};
  const tokens = {};
  const SUBACCOUNT = `ACCT_${tag}`;

  const row = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const asStore = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const getOrder = (who, orderId) => request(app).get(`/api/store-orders/${orderId}`).set(asStore(who));
  const listOrders = (who) => request(app).get('/api/store-orders').set(asStore(who));
  const getAnalytics = (who) => request(app).get('/api/store-analytics').set(asStore(who));

  async function insertStore(name) {
    return (await row(
      `INSERT INTO stores (name, status, is_active, is_flash_owned)
       VALUES ($1, 'approved', true, false) RETURNING id`,
      [`${tag} ${name}`],
    )).id;
  }

  async function insertStoreUser(storeId, role, name) {
    const u = await row(
      `INSERT INTO store_users (store_id, name, email, password_hash, role)
       VALUES ($1, $2, $3, 'x', $4) RETURNING id`,
      [storeId, name, `${tag}-${name}@example.test`, role],
    );
    return jwt.sign(
      { id: u.id, storeId, role, jti: crypto.randomUUID() },
      process.env.STORE_JWT_SECRET,
      { expiresIn: '1h' },
    );
  }

  /**
   * An order carrying every field the allow-list is supposed to keep out, so
   * the response guard is proving something: if the columns were selected,
   * these values would be in the JSON.
   */
  async function insertOrder({
    storeId, subtotal = 100, commission = 10, paymentStatus = 'paid',
    isReturn = false, createdAt = null,
  } = {}) {
    return (await row(
      `INSERT INTO orders (
         order_number, user_id, status, delivery_mode, time_slot,
         subtotal, delivery_fee, total, driver_payout,
         store_id, payment_method, payment_status, is_return_order,
         store_commission, commission_rate_applied,
         pickup_address, dropoff_address,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
         cancellation_penalty
         ${createdAt ? ', created_at' : ''}
       ) VALUES (
         $1, $2, 'delivered', 'fleet', 'asap',
         $3, 90, $4, 67.50,
         $5, 'card', $6, $7,
         $8, 0.1,
         '12 Pickup Street', '99 Customer Road, Gqeberha',
         -33.96, 25.60, -33.95, 25.61,
         12.34
         ${createdAt ? ', $9' : ''}
       ) RETURNING id`,
      [
        `${tag}-${crypto.randomBytes(3).toString('hex')}`, ids.customer,
        subtotal, Number(subtotal) + 90, storeId, paymentStatus, isReturn, commission,
        ...(createdAt ? [createdAt] : []),
      ],
    )).id;
  }

  async function insertPayment(orderId, { mismatch = false, shareC = 9000 } = {}) {
    return (await row(
      `INSERT INTO payments
         (order_id, user_id, amount, method, provider, provider_transaction_id, status, type, metadata)
       VALUES ($1, $2, 190.00, 'card', 'paystack', $3, 'paid', 'store', $4::jsonb)
       RETURNING id`,
      [orderId, ids.customer, `${tag}-${crypto.randomBytes(4).toString('hex')}`,
        JSON.stringify({
          split: {
            store_id: ids.mine, subaccount_code: SUBACCOUNT,
            items_c: 10000, delivery_c: 9000, premium_c: 0, total_c: 19000,
            commission_c: 1000, commission_rate: 0.1,
            store_share_c: shareC, transaction_charge_c: 10000,
          },
          observed: {
            paystack_c: 749, integration_c: 9251, subaccount_c: shareC,
            sent_transaction_charge_c: 10000, bearer: 'account',
            subaccount_code: SUBACCOUNT,
          },
          split_mismatch: mismatch,
          ...(mismatch ? { mismatch_reasons: ['store_share_differs'] } : {}),
        })],
    )).id;
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ app } = require('../../src/server').createApp());

    ids.customer = (await row(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-customer@example.test`],
    )).id;

    ids.mine = await insertStore('Mine');
    ids.theirs = await insertStore('Theirs');

    tokens.owner = await insertStoreUser(ids.mine, 'owner', 'owner');
    tokens.manager = await insertStoreUser(ids.mine, 'store_manager', 'manager');
    tokens.sales = await insertStoreUser(ids.mine, 'sales_staff', 'sales');
    tokens.theirOwner = await insertStoreUser(ids.theirs, 'owner', 'theirowner');

    ids.paidOrder = await insertOrder({ storeId: ids.mine });
    await insertPayment(ids.paidOrder);

    ids.theirOrder = await insertOrder({ storeId: ids.theirs });
    await insertPayment(ids.theirOrder);
  }, 120000);

  afterAll(async () => {
    if (!pool) return;
    const storeIds = [ids.mine, ids.theirs, ids.sums].filter(Boolean);
    await pool.query('DELETE FROM store_refund_recoveries WHERE store_id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE order_id IN (SELECT id FROM orders WHERE store_id = ANY($1::uuid[]))', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE store_id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [ids.customer]).catch(() => {});
    await pool.end().catch(() => {});
  });

  describe('FI-409 — what the response may contain', () => {
    test('the order detail carries no customer address, phone, driver payout or penalty', async () => {
      const res = await getOrder('owner', ids.paidOrder);
      expect(res.status).toBe(200);

      const text = JSON.stringify(res.body);
      for (const field of FORBIDDEN_FIELDS) {
        expect(text).not.toContain(field);
      }
      // And the VALUES, not only the key names -- a column renamed in a join
      // would slip past a key-name-only check.
      expect(text).not.toContain('99 Customer Road, Gqeberha');
      expect(text).not.toContain('67.5');
      expect(text).not.toContain('12.34');
    });

    test('the orders list carries none of them either', async () => {
      const res = await listOrders('owner');
      expect(res.status).toBe(200);

      const text = JSON.stringify(res.body);
      for (const field of FORBIDDEN_FIELDS) {
        expect(text).not.toContain(field);
      }
      expect(text).not.toContain('99 Customer Road, Gqeberha');
    });

    test('what a shop legitimately needs is still there', async () => {
      const res = await getOrder('owner', ids.paidOrder);

      expect(res.body.order.order_number).toContain(tag);
      expect(res.body.order.status).toBe('delivered');
      // The shop's own pickup address stays: it is where the driver collects.
      expect(res.body.order.pickup_address).toBe('12 Pickup Street');
      expect(res.body.order).toHaveProperty('customer_name');
      expect(res.body.order).toHaveProperty('driver_name');
    });
  });

  describe('the money block', () => {
    test('a healthy split shows items, commission and the share', async () => {
      const res = await getOrder('owner', ids.paidOrder);

      expect(res.body.money.state).toBe('paid');
      expect(res.body.money.itemsRand).toBe(100);
      expect(res.body.money.commissionRand).toBe(10);
      expect(res.body.money.shareRand).toBe(90);
    });

    test('the subaccount code and Flash\'s own figures never reach the shop', async () => {
      const res = await getOrder('owner', ids.paidOrder);
      const text = JSON.stringify(res.body);

      for (const field of FORBIDDEN_MONEY_FIELDS) {
        expect(text).not.toContain(field);
      }
      expect(text).not.toContain(SUBACCOUNT);
    });

    test('a payment Flash is checking shows no share at all', async () => {
      const orderId = await insertOrder({ storeId: ids.mine });
      await insertPayment(orderId, { mismatch: true });

      const res = await getOrder('owner', orderId);

      expect(res.body.money.state).toBe('checking');
      expect(res.body.money.shareRand).toBeUndefined();
    });

    test('an unpaid order says so', async () => {
      const orderId = await insertOrder({ storeId: ids.mine, paymentStatus: 'pending' });
      const res = await getOrder('owner', orderId);
      expect(res.body.money.state).toBe('unpaid');
    });

    test('a recorded refund is reported as owed, in plain words', async () => {
      const orderId = await insertOrder({ storeId: ids.mine });
      await insertPayment(orderId);
      await pool.query(
        `INSERT INTO store_refund_recoveries (order_id, store_id, amount, cause, status)
         VALUES ($1, $2, 120.00, 'refund', 'owed')`,
        [orderId, ids.mine],
      );

      const res = await getOrder('owner', orderId);

      expect(res.body.money.refunds.owedRand).toBe(120);
      expect(res.body.money.refunds.items[0]).toEqual({
        amountRand: 120, status: 'owed', cause: 'refund',
      });
    });
  });

  describe('roles', () => {
    test('a store_manager sees the money', async () => {
      const res = await getOrder('manager', ids.paidOrder);
      expect(res.status).toBe(200);
      expect(res.body.money.state).toBe('paid');
    });

    test('sales_staff sees the order and NO money', async () => {
      const res = await getOrder('sales', ids.paidOrder);

      expect(res.status).toBe(200);
      expect(res.body.order.id).toBe(ids.paidOrder);
      expect(res.body.money).toBeUndefined();
      expect(res.body.order.store_commission).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('shareRand');
    });
  });

  // The founder's required test (change D, 2026-12-29).
  describe('store isolation', () => {
    test("store A gets 404 -- not 403, and not one figure -- for store B's order", async () => {
      const res = await getOrder('owner', ids.theirOrder);

      expect(res.status).toBe(404);
      expect(res.status).not.toBe(403);
      expect(res.body).toEqual({ error: 'Order not found' });

      const text = JSON.stringify(res.body);
      expect(text).not.toContain('money');
      expect(text).not.toContain('shareRand');
      expect(text).not.toContain('store_commission');
      expect(text).not.toContain(SUBACCOUNT);
    });

    test('and the mirror case: store B cannot read store A\'s order either', async () => {
      const res = await getOrder('theirOwner', ids.paidOrder);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Order not found' });
    });

    test("a store's own list never contains another store's orders", async () => {
      const res = await listOrders('owner');
      const numbers = (res.body.orders || []).map((o) => o.id);
      expect(numbers).toContain(ids.paidOrder);
      expect(numbers).not.toContain(ids.theirOrder);
    });
  });

  describe('FI-407 — a return is not a sale', () => {
    test('a return order changes neither the count nor the totals', async () => {
      const before = await getAnalytics('owner');

      const returnId = await insertOrder({
        storeId: ids.mine, subtotal: 0, commission: null, isReturn: true,
      });

      const after = await getAnalytics('owner');

      expect(after.body.summary.orderCount).toBe(before.body.summary.orderCount);
      expect(after.body.summary.revenue).toBe(before.body.summary.revenue);
      expect(after.body.periods.month.orders).toBe(before.body.periods.month.orders);
      expect(after.body.periods.month.itemSalesRand).toBe(before.body.periods.month.itemSalesRand);

      // ...but it is still visible in the Orders list, which is the half of
      // the rule that is easy to break while fixing the other half.
      const list = await listOrders('owner');
      expect((list.body.orders || []).map((o) => o.id)).toContain(returnId);
    });
  });

  describe('the week and month summary', () => {
    test('this week starts on a Monday and this month on the 1st', async () => {
      const res = await getAnalytics('owner');

      expect(new Date(`${res.body.periods.week.from}T00:00:00Z`).getUTCDay()).toBe(1);
      expect(res.body.periods.month.from).toMatch(/-01$/);
    });

    // The identity holds over the SETTLED orders, which is not the same thing
    // as over all of them: this store also carries a deliberately mismatched
    // payment (the "checking" test above), and after the founder's review of
    // 2026-12-29 a checked order is in the count and in item sales but in
    // neither total. Asserting `share === itemSales - commission` here would
    // now assert the bug back into place -- the exact arithmetic that counted
    // a checked order's whole item value as the shop's money.
    test('the share is settled item sales less commission, from real rows', async () => {
      const res = await getAnalytics('owner');
      const m = res.body.periods.month;

      expect(m.shareRand).toBeCloseTo(m.settledItemSalesRand - m.commissionRand, 2);
      // And the checked order really is excluded here, so this is not a
      // vacuous restatement: item sales exceed the settled figure.
      expect(m.checking).toBeGreaterThan(0);
      expect(m.itemSalesRand).toBeGreaterThan(m.settledItemSalesRand);
    });

    // THE TRAP utils/sastWindow.js exists for. 22:30 UTC on the last day of a
    // month is 00:30 SAST on the 1st of the NEXT month, so an order placed
    // then belongs to the next month -- and reading orders.created_at with the
    // timestamptz expression would put it in the previous one.
    test('an order at 22:30 UTC belongs to the next SAST day, not the current one', async () => {
      const res = await pool.query(
        // ::text, because node-postgres parses a `date` column into a JS Date
        // and stringifies it in the server's locale -- comparing that to an
        // ISO string tests the driver, not the expression.
        `SELECT (((ts AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Johannesburg')::date)::text AS utc_way,
                ((ts AT TIME ZONE 'Africa/Johannesburg')::date)::text      AS wrong_way
           FROM (SELECT '2026-12-31 22:30:00'::timestamp AS ts) t`,
      );

      // The right expression rolls it into January; the wrong one leaves it in
      // December. That two-hour difference is a whole month of a shop's money.
      expect(res.rows[0].utc_way).toBe('2027-01-01');
      expect(res.rows[0].wrong_way).toBe('2026-12-31');
    });

    // THE DISCRIMINATING CASE, and it has to be chosen carefully: an order at
    // 22:30 UTC on the 1st is 00:30 SAST on the 2nd, which is the same month
    // either way, so it proves nothing. The LAST DAY OF THE PREVIOUS MONTH at
    // 22:30 UTC is 00:30 SAST on the 1st of THIS month -- so the right
    // expression counts it here and the wrong one loses it to last month.
    // Mutation-checked: swapping utcRange for tzRange fails this test.
    test('an order at 22:30 UTC on the last of last month counts in THIS SAST month', async () => {
      const { monthStart, daysBefore } = require('../../src/utils/sastWindow');
      const { sastDateKey } = require('../../src/jobs/cronRunner');
      const lastOfPrevMonth = daysBefore(monthStart(sastDateKey()), 1);

      const before = await getAnalytics('owner');

      const orderId = await insertOrder({
        storeId: ids.mine, subtotal: 50, commission: 5,
        createdAt: `${lastOfPrevMonth} 22:30:00`,
      });
      await insertPayment(orderId, { shareC: 4500 });

      const after = await getAnalytics('owner');

      expect(after.body.periods.month.orders).toBe(before.body.periods.month.orders + 1);
      expect(after.body.periods.month.itemSalesRand)
        .toBeCloseTo(before.body.periods.month.itemSalesRand + 50, 2);
    });
  });
  // ── FOUNDER'S REVIEW OF PR 13, 2026-12-29 ────────────────────────────────
  //
  // The arithmetic, end to end, on a store of its own so the figures are
  // exact rather than relative: nothing else in this file touches it.
  describe('the week/month share counts only the orders whose money is known', () => {
    beforeAll(async () => {
      ids.sums = await insertStore('Sums');
      tokens.sumsOwner = await insertStoreUser(ids.sums, 'owner', 'sumsowner');

      // SETTLED: R500 of items, R50 commission, a clean split.
      const settled = await insertOrder({ storeId: ids.sums, subtotal: 500, commission: 50 });
      await insertPayment(settled, { mismatch: false });

      // CHECKING, reason 1: Paystack's record disagrees with ours.
      const mismatched = await insertOrder({ storeId: ids.sums, subtotal: 300, commission: 30 });
      await insertPayment(mismatched, { mismatch: true });

      // CHECKING, reason 2: paid, but no commission was ever stamped -- the
      // `cannot_recompute` path in orderChargeService. SUM() reads the NULL as
      // nothing, so before the fix this order's whole R200 of items counted as
      // the shop's share.
      const unstamped = await insertOrder({ storeId: ids.sums, subtotal: 200, commission: null });
      await insertPayment(unstamped, { mismatch: false });
    }, 60000);

    test('three paid orders, one settled: the share is only the settled one', async () => {
      const res = await request(app).get('/api/store-analytics').set({ Authorization: `Bearer ${tokens.sumsOwner}` });
      expect(res.status).toBe(200);

      const month = res.body.periods.month;
      expect(month.orders).toBe(3);                 // all three counted
      expect(month.itemSalesRand).toBe(1000);       // all three summed
      expect(month.checking).toBe(2);               // the mismatch and the NULL
      // R500 items - R50 commission. NOT 950 (1000 - 50), which is what the
      // unfiltered sums produced, and not 970 either.
      expect(month.shareRand).toBe(450);
      expect(month.commissionRand).toBe(50);
      expect(month.settledItemSalesRand).toBe(500);
    });

    test('this week agrees with this month on the same orders', async () => {
      const res = await request(app).get('/api/store-analytics').set({ Authorization: `Bearer ${tokens.sumsOwner}` });
      expect(res.body.periods.week.shareRand).toBe(450);
      expect(res.body.periods.week.checking).toBe(2);
    });

    test("the Analytics tile still counts all three, so the tile and the summary agree", async () => {
      const res = await request(app).get('/api/store-analytics').set({ Authorization: `Bearer ${tokens.sumsOwner}` });
      expect(res.body.summary.orderCount).toBe(3);
      expect(res.body.summary.revenue).toBe(1000);
    });
  });

  describe('what a refund and a return say on the order screen', () => {
    test('a refunded order is reported as refunded, with no share', async () => {
      const id = await insertOrder({ storeId: ids.mine, paymentStatus: 'refunded' });
      await insertPayment(id);
      const res = await getOrder('owner', id);

      expect(res.status).toBe(200);
      expect(res.body.money.state).toBe('refunded');
      expect(res.body.money.shareRand).toBeUndefined();
    });

    test.each(['refund_failed', 'refund_pending'])('%s reads as an unfinished refund, never unpaid or a mismatch', async (paymentStatus) => {
      const id = await insertOrder({ storeId: ids.mine, paymentStatus });
      await insertPayment(id);
      const res = await getOrder('owner', id);

      expect(res.status).toBe(200);
      expect(res.body.money.state).toBe('refund_open');
      expect(res.body.money.shareRand).toBeUndefined();
    });

    test('a return order says there is no money on it for the shop', async () => {
      const id = await insertOrder({ storeId: ids.mine, subtotal: 0, commission: null, isReturn: true });
      const res = await getOrder('owner', id);

      expect(res.body.money.state).toBe('return');
      expect(res.body.money.shareRand).toBeUndefined();
      // and it is still visible in the list, as agreed.
      const list = await listOrders('owner');
      expect(list.body.orders.some((o) => o.id === id)).toBe(true);
    });
  });

});
