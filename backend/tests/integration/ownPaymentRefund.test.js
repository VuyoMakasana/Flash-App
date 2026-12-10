'use strict';
/**
 * tests/integration/ownPaymentRefund.test.js
 *
 * FI-218, against a REAL local Postgres. A duplicate (stray) charge on an
 * order is refunded under the same order_id. Cancelling that order must
 * still refund the order's OWN charge: the "already refunded?" checks only
 * count refunds of the order's own 'paid' payment. Paystack and email are
 * mocked; no network call is made. Every row is tagged and deleted in
 * afterAll. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses
 * anything that isn't a local database).
 */
const crypto = require('crypto');

jest.mock('../../src/services/emailService', () => ({ sendPaymentAlertEmail: jest.fn().mockResolvedValue() }));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-218: a cancellation refunds the order\'s own payment (real database)', () => {
  let pool;
  let paystackService;
  let RefundService;
  let job;
  const tag = `opr-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let userId;
  const orderIds = [];
  let n = 0;
  const txn = () => String(3000000 + Math.floor(Math.random() * 6999999));

  // A cancelled, card-paid order with its own 'paid' payments row.
  async function paidOrder({ paymentStatus = 'paid' } = {}) {
    n += 1;
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, total, status, payment_status, payment_method)
       VALUES ($1, $2, $3, 100.00, 30.00, 130.00, 'cancelled', $4, 'card')`,
      [id, userId, `${tag}-${n}`, paymentStatus],
    );
    const transactionId = txn();
    const p = await pool.query(
      `INSERT INTO payments (order_id, user_id, amount, method, provider, provider_transaction_id, status, type)
       VALUES ($1, $2, 130.00, 'card', 'paystack', $3, 'paid', 'store') RETURNING id`,
      [id, userId, transactionId],
    );
    orderIds.push(id);
    return { id, paymentId: p.rows[0].id, transactionId };
  }

  // A duplicate charge on the same order, recorded the way applyOrderCharge does.
  async function strayCharge(orderId) {
    const transactionId = txn();
    const p = await pool.query(
      `INSERT INTO payments (order_id, user_id, amount, method, provider, provider_transaction_id, status, type, metadata)
       VALUES ($1, $2, 130.00, 'card', 'paystack', $3, 'stray', 'store', $4::jsonb) RETURNING id`,
      [orderId, userId, transactionId, JSON.stringify({ strayReason: 'already_paid' })],
    );
    return { paymentId: p.rows[0].id, transactionId };
  }

  const refundRow = (orderId, paymentId, status, reason) => pool.query(
    `INSERT INTO payment_refunds (order_id, user_id, payment_id, amount, provider, status, reason)
     VALUES ($1, $2, $3, 130.00, 'paystack', $4, $5) RETURNING *`,
    [orderId, userId, paymentId, status, reason],
  );
  const refundsOf = async (paymentId) => (await pool.query(
    'SELECT * FROM payment_refunds WHERE payment_id = $1 ORDER BY created_at', [paymentId],
  )).rows;

  beforeAll(async () => {
    pool = require('../../src/config/database');
    paystackService = require('../../src/services/paystackService');
    RefundService = require('../../src/services/refundService');
    job = require('../../src/services/paymentReconciliationJob');
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    userId = u.rows[0].id;
  });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    let k = 0;
    jest.spyOn(paystackService, 'refundTransaction').mockImplementation(async () => {
      k += 1;
      return { status: true, data: { id: `rf_${tag}_${k}_${crypto.randomBytes(3).toString('hex')}` } };
    });
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    for (const sql of [
      'DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])',
      'DELETE FROM payments WHERE order_id = ANY($1::uuid[])',
      'DELETE FROM orders WHERE id = ANY($1::uuid[])',
    ]) {
      await pool.query(sql, [orderIds]).catch(() => {});
    }
    await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
  });

  test('1. duplicate charge refunded as stray, then the order is cancelled: its own payment IS refunded, exactly once', async () => {
    const o = await paidOrder();
    const stray = await strayCharge(o.id);

    // The stray refund goes through and Paystack confirms it.
    const strayRefund = await RefundService.refundStrayPayment(stray.paymentId);
    await RefundService.finalizeRefund(strayRefund.refund_reference, null, 'completed', {});
    expect((await refundsOf(stray.paymentId)).map((r) => r.status)).toEqual(['completed']);

    // The cancellation's refund (e.g. the no-driver timeout).
    const own = await RefundService.refundOrderPayment(o.id, userId, 'no_driver_available_timeout');
    expect(own.payment_id).toBe(o.paymentId);
    expect(paystackService.refundTransaction).toHaveBeenLastCalledWith(o.transactionId, 13000, 'no_driver_available_timeout');

    // Running it again (a retry, the next cron tick) refunds nothing more.
    const again = await RefundService.refundOrderPayment(o.id, userId, 'no_driver_available_timeout');
    expect(again.id).toBe(own.id);

    const ownCalls = paystackService.refundTransaction.mock.calls.filter((c) => c[0] === o.transactionId);
    expect(ownCalls).toHaveLength(1);
    expect(await refundsOf(o.paymentId)).toHaveLength(1);
    expect((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id])).rows[0].payment_status)
      .toBe('refund_pending');
  });

  test.each(['processing', 'completed'])(
    '2. the order\'s own payment already refunded (%s): cancelling again does not refund twice',
    async (status) => {
      const o = await paidOrder({ paymentStatus: status === 'completed' ? 'refunded' : 'refund_pending' });
      const existing = (await refundRow(o.id, o.paymentId, status, 'customer_cancellation')).rows[0];

      const result = await RefundService.refundOrderPayment(o.id, userId, 'customer_cancellation');

      expect(result.id).toBe(existing.id);
      expect(paystackService.refundTransaction).not.toHaveBeenCalled();
      expect(await refundsOf(o.paymentId)).toHaveLength(1);
    },
  );

  test('3. two concurrent refund calls on the same order: exactly one refund (the order lock holds)', async () => {
    const o = await paidOrder();
    const stray = await strayCharge(o.id);
    await refundRow(o.id, stray.paymentId, 'completed', 'stray_charge:already_paid');

    const [a, b] = await Promise.all([
      RefundService.refundOrderPayment(o.id, userId, 'customer_cancellation'),
      RefundService.refundOrderPayment(o.id, userId, 'customer_cancellation'),
    ]);

    expect(a.id).toBe(b.id);
    expect(await refundsOf(o.paymentId)).toHaveLength(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledWith(o.transactionId, 13000, 'customer_cancellation');
  });

  test('4. a failed own-payment refund can still be retried', async () => {
    const o = await paidOrder({ paymentStatus: 'refund_failed' });
    await refundRow(o.id, o.paymentId, 'failed', 'customer_cancellation');

    const retry = await RefundService.refundOrderPayment(o.id, userId, 'reconciliation_retry');

    expect(retry.payment_id).toBe(o.paymentId);
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    expect((await refundsOf(o.paymentId)).map((r) => r.status)).toEqual(['failed', 'processing']);
  });

  test('the 5-minute retry job: a stray refund on a cancelled order does not hide its own missing refund', async () => {
    const o = await paidOrder({ paymentStatus: 'refund_failed' });
    await refundRow(o.id, o.paymentId, 'failed', 'customer_cancellation');
    const stray = await strayCharge(o.id);
    await refundRow(o.id, stray.paymentId, 'completed', 'stray_charge:already_paid');

    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(true);

    // Its own refund in flight: not retried.
    await refundRow(o.id, o.paymentId, 'processing', 'reconciliation_retry');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(false);
  });

  test('adminRefund: a stray refund does not count as "cancellation refund attempted"', async () => {
    const o = await paidOrder(); // updated_at is now: a just-cancelled order
    const stray = await strayCharge(o.id);
    await refundRow(o.id, stray.paymentId, 'completed', 'stray_charge:already_paid');

    await expect(RefundService.adminRefund(o.id, { reason: 'Goodwill', adminId: 'admin-1' }))
      .rejects.toThrow(/still being sent automatically/);
    expect(paystackService.refundTransaction).not.toHaveBeenCalled();

    // Once the order's own refund has been attempted, the admin may act.
    await refundRow(o.id, o.paymentId, 'failed', 'customer_cancellation');
    await RefundService.adminRefund(o.id, { reason: 'Goodwill', adminId: 'admin-1' });
    expect(paystackService.refundTransaction).toHaveBeenCalledWith(o.transactionId, 13000, 'admin_full:Goodwill');
  });
});
