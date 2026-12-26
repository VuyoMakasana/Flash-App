'use strict';
/**
 * tests/unit/autoMatchTrustedWindow.test.js
 *
 * FI-361: `autoAssignNearestDriver` used to skip an order FOREVER once it had
 * ever had a preferred driver:
 *
 *     if (order.delivery_mode !== "fleet" || order.preferred_driver_id) return null;
 *
 * a bare presence check with no expiry test -- the only reader of this field
 * in the codebase without one. `Order.create` sets
 * `preferred_driver_expires_at` to now + 3 minutes and nothing extends it, so
 * every other path opens the order to all drivers after 3 minutes while
 * auto-match stayed permanently out. It still reached drivers through the pool
 * broadcast and the offer push, so the order was never invisible -- it just
 * lost the one mechanism that assigns a driver without anybody tapping.
 *
 * These tests drive the REAL autoMatchService against a mocked pool, and pin
 * both halves: the window is still exactly as exclusive as it was INSIDE the
 * three minutes, and the order is auto-matchable once it lapses.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/UserBlock', () => ({ getBlockedDriverIdsForUser: jest.fn().mockResolvedValue([]) }));
jest.mock('../../src/services/orderStateMachineService', () => ({ assignDriver: jest.fn() }));
jest.mock('../../src/services/notificationService', () => ({ notifyDriverAssigned: jest.fn() }));

const pool = require('../../src/config/database');
const { assignDriver } = require('../../src/services/orderStateMachineService');
const { autoAssignNearestDriver } = require('../../src/services/autoMatchService');

const ORDER = 'order-1';
const TRUSTED = 'driver-TRUSTED';
const NEAREST = 'driver-NEAREST';

const inWindow = () => new Date(Date.now() + 60_000).toISOString();
const expired  = () => new Date(Date.now() - 60_000).toISOString();

/** A paid, fleet-mode order sitting in waiting_for_driver. */
const orderRow = (over = {}) => ({
  id: ORDER,
  user_id: 'u1',
  delivery_mode: 'fleet',
  status: 'waiting_for_driver',
  preferred_driver_id: null,
  preferred_driver_expires_at: null,
  pickup_lat: -33.96,
  pickup_lng: 25.6,
  ...over,
});

/**
 * Two queries in order: the order SELECT, then the nearest-driver SELECT.
 * UserBlock is mocked out, so it adds no pool.query call of its own.
 */
function mockQueries(order, nearest = [{ id: NEAREST, distance_km: 1.2 }]) {
  pool.query = jest.fn()
    .mockResolvedValueOnce({ rows: order ? [order] : [] })
    .mockResolvedValueOnce({ rows: nearest });
}

beforeEach(() => {
  jest.clearAllMocks();
  assignDriver.mockResolvedValue({ id: ORDER, driver_id: NEAREST, status: 'driver_assigned' });
});

// ─── Inside the window: unchanged, still exclusive ──────────────────────────

describe('inside the 3-minute trusted-driver window', () => {
  test('the order is skipped, and no driver is even looked for', async () => {
    mockQueries(orderRow({ preferred_driver_id: TRUSTED, preferred_driver_expires_at: inWindow() }));

    await expect(autoAssignNearestDriver(ORDER, null)).resolves.toBeNull();

    // It returns before the nearest-driver query, exactly as it did before
    // FI-361 -- the trusted driver's exclusivity is untouched.
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(assignDriver).not.toHaveBeenCalled();
  });

  test('that holds even when the nearest driver IS the trusted driver', async () => {
    // Deliberately not "clever": the window exists so the trusted driver can
    // CHOOSE to accept, so auto-match stays out of it entirely rather than
    // assigning the order to them on their behalf. Unchanged behaviour.
    mockQueries(
      orderRow({ preferred_driver_id: TRUSTED, preferred_driver_expires_at: inWindow() }),
      [{ id: TRUSTED, distance_km: 0.1 }],
    );

    await expect(autoAssignNearestDriver(ORDER, null)).resolves.toBeNull();
    expect(assignDriver).not.toHaveBeenCalled();
  });
});

// ─── Once it lapses: the bug, fixed ─────────────────────────────────────────

describe('once the window has expired', () => {
  test('the order is auto-matched to the nearest driver (FI-361)', async () => {
    mockQueries(orderRow({ preferred_driver_id: TRUSTED, preferred_driver_expires_at: expired() }));

    const result = await autoAssignNearestDriver(ORDER, null);

    expect(result).toEqual({ id: ORDER, driver_id: NEAREST, status: 'driver_assigned' });
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(assignDriver).toHaveBeenCalledWith(ORDER, NEAREST, expect.objectContaining({ enforceTrustedDriverWindow: true }));
  });

  test('a preference with a NULL expiry counts as open, like the SQL filter does', async () => {
    // models/Driver.js's four-branch filter treats `preferred_driver_expires_at
    // IS NULL` as open to everybody (its third branch). Auto-match now agrees.
    mockQueries(orderRow({ preferred_driver_id: TRUSTED, preferred_driver_expires_at: null }));

    const result = await autoAssignNearestDriver(ORDER, null);

    expect(result).not.toBeNull();
    expect(assignDriver).toHaveBeenCalled();
  });
});

// ─── Everything else about the function is unchanged ────────────────────────

describe('the other guards are untouched', () => {
  test('an order with no preference at all is still auto-matched', async () => {
    mockQueries(orderRow());
    await expect(autoAssignNearestDriver(ORDER, null)).resolves.not.toBeNull();
  });

  test('a non-fleet order is still skipped, whatever the expiry says', async () => {
    mockQueries(orderRow({ delivery_mode: 'pick', preferred_driver_expires_at: expired() }));

    await expect(autoAssignNearestDriver(ORDER, null)).resolves.toBeNull();
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(assignDriver).not.toHaveBeenCalled();
  });

  test('an order that is not waiting_for_driver is still skipped', async () => {
    mockQueries(orderRow({ status: 'preparing' }));

    await expect(autoAssignNearestDriver(ORDER, null)).resolves.toBeNull();
    expect(assignDriver).not.toHaveBeenCalled();
  });

  test('no order, or no driver nearby, still returns null', async () => {
    mockQueries(null);
    await expect(autoAssignNearestDriver(ORDER, null)).resolves.toBeNull();

    jest.clearAllMocks();
    mockQueries(orderRow(), []);
    await expect(autoAssignNearestDriver(ORDER, null)).resolves.toBeNull();
    expect(assignDriver).not.toHaveBeenCalled();
  });
});

// ─── The column the expiry check depends on ─────────────────────────────────

describe('the order SELECT', () => {
  test('fetches preferred_driver_expires_at', async () => {
    // Without this column in the SELECT the expiry check silently reads
    // `undefined`, which is falsy -- so the window would stop working and
    // every test above would still pass except this one. Pinned on purpose.
    mockQueries(orderRow());
    await autoAssignNearestDriver(ORDER, null);

    const [sql] = pool.query.mock.calls[0];
    expect(sql).toMatch(/preferred_driver_expires_at/);
    expect(sql).toMatch(/preferred_driver_id/);
  });
});

// ─── The second check, under FOR UPDATE ─────────────────────────────────────

describe('assignDriver re-checks the window (founder review)', () => {
  test('a window that comes alive between the two reads cannot be bypassed', async () => {
    // Today this cannot happen: the expiry is written once by Order.create and
    // only ever cleared, so it is monotonic. It is guarded anyway because
    // FI-366's likely fix -- start the window when the order reaches
    // waiting_for_driver -- makes the expiry restartable, and from then on
    // this flag is the only thing standing between auto-match and handing a
    // reserved order to a stranger. Simulated by having assignDriver's own
    // FOR UPDATE check refuse, exactly as the real one does.
    mockQueries(orderRow({ preferred_driver_id: TRUSTED, preferred_driver_expires_at: expired() }));
    assignDriver.mockRejectedValue(
      new Error("This order is currently reserved for the customer's trusted driver. Please try again shortly."),
    );

    // The caller (markReadyForPickup / offerRequeuedOrder) catches and treats
    // it as "not auto-assigned", which is the safe outcome: the order falls
    // back to the pool rather than being given away.
    await expect(autoAssignNearestDriver(ORDER, null)).rejects.toThrow(/trusted driver/);
    expect(assignDriver).toHaveBeenCalledWith(ORDER, NEAREST, expect.objectContaining({ enforceTrustedDriverWindow: true }));
  });

  test('the flag is passed on the normal path too, not only on failure', async () => {
    mockQueries(orderRow());
    await autoAssignNearestDriver(ORDER, null);

    const [, , context] = assignDriver.mock.calls[0];
    expect(context.enforceTrustedDriverWindow).toBe(true);
  });
});
