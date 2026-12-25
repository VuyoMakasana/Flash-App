'use strict';
/**
 * tests/unit/adminAlertEmails.test.js
 *
 * FI-029 (#58): nothing in the AdminJS panel joins the 'admin' socket room,
 * so every io.to('admin').emit reaches no one. Email to the admins is the
 * alert channel. Added where it was missing:
 *   - a refund failed on Paystack (webhook, and the reconciliation poll when
 *     the webhook was missed); the 3rd failure keeps its own "keeps failing"
 *     email, so it isn't sent twice;
 *   - a driver's connection lost mid-delivery (the 10-minute job);
 *   - a new driver application ready to review (once, on the transition).
 * The socket emits are unchanged.
 */
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database');
// The callers take these functions at load time, so they are mocked here;
// the real sendAdminAlertEmail is tested through jest.requireActual below.
jest.mock('../../src/services/emailService', () => ({
  ...jest.requireActual('../../src/services/emailService'),
  sendPaymentAlertEmail: jest.fn().mockResolvedValue({}),
  sendAdminAlertEmail: jest.fn().mockResolvedValue({}),
}));
const emailMock = require('../../src/services/emailService');

// The cron jobs register once per process; keep each job's callback, because
// beforeEach clears cron.schedule's recorded calls.
let cronTicks = null;
function cronTick(name) {
  if (!cronTicks) {
    const cron = require('node-cron');
    const server = require('../../src/server');
    server.createApp({ withCronJobs: true });
    const names = server.cronJobs().map((j) => j.name);
    cronTicks = Object.fromEntries(names.map((n, k) => [n, cron.schedule.mock.calls[k][1]]));
  }
  return cronTicks[name];
}

const pool = require('../../src/config/database');

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('sendAdminAlertEmail', () => {
  test('goes to every admin, with every value escaped (names come from users)', async () => {
    // FI-313: admin alerts are now ONE SEND PER RECIPIENT, so every send is
    // collected rather than only the last. The property under test is
    // unchanged -- the alert reaches every admin -- only the mechanism is.
    const sends = [];
    await jest.isolateModulesAsync(async () => {
      const saved = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
      global.fetch = jest.fn(async (_url, init) => {
        sends.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ id: 'em_1' }) };
      });
      const db = require('../../src/config/database');
      db.query = jest.fn().mockResolvedValue({ rows: [{ email: 'a@flash.test' }, { email: 'b@flash.test' }] });
      const { sendAdminAlertEmail } = jest.requireActual('../../src/services/emailService');
      await sendAdminAlertEmail({ subject: 'a new driver application', lines: ['Driver: <script>x</script>'] });
      if (saved === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved;
    });
    const sent = sends[0];
    expect(sends).toHaveLength(2);
    expect(sends.flatMap((s) => s.to)).toEqual(['a@flash.test', 'b@flash.test']);
    // Each send carries exactly one address — that is the whole point: one
    // blocked address can no longer be in the same request as a working one.
    for (const s of sends) expect(s.to).toHaveLength(1);
    expect(sent.subject).toBe('Flash alert — a new driver application');
    expect(sent.html).not.toMatch(/<script>/);
    expect(sent.html).toMatch(/&lt;script&gt;/);
    expect(sent.text).toMatch(/Driver: <script>x<\/script>/); // plain text is not HTML
  });

  test('no admins: nothing is sent', async () => {
    const { sendAdminAlertEmail } = jest.requireActual('../../src/services/emailService');
    pool.query = jest.fn().mockResolvedValue({ rows: [] });
    expect(await sendAdminAlertEmail({ subject: 's' })).toBeNull();
  });
});

describe('RefundService.alertRefundFailed', () => {
  const RefundService = require('../../src/services/refundService');
  const job = require('../../src/services/paymentReconciliationJob');
  const sent = () => emailMock.sendPaymentAlertEmail.mock.calls[0][0];
  const row = (extra) => ({ rows: [{ amount: '130.00', refund_reference: 'rf_9', reason: 'customer_cancel', ...extra }] });

  test('describes the exact attempt that failed (by refund id), not the latest failed row', async () => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockResolvedValue(1);
    jest.spyOn(job, 'willRetryRefundAutomatically').mockResolvedValue(true);
    pool.query = jest.fn().mockResolvedValue(row());
    expect(await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-9', paymentId: 'pay-1' })).toBe(true);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/WHERE pr\.id = \$1/);
    expect(params).toEqual(['pr-9']);
    expect(sent()).toEqual(expect.objectContaining({
      title: 'A refund failed on Paystack', orderId: 'o1', amount: '130.00',
      details: expect.arrayContaining(['Paystack refund id: rf_9', "This was the order's refund."]),
    }));
  });

  test('the retry wording follows the retry jobs\' own conditions: will retry', async () => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockResolvedValue(1);
    const check = jest.spyOn(job, 'willRetryRefundAutomatically').mockResolvedValue(true);
    pool.query = jest.fn().mockResolvedValue(row({ reason: 'admin_partial:One item' }));
    await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-2', paymentId: 'pay-1' });
    expect(check).toHaveBeenCalledWith({ orderId: 'o1', paymentId: 'pay-1', stray: false });
    expect(sent().details).toEqual(expect.arrayContaining(['This was a refund an admin made.']));
    expect(sent().details.join(' ')).toMatch(/automatic retry job should pick this up \(attempt 1 of 3 so far\)/);
  });

  test('the retry wording follows the retry jobs\' own conditions: won\'t retry', async () => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockResolvedValue(1);
    jest.spyOn(job, 'willRetryRefundAutomatically').mockResolvedValue(false);
    pool.query = jest.fn().mockResolvedValue(row({ reason: 'admin_partial:One item' }));
    await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-2' });
    expect(sent().details.join(' ')).toMatch(/automatic retry job will not pick this up/);
  });

  test('if the retry check itself fails, it says to check by hand (and still sends)', async () => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockResolvedValue(1);
    jest.spyOn(job, 'willRetryRefundAutomatically').mockRejectedValue(new Error('db blip'));
    pool.query = jest.fn().mockResolvedValue(row());
    expect(await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-9' })).toBe(true);
    expect(sent().details.join(' ')).toMatch(/unclear whether the automatic retry job will pick this up/);
    expect(sent().details.join(' ')).not.toMatch(/should pick this up|will not pick this up/);
  });

  test.each([
    ['completed', /already completed, so the customer may already be paid back/],
    ['processing', /already being processed by Paystack/],
  ])('another attempt already %s: says so first, never "refund again"', async (status, msg) => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockResolvedValue(1);
    jest.spyOn(job, 'willRetryRefundAutomatically').mockResolvedValue(false);
    pool.query = jest.fn(async (sql) => (/status IN \('processing', 'completed'\)/.test(String(sql))
      ? { rows: [{ status }] }
      : row()));
    await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-9' });
    const text = sent().details.join(' ');
    expect(text).toMatch(msg);
    expect(text).not.toMatch(/refund again from there/);
    const otherQuery = pool.query.mock.calls.find(([q]) => /status IN \('processing', 'completed'\)/.test(String(q)));
    expect(otherQuery[0]).toMatch(/order_id = \$1/);
    expect(otherQuery[1]).toEqual(['o1', 'pr-9']);
  });

  test('third failure of the order: not sent here (alertIfRefundRetriesExhausted already emailed "keeps failing")', async () => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockResolvedValue(3);
    expect(await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-9' })).toBe(false);
    expect(emailMock.sendPaymentAlertEmail).not.toHaveBeenCalled();
  });

  test('an extra payment: counted per payment; the 3rd failure is not sent twice', async () => {
    const orderCount = jest.spyOn(RefundService, 'countFailedOrderRefunds');
    jest.spyOn(RefundService, 'countFailedStrayRefunds').mockResolvedValue(3);
    expect(await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-s', paymentId: 'pay-s', stray: true })).toBe(false);
    expect(RefundService.countFailedStrayRefunds).toHaveBeenCalledWith(expect.anything(), 'pay-s');
    expect(orderCount).not.toHaveBeenCalled();
    expect(emailMock.sendPaymentAlertEmail).not.toHaveBeenCalled();
  });

  test('an extra payment, first failure: sent, described as an extra payment', async () => {
    jest.spyOn(RefundService, 'countFailedStrayRefunds').mockResolvedValue(1);
    const check = jest.spyOn(job, 'willRetryRefundAutomatically').mockResolvedValue(true);
    pool.query = jest.fn().mockResolvedValue(row({ reason: 'stray_charge:late', amount: '180.00' }));
    await RefundService.alertRefundFailed({ orderId: 'o1', refundId: 'pr-s', paymentId: 'pay-s', stray: true });
    expect(check).toHaveBeenCalledWith({ orderId: 'o1', paymentId: 'pay-s', stray: true });
    expect(sent().details).toEqual(expect.arrayContaining(['This was a refund of an extra payment.']));
  });

  test('never throws (a webhook must still answer 200)', async () => {
    jest.spyOn(RefundService, 'countFailedOrderRefunds').mockRejectedValue(new Error('db down'));
    await expect(RefundService.alertRefundFailed({ orderId: 'o1' })).resolves.toBe(false);
  });
});

describe('willRetryRefundAutomatically uses the retry jobs\' own conditions', () => {
  const job = require('../../src/services/paymentReconciliationJob');

  test('cancelled order: the same WHERE as reconcileMissingRefunds, without its 5-minute wait', async () => {
    pool.query = jest.fn().mockResolvedValue({ rows: [] });
    await job.reconcileMissingRefunds(null);
    const workerSql = String(pool.query.mock.calls[0][0]);
    pool.query = jest.fn().mockResolvedValue({ rows: [{ id: 'o1', refund_mode: 'full_refund' }] });
    expect(await job.willRetryRefundAutomatically({ orderId: 'o1' })).toBe(true);
    const [sql, params] = pool.query.mock.calls[0];
    expect(params).toEqual([3, 'o1']);
    for (const clause of ["o.status = 'cancelled'", "o.payment_method = 'card'", "o.payment_status IN ('paid', 'refund_failed')", "pr.status IN ('processing', 'completed')", ') < $1']) {
      expect(workerSql).toContain(clause);
      expect(String(sql)).toContain(clause);
    }
    expect(String(sql)).not.toMatch(/INTERVAL '5 minutes'/);
  });

  test('cancelled order with a split cancellation: the same amount rule as the job (zero share: not retried)', async () => {
    pool.query = jest.fn().mockResolvedValue({ rows: [{ id: 'o1', refund_mode: 'pre_pickup_split', customer_item_refund: '0', delivery_fee_refunded: '0' }] });
    expect(await job.willRetryRefundAutomatically({ orderId: 'o1' })).toBe(false);
    pool.query = jest.fn().mockResolvedValue({ rows: [{ id: 'o1', refund_mode: 'store_arrival_split', customer_item_refund: '45.00', delivery_fee_refunded: '0' }] });
    expect(await job.willRetryRefundAutomatically({ orderId: 'o1' })).toBe(true);
    pool.query = jest.fn().mockResolvedValue({ rows: [] });
    expect(await job.willRetryRefundAutomatically({ orderId: 'o1' })).toBe(false);
  });

  test('extra payment: the same WHERE as reconcileStrayRefunds; needs the payment id', async () => {
    pool.query = jest.fn().mockResolvedValue({ rows: [{ will_retry: false }] });
    expect(await job.willRetryRefundAutomatically({ orderId: 'o1', paymentId: 'pay-s', stray: true })).toBe(false);
    expect(pool.query.mock.calls[0][1]).toEqual(['stray', 3, 'pay-s']);
    pool.query = jest.fn();
    expect(await job.willRetryRefundAutomatically({ orderId: 'o1', stray: true })).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('where a refund failure is seen', () => {
  const RefundService = require('../../src/services/refundService');

  test('the refund.failed webhook emails (and still emits the socket alert)', async () => {
    const WebhookController = require('../../src/controllers/webhookController');
    jest.spyOn(RefundService, 'finalizeRefund').mockResolvedValue({ orderId: 'o1', alreadyFinalized: false, stray: false, refundId: 'pr-1', paymentId: 'pay-1' });
    const alert = jest.spyOn(RefundService, 'alertRefundFailed').mockResolvedValue(true);
    const emit = jest.fn();
    await WebhookController.handleRefundFailed({ data: { id: 123, transaction: { id: 456 } } }, { to: jest.fn(() => ({ emit })) });
    expect(alert).toHaveBeenCalledWith({ orderId: 'o1', refundId: 'pr-1', paymentId: 'pay-1', stray: false });
    expect(emit).toHaveBeenCalledWith('fleet_alert', expect.objectContaining({ type: 'refund_failed' }));
  });

  test('a webhook replay (already finalized) does not email again', async () => {
    const WebhookController = require('../../src/controllers/webhookController');
    jest.spyOn(RefundService, 'finalizeRefund').mockResolvedValue({ orderId: 'o1', alreadyFinalized: true });
    const alert = jest.spyOn(RefundService, 'alertRefundFailed').mockResolvedValue(true);
    await WebhookController.handleRefundFailed({ data: { id: 123 } }, null);
    expect(alert).not.toHaveBeenCalled();
  });

  test('the reconciliation poll (webhook missed) emails when it records a failure', async () => {
    const paystackService = require('../../src/services/paystackService');
    const job = require('../../src/services/paymentReconciliationJob');
    pool.query = jest.fn().mockResolvedValue({ rows: [{ id: 'pr1', refund_reference: 'rf_1' }] });
    jest.spyOn(paystackService, 'fetchRefund').mockResolvedValue({ data: { status: 'failed' } });
    jest.spyOn(RefundService, 'finalizeRefund').mockResolvedValue({ orderId: 'o2', alreadyFinalized: false, stray: true, refundId: 'pr-2', paymentId: 'pay-2' });
    const alert = jest.spyOn(RefundService, 'alertRefundFailed').mockResolvedValue(true);
    await job.reconcileStuckRefunds();
    expect(alert).toHaveBeenCalledWith({ orderId: 'o2', refundId: 'pr-2', paymentId: 'pay-2', stray: true });
  });
});

describe('a new driver application ready to review', () => {
  const Driver = require('../../src/models/Driver');
  const DriverController = require('../../src/controllers/driverController');
  const PDF = Buffer.from('%PDF-1.4\n%');
  const ALL = ['government_id', 'drivers_license', 'police_certified', 'profile_photo', 'vehicle_registration'];

  function upload(transitioned) {
    jest.spyOn(Driver, 'uploadDocument').mockResolvedValue({ ok: true });
    pool.query = jest.fn(async (sql) => {
      const s = String(sql);
      if (/SELECT document_type FROM driver_documents/.test(s)) return { rows: ALL.map((document_type) => ({ document_type })) };
      if (/UPDATE drivers SET status = 'documents_submitted'/.test(s)) {
        // Stage A PR 2: the UPDATE now returns the id only -- the name and the
        // address were removed from both the query and the alert body.
        return { rows: transitioned ? [{ id: 'd1' }] : [] };
      }
      return { rows: [] };
    });
    const emit = jest.fn();
    const req = {
      body: { document_type: 'vehicle_registration' },
      file: { buffer: PDF, mimetype: 'application/pdf', originalname: 'v.pdf' },
      userId: 'd1',
      app: { get: () => ({ to: () => ({ emit }) }) },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    return { req, res };
  }

  test('the upload that completes the documents emails the admins once', async () => {
    const spy = emailMock.sendAdminAlertEmail;
    const { req, res } = upload(true);
    await DriverController.uploadDocument(req, res);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(spy).toHaveBeenCalledTimes(1);
    // Stage A PR 2: raised through alertService, which still reaches
    // sendAdminAlertEmail -- but the body carries the driver id alone.
    expect(spy.mock.calls[0][0].subject).toBe('a new driver application is ready to review');
    expect(spy.mock.calls[0][0].lines).toEqual(expect.arrayContaining(['Driver ID: d1']));
    const body = spy.mock.calls[0][0].lines.join('\n');
    expect(body).not.toMatch(/Thandi/);
    expect(body).not.toMatch(/@/);
  });

  test('a later re-upload (already documents_submitted) does not email again', async () => {
    const spy = emailMock.sendAdminAlertEmail;
    const { req, res } = upload(false);
    await DriverController.uploadDocument(req, res);
    expect(spy).not.toHaveBeenCalled();
  });

  test('an email failure never fails the upload', async () => {
    emailMock.sendAdminAlertEmail.mockRejectedValueOnce(new Error('resend down'));
    const { req, res } = upload(true);
    await DriverController.uploadDocument(req, res);
    await new Promise((r) => setImmediate(r));
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });
});

describe('a driver\'s connection lost mid-delivery (10-minute job)', () => {
  test('each newly flagged order emails the admins', async () => {
    const spy = emailMock.sendAdminAlertEmail;
    const tick = cronTick('flag-driver-connection-lost');
    expect(typeof tick).toBe('function');

    pool.query = jest.fn(async (sql) => {
      if (/FROM orders o\s+JOIN drivers d/.test(String(sql))) {
        return { rows: [{ id: 'o9', order_number: 'FL-9', driver_id: 'd9', status: 'in_transit' }] };
      }
      return { rows: [] };
    });
    await tick();

    expect(pool.query.mock.calls.some(([s]) => /SET driver_connection_flagged_at = NOW\(\)/.test(String(s)))).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toEqual(expect.objectContaining({
      subject: 'driver connection lost on order FL-9',
      lines: expect.arrayContaining(['Order: FL-9 (o9)', 'Status: in_transit', 'Driver: d9']),
    }));
  });
});

// Review of #110: a slow mail provider must not hold up the webhook's answer
// to Paystack, the reconciliation poll, or the connection-lost scan.
describe('alert emails never hold up the work', () => {
  const RefundService = require('../../src/services/refundService');
  const never = () => new Promise(() => {});

  test('the refund.failed webhook returns while the alert email is still pending', async () => {
    const WebhookController = require('../../src/controllers/webhookController');
    jest.spyOn(RefundService, 'finalizeRefund').mockResolvedValue({ orderId: 'o1', alreadyFinalized: false, stray: false, refundId: 'pr-1' });
    const alert = jest.spyOn(RefundService, 'alertRefundFailed').mockImplementation(never);
    await expect(WebhookController.handleRefundFailed({ data: { id: 1 } }, null)).resolves.toBeUndefined();
    expect(alert).toHaveBeenCalled();
  });

  test('the reconciliation poll moves on while the alert email is still pending', async () => {
    const paystackService = require('../../src/services/paystackService');
    const job = require('../../src/services/paymentReconciliationJob');
    pool.query = jest.fn().mockResolvedValue({ rows: [{ id: 'pr1', refund_reference: 'rf_1' }, { id: 'pr2', refund_reference: 'rf_2' }] });
    jest.spyOn(paystackService, 'fetchRefund').mockResolvedValue({ data: { status: 'failed' } });
    const fin = jest.spyOn(RefundService, 'finalizeRefund').mockResolvedValue({ orderId: 'o2', alreadyFinalized: false, stray: false });
    jest.spyOn(RefundService, 'alertRefundFailed').mockImplementation(never);
    await job.reconcileStuckRefunds();
    expect(fin).toHaveBeenCalledTimes(2);
  });

  test('the connection-lost scan flags every order while the emails are still pending', async () => {
    const tick = cronTick('flag-driver-connection-lost');
    emailMock.sendAdminAlertEmail.mockImplementation(never);
    pool.query = jest.fn(async (sql) => {
      if (/FROM orders o\s+JOIN drivers d/.test(String(sql))) {
        return { rows: [
          { id: 'o1', order_number: 'FL-1', driver_id: 'd1', status: 'in_transit' },
          { id: 'o2', order_number: 'FL-2', driver_id: 'd2', status: 'picked_up' },
        ] };
      }
      return { rows: [] };
    });
    await tick();
    const flags = pool.query.mock.calls.filter(([s]) => /SET driver_connection_flagged_at = NOW\(\)/.test(String(s)));
    expect(flags).toHaveLength(2);
    expect(emailMock.sendAdminAlertEmail).toHaveBeenCalledTimes(2);
    emailMock.sendAdminAlertEmail.mockReset();
    emailMock.sendAdminAlertEmail.mockResolvedValue({});
  });
});
