'use strict';
/**
 * tests/unit/trustedDriverCallSites.test.js
 *
 * Companion to tests/unit/trustedDriverRegression.test.js. That file proves
 * the state machine's own trusted-driver behaviour against the real
 * implementation; this one pins the CALL SITES, which decide whether the
 * exclusivity window is enforced at all:
 *
 *   - driverController.acceptOrder (a driver taking an order themselves)
 *     MUST pass enforceTrustedDriverWindow: true.
 *   - orderController.selectDriver (the customer choosing a driver) MUST NOT,
 *     deliberately: the customer's explicit choice overrides their own
 *     standing preference.
 *   - Driver.getAvailableOrders keeps the four-branch preferred-driver filter.
 *   - The preferred-driver offer push stays scoped to that one driver.
 *
 * These need the state machine mocked (the controllers destructure
 * assignDriver at require time), which is why they are a separate file.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/orderStateMachineService', () => ({
  assignDriver: jest.fn(),
  normalizeState: jest.fn((s) => s),
  requeueOrderForDriverSearch: jest.fn(),
  emitOrderUpdate: jest.fn(),
  releaseOrderRooms: jest.fn(),
  updateOrderStatus: jest.fn(),
  notifyOrderStatusChange: jest.fn(),
  offerRequeuedOrder: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../src/services/driverCommissionService', () => ({
  checkCommissionBlock: jest.fn().mockResolvedValue({ blocked: false }),
  getWalletWithDebt: jest.fn(),
}));

const db = require('../../src/config/database');
const { assignDriver } = require('../../src/services/orderStateMachineService');
const DriverController = require('../../src/controllers/driverController');
const OrderController = require('../../src/controllers/orderController');
const Order = require('../../src/models/Order');
const Driver = require('../../src/models/Driver');

const ORDER = 'order-cs-1';
const TRUSTED = 'driver-TRUSTED';
const OTHER = 'driver-OTHER';

function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}
const emit = jest.fn();
const io = { to: jest.fn(() => ({ emit })) };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  db.query = jest.fn().mockResolvedValue({ rows: [] });
});
afterEach(() => jest.restoreAllMocks());

describe('driverController.acceptOrder', () => {
  test('still enforces the trusted-driver window', async () => {
    assignDriver.mockResolvedValue({ id: ORDER, status: 'driver_assigned', driver_id: TRUSTED });
    const req = { params: { orderId: ORDER }, userId: TRUSTED, app: { get: () => io } };

    await DriverController.acceptOrder(req, res());

    expect(assignDriver).toHaveBeenCalledWith(ORDER, TRUSTED, {
      io,
      enforceTrustedDriverWindow: true,
    });
  });
});

describe('orderController.selectDriver', () => {
  test('still assigns WITHOUT the window flag — the customer\'s own choice wins', async () => {
    // OTHER is deliberately not the preferred driver: this is the case the
    // omission exists for, so it is the case worth pinning.
    jest.spyOn(Order, 'getByIdWithDetails').mockResolvedValue({
      id: ORDER, status: 'waiting_for_driver', driver_id: null, is_cash_delivery: false,
      preferred_driver_id: TRUSTED,
      preferred_driver_expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    jest.spyOn(Order, 'query').mockResolvedValue({
      rows: [{ id: OTHER, name: 'A Driver', is_online: true, status: 'approved', is_busy: false }],
    });
    assignDriver.mockResolvedValue({ id: ORDER, status: 'driver_assigned', driver_id: OTHER });

    const req = {
      params: { orderId: ORDER }, body: { driverId: OTHER },
      userId: 'u1', app: { get: () => io },
    };

    await OrderController.selectDriver(req, res());

    expect(assignDriver).toHaveBeenCalledWith(ORDER, OTHER, { io });
    const [, , options] = assignDriver.mock.calls[0];
    expect(options).not.toHaveProperty('enforceTrustedDriverWindow');
  });
});

describe('Driver.getAvailableOrders', () => {
  test('keeps the four-branch preferred-driver filter', async () => {
    await Driver.getAvailableOrders(OTHER);

    const sql = db.query.mock.calls.map(([s]) => String(s)).join('\n');
    // Any driver sees an order when: nobody is preferred, THEY are the
    // preferred one, there is no expiry, or the window has lapsed. Dropping
    // any one branch either hides orders from everybody or breaks the
    // reservation outright.
    expect(sql).toMatch(/preferred_driver_id IS NULL/);
    expect(sql).toMatch(/preferred_driver_id = \$1/);
    expect(sql).toMatch(/preferred_driver_expires_at IS NULL/);
    expect(sql).toMatch(/preferred_driver_expires_at <= NOW\(\)/);
    expect(db.query.mock.calls[0][1]).toContain(OTHER);
  });
});

describe('the preferred-driver offer push', () => {
  test('is still sent to that one driver only', async () => {
    // Required here rather than at the top: this file mocks the state
    // machine, and notificationService must stay REAL for this assertion.
    const notificationService = jest.requireActual('../../src/services/notificationService');
    db.query = jest.fn().mockResolvedValue({ rows: [] });

    await notificationService.notifyDriversNewOrder(
      ORDER, false, TRUSTED, new Date(Date.now() + 60_000).toISOString(),
    );
    // runInBackground defers the work a tick.
    await new Promise((r) => setImmediate(r));

    const [sql, params] = db.query.mock.calls[0];
    expect(String(sql)).toMatch(/WHERE id = \$1/);
    expect(params).toEqual([TRUSTED]);
    // Not the broadcast query.
    expect(String(sql)).not.toMatch(/is_online = true/);
  });

  test('falls back to the whole pool once the window has expired', async () => {
    const notificationService = jest.requireActual('../../src/services/notificationService');
    db.query = jest.fn().mockResolvedValue({ rows: [] });

    await notificationService.notifyDriversNewOrder(
      ORDER, false, TRUSTED, new Date(Date.now() - 60_000).toISOString(),
    );
    await new Promise((r) => setImmediate(r));

    expect(String(db.query.mock.calls[0][0])).toMatch(/is_online = true/);
  });
});
