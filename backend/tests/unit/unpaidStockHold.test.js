'use strict';
/**
 * tests/unit/unpaidStockHold.test.js — FI-187
 *
 * The new branches, with mocked SQL. The real-database behaviour (timing,
 * restock once, races, late payments) is in
 * tests/integration/unpaidStockHold.test.js.
 */

jest.mock('../../src/config/database');
jest.mock('https');
jest.mock('../../src/services/emailService', () => ({ sendPaymentAlertEmail: jest.fn().mockResolvedValue() }));
// Stage A PR 2: the stray-charge alert now goes through alertService.raise().
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({ delivered: 1 }) }));
jest.mock('../../src/services/refundService', () => ({
  STRAY: 'stray',
  MAX_AUTOMATIC_REFUND_ATTEMPTS: 3,
  refundStrayPayment: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn().mockResolvedValue(), cache: () => (req, res, next) => next() }));

const https = require('https');
const pool = require('../../src/config/database');
const { raise } = require('../../src/services/alertService');
const RefundService = require('../../src/services/refundService');
const { clearCache } = require('../../src/middleware/cache');
const notificationService = require('../../src/services/notificationService');
const stateMachine = require('../../src/services/orderStateMachineService');
const hours = require('../../src/services/operatingHoursService');
const { applyOrderCharge, finishCardPayment } = require('../../src/services/orderChargeService');
const { afterUnpaidOrderCancelled, UNPAID_CANCEL_MESSAGE } = require('../../src/services/unpaidOrderCancellation');
const { UNPAID_ORDER_HOLD_MINUTES } = require('../../src/utils/constants');
const { STALE_PAYMENT_MINUTES } = require('../../src/services/paymentReconciliationJob');

function recordingIo() {
  const events = [];
  return { events, to: (room) => ({ emit: (event, data) => events.push({ room, event, data }) }) };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('one setting for the hold', () => {
  test('30 minutes, shared by both unpaid-order checks', () => {
    expect(UNPAID_ORDER_HOLD_MINUTES).toBe(30);
    expect(STALE_PAYMENT_MINUTES).toBe(UNPAID_ORDER_HOLD_MINUTES);
  });
});

describe('afterUnpaidOrderCancelled', () => {
  test('tells the customer (socket + push with the clear wording) and refreshes the product list', () => {
    const notify = jest.spyOn(notificationService, 'notifyUserOrderUpdate').mockResolvedValue();
    const io = recordingIo();
    afterUnpaidOrderCancelled({ orderId: 'o1', userId: 'u1', io });
    expect(io.events).toEqual([{
      room: 'user:u1', event: 'order_update', data: { orderId: 'o1', status: 'cancelled', message: UNPAID_CANCEL_MESSAGE },
    }]);
    expect(notify).toHaveBeenCalledWith('u1', 'o1', 'cancelled', UNPAID_CANCEL_MESSAGE);
    expect(clearCache).toHaveBeenCalledWith('cache:*/inventory*');
    expect(UNPAID_CANCEL_MESSAGE).toBe("Your order was cancelled because payment wasn't completed. You haven't been charged.");
  });

  test('never throws: the cancel has already committed', () => {
    jest.spyOn(notificationService, 'notifyUserOrderUpdate').mockImplementation(() => { throw new Error('push down'); });
    clearCache.mockImplementationOnce(() => { throw new Error('redis down'); });
    const io = { to: () => { throw new Error('socket down'); } };
    expect(() => afterUnpaidOrderCancelled({ orderId: 'o1', userId: 'u1', io })).not.toThrow();
  });
});

describe('notifyUserOrderUpdate: optional message', () => {
  function captureBody() {
    const written = [];
    https.request.mockImplementation((options, callback) => {
      callback({ on: (event, handler) => {
        if (event === 'data') handler(JSON.stringify({ data: [{ status: 'ok' }] }));
        if (event === 'end') handler();
      } });
      return { on: jest.fn(), write: (b) => written.push(JSON.parse(b)), end: jest.fn() };
    });
    return written;
  }

  test('the given message replaces the standard text', async () => {
    const written = captureBody();
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: 'ExponentPushToken[abc]' }] });
    await notificationService.notifyUserOrderUpdate('u1', 'o1', 'cancelled', UNPAID_CANCEL_MESSAGE);
    // G-C: pushes are sent in the background; wait for this one to finish.
    await notificationService.waitForInFlightPushes(1000);
    expect(JSON.stringify(written)).toContain("payment wasn't completed");
  });

  test('without one, the standard text is unchanged', async () => {
    const written = captureBody();
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: 'ExponentPushToken[abc]' }] });
    await notificationService.notifyUserOrderUpdate('u1', 'o1', 'cancelled');
    // G-C: pushes are sent in the background; wait for this one to finish.
    await notificationService.waitForInFlightPushes(1000);
    expect(JSON.stringify(written)).toContain('Your order has been cancelled.');
  });
});

describe('cancelAbandonedPaymentPendingOrders: re-checked under the lock', () => {
  function lockReturning(row) {
    const calls = [];
    const client = {
      query: jest.fn(async (sql) => {
        calls.push(String(sql));
        if (/SELECT \* FROM orders WHERE id = \$1 FOR UPDATE/.test(String(sql))) return { rows: row ? [row] : [] };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    pool.connect = jest.fn().mockResolvedValue(client);
    pool.query = jest.fn().mockResolvedValue({ rows: [{ id: 'o1', user_id: 'u1' }] });
    return calls;
  }

  test.each([
    ['payment started since the scan', { status: 'payment_pending', paystack_reference: 'flash_o1_x', payment_status: 'pending' }],
    ['the payment is already recorded', { status: 'payment_pending', paystack_reference: null, payment_status: 'paid' }],
    ['it was cancelled meanwhile', { status: 'cancelled', paystack_reference: null, payment_status: 'pending' }],
    ['it no longer exists', null],
  ])('NOT cancelled when %s', async (_label, row) => {
    const calls = lockReturning(row);
    const notify = jest.spyOn(notificationService, 'notifyUserOrderUpdate').mockResolvedValue();
    const result = await stateMachine.cancelAbandonedPaymentPendingOrders({ io: null });
    expect(result).toEqual({ cancelled: 0, total: 1 });
    expect(calls.some((s) => /INSERT INTO order_cancellations/.test(s))).toBe(false);
    expect(calls).toContain('ROLLBACK');
    expect(notify).not.toHaveBeenCalled();
  });

  test('still abandoned: cancelled, and the customer told', async () => {
    const calls = lockReturning({ id: 'o1', user_id: 'u1', status: 'payment_pending', paystack_reference: null, payment_status: 'pending' });
    const notify = jest.spyOn(notificationService, 'notifyUserOrderUpdate').mockResolvedValue();
    const result = await stateMachine.cancelAbandonedPaymentPendingOrders({ io: null });
    expect(result).toEqual({ cancelled: 1, total: 1 });
    expect(calls.some((s) => /payment_never_initiated_timeout/.test(s))).toBe(true);
    expect(calls).toContain('COMMIT');
    expect(notify).toHaveBeenCalledWith('u1', 'o1', 'cancelled', UNPAID_CANCEL_MESSAGE);
  });
});

describe('finishCardPayment: the webhook\'s steps after a payment', () => {
  test('store open: paid, then store acceptance, admin alert, payment_confirmed', async () => {
    jest.spyOn(hours, 'isClosedNow').mockReturnValue(false);
    const update = jest.spyOn(stateMachine, 'updateOrderStatus').mockResolvedValue({ id: 'o1', order_number: 'FL-1' });
    const io = recordingIo();
    const result = await finishCardPayment('o1', { userId: 'u1', io, actorId: 'evt', actorRole: 'webhook' });
    expect(result).toEqual({ scheduled: false });
    expect(update.mock.calls.map((c) => c[1])).toEqual(['paid', 'pending_store_acceptance']);
    expect(update).toHaveBeenCalledWith('o1', 'paid', { actorId: 'evt', actorRole: 'webhook', io });
    expect(io.events.map((e) => e.event)).toEqual(['fleet_alert', 'payment_confirmed']);
  });

  test('store closed: scheduled for the morning', async () => {
    const openAt = new Date('2026-12-08T05:00:00Z');
    jest.spyOn(hours, 'isClosedNow').mockReturnValue(true);
    jest.spyOn(hours, 'getNextOpenTime').mockReturnValue(openAt);
    const update = jest.spyOn(stateMachine, 'updateOrderStatus').mockResolvedValue({});
    pool.query = jest.fn().mockResolvedValue({ rows: [] });
    const io = recordingIo();
    const result = await finishCardPayment('o1', { userId: 'u1', io, actorId: 'x', actorRole: 'system' });
    expect(result).toEqual({ scheduled: true, openAt });
    expect(pool.query).toHaveBeenCalledWith(expect.stringMatching(/SET scheduled_for = \$1/), [openAt, 'o1']);
    expect(update.mock.calls.map((c) => c[1])).toEqual(['paid', 'scheduled_for_morning']);
    expect(io.events.map((e) => e.event)).toEqual(['payment_confirmed', 'order_scheduled']);
  });

  test('a failed status change is logged and the next step still runs (as in the webhook)', async () => {
    jest.spyOn(hours, 'isClosedNow').mockReturnValue(false);
    const update = jest.spyOn(stateMachine, 'updateOrderStatus')
      .mockRejectedValueOnce(new Error('Illegal transition'))
      .mockResolvedValueOnce({ id: 'o1' });
    await expect(finishCardPayment('o1', { userId: 'u1', io: null, actorId: 'x', actorRole: 'webhook' })).resolves.toEqual({ scheduled: false });
    expect(update).toHaveBeenCalledTimes(2);
  });
});

describe('applyOrderCharge: the same success seen twice at once', () => {
  function clientWhereStrayInsertReturns(rows) {
    const client = {
      query: jest.fn(async (sql) => {
        const s = String(sql);
        if (/FROM orders WHERE id = \$1 FOR UPDATE/.test(s)) {
          return { rows: [{ id: 'o1', user_id: 'u1', status: 'payment_pending', payment_status: 'paid', total: '220.00', paystack_reference: 'flash_o1_a' }] };
        }
        if (/INSERT INTO payments[\s\S]*RETURNING id/.test(s)) return { rows };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    pool.connect = jest.fn().mockResolvedValue(client);
  }
  const charge = { orderId: 'o1', reference: 'flash_o1_a', amount: 22000, currency: 'ZAR' };

  test('the other path already recorded this transaction: duplicate, no refund, no alert', async () => {
    clientWhereStrayInsertReturns([]);
    const result = await applyOrderCharge({ ...charge, transactionId: 777 }, { source: 'reconciliation' });
    expect(result).toEqual({ outcome: 'duplicate' });
    expect(RefundService.refundStrayPayment).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
  });

  test('a genuinely different second payment is still refunded with an alert', async () => {
    clientWhereStrayInsertReturns([{ id: 'pay-2' }]);
    const result = await applyOrderCharge({ ...charge, transactionId: 778 }, { source: 'webhook' });
    expect(result).toEqual(expect.objectContaining({ outcome: 'stray', reason: 'duplicate_charge', paymentId: 'pay-2' }));
    expect(RefundService.refundStrayPayment).toHaveBeenCalledWith('pay-2');
    expect(raise).toHaveBeenCalledTimes(1);
    expect(raise.mock.calls[0][0].event).toBe('payment_stray');
  });
});
