'use strict';
/**
 * tests/unit/timeoutCancelPush.test.js
 *
 * E5 (pre-TestFlight): the "no driver" and "store didn't prepare in time"
 * auto-cancels now also send the customer a push, only AFTER the cancel has
 * committed, once per cancelled order. A push failure never affects the
 * cancel or the refund. A rollback or a skipped order sends nothing.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/emailService');
jest.mock('../../src/services/refundService');

const pool = require('../../src/config/database');
const notificationService = require('../../src/services/notificationService');
const RefundService = require('../../src/services/refundService');
const { cancelNoDriverOrders, cancelStalePreparingOrders } = require('../../src/services/orderStateMachineService');

// The per-order transaction's client. `events` records COMMIT / ROLLBACK and
// pushes in the order they happen.
function makeClient(orderRow, events, { failOnCancellationInsert = false } = {}) {
  const query = jest.fn(async (sql) => {
    const s = String(sql).trim();
    if (s.startsWith('COMMIT')) { events.push('COMMIT'); return { rows: [] }; }
    if (s.startsWith('ROLLBACK')) { events.push('ROLLBACK'); return { rows: [] }; }
    if (s.startsWith('BEGIN')) return { rows: [] };
    if (/SELECT \* FROM orders WHERE id = \$1\s+FOR UPDATE/i.test(s)) return { rows: orderRow ? [{ ...orderRow }] : [] };
    if (/INSERT INTO order_cancellations/i.test(s)) {
      if (failOnCancellationInsert) throw new Error('insert failed');
      return { rows: [{ id: 'c-1' }] };
    }
    if (/UPDATE orders\b/i.test(s)) return { rows: [{ ...orderRow, status: 'cancelled' }] };
    return { rows: [] };
  });
  return { query, release: jest.fn() };
}

function setup(scanRow, lockedRow, opts) {
  const events = [];
  pool.query = jest.fn().mockResolvedValue({ rows: scanRow ? [scanRow] : [] });
  pool.connect = jest.fn().mockResolvedValue(makeClient(lockedRow, events, opts));
  notificationService.notifyUserOrderUpdate = jest.fn(async () => { events.push('PUSH'); });
  RefundService.refundOrderPayment = jest.fn().mockResolvedValue({ id: 'refund-1' });
  return events;
}

beforeEach(() => jest.clearAllMocks());

const waiting = (extra = {}) => ({
  id: 'order-1', user_id: 'user-1', status: 'waiting_for_driver', driver_id: null,
  payment_method: 'card', payment_status: 'paid', total: '310.00', ...extra,
});
const preparing = (extra = {}) => ({
  id: 'order-2', order_number: 'FL-2', user_id: 'user-2', status: 'preparing',
  payment_method: 'card', payment_status: 'paid', total: '310.00', ...extra,
});

describe('cancelNoDriverOrders sends one push after commit', () => {
  test('card-paid: one push, after COMMIT, saying a full refund has been initiated', async () => {
    const events = setup(waiting(), waiting());
    const result = await cancelNoDriverOrders({});
    expect(result.cancelled).toBe(1);
    expect(events).toEqual(['COMMIT', 'PUSH']);
    expect(notificationService.notifyUserOrderUpdate).toHaveBeenCalledTimes(1);
    expect(notificationService.notifyUserOrderUpdate).toHaveBeenCalledWith(
      'user-1', 'order-1', 'cancelled',
      'No drivers were available. Your order has been cancelled and a full refund has been initiated.',
    );
    expect(RefundService.refundOrderPayment).toHaveBeenCalledTimes(1);
  });

  test('not card-paid: says the customer was not charged', async () => {
    const row = waiting({ payment_method: 'cash', payment_status: 'pending_cash' });
    setup(row, row);
    await cancelNoDriverOrders({});
    expect(notificationService.notifyUserOrderUpdate.mock.calls[0][3])
      .toBe('No drivers were available. Your order has been cancelled. You have not been charged.');
    expect(RefundService.refundOrderPayment).not.toHaveBeenCalled();
  });

  test('a driver accepted in the meantime: skipped, no push', async () => {
    const events = setup(waiting(), waiting({ status: 'driver_assigned', driver_id: 'd-1' }));
    const result = await cancelNoDriverOrders({});
    expect(result.cancelled).toBe(0);
    expect(events).toEqual(['ROLLBACK']);
    expect(notificationService.notifyUserOrderUpdate).not.toHaveBeenCalled();
  });

  test('the transaction rolls back: no push, no refund', async () => {
    const events = setup(waiting(), waiting(), { failOnCancellationInsert: true });
    const result = await cancelNoDriverOrders({});
    expect(result.cancelled).toBe(0);
    expect(events).toEqual(['ROLLBACK']);
    expect(notificationService.notifyUserOrderUpdate).not.toHaveBeenCalled();
    expect(RefundService.refundOrderPayment).not.toHaveBeenCalled();
  });

  test('a push that fails (rejects or throws) never affects the cancel or the refund', async () => {
    setup(waiting(), waiting());
    notificationService.notifyUserOrderUpdate = jest.fn().mockRejectedValue(new Error('expo down'));
    expect((await cancelNoDriverOrders({})).cancelled).toBe(1);
    expect(RefundService.refundOrderPayment).toHaveBeenCalledTimes(1);

    setup(waiting(), waiting());
    notificationService.notifyUserOrderUpdate = jest.fn(() => { throw new Error('sync throw'); });
    expect((await cancelNoDriverOrders({})).cancelled).toBe(1);
  });
});

describe('CodeRabbit #120: refund wording and a hung push', () => {
  const NEVER = () => new Promise(() => {});

  test('no-driver: Paystack refused the refund, so the push does not say "initiated"', async () => {
    setup(waiting(), waiting());
    RefundService.refundOrderPayment = jest.fn().mockRejectedValue(new Error('Paystack refused'));
    expect((await cancelNoDriverOrders({})).cancelled).toBe(1);
    expect(notificationService.notifyUserOrderUpdate.mock.calls[0][3])
      .toBe("No drivers were available. Your order has been cancelled. We're arranging your full refund.");
  });

  test('preparing: Paystack refused the refund, so the push does not say "initiated"', async () => {
    setup(preparing(), preparing());
    RefundService.refundOrderPayment = jest.fn().mockRejectedValue(new Error('Paystack refused'));
    expect((await cancelStalePreparingOrders({})).cancelled).toBe(1);
    expect(notificationService.notifyUserOrderUpdate.mock.calls[0][3])
      .toBe("Your order was cancelled because the store did not confirm it was ready for pickup in time. We're arranging your full refund.");
  });

  test('no-driver: a push that never answers does not hold up the run', async () => {
    setup(waiting(), waiting());
    notificationService.notifyUserOrderUpdate = jest.fn(NEVER);
    await expect(cancelNoDriverOrders({})).resolves.toMatchObject({ cancelled: 1 });
    expect(RefundService.refundOrderPayment).toHaveBeenCalledTimes(1);
  });

  test('preparing: a push that never answers does not hold up the run', async () => {
    setup(preparing(), preparing());
    notificationService.notifyUserOrderUpdate = jest.fn(NEVER);
    await expect(cancelStalePreparingOrders({})).resolves.toMatchObject({ cancelled: 1 });
  });
});

describe('cancelStalePreparingOrders sends one push after commit', () => {
  test('card-paid: one push, after COMMIT, saying a full refund has been initiated', async () => {
    const events = setup(preparing(), preparing());
    const result = await cancelStalePreparingOrders({});
    expect(result.cancelled).toBe(1);
    expect(events).toEqual(['COMMIT', 'PUSH']);
    expect(notificationService.notifyUserOrderUpdate).toHaveBeenCalledWith(
      'user-2', 'order-2', 'cancelled',
      'Your order was cancelled because the store did not confirm it was ready for pickup in time. A full refund has been initiated.',
    );
  });

  test('not card-paid: says the customer was not charged', async () => {
    const row = preparing({ payment_method: 'cash', payment_status: 'pending_cash' });
    setup(row, row);
    await cancelStalePreparingOrders({});
    expect(notificationService.notifyUserOrderUpdate.mock.calls[0][3]).toMatch(/You have not been charged\.$/);
  });

  test('the store acted in the meantime: skipped, no push', async () => {
    setup(preparing(), preparing({ status: 'waiting_for_driver' }));
    expect((await cancelStalePreparingOrders({})).cancelled).toBe(0);
    expect(notificationService.notifyUserOrderUpdate).not.toHaveBeenCalled();
  });

  test('the transaction rolls back: no push', async () => {
    setup(preparing(), preparing(), { failOnCancellationInsert: true });
    expect((await cancelStalePreparingOrders({})).cancelled).toBe(0);
    expect(notificationService.notifyUserOrderUpdate).not.toHaveBeenCalled();
  });

  test('a failing push never affects the cancel or the refund', async () => {
    setup(preparing(), preparing());
    notificationService.notifyUserOrderUpdate = jest.fn().mockRejectedValue(new Error('expo down'));
    expect((await cancelStalePreparingOrders({})).cancelled).toBe(1);
    expect(RefundService.refundOrderPayment).toHaveBeenCalledTimes(1);
  });
});
