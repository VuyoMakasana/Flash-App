'use strict';
/**
 * tests/integration/trustedDriverRequeue.test.js
 *
 * FI-362 against a real Postgres. The unit test in
 * tests/unit/trustedDriverRegression.test.js asserts that the UPDATE text
 * contains `preferred_driver_id = NULL` and that the mocked client returns
 * nulls -- but a mock returns whatever the fake was told to return, so it
 * cannot prove the columns really end up NULL in the table. That is the one
 * thing this file is for: insert a real order with a LIVE trusted-driver
 * window, re-queue it for real, and read both columns back out of the
 * database.
 *
 * It also pins the composition with FI-361: after the re-queue the row no
 * longer satisfies auto-match's `hasUnexpiredPreference`, which is what makes
 * the re-queued order auto-matchable again.
 *
 * Nothing is emitted anywhere: io is a stub. Every row is tagged and deleted
 * in afterAll. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses
 * anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-362 a re-queue clears the trusted-driver preference (real database)', () => {
  const tag = `fi362-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let requeueOrderForDriverSearch;
  let userId;
  let trustedDriverId;

  const io = { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }) };

  /** A paid order already assigned to the trusted driver, window still live. */
  const makeOrder = async (n, { preferredDriverId, expiresAt }) => {
    const r = await pool.query(
      `INSERT INTO orders (user_id, driver_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method, pickup_address, dropoff_address,
                           delivery_payment_status, delivery_mode,
                           preferred_driver_id, preferred_driver_expires_at)
       VALUES ($1, $2, $3, 310.00, 90.00, 400.00, 'driver_assigned', 'paid', 'card',
               'Store', 'Home', 'assigned', 'fleet', $4, $5)
       RETURNING id`,
      [userId, trustedDriverId, `${tag}-${n}`, preferredDriverId, expiresAt],
    );
    return r.rows[0].id;
  };

  const readPreference = async (orderId) => {
    const r = await pool.query(
      `SELECT status, driver_id, preferred_driver_id, preferred_driver_expires_at
       FROM orders WHERE id = $1`,
      [orderId],
    );
    return r.rows[0];
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ requeueOrderForDriverSearch } = require('../../src/services/orderStateMachineService'));

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      ['Qq Trusted Window Shopper Qq', `${tag}-customer@example.test`],
    );
    userId = u.rows[0].id;

    const dr = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status, is_online)
       VALUES ($1, $2, 'x', 'approved', true) RETURNING id`,
      [`${tag}-trusted`, `${tag}-trusted@example.test`],
    );
    trustedDriverId = dr.rows[0].id;
  });

  afterAll(async () => {
    if (!pool) return;
    // The requeue stages/reverses wallet rows that reference the orders, so
    // the children go first or the orders DELETE hits the FK.
    const owned = 'SELECT id FROM orders WHERE user_id = $1';
    for (const table of ['driver_wallet_ledger', 'order_status_history', 'order_cancellations']) {
      await pool.query(`DELETE FROM ${table} WHERE order_id IN (${owned})`, [userId]).catch(() => null);
    }
    await pool.query('DELETE FROM orders WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM drivers WHERE id = $1', [trustedDriverId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  test('both preference columns are really NULL in the table afterwards', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const orderId = await makeOrder('a', { preferredDriverId: trustedDriverId, expiresAt });

    // Precondition: the window really is live in the database before we start.
    const before = await readPreference(orderId);
    expect(before.preferred_driver_id).toBe(trustedDriverId);
    expect(new Date(before.preferred_driver_expires_at).getTime()).toBeGreaterThan(Date.now());

    const result = await requeueOrderForDriverSearch(orderId, { io });

    expect(result.status).toBe('waiting_for_driver');
    expect(result.previous_driver_id).toBe(trustedDriverId);

    // The point of the file: read it back out of Postgres, not off the mock.
    const after = await readPreference(orderId);
    expect(after.status).toBe('waiting_for_driver');
    expect(after.driver_id).toBeNull();
    expect(after.preferred_driver_id).toBeNull();
    expect(after.preferred_driver_expires_at).toBeNull();
  });

  test('the re-queued row no longer looks reserved to auto-match (FI-361 + FI-362)', async () => {
    const orderId = await makeOrder('b', {
      preferredDriverId: trustedDriverId,
      expiresAt: new Date(Date.now() + 60_000),
    });

    await requeueOrderForDriverSearch(orderId, { io });

    // Exactly the test autoAssignNearestDriver now runs, against the real row.
    const row = await readPreference(orderId);
    const hasUnexpiredPreference =
      row.preferred_driver_id &&
      row.preferred_driver_expires_at &&
      new Date(row.preferred_driver_expires_at).getTime() > Date.now();
    expect(hasUnexpiredPreference).toBeFalsy();

    // And the four-branch SQL filter that gates the driver list agrees: the
    // order is visible to a driver who is not the (former) trusted one.
    const visible = await pool.query(
      `SELECT 1 FROM orders o
       WHERE o.id = $1
         AND o.status = 'waiting_for_driver'
         AND o.driver_id IS NULL
         AND (
           o.preferred_driver_id IS NULL
           OR o.preferred_driver_id = $2
           OR o.preferred_driver_expires_at IS NULL
           OR o.preferred_driver_expires_at <= NOW()
         )`,
      [orderId, '00000000-0000-0000-0000-000000000000'],
    );
    expect(visible.rows).toHaveLength(1);
  });

  test('a rolled-back re-queue leaves the live window exactly as it was', async () => {
    // waiting_for_driver cannot be re-queued, so this throws inside the
    // transaction. The preference must survive the rollback untouched.
    const expiresAt = new Date(Date.now() + 60_000);
    const r = await pool.query(
      `INSERT INTO orders (user_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method, pickup_address, dropoff_address,
                           delivery_payment_status, delivery_mode,
                           preferred_driver_id, preferred_driver_expires_at)
       VALUES ($1, $2, 310.00, 90.00, 400.00, 'waiting_for_driver', 'paid', 'card',
               'Store', 'Home', 'pending_driver', 'fleet', $3, $4)
       RETURNING id`,
      [userId, `${tag}-c`, trustedDriverId, expiresAt],
    );
    const orderId = r.rows[0].id;

    await expect(requeueOrderForDriverSearch(orderId, { io }))
      .rejects.toThrow(/cannot be re-queued/);

    const after = await readPreference(orderId);
    expect(after.preferred_driver_id).toBe(trustedDriverId);
    expect(new Date(after.preferred_driver_expires_at).getTime())
      .toBe(expiresAt.getTime());
  });
});
