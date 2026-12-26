'use strict';
/**
 * tests/integration/ratingGateHasRating.test.js
 *
 * FI-367 against a real Postgres. The founder's video showed the rating pop-up
 * returning on every launch for FLASH-MXUQK7V8-7B59, an order already rated 5
 * stars on 2026-12-20.
 *
 * The cause was here, not in the app: Order.getUserOrders -- the query behind
 * GET /orders/my-orders, which is what App.js reads -- never selected
 * has_rating. Only getByIdWithDetails did. So the field arrived undefined and
 * App.js's "not o.has_rating" was true for every completed order, forever.
 *
 * This is the half that needs a real database: that the EXISTS now answers
 * true and false correctly for the same customer, across pagination, and that
 * rateDriver's already-rated answer is distinguishable from a real failure.
 * Both are asserted against real rows in driver_ratings, which carries a
 * UNIQUE (order_id).
 *
 * Every row is tagged and deleted in afterAll. Skipped without DATABASE_URL
 * (tests/setup/testEnv.js refuses anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-367 has_rating on the customer orders list (real database)', () => {
  const tag = `fi367-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let Order;
  let Rating;
  let userId;
  let driverId;

  const makeOrder = async (n, status = 'completed') => {
    const r = await pool.query(
      `INSERT INTO orders (user_id, driver_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method, pickup_address, dropoff_address,
                           delivery_payment_status)
       VALUES ($1, $2, $3, 310.00, 90.00, 400.00, $4, 'paid', 'card', 'Store', 'Home', 'released')
       RETURNING id`,
      [userId, driverId, `${tag}-${n}`, status],
    );
    return r.rows[0].id;
  };

  const listed = async (orderId) => {
    const rows = await Order.getUserOrders(userId, 1, 50);
    return rows.find((o) => o.id === orderId);
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Order = require('../../src/models/Order');
    Rating = require('../../src/models/Rating');

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      ['Qq Rating Shopper Qq', `${tag}-customer@example.test`],
    );
    userId = u.rows[0].id;

    const dr = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status, is_online)
       VALUES ($1, $2, 'x', 'approved', true) RETURNING id`,
      [`${tag}-driver`, `${tag}-driver@example.test`],
    );
    driverId = dr.rows[0].id;
  });

  afterAll(async () => {
    if (!pool) return;
    const owned = 'SELECT id FROM orders WHERE user_id = $1';
    for (const table of ['driver_ratings', 'driver_wallet_ledger', 'order_status_history', 'order_cancellations']) {
      await pool.query(`DELETE FROM ${table} WHERE order_id IN (${owned})`, [userId]).catch(() => null);
    }
    await pool.query('DELETE FROM orders WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM drivers WHERE id = $1', [driverId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  // ─── The field itself ────────────────────────────────────────────────────

  test('an unrated order comes back with has_rating false, not undefined', async () => {
    const id = await makeOrder('unrated');

    const row = await listed(id);

    expect(row).toBeDefined();
    // The distinction the whole bug turned on: the app now sees an explicit
    // false it can trust, instead of a missing field it had to guess about.
    expect(row.has_rating).toBe(false);
    expect(row.has_rating).not.toBeUndefined();
  });

  test('a rated order comes back with has_rating true', async () => {
    const id = await makeOrder('rated');
    await Rating.submitRating(id, userId, driverId, 5, 'Great driver');

    const row = await listed(id);

    expect(row.has_rating).toBe(true);
  });

  test('both appear correctly in the same page, for the same customer', async () => {
    // The reported symptom was an already-rated order being offered again
    // alongside genuinely unrated ones, so the two must not be confusable.
    const ratedId = await makeOrder('mixed-rated');
    const unratedId = await makeOrder('mixed-unrated');
    await Rating.submitRating(ratedId, userId, driverId, 4, null);

    const rows = await Order.getUserOrders(userId, 1, 50);
    const rated = rows.find((o) => o.id === ratedId);
    const unrated = rows.find((o) => o.id === unratedId);

    expect(rated.has_rating).toBe(true);
    expect(unrated.has_rating).toBe(false);
  });

  test('the field survives pagination', async () => {
    const id = await makeOrder('paged');
    await Rating.submitRating(id, userId, driverId, 3, null);

    // Walk the pages rather than assuming which one it lands on.
    let found;
    for (let page = 1; page <= 10 && !found; page += 1) {
      const rows = await Order.getUserOrders(userId, page, 2);
      if (!rows.length) break;
      found = rows.find((o) => o.id === id);
    }

    expect(found).toBeDefined();
    expect(found.has_rating).toBe(true);
  });

  test('it agrees with getByIdWithDetails, which is where the expression came from', async () => {
    const id = await makeOrder('agree');
    await Rating.submitRating(id, userId, driverId, 5, null);

    const fromList = await listed(id);
    const fromDetail = await Order.getByIdWithDetails(id, userId);

    expect(fromList.has_rating).toBe(true);
    expect(fromDetail.has_rating).toBe(true);
  });

  // ─── The already-rated answer ────────────────────────────────────────────

  describe('a second rating on the same order', () => {
    test('is refused with the message the controller maps to ALREADY_RATED', async () => {
      const id = await makeOrder('double');
      await Rating.submitRating(id, userId, driverId, 5, null);

      // orderController.rateDriver matches this exact message to answer 409
      // with code ALREADY_RATED, which the app treats as success. The string
      // is the contract between the two, so it is pinned here deliberately.
      await expect(Rating.submitRating(id, userId, driverId, 4, null))
        .rejects.toThrow('You have already rated this delivery');
    });

    test('leaves the first rating exactly as it was', async () => {
      const id = await makeOrder('nooverwrite');
      await Rating.submitRating(id, userId, driverId, 5, 'first');
      await Rating.submitRating(id, userId, driverId, 1, 'second').catch(() => null);

      const r = await pool.query('SELECT rating, comment FROM driver_ratings WHERE order_id = $1', [id]);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0].rating).toBe(5);
      expect(r.rows[0].comment).toBe('first');
    });
  });

  // ─── The other refusals, unchanged ───────────────────────────────────────

  describe('the other refusals keep their own messages', () => {
    test('an order that is not completed cannot be rated', async () => {
      // This is why App.js now asks for status === 'completed' only: a
      // delivered order would raise a pop-up whose Submit could never work.
      const id = await makeOrder('delivered-only', 'delivered');

      await expect(Rating.submitRating(id, userId, driverId, 5, null))
        .rejects.toThrow('You can only rate a delivery after it is completed');
    });

    test('a long comment is TRUNCATED, never refused', async () => {
      // Deliberately not a 400: older app versions have no maxLength, and
      // rejecting them would be a regression. Rating.submitRating slices at
      // 1000, which is why no length validator was added to the route.
      const id = await makeOrder('longcomment');
      await Rating.submitRating(id, userId, driverId, 5, 'x'.repeat(1500));

      const r = await pool.query('SELECT comment FROM driver_ratings WHERE order_id = $1', [id]);
      expect(r.rows[0].comment).toHaveLength(1000);
    });
  });
});
