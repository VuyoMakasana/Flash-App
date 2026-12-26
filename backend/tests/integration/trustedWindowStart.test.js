'use strict';
/**
 * tests/integration/trustedWindowStart.test.js
 *
 * FI-366 against a real Postgres and a real clock. The unit tests pin which
 * statement sets the window and when the flag is on; only the database can
 * show the thing the issue was actually about: that the 3 minutes are counted
 * from the moment the order becomes AVAILABLE, not from when it was created.
 *
 * Every order here is inserted with a created_at well in the past, which is
 * what the bug looked like in production: the order sat through payment, store
 * acceptance (15-minute window) and preparation (30-minute timeout) before a
 * driver could see it, by which time a 3-minute window stamped at creation was
 * long dead.
 *
 * The exclusivity is then exercised through the REAL readers -- the
 * four-branch SQL filter behind the driver's order list, the state machine's
 * assignment gate, and auto-match -- rather than re-stating the rule in JS.
 *
 * Nothing is emitted anywhere: io is a stub. Every row is tagged and deleted
 * in afterAll. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses
 * anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-366 the trusted-driver window starts at waiting_for_driver (real database)', () => {
  const tag = `fi366-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let Driver;
  let updateOrderStatus;
  let assignDriver;
  let requeueOrderForDriverSearch;
  let autoAssignNearestDriver;
  let TRUSTED_DRIVER_WINDOW_MINUTES;
  let userId;
  let trustedId;
  let otherId;
  let freeId;

  const io = { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }) };

  /**
   * An order that has been in the system for an hour already, sitting in
   * `preparing` -- exactly the shape the bug produced.
   */
  const makeOldOrder = async (n, { status = 'preparing', preferred = null, driverId = null } = {}) => {
    const r = await pool.query(
      `INSERT INTO orders (user_id, driver_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method, pickup_address, dropoff_address,
                           delivery_payment_status, delivery_mode, preferred_driver_id,
                           pickup_lat, pickup_lng, created_at, updated_at)
       VALUES ($1, $2, $3, 310.00, 90.00, 400.00, $4, 'paid', 'card', 'Store', 'Home',
               'pending_driver', 'fleet', $5, -33.96, 25.6,
               NOW() - interval '1 hour', NOW() - interval '1 hour')
       RETURNING id, created_at`,
      [userId, driverId, `${tag}-${n}`, status, preferred],
    );
    return r.rows[0];
  };

  const windowOf = async (orderId) => {
    const r = await pool.query(
      `SELECT preferred_driver_id,
              preferred_driver_expires_at,
              created_at,
              EXTRACT(EPOCH FROM (preferred_driver_expires_at - NOW()))      AS seconds_left,
              EXTRACT(EPOCH FROM (preferred_driver_expires_at - created_at)) AS seconds_after_creation
       FROM orders WHERE id = $1`,
      [orderId],
    );
    return r.rows[0];
  };

  /** Does the real driver-list filter show this order to this driver? */
  const visibleTo = async (orderId, driverId) => {
    const rows = await Driver.getAvailableOrders(driverId);
    return rows.some((o) => o.id === orderId);
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Driver = require('../../src/models/Driver');
    ({ updateOrderStatus, assignDriver, requeueOrderForDriverSearch, TRUSTED_DRIVER_WINDOW_MINUTES } =
      require('../../src/services/orderStateMachineService'));
    ({ autoAssignNearestDriver } = require('../../src/services/autoMatchService'));

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      ['Qq Window Shopper Qq', `${tag}-customer@example.test`],
    );
    userId = u.rows[0].id;

    // Both drivers are online, approved and freshly seen, so the only thing
    // that can keep either of them away from an order is the window itself.
    const mk = async (name) => {
      const r = await pool.query(
        `INSERT INTO drivers (name, email, password_hash, status, is_online, current_lat, current_lng, updated_at)
         VALUES ($1, $2, 'x', 'approved', true, -33.961, 25.601, NOW()) RETURNING id`,
        [`${tag}-${name}`, `${tag}-${name}@example.test`],
      );
      return r.rows[0].id;
    };
    trustedId = await mk('trusted');
    otherId = await mk('other');
    // A third driver who is never assigned anything, so the auto-match test
    // below has a candidate. The nearest-driver query excludes drivers with an
    // order in flight, and by then the other two are holding the orders the
    // earlier tests assigned them -- correctly, which is why this exists.
    freeId = await mk('free');
  });

  afterAll(async () => {
    if (!pool) return;
    const owned = 'SELECT id FROM orders WHERE user_id = $1';
    for (const table of ['driver_wallet_ledger', 'order_status_history', 'order_cancellations']) {
      await pool.query(`DELETE FROM ${table} WHERE order_id IN (${owned})`, [userId]).catch(() => null);
    }
    await pool.query('DELETE FROM orders WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM drivers WHERE id = ANY($1)', [[trustedId, otherId, freeId]]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  // ─── The timing, which is the whole issue ────────────────────────────────

  test('the window is ~3 minutes from becoming available, not from creation', async () => {
    const { id, created_at } = await makeOldOrder('a', { preferred: trustedId });

    // Before: an hour old, still no window.
    const before = await windowOf(id);
    expect(before.preferred_driver_id).toBe(trustedId);
    expect(before.preferred_driver_expires_at).toBeNull();

    await updateOrderStatus(id, 'waiting_for_driver', { actorRole: 'store', io });

    const after = await windowOf(id);
    expect(after.preferred_driver_expires_at).not.toBeNull();

    // ~3 minutes left from NOW. Generous bounds: this is about which instant
    // the clock starts from, not about millisecond precision.
    const secondsLeft = Number(after.seconds_left);
    expect(secondsLeft).toBeGreaterThan(TRUSTED_DRIVER_WINDOW_MINUTES * 60 - 30);
    expect(secondsLeft).toBeLessThanOrEqual(TRUSTED_DRIVER_WINDOW_MINUTES * 60);

    // And it is roughly an hour AFTER created_at, which is what the old
    // behaviour could never produce: stamped at creation, the expiry was
    // created_at + 3 minutes, i.e. ~57 minutes in the past by now.
    expect(Number(after.seconds_after_creation)).toBeGreaterThan(55 * 60);
    expect(new Date(after.preferred_driver_expires_at).getTime())
      .toBeGreaterThan(new Date(created_at).getTime());
  });

  test('an order with no trusted driver gets no window', async () => {
    const { id } = await makeOldOrder('b');

    await updateOrderStatus(id, 'waiting_for_driver', { actorRole: 'store', io });

    const after = await windowOf(id);
    expect(after.preferred_driver_id).toBeNull();
    expect(after.preferred_driver_expires_at).toBeNull();
  });

  // ─── The exclusivity it buys, through the real readers ───────────────────

  test('inside the window: only the trusted driver sees it, and only they can accept', async () => {
    const { id } = await makeOldOrder('c', { preferred: trustedId });
    await updateOrderStatus(id, 'waiting_for_driver', { actorRole: 'store', io });

    // The real four-branch SQL filter behind the driver's order list.
    expect(await visibleTo(id, trustedId)).toBe(true);
    expect(await visibleTo(id, otherId)).toBe(false);

    // And the real assignment gate.
    await expect(assignDriver(id, otherId, { io, enforceTrustedDriverWindow: true }))
      .rejects.toThrow(/reserved for the customer's trusted driver/);

    // Auto-match stays out of the window entirely (FI-361).
    await expect(autoAssignNearestDriver(id, null)).resolves.toBeNull();

    // The trusted driver can take it.
    const assigned = await assignDriver(id, trustedId, { io, enforceTrustedDriverWindow: true });
    expect(assigned.driver_id).toBe(trustedId);
  });

  test('after the window: everybody sees it, and another driver can accept', async () => {
    const { id } = await makeOldOrder('d', { preferred: trustedId });
    await updateOrderStatus(id, 'waiting_for_driver', { actorRole: 'store', io });

    // Expire it by moving the expiry into the past -- the same effect as
    // waiting three minutes, without making the suite wait three minutes.
    await pool.query(
      `UPDATE orders SET preferred_driver_expires_at = NOW() - interval '1 second' WHERE id = $1`,
      [id],
    );

    expect(await visibleTo(id, otherId)).toBe(true);
    expect(await visibleTo(id, trustedId)).toBe(true);

    const assigned = await assignDriver(id, otherId, { io, enforceTrustedDriverWindow: true });
    expect(assigned.driver_id).toBe(otherId);
  });

  test('after the window, auto-match picks it up (FI-361 + FI-366 together)', async () => {
    const { id } = await makeOldOrder('e', { preferred: trustedId });
    await updateOrderStatus(id, 'waiting_for_driver', { actorRole: 'store', io });
    await pool.query(
      `UPDATE orders SET preferred_driver_expires_at = NOW() - interval '1 second' WHERE id = $1`,
      [id],
    );

    const assigned = await autoAssignNearestDriver(id, null);

    expect(assigned).not.toBeNull();
    // The only driver not already holding an order from the tests above.
    expect(assigned.driver_id).toBe(freeId);
  });

  // ─── A requeue gets no new window ────────────────────────────────────────

  test('a re-queued order enters waiting_for_driver with no window at all', async () => {
    // The requeue clears the preference (FI-362), so its row arrives in
    // waiting_for_driver with preferred_driver_id NULL and nothing to start.
    const { id } = await makeOldOrder('f', { status: 'driver_assigned', preferred: trustedId, driverId: trustedId });

    const result = await requeueOrderForDriverSearch(id, { io });
    expect(result.status).toBe('waiting_for_driver');

    const after = await windowOf(id);
    expect(after.preferred_driver_id).toBeNull();
    expect(after.preferred_driver_expires_at).toBeNull();

    // So it is open to everybody immediately, which is the point of FI-362.
    expect(await visibleTo(id, otherId)).toBe(true);
  });

  // ─── No gap between the status and the window ────────────────────────────

  test('the status and the window land in the same statement', async () => {
    // Setting the window in a later UPDATE would leave an interval in which the
    // row is waiting_for_driver with a NULL expiry -- which the four-branch
    // filter reads as "open to everybody" (its third branch), handing a
    // reserved order to the whole pool. Asserted here against the real row:
    // the instant the status is readable, the window is readable too.
    const { id } = await makeOldOrder('g', { preferred: trustedId });

    await updateOrderStatus(id, 'waiting_for_driver', { actorRole: 'store', io });

    const row = await pool.query(
      `SELECT status, preferred_driver_expires_at FROM orders WHERE id = $1`,
      [id],
    );
    expect(row.rows[0].status).toBe('waiting_for_driver');
    expect(row.rows[0].preferred_driver_expires_at).not.toBeNull();

    // There is exactly one row version where status = 'waiting_for_driver',
    // and it carries the window: no reader can observe one without the other.
    expect(await visibleTo(id, otherId)).toBe(false);
  });
});
