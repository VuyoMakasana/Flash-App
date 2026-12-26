'use strict';
/**
 * tests/unit/driverCancelAssignedOrder.test.js
 *
 * FI-020 (#49): the generic PUT /api/orders/:orderId/status now refuses
 * 'cancelled' and points drivers here. This proves the endpoint it points to,
 * POST /api/drivers/orders/:orderId/cancel (DriverController.
 * cancelAssignedOrder), still does what a driver hand-back must: in ONE
 * transaction it counts the cancellation, reverses the pending payout,
 * records the R20 penalty and re-queues the order for another driver.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/models/DriverWallet', () => ({ reversePending: jest.fn().mockResolvedValue() }));
jest.mock('../../src/services/orderStateMachineService', () => ({
  assignDriver: jest.fn(),
  normalizeState: jest.fn((s) => s),
  requeueOrderForDriverSearch: jest.fn(),
  emitOrderUpdate: jest.fn(),
  // FI-329: the controller now releases the order's rooms after its own COMMIT.
  releaseOrderRooms: jest.fn(),
  updateOrderStatus: jest.fn(),
  notifyOrderStatusChange: jest.fn(),
  offerRequeuedOrder: jest.fn().mockResolvedValue(null),
}));

const db = require('../../src/config/database');
const DriverWallet = require('../../src/models/DriverWallet');
const { requeueOrderForDriverSearch, emitOrderUpdate, offerRequeuedOrder, releaseOrderRooms } = require('../../src/services/orderStateMachineService');
const DriverController = require('../../src/controllers/driverController');

const ORDER = 'order-1';
const DRIVER = 'driver-1';

function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}
const emit = jest.fn();
const io = { to: jest.fn(() => ({ emit })) };
const req = () => ({ params: { orderId: ORDER }, userId: DRIVER, app: { get: () => io } });

function setup(order) {
  const calls = [];
  const client = {
    query: jest.fn(async (sql, params) => { calls.push([String(sql), params]); return { rows: [] }; }),
    release: jest.fn(),
  };
  db.query = jest.fn().mockResolvedValue({ rows: order ? [order] : [] });
  db.connect = jest.fn().mockResolvedValue(client);
  return { calls, client };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('DriverController.cancelAssignedOrder (the hand-back FI-020 points to)', () => {
  test('re-queues the order, reverses the pending payout and records the penalty in one transaction', async () => {
    const { calls, client } = setup({ id: ORDER, driver_id: DRIVER, status: 'driver_assigned', driver_payout: '45.00', user_id: 'u1' });
    requeueOrderForDriverSearch.mockResolvedValue({ id: ORDER, user_id: 'u1', status: 'waiting_for_driver', previous_driver_id: DRIVER });
    const r = res();

    await DriverController.cancelAssignedOrder(req(), r);

    const sqls = calls.map(([s]) => s);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(sqls.some((s) => /cancel_count = COALESCE\(cancel_count, 0\) \+ 1/.test(s))).toBe(true);
    expect(calls.find(([s]) => /INSERT INTO driver_penalties/.test(s))[1]).toEqual([DRIVER, ORDER, 20, 'driver_cancelled_before_pickup']);
    expect(DriverWallet.reversePending).toHaveBeenCalledWith(client, DRIVER, 45, ORDER, 'driver_cancel_before_pickup');
    expect(requeueOrderForDriverSearch).toHaveBeenCalledWith(ORDER, { actorId: DRIVER, actorRole: 'driver' }, client);
    expect(emitOrderUpdate).toHaveBeenCalledWith(io, ORDER, 'u1', 'waiting_for_driver');
    // G-C: the re-queued order is offered again (auto-match first, then the
    // new-order push to free drivers if nobody was matched).
    expect(offerRequeuedOrder).toHaveBeenCalledWith({ id: ORDER, user_id: 'u1', status: 'waiting_for_driver', previous_driver_id: DRIVER }, io);
    // FI-329: the driver who handed the order back leaves its rooms, after
    // the COMMIT above, not inside the transaction.
    expect(releaseOrderRooms).toHaveBeenCalledWith(io, ORDER, DRIVER);
    expect(r.json).toHaveBeenCalledWith({ success: true, status: 'waiting_for_driver', penaltyApplied: 20 });
  });

  test('if re-queueing fails, everything is rolled back (no payout reversal or penalty left behind)', async () => {
    const { calls } = setup({ id: ORDER, driver_id: DRIVER, status: 'driver_arrived_store', driver_payout: '45.00' });
    requeueOrderForDriverSearch.mockRejectedValue(new Error('cannot be re-queued'));
    const r = res();

    await DriverController.cancelAssignedOrder(req(), r);

    expect(calls.map(([s]) => s)).toContain('ROLLBACK');
    expect(calls.map(([s]) => s)).not.toContain('COMMIT');
    expect(r.status).toHaveBeenCalledWith(400);
    expect(offerRequeuedOrder).not.toHaveBeenCalled();
  });

  test.each(['picked_up', 'in_transit', 'delivered', 'completed'])('after pickup (%s): 409, nothing written', async (status) => {
    const { calls } = setup({ id: ORDER, driver_id: DRIVER, status });
    const r = res();
    await DriverController.cancelAssignedOrder(req(), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(calls).toHaveLength(0);
  });

  test('another driver\'s order: 403, nothing written', async () => {
    const { calls } = setup({ id: ORDER, driver_id: 'someone-else', status: 'driver_assigned' });
    const r = res();
    await DriverController.cancelAssignedOrder(req(), r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(calls).toHaveLength(0);
  });
});
