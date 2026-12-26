'use strict';
/**
 * tests/unit/orderRoomEviction.test.js
 *
 * FI-329 / FI-335 — when an order changes hands or ends, the driver who had
 * it must be removed from its Socket.IO rooms and the socket layer's 30-second
 * order-access cache entry for that order must be dropped.
 *
 * Before this, every leave call in the backend was client-initiated, so the
 * server never removed anybody from anything: a driver whose order was
 * requeued (by the reassign cron or by their own cancellation) kept receiving
 * the NEW driver's live position, the customer's chat messages and the order's
 * status events until their app happened to close.
 *
 * This file drives the real exported state-machine functions against the same
 * mocked-pg-client harness as tests/unit/orderStateMachine.test.js, with the
 * socket module mocked, and asserts three separate properties:
 *   1. WHICH transitions release the rooms (and which deliberately do not),
 *   2. that the release always happens AFTER the COMMIT, never inside the
 *      transaction, and never at all when the transaction rolls back,
 *   3. that a caller who passes its own externalClient owns the release
 *      itself, exactly as it already owns emitOrderUpdate.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/DriverWallet');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/emailService');

// The socket module's export is a function with two properties on it, so the
// mock has to have that same shape -- orderStateMachineService requires it
// lazily inside releaseOrderRooms().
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
  updateOrderStatus,
  assignDriver,
  requeueOrderForDriverSearch,
  releaseOrderRooms,
} = require('../../src/services/orderStateMachineService');

const ORDER = 'order-ev-1';
const DRIVER = 'driver-ev-A';

// Records BEGIN/COMMIT/ROLLBACK and the two socket calls into one ordered
// list, so "after COMMIT" is asserted as a real ordering rather than inferred
// from the fact that both happened.
let timeline;

function makeClient(orderRow, overrides = {}) {
  const calls = [];
  const query = jest.fn(async (sql, params) => {
    calls.push([sql, params]);
    const s = sql.trim();
    if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) {
      timeline.push(s.split(/\s/)[0]);
      return { rows: [] };
    }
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

beforeEach(() => {
  jest.clearAllMocks();
  timeline = [];
  sockets.evictDriverFromOrderRooms.mockImplementation((_io, orderId, driverId) => {
    timeline.push(`evict:${driverId}:${orderId}`);
    return true;
  });
  sockets.invalidateOrderAccess.mockImplementation((orderId) => {
    timeline.push(`invalidate:${orderId}`);
    return 0;
  });
  DriverWallet.addPending = jest.fn().mockResolvedValue();
  DriverWallet.releasePending = jest.fn().mockResolvedValue();
  DriverWallet.reversePending = jest.fn().mockResolvedValue();
  notificationService.notifyUserOrderUpdate = jest.fn().mockResolvedValue();
  emailService.sendReturnAwaitingReviewEmail = jest.fn().mockResolvedValue();
  emailService.sendStoreNewOrderEmail = jest.fn().mockResolvedValue();
  pool.query = jest.fn().mockResolvedValue({ rows: [] });
});

// ─── requeueOrderForDriverSearch: the path FI-329 was reported against ──────

describe('requeueOrderForDriverSearch', () => {
  function requeueClient() {
    return makeClient(
      { id: ORDER, status: 'driver_assigned', driver_id: DRIVER, user_id: 'u1' },
      { applyUpdate: (row) => ({ ...row, driver_id: null, status: 'waiting_for_driver' }) },
    );
  }

  test('evicts the previous driver and invalidates the cache, exactly once, after COMMIT', async () => {
    pool.connect.mockResolvedValue(requeueClient());

    await requeueOrderForDriverSearch(ORDER, { io });

    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledTimes(1);
    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledWith(io, ORDER, DRIVER);
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledTimes(1);
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
    // The ordering is the point: an eviction inside the transaction would
    // remove a driver from rooms they still own if it then rolled back, and
    // nothing would ever put them back.
    expect(timeline).toEqual(['BEGIN', 'COMMIT', `evict:${DRIVER}:${ORDER}`, `invalidate:${ORDER}`]);
  });

  test('returns the id of the driver who lost the order, so external-client callers can evict', async () => {
    pool.connect.mockResolvedValue(requeueClient());

    const result = await requeueOrderForDriverSearch(ORDER, { io });

    // driver_id on the updated row is NULL by definition here, so without
    // this the previous driver would be unrecoverable to the caller.
    expect(result.driver_id).toBeNull();
    expect(result.previous_driver_id).toBe(DRIVER);
    expect(result.status).toBe('waiting_for_driver');
  });

  test('does NOT release when it joined a caller\'s transaction — the caller owns that', async () => {
    const client = requeueClient();

    const result = await requeueOrderForDriverSearch(ORDER, { io }, client);

    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
    // ...but it hands the caller what they need to do it themselves.
    expect(result.previous_driver_id).toBe(DRIVER);
  });

  test('does NOT release when the transaction rolls back', async () => {
    // An order that was never assigned cannot be re-queued: this throws and
    // rolls back, and nothing has changed hands.
    pool.connect.mockResolvedValue(makeClient({ id: ORDER, status: 'waiting_for_driver' }));

    await expect(requeueOrderForDriverSearch(ORDER, { io })).rejects.toThrow(/cannot be re-queued/);

    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
    expect(timeline).toEqual(['BEGIN', 'ROLLBACK']);
  });
});

// ─── updateOrderStatus: terminal states only ───────────────────────────────

describe('updateOrderStatus terminal states', () => {
  test('releases the rooms on completed', async () => {
    const orderRow = {
      id: ORDER, status: 'delivered', driver_id: DRIVER, user_id: 'u1',
      payment_method: 'card', payment_status: 'paid', driver_payout: '135.00', driver_paid: true,
    };
    pool.connect.mockResolvedValue(makeClient(orderRow, {
      applyUpdate: (row, params) => ({ ...row, status: params[0] }),
    }));

    await updateOrderStatus(ORDER, 'completed', { io });

    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledWith(io, ORDER, DRIVER);
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
    expect(timeline.indexOf('COMMIT')).toBeLessThan(timeline.indexOf(`evict:${DRIVER}:${ORDER}`));
  });

  test('releases the rooms on cancelled', async () => {
    const orderRow = {
      id: ORDER, status: 'driver_assigned', driver_id: DRIVER, user_id: 'u1',
      payment_method: 'card', payment_status: 'paid', driver_payout: '135.00',
    };
    pool.connect.mockResolvedValue(makeClient(orderRow, {
      applyUpdate: (row, params) => ({ ...row, status: params[0] }),
    }));

    await updateOrderStatus(ORDER, 'cancelled', { io, actorRole: 'admin' });

    expect(sockets.evictDriverFromOrderRooms).toHaveBeenCalledWith(io, ORDER, DRIVER);
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
  });

  test('does NOT release on delivered — the return window and the chat are still live', async () => {
    const orderRow = {
      id: ORDER, status: 'in_transit', driver_id: DRIVER, user_id: 'u1',
      payment_method: 'card', payment_status: 'paid',
    };
    pool.connect.mockResolvedValue(makeClient(orderRow, {
      applyUpdate: (row, params) => ({ ...row, status: params[0] }),
    }));

    await updateOrderStatus(ORDER, 'delivered', { io, actorRole: 'driver', actorId: DRIVER });

    // delivered -> completed still has to happen, and until it does the
    // customer and driver may still need the chat. Pinned so that a later
    // "tidy-up" cannot quietly add 'delivered' to the terminal list.
    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
  });

  test('does NOT release on an ordinary mid-delivery transition', async () => {
    const orderRow = { id: ORDER, status: 'driver_arrived_store', driver_id: DRIVER, user_id: 'u1' };
    pool.connect.mockResolvedValue(makeClient(orderRow, {
      applyUpdate: (row, params) => ({ ...row, status: params[0] }),
    }));

    await updateOrderStatus(ORDER, 'picked_up', { io, actorRole: 'driver', actorId: DRIVER });

    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
  });

  test('does NOT release when it joined a caller\'s transaction, even for a terminal state', async () => {
    const orderRow = {
      id: ORDER, status: 'driver_assigned', driver_id: DRIVER, user_id: 'u1',
      payment_method: 'card', payment_status: 'paid',
    };
    const client = makeClient(orderRow, { applyUpdate: (row, params) => ({ ...row, status: params[0] }) });

    await updateOrderStatus(ORDER, 'cancelled', { io, actorRole: 'admin', externalClient: client });

    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
  });

  test('does NOT release when the transition is rejected', async () => {
    pool.connect.mockResolvedValue(makeClient({ id: ORDER, status: 'waiting_for_driver', user_id: 'u1' }));

    await expect(updateOrderStatus(ORDER, 'completed', { io })).rejects.toThrow(/Illegal transition/);

    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
  });
});

// ─── assignDriver: invalidate only, never evict ────────────────────────────

describe('assignDriver', () => {
  test('invalidates the cache but evicts nobody', async () => {
    const orderRow = { id: ORDER, status: 'waiting_for_driver', driver_id: null, user_id: 'u1', driver_payout: '90.00' };
    pool.connect.mockResolvedValue(makeClient(orderRow, {
      driverCheck: () => ({ rows: [{ id: DRIVER }] }),
      applyUpdate: (row) => ({ ...row, driver_id: DRIVER, status: 'driver_assigned' }),
    }));

    await assignDriver(ORDER, DRIVER, { io });

    // This path throws unless driver_id was NULL, so there is nobody in the
    // rooms to remove. The invalidation matters for the OPPOSITE reason: a
    // driver who opened the chat slightly too early cached an
    // `allowed: false`, and that stale answer survived for up to 30 s after
    // they were assigned. Clearing it here fixes that.
    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
    expect(timeline.indexOf('COMMIT')).toBeLessThan(timeline.indexOf(`invalidate:${ORDER}`));
  });

  test('invalidates nothing when the assignment is rejected', async () => {
    pool.connect.mockResolvedValue(makeClient(
      { id: ORDER, status: 'waiting_for_driver', driver_id: 'driver-EARLIER' },
      { driverCheck: () => ({ rows: [{ id: DRIVER }] }) },
    ));

    await expect(assignDriver(ORDER, DRIVER, { io })).rejects.toThrow(/already assigned/);

    expect(sockets.invalidateOrderAccess).not.toHaveBeenCalled();
  });
});

// ─── releaseOrderRooms itself ─────────────────────────────────────────────

describe('releaseOrderRooms', () => {
  test('skips the eviction when there is no driver, but still invalidates', () => {
    releaseOrderRooms(io, ORDER, null);

    expect(sockets.evictDriverFromOrderRooms).not.toHaveBeenCalled();
    expect(sockets.invalidateOrderAccess).toHaveBeenCalledWith(ORDER);
  });

  test('never throws when the socket layer fails', () => {
    sockets.evictDriverFromOrderRooms.mockImplementation(() => { throw new Error('adapter down'); });

    // It runs after a COMMIT. A throw here would surface to the customer or
    // the driver as a failed action for a transition that already happened.
    expect(() => releaseOrderRooms(io, ORDER, DRIVER)).not.toThrow();
  });

  test('logs nothing — an order id and a driver id do not belong in a log line', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    sockets.invalidateOrderAccess.mockImplementation(() => { throw new Error('boom'); });

    releaseOrderRooms(io, ORDER, DRIVER);

    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    warn.mockRestore(); error.mockRestore(); log.mockRestore();
  });
});
