'use strict';
/**
 * tests/integration/orderRoomEviction.test.js
 *
 * FI-329 / FI-335 against a real Postgres, with the REAL socket module (not a
 * mock). The unit tests prove which transitions release an order's rooms;
 * this proves the wiring end to end on the path the issue was reported
 * against: a real order row that is really assigned to a real driver and then
 * really re-queued, with the eviction firing against a stub io that records
 * what the adapter was asked to do.
 *
 * Why it needs the database: requeueOrderForDriverSearch opens its own
 * transaction, takes SELECT ... FOR UPDATE on the order row, validates the
 * current state and only then commits. The rule being tested is "the release
 * happens after THAT commit, and not at all when it rolls back", which a
 * mocked client cannot really demonstrate.
 *
 * Nothing is emitted anywhere: io is a stub. Every row is tagged and deleted
 * in afterAll. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses
 * anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-329 order-room eviction (real database)', () => {
  const tag = `fi329-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let requeueOrderForDriverSearch;
  let assignDriver;
  let sockets;
  let userId;
  let driverId;
  let otherDriverId;

  // Records the adapter operations instead of performing them. `in(room)`
  // and `to(room)` are the only two io methods these paths use.
  let leaves;
  const makeIo = () => ({
    in: (room) => ({ socketsLeave: (rooms) => leaves.push([room, rooms]) }),
    to: () => ({ emit: () => {} }),
  });

  const makeOrder = async (n, status, assignedTo = null) => {
    const r = await pool.query(
      `INSERT INTO orders (user_id, driver_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method, pickup_address, dropoff_address,
                           delivery_payment_status)
       VALUES ($1, $2, $3, 310.00, 90.00, 400.00, $4, 'paid', 'card', 'Store', 'Home', 'pending_driver')
       RETURNING id`,
      [userId, assignedTo, `${tag}-${n}`, status],
    );
    return r.rows[0].id;
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ requeueOrderForDriverSearch, assignDriver } =
      require('../../src/services/orderStateMachineService'));
    // The real module, so the real evictDriverFromOrderRooms /
    // invalidateOrderAccess run against the stub io above.
    sockets = require('../../src/socket/socketServer');

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      ['Qq Eviction Shopper Qq', `${tag}-customer@example.test`],
    );
    userId = u.rows[0].id;

    const dr = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status, is_online)
       VALUES ($1, $2, 'x', 'approved', true) RETURNING id`,
      [`${tag}-driver`, `${tag}-driver@example.test`],
    );
    driverId = dr.rows[0].id;

    const dr2 = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status, is_online)
       VALUES ($1, $2, 'x', 'approved', true) RETURNING id`,
      [`${tag}-driver2`, `${tag}-driver2@example.test`],
    );
    otherDriverId = dr2.rows[0].id;
  });

  beforeEach(() => {
    leaves = [];
    sockets._orderAccessCache.clear();
  });

  afterAll(async () => {
    if (!pool) return;
    // assignDriver stages a pending payout, so the ledger references the
    // order rows: these have to go first or the orders DELETE hits
    // driver_wallet_ledger_order_id_fkey.
    const owned = 'SELECT id FROM orders WHERE user_id = $1';
    for (const table of ['driver_wallet_ledger', 'order_status_history', 'order_cancellations']) {
      await pool.query(`DELETE FROM ${table} WHERE order_id IN (${owned})`, [userId]).catch(() => null);
    }
    await pool.query('DELETE FROM orders WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM drivers WHERE id = ANY($1)', [[driverId, otherDriverId]]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  test('a real re-queue evicts the driver who held the order, from both of its rooms', async () => {
    const orderId = await makeOrder('a', 'driver_assigned', driverId);
    // A stale "yes" for this driver, as the live socket layer would hold for
    // up to 30 s after they lose the order.
    sockets._orderAccessCache.set(`sock-x:${orderId}`, { allowed: true, expiresAt: Date.now() + 30_000 });

    const result = await requeueOrderForDriverSearch(orderId, { io: makeIo() });

    expect(result.status).toBe('waiting_for_driver');
    expect(result.driver_id).toBeNull();
    expect(result.previous_driver_id).toBe(driverId);

    // One adapter call, against that driver's own room, naming both rooms.
    expect(leaves).toEqual([[`driver:${driverId}`, [`order:${orderId}`, `chat:${orderId}`]]]);
    // And the stale allow is gone, so the next check re-reads the row above.
    expect(sockets._orderAccessCache.has(`sock-x:${orderId}`)).toBe(false);

    const row = await pool.query('SELECT driver_id, status FROM orders WHERE id = $1', [orderId]);
    expect(row.rows[0].driver_id).toBeNull();
    expect(row.rows[0].status).toBe('waiting_for_driver');
  });

  test('a rolled-back re-queue evicts nobody and leaves the cache alone', async () => {
    // waiting_for_driver cannot be re-queued: this throws inside the
    // transaction and rolls back, so nothing changed hands.
    const orderId = await makeOrder('b', 'waiting_for_driver');
    sockets._orderAccessCache.set(`sock-y:${orderId}`, { allowed: true, expiresAt: Date.now() + 30_000 });

    await expect(requeueOrderForDriverSearch(orderId, { io: makeIo() }))
      .rejects.toThrow(/cannot be re-queued/);

    expect(leaves).toEqual([]);
    expect(sockets._orderAccessCache.has(`sock-y:${orderId}`)).toBe(true);
  });

  test('a real assignment invalidates the cache and evicts nobody', async () => {
    const orderId = await makeOrder('c', 'waiting_for_driver');
    // The trusted-driver case in miniature: a cached "no" from a join
    // attempt made a moment before being assigned.
    sockets._orderAccessCache.set(`sock-z:${orderId}`, { allowed: false, expiresAt: Date.now() + 30_000 });

    const result = await assignDriver(orderId, otherDriverId, { io: makeIo() });

    expect(result.driver_id).toBe(otherDriverId);
    expect(leaves).toEqual([]);
    // The stale "no" is cleared, so their next join re-reads and succeeds.
    expect(sockets._orderAccessCache.has(`sock-z:${orderId}`)).toBe(false);
  });

  test('only the re-queued order\'s cache entries are dropped', async () => {
    const orderId = await makeOrder('d', 'driver_assigned', driverId);
    const otherOrderId = await makeOrder('e', 'driver_assigned', otherDriverId);
    sockets._orderAccessCache.set(`sock-1:${orderId}`,      { allowed: true, expiresAt: Date.now() + 30_000 });
    sockets._orderAccessCache.set(`sock-2:${orderId}`,      { allowed: true, expiresAt: Date.now() + 30_000 });
    sockets._orderAccessCache.set(`sock-1:${otherOrderId}`, { allowed: true, expiresAt: Date.now() + 30_000 });

    await requeueOrderForDriverSearch(orderId, { io: makeIo() });

    expect(sockets._orderAccessCache.has(`sock-1:${orderId}`)).toBe(false);
    expect(sockets._orderAccessCache.has(`sock-2:${orderId}`)).toBe(false);
    // A second delivery in flight is not disturbed.
    expect(sockets._orderAccessCache.has(`sock-1:${otherOrderId}`)).toBe(true);
    expect(leaves).toEqual([[`driver:${driverId}`, [`order:${orderId}`, `chat:${orderId}`]]]);
  });
});
