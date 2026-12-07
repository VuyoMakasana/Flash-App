'use strict';
/**
 * FI-187 follow-up (CodeRabbit on #118): the cancelled-order payment safety
 * net runs as its own cron job, every 5 minutes, so its Paystack calls never
 * delay the pending-payment and refund checks; and like every job it never
 * overlaps itself.
 */

jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database', () => ({
  query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  connect: jest.fn(),
  on: jest.fn(),
  end: jest.fn(),
}));
jest.mock('../../src/services/paymentReconciliationJob', () => ({
  reconcilePendingPayments: jest.fn().mockResolvedValue(),
  cancelStalePendingPayments: jest.fn().mockResolvedValue(),
  reconcileCancelledOrderPayments: jest.fn().mockResolvedValue({ recorded: 0, checked: 0 }),
  reconcileStuckRefunds: jest.fn().mockResolvedValue(),
  reconcileMissingRefunds: jest.fn().mockResolvedValue(),
  reconcileStrayRefunds: jest.fn().mockResolvedValue(),
  manualRetryOrderRefund: jest.fn(),
  willRetryRefundAutomatically: jest.fn(),
  retryCancelledOrderRefund: jest.fn(),
  reconcileOrphanedProcessingRefunds: jest.fn(),
}));

const cron = require('node-cron');
const jobs = require('../../src/services/paymentReconciliationJob');

describe('cancelled-order payment safety net: its own cron job', () => {
  let server;
  let tickOf;

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    server = require('../../src/server');
    server.createApp({ withCronJobs: true });
    // node-cron.schedule is called in registration order, the same order as
    // cronJobs(); pair each job name with the function the scheduler would call.
    const names = server.cronJobs().map((j) => j.name);
    const ticks = cron.schedule.mock.calls.map((c) => c[1]);
    tickOf = (name) => ticks[names.indexOf(name)];
  });

  beforeEach(() => jest.clearAllMocks());

  test('registered every 5 minutes, separately from payment-reconciliation', () => {
    const job = server.cronJobs().find((j) => j.name === 'cancelled-order-payments');
    expect(job).toBeDefined();
    expect(job.expr).toBe('*/5 * * * *');
    expect(server.cronJobs().find((j) => j.name === 'payment-reconciliation').expr).toBe('*/5 * * * *');
  });

  test('the payment-reconciliation job no longer runs the safety net', async () => {
    await tickOf('payment-reconciliation')();
    expect(jobs.reconcilePendingPayments).toHaveBeenCalledTimes(1);
    expect(jobs.cancelStalePendingPayments).toHaveBeenCalledTimes(1);
    expect(jobs.reconcileStrayRefunds).toHaveBeenCalledTimes(1);
    expect(jobs.reconcileCancelledOrderPayments).not.toHaveBeenCalled();
  });

  test('its own job runs it, and a slow safety net does not hold up payment-reconciliation', async () => {
    let finish;
    jobs.reconcileCancelledOrderPayments.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const slow = tickOf('cancelled-order-payments')();
    // While the safety net is still running, the payment checks run normally.
    await tickOf('payment-reconciliation')();
    expect(jobs.reconcilePendingPayments).toHaveBeenCalledTimes(1);
    finish({ recorded: 0, checked: 0 });
    await slow;
    expect(jobs.reconcileCancelledOrderPayments).toHaveBeenCalledTimes(1);
  });

  test('it never overlaps itself: a tick while the previous run is going is skipped', async () => {
    let finish;
    jobs.reconcileCancelledOrderPayments.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const first = tickOf('cancelled-order-payments')();
    const second = await tickOf('cancelled-order-payments')();
    expect(second).toEqual({ skipped: true });
    finish({ recorded: 0, checked: 0 });
    await first;
    expect(jobs.reconcileCancelledOrderPayments).toHaveBeenCalledTimes(1);
  });

  test('an error in the safety net is contained', async () => {
    jobs.reconcileCancelledOrderPayments.mockRejectedValueOnce(new Error('db down'));
    await expect(tickOf('cancelled-order-payments')()).resolves.toEqual({ ok: true });
  });
});
