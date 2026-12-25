'use strict';
/**
 * tests/integration/unpaidStockHold.test.js — FI-187
 *
 * How long an unpaid order holds its stock, against a REAL local Postgres
 * (locks and "exactly once" are the things under test, so mocked SQL would
 * prove nothing). Orders are made by the real Order.create, which takes the
 * stock at checkout; the real cron functions, charge.success webhook handler
 * and customer cancel endpoint then act on them.
 *
 * Paystack is replaced: fetchTransactionStatus answers what each test says,
 * refundTransaction accepts, and any other Paystack request fails the call,
 * so no network call is ever made. Push and email are replaced so they can
 * be counted. Every row is tagged and deleted in afterAll. Skipped when
 * DATABASE_URL is not set (tests/setup/testEnv.js refuses anything that is
 * not a local database).
 */
const crypto = require('crypto');

// Push and email: every function is a stub that remembers its calls (the
// same function each time a name is read, so calls can be counted).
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
// Stage A PR 2: the stray-charge alerts go through alertService.raise() now
// (one place for Stage B to add WhatsApp). The stub counts the raises; the
// email stub above would otherwise see nothing and the counts would read 0.
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({ delivered: 1 }) }));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-187: an unpaid order holds its stock for 30 minutes, then gives it back once (real database)', () => {
  let pool;
  let Order;
  let paystackService;
  let hours;
  let jobs;
  let cancelAbandonedPaymentPendingOrders;
  let WebhookController;
  let OrderController;
  let PaymentController;
  let Payment;
  let notificationService;
  let emailService;
  let alertService;
  let UNPAID_CANCEL_MESSAGE;

  const tag = `hold-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const START_STOCK = 200;
  let storeId;
  let productId;
  let userId;
  const eventIds = [];

  // Paystack's answer per reference; anything else is "no definite answer".
  const paystackAnswers = new Map();

  // A stand-in for Socket.IO that records every event.
  let events = [];
  const io = { to: (room) => ({ emit: (event, data) => events.push({ room, event, data }) }) };
  const eventsFor = (orderId, event) => events.filter((e) => e.event === event && e.data && e.data.orderId === orderId);
  const pushesFor = (orderId) => notificationService.notifyUserOrderUpdate.mock.calls.filter((c) => c[1] === orderId);
  const alertsFor = (orderId) => alertService.raise.mock.calls.filter(
    ([a]) => a && a.event === 'payment_stray' && (a.lines || []).some((l) => String(l) === `Order: ${orderId}`),
  );

  const stockOf = async () => {
    const r = await pool.query('SELECT stock_by_size FROM flash_inventory WHERE id = $1', [productId]);
    return r.rows[0].stock_by_size['One Size'];
  };
  const orderRow = async (id) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
  const cancellations = async (id) => (await pool.query('SELECT * FROM order_cancellations WHERE order_id = $1', [id])).rows;
  const payments = async (id) => (await pool.query('SELECT * FROM payments WHERE order_id = $1', [id])).rows;
  const refunds = async (id) => (await pool.query(
    `SELECT * FROM payment_refunds WHERE order_id = $1 AND status <> 'failed'`, [id],
  )).rows;

  // A real checkout: Order.create takes one cap from stock.
  async function checkout() {
    const order = await Order.create({
      userId,
      items: [{ productId, name: 'FLASH CORE', size: 'One Size', quantity: 1 }],
      delivery_mode: 'fleet',
      pickup_lat: -33.884221,
      pickup_lng: 25.5853185,
      dropoff_lat: -33.95,
      dropoff_lng: 25.61,
    });
    return order.id;
  }

  // Payment never started: no reference; last touched `minutes` ago.
  async function neverStarted(minutes) {
    const id = await checkout();
    await pool.query(
      `UPDATE orders SET paystack_reference = NULL, payment_status = 'pending',
              updated_at = NOW() - ($2 || ' minutes')::interval WHERE id = $1`,
      [id, minutes],
    );
    return id;
  }

  // Payment started (the customer pressed Pay `minutes` ago).
  async function started(minutes, answer) {
    const id = await checkout();
    const reference = `flash_${id}_${crypto.randomBytes(4).toString('hex')}`;
    await pool.query(
      `UPDATE orders SET paystack_reference = $2, payment_status = 'pending',
              updated_at = NOW() - ($3 || ' minutes')::interval WHERE id = $1`,
      [id, reference, minutes],
    );
    if (answer) paystackAnswers.set(reference, answer);
    return { id, reference };
  }

  // What Paystack says about a successful payment of this order.
  async function successFor(id, reference) {
    const total = (await orderRow(id)).total;
    const transactionId = 9000000 + Math.floor(Math.random() * 999999);
    const answer = {
      definite: true, status: 'success', transactionId,
      amount: Math.round(parseFloat(total) * 100), currency: 'ZAR', orderId: id,
    };
    paystackAnswers.set(reference, answer);
    return answer;
  }

  // The charge.success webhook, as Paystack sends it.
  function webhookSuccess(id, reference, answer) {
    const eventId = `evt_${tag}_${crypto.randomBytes(4).toString('hex')}`;
    eventIds.push(eventId);
    return WebhookController.handleChargeSuccess({
      id: eventId,
      event: 'charge.success',
      data: {
        id: answer.transactionId, reference, amount: answer.amount, currency: 'ZAR',
        metadata: { orderId: id, userId },
      },
    }, io);
  }

  // The customer pressing Cancel (POST /orders/:id/cancel).
  async function customerCancel(id) {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    await OrderController.cancelOrder({
      params: { orderId: id }, userId, body: {}, app: { get: () => io },
    }, res);
    return res;
  }

  // The payment-reconciliation cron runs these two in this order.
  async function paymentCron() {
    await jobs.reconcilePendingPayments(io);
    await jobs.cancelStalePendingPayments(io);
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Order = require('../../src/models/Order');
    paystackService = require('../../src/services/paystackService');
    hours = require('../../src/services/operatingHoursService');
    jobs = require('../../src/services/paymentReconciliationJob');
    ({ cancelAbandonedPaymentPendingOrders } = require('../../src/services/orderStateMachineService'));
    WebhookController = require('../../src/controllers/webhookController');
    OrderController = require('../../src/controllers/orderController');
    PaymentController = require('../../src/controllers/paymentController');
    Payment = require('../../src/models/Payment');
    notificationService = require('../../src/services/notificationService');
    emailService = require('../../src/services/emailService');
    alertService = require('../../src/services/alertService');
    ({ UNPAID_CANCEL_MESSAGE } = require('../../src/services/unpaidOrderCancellation'));

    const s = await pool.query(
      `INSERT INTO stores (name, status, is_active) VALUES ($1, 'approved', true) RETURNING id`, [tag],
    );
    storeId = s.rows[0].id;
    const p = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
       VALUES ('FLASH CORE', $1, 220.00, '["One Size"]', jsonb_build_object('One Size', $3::int), $2, true)
       RETURNING id`,
      [tag, storeId, START_STOCK],
    );
    productId = p.rows[0].id;
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@flash.invalid`],
    );
    userId = u.rows[0].id;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    events = [];
    paystackAnswers.clear();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    // No network: only these two Paystack calls are allowed, both stubbed.
    jest.spyOn(paystackService, 'request').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(paystackService, 'fetchTransactionStatus').mockImplementation(async (reference) => (
      paystackAnswers.get(reference) || { definite: false, status: null, error: 'not in this test' }
    ));
    jest.spyOn(paystackService, 'refundTransaction').mockImplementation(async () => (
      { status: true, data: { id: `rf_${crypto.randomBytes(4).toString('hex')}`, status: 'pending' } }
    ));
    jest.spyOn(hours, 'isClosedNow').mockReturnValue(false);
    jobs.resetCancelledOrderCursor(); // the safety net's position is per process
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
    if (eventIds.length) {
      await pool.query('DELETE FROM webhook_events WHERE paystack_event_id = ANY($1::text[])', [eventIds]).catch(() => {});
    }
    await pool.query('DELETE FROM store_actions WHERE store_id = $1', [storeId]).catch(() => {});
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE name = $1', [tag]).catch(() => {});
    if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
    await pool.end();
  });

  // ─── 1. Payment never started ────────────────────────────────────────────
  test('no payment attempt for 31 minutes: cancelled, stock returned once, customer told', async () => {
    const before = await stockOf();
    const id = await neverStarted(31);
    expect(await stockOf()).toBe(before - 1);

    await cancelAbandonedPaymentPendingOrders({ io });
    await cancelAbandonedPaymentPendingOrders({ io }); // the next run changes nothing

    expect((await orderRow(id)).status).toBe('cancelled');
    expect(await stockOf()).toBe(before);
    const c = await cancellations(id);
    expect(c).toHaveLength(1);
    expect(c[0].reason).toBe('payment_never_initiated_timeout');

    expect(pushesFor(id)).toEqual([[userId, id, 'cancelled', UNPAID_CANCEL_MESSAGE]]);
    expect(eventsFor(id, 'order_update')).toEqual([
      { room: `user:${userId}`, event: 'order_update', data: { orderId: id, status: 'cancelled', message: UNPAID_CANCEL_MESSAGE } },
    ]);

    const shown = await Order.getByIdWithDetails(id, userId);
    expect(shown.cancellation_reason).toBe('payment_never_initiated_timeout');
    expect(shown.late_payment_refunded).toBe(false);
  });

  test('no payment attempt for 29 minutes: left alone, stock still held', async () => {
    const id = await neverStarted(29);
    const held = await stockOf();

    await cancelAbandonedPaymentPendingOrders({ io });

    expect((await orderRow(id)).status).toBe('payment_pending');
    expect(await stockOf()).toBe(held);
    expect(await cancellations(id)).toHaveLength(0);
    expect(pushesFor(id)).toHaveLength(0);
  });

  test('the never-started check leaves an order alone once payment has started', async () => {
    const { id } = await started(31);
    const held = await stockOf();
    await cancelAbandonedPaymentPendingOrders({ io });
    expect((await orderRow(id)).status).toBe('payment_pending');
    expect(await stockOf()).toBe(held);
  });

  // ─── 2. Payment started, Paystack says it failed ─────────────────────────
  test.each(['failed', 'abandoned', 'reversed'])(
    'payment started 31 minutes ago, Paystack says %s: cancelled, stock returned once',
    async (status) => {
      const before = await stockOf();
      const { id } = await started(31, { definite: true, status });
      expect(await stockOf()).toBe(before - 1);

      await paymentCron();
      await paymentCron(); // the next run changes nothing

      expect((await orderRow(id)).status).toBe('cancelled');
      expect(await stockOf()).toBe(before);
      const c = await cancellations(id);
      expect(c).toHaveLength(1);
      expect(c[0].reason).toBe('payment_not_completed_timeout');
      expect(pushesFor(id)).toEqual([[userId, id, 'cancelled', UNPAID_CANCEL_MESSAGE]]);
      expect(await payments(id)).toHaveLength(0);
    },
  );

  test('payment started 29 minutes ago, Paystack says failed: left alone until 30 minutes', async () => {
    const { id } = await started(29, { definite: true, status: 'failed' });
    const held = await stockOf();
    await paymentCron();
    expect((await orderRow(id)).status).toBe('payment_pending');
    expect(await stockOf()).toBe(held);
  });

  // ─── 3. Payment started, Paystack says success ───────────────────────────
  test('Paystack says success: paid through the webhook\'s own steps, stock stays taken', async () => {
    const before = await stockOf();
    const viaJob = await started(31);
    await successFor(viaJob.id, viaJob.reference);
    const viaWebhook = await started(31);
    const webhookAnswer = await successFor(viaWebhook.id, viaWebhook.reference);
    paystackAnswers.delete(viaWebhook.reference); // only the webhook sees this one

    await paymentCron();
    await webhookSuccess(viaWebhook.id, viaWebhook.reference, webhookAnswer);

    for (const id of [viaJob.id, viaWebhook.id]) {
      const o = await orderRow(id);
      expect(o.status).toBe('pending_store_acceptance');
      expect(o.payment_status).toBe('paid');
      expect((await payments(id)).map((p) => p.status)).toEqual(['paid']);
      expect(await cancellations(id)).toHaveLength(0);
      // The same follow-on steps, once each, whichever path found the payment.
      expect(pushesFor(id).map((c) => c[2])).toEqual(['paid', 'pending_store_acceptance']);
      expect(eventsFor(id, 'fleet_alert')).toHaveLength(1);
      expect(eventsFor(id, 'payment_confirmed')).toEqual([
        { room: `user:${userId}`, event: 'payment_confirmed', data: { orderId: id } },
      ]);
    }
    expect(await stockOf()).toBe(before - 2);
  });

  test('Paystack says success while the store is closed: scheduled for the morning, like the webhook', async () => {
    hours.isClosedNow.mockReturnValue(true);
    const openAt = new Date(Date.now() + 8 * 60 * 60 * 1000);
    jest.spyOn(hours, 'getNextOpenTime').mockReturnValue(openAt);
    const viaJob = await started(31);
    await successFor(viaJob.id, viaJob.reference);
    const viaWebhook = await started(31);
    const webhookAnswer = await successFor(viaWebhook.id, viaWebhook.reference);
    paystackAnswers.delete(viaWebhook.reference);

    await paymentCron();
    await webhookSuccess(viaWebhook.id, viaWebhook.reference, webhookAnswer);

    for (const id of [viaJob.id, viaWebhook.id]) {
      const o = await orderRow(id);
      expect(o.status).toBe('scheduled_for_morning');
      expect(new Date(o.scheduled_for).getTime()).toBe(openAt.getTime());
      expect(eventsFor(id, 'order_scheduled')).toHaveLength(1);
      expect(eventsFor(id, 'fleet_alert')).toHaveLength(0);
    }
  });

  // ─── 4. Payment started, no definite answer ──────────────────────────────
  test.each([
    ['pending', { definite: false, status: 'pending' }],
    ['ongoing', { definite: false, status: 'ongoing' }],
    ['a Paystack error or timeout', { definite: false, status: null, error: 'Paystack API request timeout' }],
    ['"reference not found" (FI-195)', { definite: false, status: null }],
  ])('payment started 31 minutes ago, Paystack answer is %s: nothing changes', async (_label, answer) => {
    const { id } = await started(31, answer);
    const held = await stockOf();
    const rowBefore = await orderRow(id);

    await paymentCron();

    const rowAfter = await orderRow(id);
    expect(rowAfter.status).toBe('payment_pending');
    expect(rowAfter.payment_status).toBe('pending');
    expect(rowAfter.updated_at.getTime()).toBe(rowBefore.updated_at.getTime());
    expect(await stockOf()).toBe(held);
    expect(await cancellations(id)).toHaveLength(0);
    expect(pushesFor(id)).toHaveLength(0);
  });

  test('the started-payment check never touches a PAID order, even on "reversed"', async () => {
    // A paid order the webhook left at payment_pending (recover-stuck-paid's
    // case), and one already with the store.
    const stuck = await started(31, { definite: true, status: 'reversed' });
    await pool.query(`UPDATE orders SET payment_status = 'paid' WHERE id = $1`, [stuck.id]);
    const withStore = await started(31, { definite: true, status: 'reversed' });
    await pool.query(
      `UPDATE orders SET payment_status = 'paid', status = 'pending_store_acceptance' WHERE id = $1`,
      [withStore.id],
    );
    const held = await stockOf();

    await jobs.cancelStalePendingPayments(io);

    expect((await orderRow(stuck.id)).status).toBe('payment_pending');
    expect((await orderRow(withStore.id)).status).toBe('pending_store_acceptance');
    expect(await stockOf()).toBe(held);
    expect(await cancellations(stuck.id)).toHaveLength(0);
    expect(await cancellations(withStore.id)).toHaveLength(0);
  });

  // ─── 5. Cron, webhook and a cancel at the same moment ────────────────────
  test('the cron, the webhook and a customer cancel at once: stock back at most once, one valid end state, no money lost', async () => {
    const outcomes = new Set();
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let round = 0; round < 9; round += 1) {
      const { id, reference } = await started(31);
      const stockWithOrder = await stockOf();
      const answer = await successFor(id, reference);
      // The cron's Paystack call says "abandoned" (the customer paid on a
      // page Paystack had already given up on); the webhook says success.
      paystackAnswers.set(reference, { definite: true, status: 'abandoned' });

      // Each round gives a different one a 15 ms head start (cron, webhook,
      // customer), so every winner is exercised; the other two still race.
      const leader = round % 3;
      const start = (i, fn) => (i === leader ? fn() : pause(15).then(fn));
      const settled = await Promise.allSettled([
        start(0, () => jobs.cancelStalePendingPayments(io)),
        start(1, () => webhookSuccess(id, reference, answer)),
        start(2, () => customerCancel(id)),
      ]);
      // Neither the cron nor the webhook may fail.
      expect(settled[0].status).toBe('fulfilled');
      expect(settled[1].status).toBe('fulfilled');

      const o = await orderRow(id);
      const c = await cancellations(id);
      const pays = await payments(id);
      const refs = await refunds(id);
      outcomes.add(o.status);

      expect(['cancelled', 'pending_store_acceptance']).toContain(o.status);
      if (o.status === 'cancelled') {
        // Stock came back exactly once; one cancellation record.
        expect(await stockOf()).toBe(stockWithOrder + 1);
        expect(c).toHaveLength(1);
        // Any money that arrived is being refunded.
        expect(pays).toHaveLength(1);
        expect(refs.length).toBeGreaterThanOrEqual(1);
      } else {
        // Paid and with the store: stock stays taken, nothing refunded.
        expect(await stockOf()).toBe(stockWithOrder);
        expect(c).toHaveLength(0);
        expect(o.payment_status).toBe('paid');
        expect(pays.map((p) => p.status)).toEqual(['paid']);
        expect(refs).toHaveLength(0);
      }
    }
    expect(outcomes.size).toBeGreaterThan(0);
  });

  // ─── 6. A payment that succeeds after the order was cancelled ────────────
  test('payment succeeds after the order was cancelled: refunded automatically, stock not taken again', async () => {
    const before = await stockOf();
    const { id, reference } = await started(31, { definite: true, status: 'abandoned' });
    await paymentCron();
    expect((await orderRow(id)).status).toBe('cancelled');
    expect(await stockOf()).toBe(before);

    // The customer finishes paying on the old page; the webhook arrives late.
    const answer = await successFor(id, reference);
    await webhookSuccess(id, reference, answer);
    // ...and the reconciliation job sees it too (it skips cancelled orders).
    await paymentCron();

    const o = await orderRow(id);
    expect(o.status).toBe('cancelled');
    expect(o.payment_status).not.toBe('paid');
    expect(await stockOf()).toBe(before); // not taken again
    const pays = await payments(id);
    expect(pays.map((p) => p.status)).toEqual(['stray']);
    expect(pays[0].metadata.strayReason).toBe('late_charge_cancelled_order');
    const refs = await refunds(id);
    expect(refs).toHaveLength(1);
    expect(refs[0].payment_id).toBe(pays[0].id);
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledWith(
      String(answer.transactionId), null, 'stray_charge:late_charge_cancelled_order',
    );
    expect(alertsFor(id)).toHaveLength(1);

    const shown = await Order.getByIdWithDetails(id, userId);
    expect(shown.cancellation_reason).toBe('payment_not_completed_timeout');
    expect(shown.late_payment_refunded).toBe(true);
  });

  // ─── 7. Webhook and reconciliation both see the same success ─────────────
  test('webhook and reconciliation see the same success at once: recorded once, moved on once, one alert and one set of pushes', async () => {
    for (let round = 0; round < 8; round += 1) {
      const { id, reference } = await started(5); // past the job's 2-minute wait
      const stockWithOrder = await stockOf();
      const answer = await successFor(id, reference);

      const settled = await Promise.allSettled([
        webhookSuccess(id, reference, answer),
        jobs.reconcilePendingPayments(io),
      ]);
      expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled']);

      const o = await orderRow(id);
      expect(o.status).toBe('pending_store_acceptance');
      expect(o.payment_status).toBe('paid');
      expect((await payments(id)).map((p) => p.status)).toEqual(['paid']);
      expect(await refunds(id)).toHaveLength(0);
      expect(alertsFor(id)).toHaveLength(0); // no false "paid twice" alert
      expect(eventsFor(id, 'fleet_alert')).toHaveLength(1);
      expect(eventsFor(id, 'payment_confirmed')).toHaveLength(1);
      // Exactly the pushes a single payment sends: one per status change.
      expect(pushesFor(id).map((c) => c[2])).toEqual(['paid', 'pending_store_acceptance']);
      expect(await stockOf()).toBe(stockWithOrder);
    }
    expect(paystackService.refundTransaction).not.toHaveBeenCalled();
  });
  // ─── 8. No new payment on a cancelled order (CodeRabbit on #118) ─────────
  function resRecorder() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
  }
  async function cancelledOrder() {
    const { id, reference } = await started(31, { definite: true, status: 'abandoned' });
    await jobs.cancelStalePendingPayments(io);
    expect((await orderRow(id)).status).toBe('cancelled');
    paystackAnswers.delete(reference);
    // Cancelling asked Paystack about this reference; start counting afresh.
    paystackService.fetchTransactionStatus.mockClear();
    return { id, reference };
  }

  test('starting a hosted payment on a cancelled order is refused (409) and Paystack is never called', async () => {
    const { id, reference } = await cancelledOrder();
    const init = jest.spyOn(paystackService, 'initializePayment');
    const res = resRecorder();
    await PaymentController.initializePayment({ body: { orderId: id }, userId, app: { get: () => io } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'This order was cancelled. Please place a new order.', code: 'ORDER_CANCELLED' });
    expect(init).not.toHaveBeenCalled();
    expect(paystackService.request).not.toHaveBeenCalled();
    expect((await orderRow(id)).paystack_reference).toBe(reference); // unchanged
  });

  test('charging a saved card on a cancelled order is refused (409) and Paystack is never called', async () => {
    const { id, reference } = await cancelledOrder();
    jest.spyOn(Payment, 'getSavedCardById').mockResolvedValue({ id: 'card-1', authorization_code: 'AUTH_test' });
    const charge = jest.spyOn(paystackService, 'chargeAuthorization');
    const res = resRecorder();
    await PaymentController.chargeSavedCard({ body: { orderId: id, cardId: 'card-1' }, userId, app: { get: () => io } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'This order was cancelled. Please place a new order.', code: 'ORDER_CANCELLED' });
    expect(charge).not.toHaveBeenCalled();
    expect(paystackService.request).not.toHaveBeenCalled();
    expect((await orderRow(id)).paystack_reference).toBe(reference);
  });

  // ─── 9. Safety net: a payment on a cancelled order whose webhook was lost ─
  test('a lost webhook for a payment on a cancelled order: the cron records it as stray and refunds it once', async () => {
    const before = await stockOf();
    const { id, reference } = await cancelledOrder();
    expect(await stockOf()).toBe(before);
    const answer = await successFor(id, reference); // paid on the old page; no webhook

    // The normal payment check skips cancelled orders; the safety net doesn't.
    await paymentCron();
    expect(await payments(id)).toHaveLength(0);
    const first = await jobs.reconcileCancelledOrderPayments();
    expect(first.recorded).toBeGreaterThanOrEqual(1);

    const pays = await payments(id);
    expect(pays.map((p) => p.status)).toEqual(['stray']);
    expect(pays[0].metadata.strayReason).toBe('late_charge_cancelled_order');
    expect(pays[0].metadata.source).toBe('reconciliation_cancelled_order');
    expect(await refunds(id)).toHaveLength(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledWith(
      String(answer.transactionId), null, 'stray_charge:late_charge_cancelled_order',
    );
    expect(alertsFor(id)).toHaveLength(1);
    const o = await orderRow(id);
    expect(o.status).toBe('cancelled');
    expect(o.payment_status).not.toBe('paid');
    expect(await stockOf()).toBe(before); // stock not taken again

    // A second run: Paystack isn't even asked again, nothing more happens.
    paystackService.fetchTransactionStatus.mockClear();
    await jobs.reconcileCancelledOrderPayments();
    expect(paystackService.fetchTransactionStatus).not.toHaveBeenCalledWith(reference);
    expect(await payments(id)).toHaveLength(1);
    expect(await refunds(id)).toHaveLength(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    expect(alertsFor(id)).toHaveLength(1);

    // After Paystack confirms the refund the screen still says a payment came in.
    const RefundService = require('../../src/services/refundService');
    await RefundService.finalizeRefund((await refunds(id))[0].refund_reference, null, 'completed', {});
    expect((await payments(id))[0].status).toBe('stray_refunded');
    expect((await Order.getByIdWithDetails(id, userId)).late_payment_refunded).toBe(true);
    await jobs.reconcileCancelledOrderPayments();
    expect(paystackService.fetchTransactionStatus).not.toHaveBeenCalledWith(reference);
  });

  test('the webhook and the safety net see the same late payment at once: one refund only', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { id, reference } = await cancelledOrder();
      const answer = await successFor(id, reference);
      const settled = await Promise.allSettled([
        webhookSuccess(id, reference, answer),
        jobs.reconcileCancelledOrderPayments(),
      ]);
      expect(settled.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled']);
      expect((await payments(id)).map((p) => p.status)).toEqual(['stray']);
      expect(await refunds(id)).toHaveLength(1);
      expect(alertsFor(id)).toHaveLength(1);
      expect((await orderRow(id)).status).toBe('cancelled');
    }
  });

  test.each(['paid', 'refunded'])('a cancelled order with payment_status %s is never picked up', async (paymentStatus) => {
    const { id, reference } = await cancelledOrder();
    await pool.query('UPDATE orders SET payment_status = $2 WHERE id = $1', [id, paymentStatus]);
    await successFor(id, reference);
    await jobs.reconcileCancelledOrderPayments();
    expect(paystackService.fetchTransactionStatus).not.toHaveBeenCalledWith(reference);
    expect(await payments(id)).toHaveLength(0);
    expect(paystackService.refundTransaction).not.toHaveBeenCalled();
  });

  test('an order cancelled more than 48 hours ago is not checked; 47 hours ago it is', async () => {
    const old = await cancelledOrder();
    await pool.query(
      `UPDATE order_cancellations SET created_at = NOW() - interval '49 hours' WHERE order_id = $1`, [old.id],
    );
    await pool.query(`UPDATE orders SET updated_at = NOW() - interval '49 hours' WHERE id = $1`, [old.id]);
    const recent = await cancelledOrder();
    await pool.query(
      `UPDATE order_cancellations SET created_at = NOW() - interval '47 hours' WHERE order_id = $1`, [recent.id],
    );
    await pool.query(`UPDATE orders SET updated_at = NOW() - interval '47 hours' WHERE id = $1`, [recent.id]);
    await successFor(old.id, old.reference);
    await successFor(recent.id, recent.reference);

    await jobs.reconcileCancelledOrderPayments();

    expect(paystackService.fetchTransactionStatus).not.toHaveBeenCalledWith(old.reference);
    expect(await payments(old.id)).toHaveLength(0);
    expect(paystackService.fetchTransactionStatus).toHaveBeenCalledWith(recent.reference);
    expect((await payments(recent.id)).map((p) => p.status)).toEqual(['stray']);
  });

  test.each([
    ['failed', { definite: true, status: 'failed' }],
    ['abandoned', { definite: true, status: 'abandoned' }],
    ['an error', { definite: false, status: null, error: 'timeout' }],
  ])('the safety net does nothing when Paystack says %s', async (_label, answer) => {
    const { id, reference } = await cancelledOrder();
    const held = await stockOf();
    paystackAnswers.set(reference, answer);
    await jobs.reconcileCancelledOrderPayments();
    expect(paystackService.fetchTransactionStatus).toHaveBeenCalledWith(reference);
    expect(await payments(id)).toHaveLength(0);
    expect(alertsFor(id)).toHaveLength(0);
    expect(await stockOf()).toBe(held);
    expect((await orderRow(id)).status).toBe('cancelled');
  });
  test('the safety net cycles through every candidate across runs, then starts again from the newest', async () => {
    // Three more cancelled orders; the OLDEST was paid on its old page and
    // its webhook was lost. With 2 per run, a fixed "newest 2" would never
    // reach it.
    const oldest = await cancelledOrder();
    await pool.query(
      `UPDATE order_cancellations SET created_at = NOW() - interval '10 hours' WHERE order_id = $1`, [oldest.id],
    );
    await cancelledOrder();
    await cancelledOrder();
    await successFor(oldest.id, oldest.reference);

    // Everything the safety net should look at (same rules as its query).
    const candidates = (await pool.query(
      `SELECT o.paystack_reference AS ref
       FROM orders o
       CROSS JOIN LATERAL (SELECT COALESCE((SELECT MAX(oc.created_at) FROM order_cancellations oc
                                            WHERE oc.order_id = o.id), o.updated_at) AS cancelled_at) c
       WHERE o.status = 'cancelled' AND o.paystack_reference IS NOT NULL
         AND o.payment_status IN ('pending', 'failed')
         AND c.cancelled_at > NOW() - interval '48 hours'
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id
                         AND p.status IN ('stray', 'stray_refunded')
                         AND p.metadata->>'reference' = o.paystack_reference)
       ORDER BY c.cancelled_at DESC, o.id DESC`,
    )).rows.map((r) => r.ref);
    expect(candidates.length).toBeGreaterThanOrEqual(3);
    expect(candidates[candidates.length - 1]).toBe(oldest.reference);

    const asked = [];
    const runs = Math.ceil(candidates.length / 2);
    for (let i = 0; i < runs; i += 1) {
      paystackService.fetchTransactionStatus.mockClear();
      const r = await jobs.reconcileCancelledOrderPayments({ batchSize: 2 });
      expect(r.checked).toBeLessThanOrEqual(2);
      asked.push(...paystackService.fetchTransactionStatus.mock.calls.map((c) => c[0]));
    }
    // Every candidate was asked about exactly once in one full cycle, in order.
    expect(asked).toEqual(candidates);
    expect((await payments(oldest.id)).map((p) => p.status)).toEqual(['stray']);
    expect(await refunds(oldest.id)).toHaveLength(1);

    // The next run starts again from the newest.
    paystackService.fetchTransactionStatus.mockClear();
    await jobs.reconcileCancelledOrderPayments({ batchSize: 2 });
    expect(paystackService.fetchTransactionStatus.mock.calls[0][0]).toBe(candidates[0]);
  });
});
