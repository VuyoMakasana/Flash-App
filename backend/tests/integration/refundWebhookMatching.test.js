'use strict';
/**
 * tests/integration/refundWebhookMatching.test.js
 *
 * FI-163 (review of #110): a delayed Paystack refund webhook for an OLD
 * attempt must never finalize a NEWER attempt on the same payment. Before the
 * fix, RefundService.finalizeRefund took the newest row matching either the
 * refund id or the payment's transaction id, so a late webhook for attempt A
 * could mark attempt B (still with Paystack) failed, inviting a second
 * refund. Real local Postgres; email is mocked; every row is tagged and
 * deleted afterwards. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');

jest.mock('../../src/services/emailService', () => ({ sendPaymentAlertEmail: jest.fn().mockResolvedValue() }));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('finalizeRefund matches the right attempt (real database)', () => {
  let pool;
  let RefundService;
  const tag = `rwm-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let userId;
  const orderIds = [];
  let n = 0;

  // A cancelled card order with one paid payment (transaction id `tx`).
  async function paidOrder() {
    n += 1;
    const id = crypto.randomUUID();
    const tx = String(5000000 + Math.floor(Math.random() * 4999999));
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, total, status, payment_status, payment_method)
       VALUES ($1, $2, $3, 100.00, 30.00, 130.00, 'cancelled', 'refund_pending', 'card')`,
      [id, userId, `${tag}-${n}`],
    );
    const p = await pool.query(
      `INSERT INTO payments (order_id, user_id, amount, method, provider, provider_transaction_id, status, type)
       VALUES ($1, $2, 130.00, 'card', 'paystack', $3, 'paid', 'store') RETURNING id`,
      [id, userId, tx],
    );
    orderIds.push(id);
    return { id, paymentId: p.rows[0].id, tx };
  }
  async function attempt(o, { status, ref, minutesAgo }) {
    const r = await pool.query(
      `INSERT INTO payment_refunds (order_id, user_id, payment_id, amount, provider, status, reason, refund_reference, created_at)
       VALUES ($1, $2, $3, 130.00, 'paystack', $4, 'customer_cancel', $5, NOW() - ($6 || ' minutes')::interval)
       RETURNING id`,
      [o.id, userId, o.paymentId, status, ref, String(minutesAgo)],
    );
    return r.rows[0].id;
  }
  const statusOf = async (id) => (await pool.query('SELECT status FROM payment_refunds WHERE id = $1', [id])).rows[0].status;

  beforeAll(async () => {
    pool = require('../../src/config/database');
    RefundService = require('../../src/services/refundService');
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    userId = u.rows[0].id;
  });
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
  });

  test('orphaned attempt A (no refund id saved, failed) + newer B with Paystack: a late webhook for A leaves B alone', async () => {
    const o = await paidOrder();
    const a = await attempt(o, { status: 'failed', ref: null, minutesAgo: 30 });
    const b = await attempt(o, { status: 'processing', ref: `rf_${tag}_B1`, minutesAgo: 5 });
    const out = await RefundService.finalizeRefund(`rf_${tag}_A1`, o.tx, 'failed', { late: true });
    expect(out).toEqual(expect.objectContaining({ alreadyFinalized: true }));
    expect(await statusOf(a)).toBe('failed');
    expect(await statusOf(b)).toBe('processing');
  });

  test('A has its own refund id: a delayed webhook for A matches A exactly, never the newer B', async () => {
    const o = await paidOrder();
    const a = await attempt(o, { status: 'failed', ref: `rf_${tag}_A2`, minutesAgo: 30 });
    const b = await attempt(o, { status: 'processing', ref: `rf_${tag}_B2`, minutesAgo: 5 });
    const out = await RefundService.finalizeRefund(`rf_${tag}_A2`, o.tx, 'completed', { late: true });
    expect(out).toEqual(expect.objectContaining({ alreadyFinalized: true }));
    expect(await statusOf(a)).toBe('failed');
    expect(await statusOf(b)).toBe('processing');
  });

  test('B\'s own webhook still finalizes B', async () => {
    const o = await paidOrder();
    await attempt(o, { status: 'failed', ref: null, minutesAgo: 30 });
    const b = await attempt(o, { status: 'processing', ref: `rf_${tag}_B3`, minutesAgo: 5 });
    const out = await RefundService.finalizeRefund(`rf_${tag}_B3`, o.tx, 'completed', {});
    expect(out).toEqual(expect.objectContaining({ alreadyFinalized: false, refundId: b }));
    expect(await statusOf(b)).toBe('completed');
  });

  test('an attempt Paystack accepted but whose refund id wasn\'t saved is still matched by transaction id', async () => {
    const o = await paidOrder();
    const a = await attempt(o, { status: 'processing', ref: null, minutesAgo: 2 });
    const out = await RefundService.finalizeRefund(`rf_${tag}_A4`, o.tx, 'completed', {});
    expect(out).toEqual(expect.objectContaining({ alreadyFinalized: false, refundId: a }));
    expect(await statusOf(a)).toBe('completed');
  });

  test('a webhook with only the transaction id: the newest attempt, as before', async () => {
    const o = await paidOrder();
    await attempt(o, { status: 'failed', ref: `rf_${tag}_A5`, minutesAgo: 30 });
    const b = await attempt(o, { status: 'processing', ref: `rf_${tag}_B5`, minutesAgo: 5 });
    const out = await RefundService.finalizeRefund(null, o.tx, 'completed', {});
    expect(out).toEqual(expect.objectContaining({ alreadyFinalized: false, refundId: b }));
    expect(await statusOf(b)).toBe('completed');
  });
});
