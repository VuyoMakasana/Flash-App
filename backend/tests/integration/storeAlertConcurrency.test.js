'use strict';
/**
 * tests/integration/storeAlertConcurrency.test.js
 *
 * FI-313 under concurrency: three paid orders for the SAME store move to
 * pending_store_acceptance at the same time (Promise.all).
 *
 * What it pins:
 *   1. Exactly 6 sends happen (3 orders x 2 recipients), each to ONE address.
 *   2. Nothing is sent twice: every (order, recipient) pair appears once, and
 *      no extra send arrives afterwards.
 *   3. The accept-by time in each email matches that order's OWN updated_at
 *      + 15 minutes - not a shared clock, which is what a concurrent run would
 *      expose if the deadline were computed once.
 *   4. The order rows are correct afterwards.
 *   5. With one recipient failing (the production incident on 2026-12-23: one
 *      admin address on Resend's bounce list), the other still receives all
 *      three.
 *
 * There are deliberately NO timing assertions here. A one-off local
 * performance check (founder, 2026-12-24) measured the transitions with a
 * 500 ms-per-send sender and confirmed they return without waiting for the
 * email - 74 ms against a 65 ms instant-sender control, with no send even
 * started at return. That property is pinned deterministically, without
 * depending on machine speed, by "updateOrderStatus returns before a slow
 * email send finishes" in tests/unit/orderStateMachine.test.js. Wall-clock
 * assertions were left out of CI on purpose: the same check measured 65 ms
 * warm and 2.4 s cold on one laptop.
 *
 * No email leaves the machine: global.fetch is stubbed, so the Resend call is
 * captured rather than made. The REAL sendPerRecipient fan-out and the REAL
 * recipient SQL run, which is the point of testing it here rather than with a
 * mocked sender.
 *
 * Every row is tagged and deleted in afterAll. Skipped without DATABASE_URL
 * (tests/setup/testEnv.js refuses anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// emailService reads RESEND_API_KEY once at module load to choose the API path.
const SAVED_RESEND_KEY = process.env.RESEND_API_KEY;
process.env.RESEND_API_KEY = 're_test_key_for_integration_tests';

d('FI-313 store alert under concurrency (real database)', () => {
  const tag = `fi313conc-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let updateOrderStatus;
  let storeId;
  let userId;
  let sends;
  let otherFetches;
  let inFlight = 0;
  let failFor = null;

  const email = (local) => `${tag}-${local}@example.test`;
  const OWNER = email('owner');
  const SALES = email('sales');

  const waitForSends = async (n, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs;
    while (sends.length < n && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return sends.length;
  };
  // The alert is fired without await, so give it room to produce an extra send
  // if it ever would.
  const settle = (ms = 1500) => new Promise((r) => setTimeout(r, ms));

  const makePaidOrder = async (n) => {
    const o = await pool.query(
      `INSERT INTO orders (user_id, store_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method, pickup_address, dropoff_address)
       VALUES ($1, $2, $3, 310.00, 90.00, 400.00, 'paid', 'paid', 'card', 'Store', 'Home')
       RETURNING id, order_number`,
      [userId, storeId, `${tag}-${n}`],
    );
    await pool.query(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, total_price)
       VALUES ($1, 'p-1', 'Flash Tee', 2, 100.00, 200.00)`,
      [o.rows[0].id],
    );
    return o.rows[0];
  };

  // Three paid orders for one store, all transitioned at the same time.
  const transitionThree = async (letters) => {
    const orders = [];
    for (const letter of letters) orders.push(await makePaidOrder(letter));
    const updated = await Promise.all(
      orders.map((o) => updateOrderStatus(o.id, 'pending_store_acceptance')),
    );
    for (const row of updated) expect(row.status).toBe('pending_store_acceptance');
    return orders;
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ updateOrderStatus } = require('../../src/services/orderStateMachineService'));

    const s = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned) VALUES ($1, 'approved', true, true) RETURNING id`,
      [tag],
    );
    storeId = s.rows[0].id;

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      ['Qq Conc Shopper Qq', email('customer')],
    );
    userId = u.rows[0].id;

    // owner_email stays NULL, as it is in production for Flash Closet: both
    // recipients come from store_users.
    for (const [local, role] of [['owner', 'owner'], ['sales', 'sales_staff']]) {
      await pool.query(
        `INSERT INTO store_users (store_id, name, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, 'x', $4, true)`,
        [storeId, `${tag}-${local}`, email(local), role],
      );
    }
  });

  beforeEach(() => {
    sends = [];
    otherFetches = [];
    inFlight = 0;
    failFor = null;
    // URL-aware on purpose: only the Resend call is captured. Anything else
    // (the push-notification call inside notifyOrderStatusChange) is answered
    // immediately and recorded separately, so the counts below are about the
    // store alert and nothing else.
    global.fetch = jest.fn(async (url, init) => {
      const target = String(url);
      if (!target.includes('api.resend.com')) {
        otherFetches.push(target);
        return { ok: true, status: 200, json: async () => ({}) };
      }
      inFlight += 1;
      try {
        const body = JSON.parse(init.body);
        sends.push(body);
        if (failFor && body.to.includes(failFor)) {
          return { ok: false, status: 422, json: async () => ({ message: 'suppressed' }) };
        }
        return { ok: true, json: async () => ({ id: `em_${sends.length}` }) };
      } finally {
        inFlight -= 1;
      }
    });
  });

  // The alert is not awaited, so a send can still be in flight when a test
  // ends. Drain it, or it lands in the next test's array.
  afterEach(async () => {
    const deadline = Date.now() + 10_000;
    while (inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  afterAll(async () => {
    if (SAVED_RESEND_KEY === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = SAVED_RESEND_KEY;
    if (!pool) return;
    await pool.query(
      'DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE store_id = $1)',
      [storeId],
    );
    await pool.query('DELETE FROM orders WHERE store_id = $1', [storeId]);
    await pool.query('DELETE FROM store_users WHERE store_id = $1', [storeId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.query('DELETE FROM stores WHERE id = $1', [storeId]);
  });

  test('three orders at once: 6 distinct sends, one address each, rows correct', async () => {
    const orders = await transitionThree(['a', 'b', 'c']);

    // 3 orders x 2 recipients, each send carrying ONE address.
    expect(await waitForSends(6)).toBe(6);
    for (const one of sends) expect(one.to).toHaveLength(1);

    // Nothing sent twice: each (order, recipient) pair appears exactly once.
    const pairs = sends.map((one) => {
      const order = orders.find((o) => one.subject.includes(o.order_number));
      expect(order).toBeDefined();
      return `${order.order_number}|${one.to[0]}`;
    });
    expect(new Set(pairs).size).toBe(6);
    for (const o of orders) {
      for (const who of [OWNER, SALES]) expect(pairs).toContain(`${o.order_number}|${who}`);
    }

    // The accept-by time matches each order's OWN updated_at + 15 minutes, and
    // the order rows are correct afterwards.
    for (const o of orders) {
      const row = await pool.query(
        'SELECT status, store_id, total, updated_at FROM orders WHERE id = $1', [o.id],
      );
      expect(row.rows[0].status).toBe('pending_store_acceptance');
      expect(row.rows[0].store_id).toBe(storeId);
      expect(Number(row.rows[0].total)).toBe(400);
      const expected = new Date(new Date(row.rows[0].updated_at).getTime() + 15 * 60_000);
      const hhmm = new Intl.DateTimeFormat('en-ZA', {
        timeZone: 'Africa/Johannesburg', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(expected);
      const forOrder = sends.filter((x) => x.subject.includes(o.order_number));
      expect(forOrder).toHaveLength(2);
      for (const one of forOrder) {
        expect(one.text).toContain(hhmm);
        expect(one.text).toContain('2 items');
        expect(one.text).toContain('R400.00');
        // No personal data, ever (POPIA): not the customer, not the address.
        expect(one.text).not.toContain('Qq Conc Shopper Qq');
        expect(one.text).not.toContain(email('customer'));
      }
    }

    // No extra sends once everything settles, and nothing else was delayed.
    await settle();
    expect(sends).toHaveLength(6);
    expect(otherFetches.filter((u) => u.includes('api.resend.com'))).toHaveLength(0);
  }, 60_000);

  test('one recipient failing: the other still receives all three', async () => {
    failFor = OWNER;
    const orders = await transitionThree(['d', 'e', 'f']);

    expect(await waitForSends(6)).toBe(6);
    await settle();

    const toSales = sends.filter((one) => one.to[0] === SALES);
    const toOwner = sends.filter((one) => one.to[0] === OWNER);

    // The working address got all three orders.
    expect(toSales).toHaveLength(3);
    expect(new Set(toSales.map((one) => one.subject)).size).toBe(3);
    for (const o of orders) {
      expect(toSales.some((one) => one.subject.includes(o.order_number))).toBe(true);
    }
    // The failing one was still attempted for each, and did not stop the other.
    expect(toOwner).toHaveLength(3);

    // And every order still committed correctly.
    for (const o of orders) {
      const row = await pool.query('SELECT status FROM orders WHERE id = $1', [o.id]);
      expect(row.rows[0].status).toBe('pending_store_acceptance');
    }
  }, 60_000);
});
