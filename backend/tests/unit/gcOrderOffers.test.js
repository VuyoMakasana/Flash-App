'use strict';
/**
 * tests/unit/gcOrderOffers.test.js
 *
 * G-C (notifications): who is told about an order, and how often.
 *  - acceptOrder sends the customer ONE "being prepared" push (it sent two).
 *  - markReadyForPickup offers the order to free drivers by push only when
 *    auto-match did not already assign it.
 *  - offerRequeuedOrder (driver hand-back, stuck-assigned cron) does the same
 *    for a re-queued order, and tells the pool over the socket.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/DriverWallet');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/emailService');
jest.mock('../../src/services/autoMatchService', () => ({ autoAssignNearestDriver: jest.fn() }));

const pool = require('../../src/config/database');
const notificationService = require('../../src/services/notificationService');
const { autoAssignNearestDriver } = require('../../src/services/autoMatchService');
const {
  acceptOrder,
  markReadyForPickup,
  offerRequeuedOrder,
} = require('../../src/services/orderStateMachineService');

function makeClient(orderRow, nextStatus) {
  const query = jest.fn(async (sql) => {
    const s = String(sql).trim();
    if (/SELECT \* FROM orders WHERE id = \$1\s+FOR UPDATE/i.test(s)) return { rows: [orderRow] };
    if (/UPDATE orders\b/i.test(s)) return { rows: [{ ...orderRow, status: nextStatus }] };
    return { rows: [] };
  });
  return { query, release: jest.fn() };
}

function makeIo() {
  const emitted = [];
  const io = { to: jest.fn((room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) })) };
  return { io, emitted };
}

beforeEach(() => {
  jest.clearAllMocks();
  notificationService.notifyUserOrderUpdate = jest.fn().mockResolvedValue();
  notificationService.notifyDriversNewOrder = jest.fn().mockResolvedValue();
  pool.query = jest.fn().mockResolvedValue({ rows: [] });
});

describe('acceptOrder', () => {
  test('sends the customer exactly one "preparing" push', async () => {
    const order = { id: 'o1', user_id: 'u1', status: 'pending_store_acceptance' };
    pool.connect = jest.fn().mockResolvedValue(makeClient(order, 'preparing'));

    await acceptOrder('o1', { actorId: 's1', actorRole: 'store' });

    const preparing = notificationService.notifyUserOrderUpdate.mock.calls.filter(([, , status]) => status === 'preparing');
    expect(preparing).toHaveLength(1);
  });
});

describe('markReadyForPickup', () => {
  const order = { id: 'o1', user_id: 'u1', status: 'preparing', payment_method: 'cash' };

  test('auto-match assigned a driver: no new-order push to other drivers', async () => {
    pool.connect = jest.fn().mockResolvedValue(makeClient(order, 'waiting_for_driver'));
    autoAssignNearestDriver.mockResolvedValue({ driverId: 'd1' });
    const { io } = makeIo();

    await markReadyForPickup('o1', { io });

    expect(autoAssignNearestDriver).toHaveBeenCalledWith('o1', io);
    expect(notificationService.notifyDriversNewOrder).not.toHaveBeenCalled();
  });

  test('nobody matched: free drivers are offered the order by push', async () => {
    pool.connect = jest.fn().mockResolvedValue(makeClient(order, 'waiting_for_driver'));
    autoAssignNearestDriver.mockResolvedValue(null);

    await markReadyForPickup('o1', { io: makeIo().io });

    expect(notificationService.notifyDriversNewOrder).toHaveBeenCalledWith('o1', true, null, null);
  });

  test('auto-match throwing is treated as "nobody matched", not an error', async () => {
    pool.connect = jest.fn().mockResolvedValue(makeClient(order, 'waiting_for_driver'));
    autoAssignNearestDriver.mockRejectedValue(new Error('db down'));

    await expect(markReadyForPickup('o1', { io: makeIo().io })).resolves.toBeTruthy();
    expect(notificationService.notifyDriversNewOrder).toHaveBeenCalledTimes(1);
  });
});

describe('offerRequeuedOrder', () => {
  const requeued = { id: 'o2', payment_method: 'card', preferred_driver_id: null, preferred_driver_expires_at: null };

  test('tells the driver pool over the socket and pushes when nobody matched', async () => {
    autoAssignNearestDriver.mockResolvedValue(null);
    const { io, emitted } = makeIo();

    const result = await offerRequeuedOrder(requeued, io);

    expect(result).toBeNull();
    expect(emitted).toContainEqual({ room: 'driver_pool', event: 'new_order_available', payload: { orderId: 'o2', reassigned: true } });
    expect(notificationService.notifyDriversNewOrder).toHaveBeenCalledWith('o2', false, null, null);
  });

  test('no push when auto-match assigned it', async () => {
    autoAssignNearestDriver.mockResolvedValue({ driverId: 'd9' });

    const result = await offerRequeuedOrder(requeued, makeIo().io);

    expect(result).toEqual({ driverId: 'd9' });
    expect(notificationService.notifyDriversNewOrder).not.toHaveBeenCalled();
  });

  test('does nothing without an order', async () => {
    await expect(offerRequeuedOrder(null, makeIo().io)).resolves.toBeNull();
    expect(autoAssignNearestDriver).not.toHaveBeenCalled();
  });
});
