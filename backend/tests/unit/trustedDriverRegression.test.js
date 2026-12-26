'use strict';
/**
 * tests/unit/trustedDriverRegression.test.js
 *
 * FI-329's room eviction and FI-335's cache invalidation must not change
 * anything about trusted (preferred) drivers. The risk the founder asked to
 * be proved against is specific: a customer's trusted driver has an order
 * RESERVED for them for TRUSTED_DRIVER_WINDOW_MINUTES, and if an eviction or
 * a cache invalidation could produce a "no" for them, they would be locked
 * out of an order nobody else is allowed to take either.
 *
 * It cannot:
 *   - evictDriverFromOrderRooms is only ever called with the driver who HELD
 *     the order; a preferred driver is never in order:<id> before accepting,
 *     because the join requires orders.driver_id = them.
 *   - invalidateOrderAccess can only DELETE cache entries. There is no code
 *     path by which it writes an `allowed: false`. The next check re-reads the
 *     database, which is the authority.
 *
 * These tests drive the REAL state machine (socket layer mocked) and cover
 * the four behaviours that were asked for by number, plus what a requeue does
 * to the window. Describe 2 was a CHARACTERISATION of the FI-362 bug (the
 * preference survived a requeue and kept pointing at the driver who had just
 * given the order back); the founder decided to clear it, so that describe is
 * now inverted and asserts the fix instead.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/DriverWallet');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/emailService');
jest.mock('../../src/socket/socketServer', () => Object.assign(jest.fn(), {
  evictDriverFromOrderRooms: jest.fn(),
  invalidateOrderAccess: jest.fn(),
}));

const pool = require('../../src/config/database');
const DriverWallet = require('../../src/models/DriverWallet');
const notificationService = require('../../src/services/notificationService');
const emailService = require('../../src/services/emailService');
const sockets = require('../../src/socket/socketServer');
const {
  assignDriver,
  requeueOrderForDriverSearch,
} = require('../../src/services/orderStateMachineService');

const ORDER = 'order-trust-1';
const TRUSTED = 'driver-TRUSTED';
const OTHER = 'driver-OTHER';

function makeClient(orderRow, overrides = {}) {
  const calls = [];
  const query = jest.fn(async (sql, params) => {
    calls.push([sql, params]);
    const s = sql.trim();
    if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) return { rows: [] };
    if (overrides.driverCheck && /FROM drivers\b/i.test(s)) return overrides.driverCheck(params);
    if (/SELECT \* FROM orders WHERE id = \$1\s+FOR UPDATE/i.test(s)) {
      return { rows: orderRow ? [orderRow] : [] };
    }
    if (/UPDATE orders\b/i.test(s)) {
      const updated = overrides.applyUpdate ? overrides.applyUpdate(orderRow, params) : { ...orderRow };
      return { rows: [updated] };
    }
    return { rows: [] };
  });
  return { query, release: jest.fn(), calls };
}

const io = { in: jest.fn(() => ({ socketsLeave: jest.fn() })), to: jest.fn(() => ({ emit: jest.fn() })) };

const inWindow  = () => new Date(Date.now() + 60_000).toISOString();
const expired   = () => new Date(Date.now() - 60_000).toISOString();

const reservedOrder = (expiresAt) => ({
  id: ORDER, status: 'waiting_for_driver', driver_id: null, user_id: 'u1',
  driver_payout: '90.00',
  preferred_driver_id: TRUSTED,
  preferred_driver_expires_at: expiresAt,
});

beforeEach(() => {
  jest.clearAllMocks();
  sockets.evictDriverFromOrderRooms.mockReturnValue(true);
  sockets.invalidateOrderAccess.mockReturnValue(0);
  DriverWallet.addPending = jest.fn().mockResolvedValue();
  DriverWallet.releasePending = jest.fn().mockResolvedValue();
  DriverWallet.reversePending = jest.fn().mockResolvedValue();
  notificationService.notifyUserOrderUpdate = jest.fn().mockResolvedValue();
  emailService.sendReturnAwaitingReviewEmail = jest.fn().mockResolvedValue();
  emailService.sendStoreNewOrderEmail = jest.fn().mockResolvedValue();
  pool.query = jest.fn().mockResolvedValue({ rows: [] });
});

// ─── 1. The trusted driver can still accept inside their window ────────────

describe('1 — a trusted driver can still accept an order reserved for them', () => {
  test('accepts inside the window, and is never evicted in the process', async () => {
    pool.connect.mockResolvedValue(makeClient(reservedOrder(inWindow()), {
      driverCheck: () => ({ rows: [{ id: TRUSTED }] }),
      applyUpdate: (row) => ({ ...row, driver_id: TRUSTED, status: 'driver_assigned' }),
    }));

    const result = await assignDriver(ORDER, TRUSTED, { io, enforceTrustedDriverWindow: true });

    expect(result.driver_id).toBe(TRUSTED);
    expect(result.status).toBe('driver_assigned');
    // The whole point: assignment evicts NOBODY. The only socket-layer call
    // on this path is the invalidation, which can only delete entries.
    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
  });

  test('the invalidation on assignment CLEARS a stale "no" rather than creating one', async () => {
    // A trusted driver who opened the order screen a moment before being
    // assigned cached `allowed: false` for up to 30 s. Before FI-335 that
    // stale no survived past their own assignment. invalidateOrderAccess has
    // no branch that writes a value -- it only deletes -- so the next check
    // re-reads the database and sees the assignment.
    pool.connect.mockResolvedValue(makeClient(reservedOrder(inWindow()), {
      driverCheck: () => ({ rows: [{ id: TRUSTED }] }),
      applyUpdate: (row) => ({ ...row, driver_id: TRUSTED, status: 'driver_assigned' }),
    }));

    await assignDriver(ORDER, TRUSTED, { io, enforceTrustedDriverWindow: true });

    expect(sockets.invalidateOrderAccess).toHaveBeenCalledTimes(1);
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
  });
});

// ─── 2. A requeue clears the preference (FI-362, founder decision) ──────

describe('2 — a requeue from a trusted driver clears the preference', () => {
  // This describe used to pin the OPPOSITE: that the UPDATE never mentioned
  // preferred_driver at all, and that both columns survived the requeue. That
  // was the characterisation of FI-362, recorded while (d) was built and
  // deliberately not fixed then. The founder decided on 2026-12-26 to clear
  // the preference, so these assertions are inverted rather than deleted --
  // the behaviour they describe is the thing that changed.

  /** The fake has to model what Postgres really returns after the new UPDATE. */
  const requeueUpdate = (row) => ({
    ...row,
    driver_id: null,
    status: 'waiting_for_driver',
    preferred_driver_id: null,
    preferred_driver_expires_at: null,
  });

  const assignedToTrusted = (expiresAt) => ({
    id: ORDER, status: 'driver_assigned', driver_id: TRUSTED, user_id: 'u1',
    preferred_driver_id: TRUSTED, preferred_driver_expires_at: expiresAt,
  });

  test('the UPDATE sets both preference columns to NULL', async () => {
    const client = makeClient(assignedToTrusted(inWindow()), { applyUpdate: requeueUpdate });
    pool.connect.mockResolvedValue(client);

    await requeueOrderForDriverSearch(ORDER, { io });

    const update = client.calls.find(([sql]) => /UPDATE orders/i.test(sql))[0];
    expect(update).toMatch(/preferred_driver_id\s*=\s*NULL/i);
    expect(update).toMatch(/preferred_driver_expires_at\s*=\s*NULL/i);
  });

  test('the returned row carries nulls, so the offer goes to every driver', async () => {
    // offerRequeuedOrder reads these two fields straight off the returned row
    // and hands them to notifyDriversNewOrder, which takes its broadcast
    // branch when they are null. Before FI-362 the push went back to the
    // driver who had just cancelled, and to nobody else, while the
    // driver_pool socket broadcast went to everyone -- two audiences at once.
    pool.connect.mockResolvedValue(makeClient(assignedToTrusted(inWindow()), { applyUpdate: requeueUpdate }));

    const result = await requeueOrderForDriverSearch(ORDER, { io });

    expect(result.preferred_driver_id).toBeNull();
    expect(result.preferred_driver_expires_at).toBeNull();
  });

  test('the driver who gave the order back still leaves its rooms', async () => {
    // (d)'s behaviour, unchanged by FI-362.
    pool.connect.mockResolvedValue(makeClient(assignedToTrusted(inWindow()), { applyUpdate: requeueUpdate }));

    const result = await requeueOrderForDriverSearch(ORDER, { io });

    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledWith(io, ORDER, TRUSTED);
    expect(result.previous_driver_id).toBe(TRUSTED);
  });

  test('an order that never had a preference requeues exactly as before', async () => {
    const plain = {
      id: ORDER, status: 'driver_assigned', driver_id: OTHER, user_id: 'u1',
      preferred_driver_id: null, preferred_driver_expires_at: null,
    };
    pool.connect.mockResolvedValue(makeClient(plain, { applyUpdate: requeueUpdate }));

    const result = await requeueOrderForDriverSearch(ORDER, { io });

    expect(result.status).toBe('waiting_for_driver');
    expect(result.driver_id).toBeNull();
    expect(result.preferred_driver_id).toBeNull();
    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledWith(io, ORDER, OTHER);
  });
});

// ─── 3. An evicted trusted driver can take the same order again ────────────

describe('3 — an evicted trusted driver can accept the same order again later', () => {
  test('is reassignable after the requeue, and the assignment clears the cache again', async () => {
    // Step 1: the order is taken off them (reassign cron / their own cancel).
    const assigned = {
      id: ORDER, status: 'driver_assigned', driver_id: TRUSTED, user_id: 'u1',
      preferred_driver_id: TRUSTED, preferred_driver_expires_at: inWindow(),
    };
    pool.connect.mockResolvedValue(makeClient(assigned, {
      // FI-362: the real UPDATE now clears the preference as well.
      applyUpdate: (row) => ({
        ...row, driver_id: null, status: 'waiting_for_driver',
        preferred_driver_id: null, preferred_driver_expires_at: null,
      }),
    }));
    await requeueOrderForDriverSearch(ORDER, { io });
    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledWith(io, ORDER, TRUSTED);

    // Step 2: nothing about the eviction blocks them from taking it back.
    // Room membership is not authorization -- it is re-derived from
    // orders.driver_id on every join, which is why rejoining works.
    jest.clearAllMocks();
    sockets.invalidateOrderAccess.mockReturnValue(0);
    pool.connect.mockResolvedValue(makeClient(reservedOrder(inWindow()), {
      driverCheck: () => ({ rows: [{ id: TRUSTED }] }),
      applyUpdate: (row) => ({ ...row, driver_id: TRUSTED, status: 'driver_assigned' }),
    }));

    const result = await assignDriver(ORDER, TRUSTED, { io, enforceTrustedDriverWindow: true });

    expect(result.driver_id).toBe(TRUSTED);
    // The cache entry written while they had no claim is dropped, so their
    // next join_order_chat / track_order re-reads and succeeds.
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
  });
});

// ─── 4. Other drivers: blocked inside the window, free after it ────────────

describe('4 — the exclusivity window itself is untouched', () => {
  test('another driver still cannot accept inside the window', async () => {
    pool.connect.mockResolvedValue(makeClient(reservedOrder(inWindow()), {
      driverCheck: () => ({ rows: [{ id: OTHER }] }),
    }));

    await expect(
      assignDriver(ORDER, OTHER, { io, enforceTrustedDriverWindow: true }),
    ).rejects.toThrow(/reserved for the customer's trusted driver/);

    // A rejected assignment releases nothing at all.
    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
  });

  test('another driver can accept once the window has expired', async () => {
    pool.connect.mockResolvedValue(makeClient(reservedOrder(expired()), {
      driverCheck: () => ({ rows: [{ id: OTHER }] }),
      applyUpdate: (row) => ({ ...row, driver_id: OTHER, status: 'driver_assigned' }),
    }));

    const result = await assignDriver(ORDER, OTHER, { io, enforceTrustedDriverWindow: true });

    expect(result.driver_id).toBe(OTHER);
    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
  });

  test('the customer\'s own selectDriver path is still exempt from the window', async () => {
    // orderController.selectDriver deliberately omits enforceTrustedDriverWindow:
    // the customer picking a driver themselves overrides their own standing
    // preference. Proved here at the state-machine level; the controller's
    // call shape is pinned in tests/unit/trustedDriverCallSites.test.js.
    pool.connect.mockResolvedValue(makeClient(reservedOrder(inWindow()), {
      driverCheck: () => ({ rows: [{ id: OTHER }] }),
      applyUpdate: (row) => ({ ...row, driver_id: OTHER, status: 'driver_assigned' }),
    }));

    const result = await assignDriver(ORDER, OTHER, { io });

    expect(result.driver_id).toBe(OTHER);
  });
});
