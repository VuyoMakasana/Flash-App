'use strict';
/**
 * tests/integration/refundRetryEligibility.test.js
 *
 * Review of #110: the admin "refund failed" email says whether the refund is
 * retried automatically. paymentReconciliationJob.willRetryRefundAutomatically
 * answers with the retry jobs' own SQL conditions (shared constants), so the
 * email can't promise a retry the jobs won't make. Real local Postgres;
 * every row is tagged and deleted afterwards. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('willRetryRefundAutomatically (real database)', () => {
  let pool;
  let job;
  const tag = `rre-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let userId;
  const orderIds = [];
  let n = 0;

  async function order({ status, paymentMethod = 'card', paymentStatus = 'paid' }) {
    n += 1;
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, total, status, payment_status, payment_method)
       VALUES ($1, $2, $3, 100.00, 30.00, 130.00, $4, $5, $6)`,
      [id, userId, `${tag}-${n}`, status, paymentStatus, paymentMethod],
    );
    const p = await pool.query(
      `INSERT INTO payments (order_id, user_id, amount, method, provider, provider_transaction_id, status, type)
       VALUES ($1, $2, 130.00, 'card', 'paystack', $3, 'paid', 'store') RETURNING id`,
      [id, userId, String(4000000 + Math.floor(Math.random() * 5999999))],
    );
    orderIds.push(id);
    return { id, paymentId: p.rows[0].id };
  }
  const refund = (o, status, reason) => pool.query(
    `INSERT INTO payment_refunds (order_id, user_id, payment_id, amount, provider, status, reason)
     VALUES ($1, $2, $3, 30.00, 'paystack', $4, $5)`,
    [o.id, userId, o.paymentId, status, reason],
  );

  beforeAll(async () => {
    pool = require('../../src/config/database');
    job = require('../../src/services/paymentReconciliationJob');
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    userId = u.rows[0].id;
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM order_cancellations WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
  });

  test('a failed partial admin refund on a CANCELLED card order (payment still paid): retried', async () => {
    const o = await order({ status: 'cancelled', paymentStatus: 'paid' });
    await refund(o, 'failed', 'admin_partial:One item damaged');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id, paymentId: o.paymentId })).toBe(true);
  });

  test('a failed cancellation refund (refund_failed): retried', async () => {
    const o = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    await refund(o, 'failed', 'customer_cancel');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(true);
  });

  test('a failed partial admin refund on a DELIVERED order: not retried', async () => {
    const o = await order({ status: 'delivered', paymentStatus: 'paid' });
    await refund(o, 'failed', 'admin_partial:One item damaged');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(false);
  });

  test('another refund already processing (or completed) for the order: not retried', async () => {
    const o = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    await refund(o, 'failed', 'customer_cancel');
    await refund(o, 'processing', 'customer_cancel');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(false);
  });

  test('three failures already: not retried (the limit)', async () => {
    const o = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    for (let i = 0; i < 3; i += 1) await refund(o, 'failed', 'customer_cancel');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(false);
  });

  test('a split cancellation that left the customer nothing: not retried (the job skips it); a positive share: retried', async () => {
    const zero = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    await pool.query(
      `INSERT INTO order_cancellations (order_id, cancelled_by_role, cancelled_by_id, refund_mode, customer_item_refund, delivery_fee_refunded)
       VALUES ($1, 'user', $2, 'pre_pickup_split', 0, 0)`,
      [zero.id, userId],
    );
    await refund(zero, 'failed', 'admin_full:goodwill');
    expect(await job.willRetryRefundAutomatically({ orderId: zero.id })).toBe(false);

    const some = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    await pool.query(
      `INSERT INTO order_cancellations (order_id, cancelled_by_role, cancelled_by_id, refund_mode, customer_item_refund, delivery_fee_refunded)
       VALUES ($1, 'user', $2, 'store_arrival_split', 85.00, 30.00)`,
      [some.id, userId],
    );
    await refund(some, 'failed', 'customer_cancel');
    expect(await job.willRetryRefundAutomatically({ orderId: some.id })).toBe(true);
  });

  test('a cash order: not retried', async () => {
    const o = await order({ status: 'cancelled', paymentMethod: 'cash', paymentStatus: 'refund_failed' });
    expect(await job.willRetryRefundAutomatically({ orderId: o.id })).toBe(false);
  });

  test('an extra (stray) payment with one failure: retried; at the limit: not', async () => {
    const o = await order({ status: 'completed', paymentStatus: 'paid' });
    await pool.query("UPDATE payments SET status = 'stray' WHERE id = $1", [o.paymentId]);
    await refund(o, 'failed', 'stray_charge:late');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id, paymentId: o.paymentId, stray: true })).toBe(true);
    await refund(o, 'failed', 'stray_charge:late');
    await refund(o, 'failed', 'stray_charge:late');
    expect(await job.willRetryRefundAutomatically({ orderId: o.id, paymentId: o.paymentId, stray: true })).toBe(false);
  });

  test('the two retry jobs still run on real Postgres and pick up exactly these rows (refund calls stubbed, nothing sent)', async () => {
    const RefundService = require('../../src/services/refundService');
    const eligible = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    await refund(eligible, 'failed', 'customer_cancel');
    const busy = await order({ status: 'cancelled', paymentStatus: 'refund_failed' });
    await refund(busy, 'processing', 'customer_cancel');
    const stray = await order({ status: 'completed', paymentStatus: 'paid' });
    await pool.query("UPDATE payments SET status = 'stray' WHERE id = $1", [stray.paymentId]);
    // The jobs wait 5 minutes after the last change; age these rows past that.
    await pool.query("UPDATE orders SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = ANY($1::uuid[])", [[eligible.id, busy.id]]);
    await pool.query("UPDATE payments SET created_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [stray.paymentId]);

    const orderRetry = jest.spyOn(RefundService, 'refundOrderPayment').mockResolvedValue({});
    const strayRetry = jest.spyOn(RefundService, 'refundStrayPayment').mockResolvedValue({});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await job.reconcileMissingRefunds(null);
      await job.reconcileStrayRefunds();
      const retriedOrders = orderRetry.mock.calls.map((c) => c[0]);
      expect(retriedOrders).toContain(eligible.id);
      expect(retriedOrders).not.toContain(busy.id);
      expect(strayRetry.mock.calls.map((c) => c[0])).toContain(stray.paymentId);
    } finally {
      jest.restoreAllMocks();
    }
  });
});
