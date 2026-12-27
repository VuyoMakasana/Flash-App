'use strict';
/**
 * tests/integration/preTestflightFixes.test.js — launch/pre-testflight-fixes
 *
 * Against a REAL local Postgres:
 *   E1  Order.create sets pickup_address from the stores row ("<name>, <address>",
 *       or the Flash store address when the row has none), whatever the app sent.
 *   E6  A saved-card charge that gets no answer from Paystack keeps its
 *       flash_sc_ reference (202 pending, admin alert with order number and
 *       reference only); the payment check then records Paystack's success,
 *       and a later Pay is answered "already paid" without calling Paystack.
 *
 * Paystack is replaced (no network call is ever made). Push and email are
 * stubs that count calls. Every row is tagged and deleted in afterAll.
 * Skipped when DATABASE_URL is not set (tests/setup/testEnv.js refuses
 * anything that is not a local database).
 */
const crypto = require('crypto');

function mockStubModule() {
  const fns = {};
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === '__esModule') return undefined;
      if (!fns[prop]) fns[prop] = jest.fn().mockResolvedValue();
      return fns[prop];
    },
  });
}
jest.mock('../../src/services/emailService', () => mockStubModule());
jest.mock('../../src/services/notificationService', () => mockStubModule());

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('pre-TestFlight fixes (real database)', () => {
  let pool;
  let Order;
  let Payment;
  let paystackService;
  let jobs;
  let hours;
  let PaymentController;
  let emailService;
  let FLASH_STORE_ADDRESS;

  const tag = `ptf-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let storeWithAddress;
  let storeNoAddress;
  const productIds = {};
  let userId;

  const io = { to: () => ({ emit: () => {} }) };
  const orderRow = async (id) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];

  async function checkout(storeId) {
    const order = await Order.create({
      userId,
      items: [{ productId: productIds[storeId], name: 'Tee', size: 'M', quantity: 1 }],
      delivery_mode: 'fleet',
      pickup_address: 'Store Address', // what the app sends today: ignored
      dropoff_lat: -33.95,
      dropoff_lng: 25.61,
      dropoff_address: '1 Test Road',
    });
    return order;
  }

  function call(handler, body) {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (b) => { res.body = b; return res; };
    return handler({ body, userId, params: {}, app: { get: () => io } }, res).then(() => res);
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Order = require('../../src/models/Order');
    Payment = require('../../src/models/Payment');
    paystackService = require('../../src/services/paystackService');
    jobs = require('../../src/services/paymentReconciliationJob');
    hours = require('../../src/services/operatingHoursService');
    PaymentController = require('../../src/controllers/paymentController');
    emailService = require('../../src/services/emailService');
    ({ FLASH_STORE_ADDRESS } = require('../../src/utils/geoBoundary'));

    const a = await pool.query(
      `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng) VALUES ($1, '7 Main Road, Gqeberha', 'approved', true, true, -33.884221, 25.5853185) RETURNING id`,
      [`${tag} Shop`],
    );
    storeWithAddress = a.rows[0].id;
    const b = await pool.query(
      `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng) VALUES ($1, NULL, 'approved', true, true, -33.884221, 25.5853185) RETURNING id`,
      [`${tag} Bare`],
    );
    storeNoAddress = b.rows[0].id;
    for (const storeId of [storeWithAddress, storeNoAddress]) {
      const p = await pool.query(
        `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
         VALUES ('Tee', $1, 150.00, '["M"]', '{"M": 50}'::jsonb, $2, true) RETURNING id`,
        [tag, storeId],
      );
      productIds[storeId] = p.rows[0].id;
    }
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@flash.invalid`],
    );
    userId = u.rows[0].id;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(paystackService, 'request').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(hours, 'isClosedNow').mockReturnValue(false);
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    const ids = userId
      ? (await pool.query('SELECT id FROM orders WHERE user_id = $1', [userId])).rows.map((r) => r.id)
      : [];
    if (ids.length) {
      for (const sql of [
        'DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM payments WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM order_cancellations WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM order_items WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM orders WHERE id = ANY($1::uuid[])',
      ]) {
        await pool.query(sql, [ids]).catch(() => {});
      }
    }
    await pool.query('DELETE FROM store_actions WHERE store_id = ANY($1::uuid[])', [[storeWithAddress, storeNoAddress]]).catch(() => {});
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [[storeWithAddress, storeNoAddress]]).catch(() => {});
    if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    await pool.end();
  });

  // ─── E1 ───────────────────────────────────────────────────────────────────
  test('E1: pickup_address is "<store name>, <store address>", not what the app sent', async () => {
    const order = await checkout(storeWithAddress);
    const row = await orderRow(order.id);
    expect(row.pickup_address).toBe(`${tag} Shop, 7 Main Road, Gqeberha`);
    expect(row.store_id).toBe(storeWithAddress);
  });

  test('E1: a store with no address falls back to the Flash store address', async () => {
    const order = await checkout(storeNoAddress);
    const row = await orderRow(order.id);
    expect(row.pickup_address).toBe(`${tag} Bare, ${FLASH_STORE_ADDRESS}`);
  });

  // ─── E6 + E2 ──────────────────────────────────────────────────────────────
  test('E6: no answer from Paystack keeps the flash_sc_ reference; the payment check records the success; a later Pay is "already paid"', async () => {
    const order = await checkout(storeWithAddress);
    jest.spyOn(Payment, 'getSavedCardById').mockResolvedValue({ id: 'card-test', authorization_code: 'AUTH_test_only' });
    jest.spyOn(paystackService, 'chargeAuthorization').mockRejectedValue(new Error('timeout of 30000ms exceeded'));

    const res = await call(PaymentController.chargeSavedCard, { orderId: order.id, cardId: 'card-test' });
    expect(res.statusCode).toBe(202);
    expect(res.body).toMatchObject({ status: 'pending', awaitingWebhook: true });

    let row = await orderRow(order.id);
    expect(row.payment_status).toBe('pending');
    expect(row.paystack_reference).toBe(res.body.reference);
    expect(row.paystack_reference.startsWith(`flash_sc_${order.id}_`)).toBe(true);

    // The admin alert: order number and reference only.
    expect(emailService.sendPaymentAlertEmail).toHaveBeenCalledTimes(1);
    const alert = emailService.sendPaymentAlertEmail.mock.calls[0][0];
    expect(alert.orderId).toBe(row.order_number);
    expect(JSON.stringify(alert)).toContain(row.paystack_reference);
    expect(JSON.stringify(alert)).not.toContain(`${tag}@flash.invalid`);
    expect(JSON.stringify(alert)).not.toContain('AUTH_test_only');

    // Paystack did charge the card. The payment check (2+ minutes later) finds it.
    await pool.query(`UPDATE orders SET updated_at = NOW() - interval '3 minutes' WHERE id = $1`, [order.id]);
    const reference = row.paystack_reference;
    jest.spyOn(paystackService, 'fetchTransactionStatus').mockImplementation(async (ref) => (ref === reference
      ? {
        definite: true, status: 'success', transactionId: 8000000 + Math.floor(Math.random() * 999999),
        amount: Math.round(parseFloat(row.total) * 100), currency: 'ZAR', orderId: order.id,
      }
      : { definite: false, status: null, error: 'not in this test' }));
    await jobs.reconcilePendingPayments(io);

    row = await orderRow(order.id);
    expect(row.payment_status).toBe('paid');
    const pays = (await pool.query('SELECT * FROM payments WHERE order_id = $1', [order.id])).rows;
    expect(pays).toHaveLength(1);

    // E2: pressing Pay again (either path) never calls Paystack.
    paystackService.chargeAuthorization.mockClear();
    jest.spyOn(paystackService, 'initializePayment');
    const again = await call(PaymentController.chargeSavedCard, { orderId: order.id, cardId: 'card-test' });
    expect(again.statusCode).toBe(200);
    expect(again.body).toMatchObject({ alreadyPaid: true, paid: true, success: true, awaitingWebhook: true });
    const init = await call(PaymentController.initializePayment, { orderId: order.id });
    expect(init.statusCode).toBe(200);
    expect(init.body).toMatchObject({ alreadyPaid: true, paid: true, awaitingWebhook: true });
    expect(paystackService.chargeAuthorization).not.toHaveBeenCalled();
    expect(paystackService.initializePayment).not.toHaveBeenCalled();
    expect((await pool.query('SELECT * FROM payments WHERE order_id = $1', [order.id])).rows).toHaveLength(1);
  });

  test("a decline Paystack reports inside a successful reply marks the payment 'failed' (status check says so); the customer can retry at once", async () => {
    const order = await checkout(storeWithAddress);
    jest.spyOn(Payment, 'getSavedCardById').mockResolvedValue({ id: 'card-test', authorization_code: 'AUTH_test_only' });
    jest.spyOn(paystackService, 'chargeAuthorization')
      .mockResolvedValueOnce({ status: true, data: { status: 'failed', gateway_response: 'Declined' } })
      .mockResolvedValueOnce({ status: true, data: { status: 'success' } });

    const first = await call(PaymentController.chargeSavedCard, { orderId: order.id, cardId: 'card-test' });
    expect(first.statusCode).toBe(400);
    expect(first.body).toEqual({ error: 'Declined' });
    let row = await orderRow(order.id);
    const declinedRef = row.paystack_reference;
    expect(declinedRef.startsWith(`flash_sc_${order.id}_`)).toBe(true); // kept, like the webhook
    expect(row.payment_status).toBe('failed');

    // An app already waiting on confirmation reads this and shows "failed".
    const statusRes = { statusCode: 200, body: null };
    statusRes.status = (code) => { statusRes.statusCode = code; return statusRes; };
    statusRes.json = (b) => { statusRes.body = b; return statusRes; };
    await PaymentController.getPaymentStatus({ params: { orderId: order.id }, userId }, statusRes);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.payment_status).toBe('failed');

    const retry = await call(PaymentController.chargeSavedCard, { orderId: order.id, cardId: 'card-test' });
    expect(retry.statusCode).toBe(202);
    expect(retry.body).toMatchObject({ success: true, awaitingWebhook: true });
    row = await orderRow(order.id);
    expect(row.paystack_reference).toBe(retry.body.reference);
    expect(paystackService.chargeAuthorization).toHaveBeenCalledTimes(2);
    expect(emailService.sendPaymentAlertEmail).not.toHaveBeenCalled();
  });

  test('E6: a definite decline still clears the reference (no alert)', async () => {
    const order = await checkout(storeWithAddress);
    jest.spyOn(Payment, 'getSavedCardById').mockResolvedValue({ id: 'card-test', authorization_code: 'AUTH_test_only' });
    jest.spyOn(paystackService, 'chargeAuthorization').mockResolvedValue({ status: false, message: 'Declined' });

    const res = await call(PaymentController.chargeSavedCard, { orderId: order.id, cardId: 'card-test' });
    expect(res.statusCode).toBe(400);
    const row = await orderRow(order.id);
    expect(row.paystack_reference).toBeNull();
    expect(row.payment_status).toBe('pending');
    expect(emailService.sendPaymentAlertEmail).not.toHaveBeenCalled();
  });
});
