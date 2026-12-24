'use strict';
/**
 * tests/unit/noDriverCancelAlert.test.js
 *
 * ALERT CENTRE event #6 (founder plan, 2026-12-24): a paid order cancelled
 * after 30 minutes with no driver.
 *
 * Before this, that path told NOBODY at Flash. The customer got a push and a
 * socket update, the money went back, and nothing reached an admin by any
 * channel — no email, and not even the dead `io.to('admin')` room (FI-345).
 *
 * It lives in its own file rather than inside orderStateMachine.test.js
 * because it needs refundService and alertService mocked with real
 * implementations (an auto-mock returns undefined, and the production code
 * calls .then()/.catch() on both), which the shared file's 38 tests do not
 * want.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/DriverWallet');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/emailService');
jest.mock('../../src/services/refundService', () => ({
  refundOrderPayment: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../../src/services/alertService', () => ({
  raise: jest.fn().mockResolvedValue({ delivered: 1, results: [] }),
}));

const pool = require('../../src/config/database');
const RefundService = require('../../src/services/refundService');
const alertService = require('../../src/services/alertService');
const { cancelNoDriverOrders } = require('../../src/services/orderStateMachineService');

const ORDER = {
  id: '11111111-1111-4111-8111-111111111111',
  order_number: 'FLASH-NODRIVER-0001',
  user_id: '22222222-2222-4222-8222-222222222222',
  payment_method: 'card',
  payment_status: 'paid',
  total: '400.00',
  status: 'waiting_for_driver',
  driver_id: null,
};

// The scan query returns the order; the transaction then re-reads it FOR
// UPDATE and updates it, mirroring the real flow.
function wire(order = ORDER) {
  const client = {
    query: jest.fn(async (sql) => {
      const s = String(sql).trim();
      if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(s)) return { rows: [] };
      if (/FOR UPDATE/i.test(s)) return { rows: [order] };
      if (/INSERT INTO order_cancellations/i.test(s)) return { rows: [] };
      if (/UPDATE orders/i.test(s)) return { rows: [{ ...order, status: 'cancelled' }] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.query.mockImplementation(async (sql) => {
    if (/FROM orders\s+WHERE status = 'waiting_for_driver'/i.test(String(sql))) {
      return { rows: [order] };
    }
    return { rows: [] };
  });
  pool.connect.mockResolvedValue(client);
  return client;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const raisedLines = () => alertService.raise.mock.calls[0][0].lines.join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  alertService.raise.mockResolvedValue({ delivered: 1, results: [] });
  RefundService.refundOrderPayment.mockResolvedValue({ ok: true });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('raises exactly one alert for a cancelled no-driver order', async () => {
  wire();
  const result = await cancelNoDriverOrders({});
  await flush();

  expect(result).toEqual({ cancelled: 1, total: 1 });
  expect(alertService.raise).toHaveBeenCalledTimes(1);
  expect(alertService.raise.mock.calls[0][0].event).toBe('order_no_driver_cancelled');
});

test('carries the order number, the amount and what happened', async () => {
  wire();
  await cancelNoDriverOrders({});
  await flush();

  const lines = raisedLines();
  expect(lines).toContain('FLASH-NODRIVER-0001');
  expect(lines).toContain('R400.00');
  expect(lines).toContain('no driver');
});

test('says the refund was ACCEPTED when Paystack accepted it', async () => {
  wire();
  await cancelNoDriverOrders({});
  await flush();
  expect(raisedLines()).toContain('Paystack accepted the full refund');
});

test('says the money is still owed when the refund was NOT accepted', async () => {
  wire();
  RefundService.refundOrderPayment.mockRejectedValue(new Error('Paystack refused'));
  await cancelNoDriverOrders({});
  await flush();

  const lines = raisedLines();
  expect(lines).toContain('THE REFUND WAS NOT ACCEPTED');
  expect(lines).toContain('still has to be returned');
});

test('a cash order says nothing was charged, so there is nothing to refund', async () => {
  wire({ ...ORDER, payment_method: 'cash', payment_status: 'pending_cash' });
  await cancelNoDriverOrders({});
  await flush();

  expect(RefundService.refundOrderPayment).not.toHaveBeenCalled();
  expect(raisedLines()).toContain('nothing to refund');
});

test('carries no personal data: no customer id, no address, no phone number', async () => {
  wire();
  await cancelNoDriverOrders({});
  await flush();

  const payload = JSON.stringify(alertService.raise.mock.calls[0][0]);
  expect(payload).not.toContain(ORDER.user_id);
  expect(payload).not.toMatch(/\+?\d{10,}/);
  expect(payload).not.toContain('@');
});

test('an alert failure never fails the cancellation', async () => {
  wire();
  alertService.raise.mockRejectedValue(new Error('alert channel down'));

  const result = await cancelNoDriverOrders({});
  await flush();

  // The order was still cancelled and the refund still attempted.
  expect(result).toEqual({ cancelled: 1, total: 1 });
  expect(RefundService.refundOrderPayment).toHaveBeenCalledTimes(1);
});

test('the cancellation does not wait for the alert', async () => {
  wire();
  let alertFinished = false;
  let release;
  alertService.raise.mockImplementation(() => new Promise((resolve) => {
    release = () => { alertFinished = true; resolve({ delivered: 1, results: [] }); };
  }));

  const result = await cancelNoDriverOrders({});
  expect(result).toEqual({ cancelled: 1, total: 1 });
  expect(alertFinished).toBe(false);   // returned before the alert resolved

  release();
  await flush();
  expect(alertFinished).toBe(true);
});

test('an order that another actor already took is skipped, and raises nothing', async () => {
  // The row lock re-read finds it no longer waiting_for_driver: a customer
  // cancelled or a driver accepted between the scan and the lock.
  const client = wire();
  client.query.mockImplementation(async (sql) => {
    const s = String(sql).trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(s)) return { rows: [] };
    if (/FOR UPDATE/i.test(s)) return { rows: [{ ...ORDER, status: 'driver_assigned', driver_id: 'd-1' }] };
    return { rows: [] };
  });

  const result = await cancelNoDriverOrders({});
  await flush();

  expect(result).toEqual({ cancelled: 0, total: 1 });
  expect(alertService.raise).not.toHaveBeenCalled();
});

test('the no-flag argument is recorded in the code, like FI-313', () => {
  const fs = require('fs');
  const src = fs.readFileSync(
    require.resolve('../../src/services/orderStateMachineService.js'), 'utf8',
  );
  // The reason this event needs no de-duplication flag is a property of the
  // query (waiting_for_driver -> cancelled is terminal), so it is written
  // down rather than left for the next reader to re-derive.
  expect(src).toContain('NO DE-DUPLICATION FLAG IS NEEDED HERE');
  expect(src).toContain("terminal in ALLOWED_TRANSITIONS");
});
