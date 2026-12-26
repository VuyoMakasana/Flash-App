'use strict';
/**
 * tests/unit/trustedWindowStart.test.js
 *
 * FI-366: the trusted-driver exclusivity window now STARTS when the order
 * enters waiting_for_driver, in the same UPDATE that writes the status.
 *
 * It used to be stamped by Order.create as `now + 3 minutes`, three states
 * earlier. A driver cannot see an order until waiting_for_driver, and reaching
 * that state means payment plus a store accepting (15-minute window) plus
 * preparation (30-minute timeout) -- against a 3-minute clock. So the window
 * had almost always expired before the trusted driver could use any of it.
 *
 * The timing itself is proved against a real Postgres and a real clock in
 * tests/integration/trustedWindowStart.test.js. This file pins the structure:
 * WHICH statement sets it, WHEN the flag is on, and that the notification
 * decision follows the freshly-set window.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/DriverWallet');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/emailService');
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/autoMatchService', () => ({ autoAssignNearestDriver: jest.fn().mockResolvedValue(null) }));

const pool = require('../../src/config/database');
const DriverWallet = require('../../src/models/DriverWallet');
const notificationService = require('../../src/services/notificationService');
const emailService = require('../../src/services/emailService');
const {
  updateOrderStatus,
  markReadyForPickup,
  TRUSTED_DRIVER_WINDOW_MINUTES,
} = require('../../src/services/orderStateMachineService');

const ORDER = 'order-w-1';
const TRUSTED = 'driver-TRUSTED';

function makeClient(orderRow, overrides = {}) {
  const calls = [];
  const query = jest.fn(async (sql, params) => {
    calls.push([sql, params]);
    const s = sql.trim();
    if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) return { rows: [] };
    if (/UPDATE orders\b/i.test(s)) {
      const updated = overrides.applyUpdate
        ? overrides.applyUpdate(orderRow, params)
        : { ...orderRow, status: params[0] };
      return { rows: [updated] };
    }
    if (/FROM orders/i.test(s)) return { rows: orderRow ? [orderRow] : [] };
    return { rows: [] };
  });
  return { query, release: jest.fn(), calls };
}

const preparingOrder = (over = {}) => ({
  id: ORDER,
  status: 'preparing',
  driver_id: null,
  user_id: 'u1',
  order_number: 'FLASH-TEST-1',
  total: '400.00',
  payment_method: 'card',
  preferred_driver_id: null,
  preferred_driver_expires_at: null,
  ...over,
});

/** The one UPDATE statement a transition issues. */
const statusUpdate = (client) => client.calls.find(([sql]) => /UPDATE orders/i.test(sql));

beforeEach(() => {
  jest.clearAllMocks();
  DriverWallet.addPending = jest.fn().mockResolvedValue();
  DriverWallet.releasePending = jest.fn().mockResolvedValue();
  DriverWallet.reversePending = jest.fn().mockResolvedValue();
  notificationService.notifyUserOrderUpdate = jest.fn().mockResolvedValue();
  notificationService.notifyDriversNewOrder = jest.fn().mockResolvedValue();
  emailService.sendStoreNewOrderEmail = jest.fn().mockResolvedValue();
  emailService.sendReturnAwaitingReviewEmail = jest.fn().mockResolvedValue();
  pool.query = jest.fn().mockResolvedValue({ rows: [] });
});

// ─── The window is set in the status UPDATE itself ──────────────────────────

describe('the window is set by the same statement as the status', () => {
  test('there is ONE UPDATE, and it writes both the status and the window', async () => {
    const client = makeClient(preparingOrder({ preferred_driver_id: TRUSTED }));
    pool.connect.mockResolvedValue(client);

    await updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' });

    const updates = client.calls.filter(([sql]) => /UPDATE orders/i.test(sql));
    expect(updates).toHaveLength(1);

    const [sql] = updates[0];
    expect(sql).toMatch(/SET status = \$1/);
    expect(sql).toMatch(/preferred_driver_expires_at = CASE/);
    // Setting it in a LATER update would leave an interval in which every
    // reader treats the NULL expiry as "open to everybody" and
    // getAvailableOrders hands a reserved order to the whole pool. Same
    // statement means no such interval exists.
  });

  test('the window only starts when a preference actually exists', async () => {
    const client = makeClient(preparingOrder({ preferred_driver_id: TRUSTED }));
    pool.connect.mockResolvedValue(client);
    await updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' });

    const [sql] = statusUpdate(client);
    expect(sql).toMatch(/preferred_driver_id IS NOT NULL/);
    // and it leaves the column alone otherwise, rather than writing NULL over it
    expect(sql).toMatch(/ELSE preferred_driver_expires_at/);
  });

  test('the clock is the database\'s, not the application\'s', async () => {
    // NOW() in SQL, not a JS Date: it is the same clock the later
    // `preferred_driver_expires_at <= NOW()` comparisons run against, so there
    // is no app/database skew to reason about.
    const client = makeClient(preparingOrder({ preferred_driver_id: TRUSTED }));
    pool.connect.mockResolvedValue(client);
    await updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' });

    const [sql] = statusUpdate(client);
    expect(sql).toMatch(/NOW\(\) \+ make_interval\(mins => \$10/);
  });

  test('the interval is the exported 3-minute constant', async () => {
    expect(TRUSTED_DRIVER_WINDOW_MINUTES).toBe(3);

    const client = makeClient(preparingOrder({ preferred_driver_id: TRUSTED }));
    pool.connect.mockResolvedValue(client);
    await updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' });

    const [, params] = statusUpdate(client);
    expect(params[9]).toBe(TRUSTED_DRIVER_WINDOW_MINUTES);
  });
});

// ─── Only on the way into waiting_for_driver ────────────────────────────────

describe('the flag is on for waiting_for_driver and nothing else', () => {
  test('entering waiting_for_driver turns it on', async () => {
    const client = makeClient(preparingOrder({ preferred_driver_id: TRUSTED }));
    pool.connect.mockResolvedValue(client);

    await updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' });

    const [, params] = statusUpdate(client);
    expect(params[8]).toBe(true);
  });

  test.each([
    ['paid',                     'payment_pending'],
    ['pending_store_acceptance', 'paid'],
    ['preparing',                'pending_store_acceptance'],
    ['driver_assigned',          'waiting_for_driver'],
    ['cancelled',                'preparing'],
  ])('entering %s (from %s) leaves the window untouched', async (target, from) => {
    const client = makeClient(preparingOrder({ status: from, preferred_driver_id: TRUSTED, driver_id: null }));
    pool.connect.mockResolvedValue(client);

    await updateOrderStatus(ORDER, target, { actorRole: 'system' });

    const [, params] = statusUpdate(client);
    expect(params[8]).toBe(false);
  });

  test('the window cannot be restarted: a repeat call issues no UPDATE at all', async () => {
    // Stronger than ALLOWED_TRANSITIONS alone. updateOrderStatus short-circuits
    // on `currentState === targetState` and returns the existing row BEFORE
    // reaching the UPDATE, so a second waiting_for_driver call cannot push the
    // expiry forward even by accident. (ALLOWED_TRANSITIONS also has no
    // waiting_for_driver -> waiting_for_driver, so even without the
    // short-circuit it would be refused as an illegal transition.)
    //
    // The only other way into the state is requeueOrderForDriverSearch, which
    // has its own UPDATE and CLEARS the preference (FI-362), so a re-queued
    // order arrives with preferred_driver_id NULL and the CASE does nothing.
    const alreadyWaiting = preparingOrder({
      status: 'waiting_for_driver',
      preferred_driver_id: TRUSTED,
      preferred_driver_expires_at: new Date(Date.now() + 42_000).toISOString(),
    });
    const client = makeClient(alreadyWaiting);
    pool.connect.mockResolvedValue(client);

    const result = await updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' });

    expect(statusUpdate(client)).toBeUndefined();
    expect(result.preferred_driver_expires_at).toBe(alreadyWaiting.preferred_driver_expires_at);
  });

  test('an illegal transition into waiting_for_driver sets no window either', async () => {
    // From 'paid' (which must pass through store acceptance and preparing).
    const client = makeClient(preparingOrder({ status: 'paid', preferred_driver_id: TRUSTED }));
    pool.connect.mockResolvedValue(client);

    await expect(updateOrderStatus(ORDER, 'waiting_for_driver', { actorRole: 'store' }))
      .rejects.toThrow(/Illegal transition from paid to waiting_for_driver/);
    expect(statusUpdate(client)).toBeUndefined();
  });
});

// ─── The notification follows the freshly-set window ────────────────────────

describe('markReadyForPickup notifies at that same moment', () => {
  const inWindow = () => new Date(Date.now() + 3 * 60 * 1000).toISOString();
  const expired  = () => new Date(Date.now() - 60_000).toISOString();

  const makeIo = () => {
    const emits = [];
    return {
      io: { to: (room) => ({ emit: (event, payload) => emits.push([room, event, payload]) }) },
      emits,
    };
  };

  test('only the trusted driver is told while the window is live', async () => {
    // The row the UPDATE returns carries the window it just set, which is what
    // markReadyForPickup reads -- no second query, no race.
    pool.connect.mockResolvedValue(makeClient(preparingOrder({ preferred_driver_id: TRUSTED }), {
      applyUpdate: (row) => ({ ...row, status: 'waiting_for_driver', preferred_driver_expires_at: inWindow() }),
    }));
    const { io, emits } = makeIo();

    await markReadyForPickup(ORDER, { io, actorRole: 'store' });

    const newOrder = emits.filter(([, event]) => event === 'new_order_available');
    expect(newOrder).toHaveLength(1);
    expect(newOrder[0][0]).toBe(`driver:${TRUSTED}`);
    expect(newOrder[0][2]).toMatchObject({ preferredAssignment: true });
    // nobody else hears about it
    expect(emits.some(([room]) => room === 'driver_pool')).toBe(false);

    // and the push is scoped to them as well
    expect(notificationService.notifyDriversNewOrder)
      .toHaveBeenCalledWith(ORDER, false, TRUSTED, expect.any(String));
  });

  test('once the window has lapsed the whole pool is told', async () => {
    pool.connect.mockResolvedValue(makeClient(preparingOrder({ preferred_driver_id: TRUSTED }), {
      applyUpdate: (row) => ({ ...row, status: 'waiting_for_driver', preferred_driver_expires_at: expired() }),
    }));
    const { io, emits } = makeIo();

    await markReadyForPickup(ORDER, { io, actorRole: 'store' });

    const newOrder = emits.filter(([, event]) => event === 'new_order_available');
    expect(newOrder).toHaveLength(1);
    expect(newOrder[0][0]).toBe('driver_pool');
  });

  test('an order with no trusted driver goes straight to the pool', async () => {
    pool.connect.mockResolvedValue(makeClient(preparingOrder(), {
      applyUpdate: (row) => ({ ...row, status: 'waiting_for_driver' }),
    }));
    const { io, emits } = makeIo();

    await markReadyForPickup(ORDER, { io, actorRole: 'store' });

    expect(emits.filter(([, e]) => e === 'new_order_available')[0][0]).toBe('driver_pool');
    expect(notificationService.notifyDriversNewOrder).toHaveBeenCalledWith(ORDER, false, null, null);
  });

  test('a cash order is still flagged as cash, on both the socket and the push', async () => {
    // The payment-time broadcast was removed (FI-366); this is the one place
    // drivers are told about a cash order now, so the flag has to survive here.
    pool.connect.mockResolvedValue(makeClient(preparingOrder({ payment_method: 'cash' }), {
      applyUpdate: (row) => ({ ...row, status: 'waiting_for_driver' }),
    }));
    const { io, emits } = makeIo();

    await markReadyForPickup(ORDER, { io, actorRole: 'store' });

    const [, , payload] = emits.filter(([, e]) => e === 'new_order_available')[0];
    expect(payload).toMatchObject({ isCashDelivery: true });
    expect(notificationService.notifyDriversNewOrder).toHaveBeenCalledWith(ORDER, true, null, null);
  });
});
