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
  let notificationService;
  let emailService;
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
  const alertsFor = (orderId) => emailService.sendPaymentAlertEmail.mock.calls.filter((c) => c[0] && c[0].orderId === orderId);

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
    notificationService = require('../../src/services/notificationService');
    emailService = require('../../src/services/emailService');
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
});
