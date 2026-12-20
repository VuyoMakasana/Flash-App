'use strict';
/**
 * tests/integration/cardDeliveryCode.test.js (FI-291 follow-up)
 *
 * The card-order completion path, end to end, against a REAL local Postgres
 * and the real Express app over HTTP (supertest + real signed JWTs). Before
 * 20 Dec 2026 no card order had ever reached 'completed' in production, so
 * this path had no end-to-end test.
 *
 * The order is shaped like FLASH-MXUQK7V8-7B59: card, payment_status 'paid',
 * delivery_payment_status 'held', status 'delivered', subtotal R220, delivery
 * R180, total R400, driver payout R135 pending in the wallet. The driver's
 * wallet starts at the founder's real leftovers (wallet R12.45, pending
 * R337.50, cash debt R47.50) to show the confirm moves exactly R135 and
 * touches nothing else.
 *
 *   PATH     driver POST /payments/cash/send-otp -> customer GET
 *            /payments/cash/otp/:orderId -> driver POST /payments/cash/confirm
 *            -> 'completed'; R135 pending -> available once; payment_status
 *            stays 'paid'; paystack_reference unchanged; no Paystack call; no
 *            cash records (commission debt, cash_received_at, commission
 *            response).
 *   ACCESS   only the order's customer can read the code; only the order's
 *            driver can request it; no order response carries the code.
 *   TWICE    a second confirm (after, or at the same moment) is refused and
 *            releases nothing.
 *   WRONG    a wrong code is refused and changes nothing; the right code still
 *            works.
 *   EXPIRED  an expired code is refused (driver and customer) and changes
 *            nothing; a resent code works.
 *
 * The OTP rate limiter (3 per minute per IP) is passed through: every request
 * here comes from one IP, and the limiter is not what is under test. Push and
 * email are stubs; Paystack's low-level request is a spy that must never be
 * called. Every row is tagged and deleted in afterAll. Skipped without
 * DATABASE_URL (tests/setup/testEnv.js refuses anything not local).
 */
const crypto = require('crypto');
const request = require('supertest');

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
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/emailService', () => mockStubModule());
jest.mock('../../src/services/notificationService', () => mockStubModule());
jest.mock('../../src/middleware/rateLimiter', () => ({
  ...jest.requireActual('../../src/middleware/rateLimiter'),
  otpLimiter: (_req, _res, next) => next(),
}));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('card order delivery code (real database, real HTTP)', () => {
  let pool;
  let app;
  let paystackService;
  let notificationService;

  const tag = `cdc-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let customerId;
  let otherCustomerId;
  let driverId;
  let otherDriverId;
  let customerToken;
  let otherCustomerToken;
  let driverToken;
  let otherDriverToken;
  const orderIds = [];

  const WALLET_START = { wallet: 12.45, pending: 337.5, debt: 47.5, unpaid: 2 };
  const PAYOUT = 135;

  const auth = (token) => ({ Authorization: `Bearer ${token}` });
  const sendCode = (orderId, token = driverToken) => request(app)
    .post('/api/payments/cash/send-otp').set(auth(token)).send({ orderId });
  const viewCode = (orderId, token = customerToken) => request(app)
    .get(`/api/payments/cash/otp/${orderId}`).set(auth(token));
  const confirm = (orderId, otp, token = driverToken) => request(app)
    .post('/api/payments/cash/confirm').set(auth(token)).send({ orderId, otp });

  const orderRow = async (id) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
  const wallet = async () => {
    const w = (await pool.query('SELECT * FROM driver_wallets WHERE driver_id = $1', [driverId])).rows[0];
    return {
      wallet: Number(w.wallet_balance),
      pending: Number(w.pending_balance),
      debt: Number(w.cash_commission_debt),
      unpaid: Number(w.unpaid_cash_deliveries),
    };
  };
  const ledgerFor = async (orderId) => (await pool.query(
    'SELECT amount, entry_type, note FROM driver_wallet_ledger WHERE order_id = $1 ORDER BY created_at',
    [orderId],
  )).rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  const debtsFor = async (orderId) => (await pool.query(
    'SELECT 1 FROM driver_commission_debts WHERE order_id = $1', [orderId],
  )).rows.length;

  // A paid card order at 'delivered', as production had it, with its R135
  // payout pending (the pending ledger line is what assignment writes).
  async function deliveredCardOrder(status = 'delivered') {
    const { rows } = await pool.query(
      `INSERT INTO orders (order_number, user_id, driver_id, status, subtotal, delivery_fee, total,
                           driver_payout, payment_method, payment_status, delivery_payment_status,
                           paystack_reference, driver_paid, delivered_at)
       VALUES ($1, $2, $3, $4, 220.00, 180.00, 400.00, $5, 'card', 'paid', 'held', $6, false, $7)
       RETURNING id`,
      [`${tag}-${orderIds.length}`, customerId, driverId, status, PAYOUT, `${tag}-ref-${orderIds.length}`,
        status === 'delivered' ? new Date() : null],
    );
    const id = rows[0].id;
    orderIds.push(id);
    await pool.query(
      `INSERT INTO driver_wallet_ledger (driver_id, order_id, amount, entry_type, note)
       VALUES ($1, $2, $3, 'pending_credit', 'driver_assigned_pending')`,
      [driverId, id, PAYOUT],
    );
    return id;
  }

  async function resetWallet() {
    await pool.query(
      `UPDATE driver_wallets
       SET wallet_balance = $2, pending_balance = $3, cash_commission_debt = $4, unpaid_cash_deliveries = $5
       WHERE driver_id = $1`,
      [driverId, WALLET_START.wallet, WALLET_START.pending, WALLET_START.debt, WALLET_START.unpaid],
    );
  }

  // Nothing about money or payment moved: still delivered, still paid and
  // held, payout not released, wallet exactly as it started.
  async function expectUntouched(orderId) {
    const o = await orderRow(orderId);
    expect(o.status).toBe('delivered');
    expect(o.payment_status).toBe('paid');
    expect(o.delivery_payment_status).toBe('held');
    expect(o.driver_paid).toBe(false);
    expect(await wallet()).toEqual(WALLET_START);
    expect(await ledgerFor(orderId)).toEqual([
      { amount: PAYOUT, entry_type: 'pending_credit', note: 'driver_assigned_pending' },
    ]);
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    paystackService = require('../../src/services/paystackService');
    notificationService = require('../../src/services/notificationService');
    const { generateToken } = require('../../src/utils/helpers');
    ({ app } = require('../../src/server').createApp());

    const user = async (n, pushToken = null) => (await pool.query(
      `INSERT INTO users (name, email, password_hash, push_token) VALUES ($1, $2, 'x', $3) RETURNING id`,
      [`${tag} ${n}`, `${tag}-${n}@example.test`, pushToken],
    )).rows[0].id;
    const driver = async (n) => (await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status) VALUES ($1, $2, 'x', 'approved') RETURNING id`,
      [`${tag} ${n}`, `${tag}-${n}@example.test`],
    )).rows[0].id;

    customerId = await user('customer', `ExponentPushToken[${tag}]`);
    otherCustomerId = await user('other-customer');
    driverId = await driver('driver');
    otherDriverId = await driver('other-driver');
    customerToken = generateToken(customerId, 'user');
    otherCustomerToken = generateToken(otherCustomerId, 'user');
    driverToken = generateToken(driverId, 'driver', 'approved');
    otherDriverToken = generateToken(otherDriverId, 'driver', 'approved');

    await pool.query(
      `INSERT INTO driver_wallets (driver_id, wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries)
       VALUES ($1, 0, 0, 0, 0)`,
      [driverId],
    );
  }, 120000); // loading the whole app can take over the default 30 s on a slow machine

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(paystackService, 'request').mockRejectedValue(new Error('Paystack must not be called'));
    await resetWallet();
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    const drivers = [driverId, otherDriverId].filter(Boolean);
    const users = [customerId, otherCustomerId].filter(Boolean);
    const sqls = [
      ['DELETE FROM driver_wallet_ledger WHERE driver_id = ANY($1::uuid[])', drivers],
      ['DELETE FROM driver_commission_debts WHERE driver_id = ANY($1::uuid[])', drivers],
      ['DELETE FROM driver_wallets WHERE driver_id = ANY($1::uuid[])', drivers],
      ['DELETE FROM orders WHERE id = ANY($1::uuid[])', orderIds],
      ['DELETE FROM drivers WHERE id = ANY($1::uuid[])', drivers],
      ['DELETE FROM users WHERE id = ANY($1::uuid[])', users],
    ];
    for (const [sql, ids] of sqls) {
      if (ids.length) await pool.query(sql, [ids]).catch(() => {});
    }
    await pool.end().catch(() => {});
  });

  test('PATH + ACCESS: send code, customer reads it, driver confirms; R135 released once, no Paystack, nothing cash', async () => {
    const orderId = await deliveredCardOrder();

    // Only the order's driver can ask for the code.
    expect((await sendCode(orderId, otherDriverToken)).statusCode).toBe(403);
    expect((await sendCode(orderId, customerToken)).statusCode).toBe(403);

    const sent = await sendCode(orderId);
    expect(sent.statusCode).toBe(200);
    expect(sent.body).toEqual(expect.objectContaining({ success: true, orderId }));
    // The card wording from #139, sent to the customer's phone.
    expect(notificationService.pushInBackground).toHaveBeenCalledTimes(1);
    expect(notificationService.pushInBackground.mock.calls[0][0]).toEqual(expect.objectContaining({
      title: 'Your Delivery Code',
      data: { type: 'cash_otp_requested', orderId },
    }));
    expect(JSON.stringify(notificationService.pushInBackground.mock.calls[0][0])).not.toMatch(/\d{6}/);

    // Only the order's customer can read it.
    expect((await viewCode(orderId, otherCustomerToken)).statusCode).toBe(403);
    expect((await viewCode(orderId, driverToken)).statusCode).toBe(403);
    const viewed = await viewCode(orderId);
    expect(viewed.statusCode).toBe(200);
    expect(viewed.body.otp).toMatch(/^\d{6}$/);
    // NODE_ENV=test returns devOtp; production never does. Same code.
    expect(viewed.body.otp).toBe(sent.body.devOtp);

    // No order response carries the code (P0-5 strip middleware).
    for (const token of [customerToken, driverToken]) {
      const o = await request(app).get(`/api/orders/${orderId}`).set(auth(token));
      expect(o.statusCode).toBe(200);
      expect(o.body.order).not.toHaveProperty('cash_otp_plain');
      expect(o.body.order).not.toHaveProperty('cash_otp_hash');
      expect(JSON.stringify(o.body)).not.toContain(viewed.body.otp);
    }

    const done = await confirm(orderId, viewed.body.otp);
    expect(done.statusCode).toBe(200);
    // The card response: no commission block (that is cash only).
    expect(done.body).toEqual({ success: true, payment_status: 'paid', status: 'completed' });

    const o = await orderRow(orderId);
    expect(o.status).toBe('completed');
    expect(o.payment_method).toBe('card');
    expect(o.payment_status).toBe('paid');           // refunds and reports still see a paid card order
    expect(o.paystack_reference).toBe(`${tag}-ref-0`);
    expect(o.delivery_payment_status).toBe('released');
    expect(o.driver_paid).toBe(true);
    expect(o.cash_received_at).toBeNull();          // nothing recorded as cash collected
    expect(o.is_cash_delivery).toBe(false);
    expect(o.cash_otp_plain).toBeNull();
    expect(o.cash_otp_hash).toBeNull();
    expect(o.cash_otp_verified_at).not.toBeNull();

    // Exactly R135 moves pending -> available; debt and cash count untouched.
    expect(await wallet()).toEqual({
      wallet: WALLET_START.wallet + PAYOUT,
      pending: WALLET_START.pending - PAYOUT,
      debt: WALLET_START.debt,
      unpaid: WALLET_START.unpaid,
    });
    expect(await ledgerFor(orderId)).toEqual([
      { amount: PAYOUT, entry_type: 'pending_credit', note: 'driver_assigned_pending' },
      { amount: PAYOUT, entry_type: 'available_credit', note: 'delivery_completed_release' },
    ]);
    expect(await debtsFor(orderId)).toBe(0);
    expect(paystackService.request).not.toHaveBeenCalled();

    // The code is gone once used.
    const after = await viewCode(orderId);
    expect(after.statusCode).toBe(400);
    expect(after.body.error).toBe("Your driver hasn't asked for your code yet");

    // TWICE (after): the same code again is refused and releases nothing more.
    const again = await confirm(orderId, viewed.body.otp);
    expect(again.statusCode).toBe(400);
    expect(await ledgerFor(orderId)).toHaveLength(2);
    expect((await wallet()).wallet).toBe(WALLET_START.wallet + PAYOUT);

    // And a new code can't be requested for a completed order.
    expect((await sendCode(orderId)).statusCode).toBe(409);
  });

  test('TWICE (same moment): two confirms with the right code, exactly one succeeds and R135 is released once', async () => {
    const orderId = await deliveredCardOrder();
    const sent = await sendCode(orderId);
    const otp = (await viewCode(orderId)).body.otp;
    expect(otp).toBe(sent.body.devOtp);

    const results = await Promise.all([confirm(orderId, otp), confirm(orderId, otp)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);

    expect((await orderRow(orderId)).status).toBe('completed');
    expect((await ledgerFor(orderId)).filter((l) => l.entry_type === 'available_credit')).toHaveLength(1);
    expect(await wallet()).toEqual({
      ...WALLET_START,
      wallet: WALLET_START.wallet + PAYOUT,
      pending: WALLET_START.pending - PAYOUT,
    });
    expect(paystackService.request).not.toHaveBeenCalled();
  });

  test('WRONG: a wrong code is refused and changes nothing; the right code still completes', async () => {
    const orderId = await deliveredCardOrder();
    await sendCode(orderId);
    const otp = (await viewCode(orderId)).body.otp;
    const wrong = otp === '123456' ? '654321' : '123456';

    const bad = await confirm(orderId, wrong);
    expect(bad.statusCode).toBe(400);
    expect(bad.body.error).toBe('Invalid OTP');
    await expectUntouched(orderId);
    // The customer can still read the same code.
    expect((await viewCode(orderId)).body.otp).toBe(otp);

    // Another driver with the right code can't complete it.
    const stranger = await confirm(orderId, otp, otherDriverToken);
    expect(stranger.statusCode).toBe(403);
    expect((await orderRow(orderId)).status).toBe('delivered');
    expect(await wallet()).toEqual(WALLET_START);

    expect(paystackService.request).not.toHaveBeenCalled();
  });

  test('EXPIRED: an expired code is refused for driver and customer and changes nothing; a resent code works', async () => {
    const orderId = await deliveredCardOrder();
    await sendCode(orderId);
    const oldOtp = (await viewCode(orderId)).body.otp;
    await pool.query(`UPDATE orders SET cash_otp_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [orderId]);

    const seen = await viewCode(orderId);
    expect(seen.statusCode).toBe(400);
    expect(seen.body.error).toBe('Your code has expired. Ask your driver to send a new one.');

    const late = await confirm(orderId, oldOtp);
    expect(late.statusCode).toBe(400);
    expect(late.body.error).toBe('OTP expired');
    await expectUntouched(orderId);

    // Resend (step 3 of the founder's plan): a fresh code, and it works.
    expect((await sendCode(orderId)).statusCode).toBe(200);
    const fresh = (await viewCode(orderId)).body.otp;
    expect(fresh).toMatch(/^\d{6}$/);
    const done = await confirm(orderId, fresh);
    expect(done.statusCode).toBe(200);
    expect((await orderRow(orderId)).status).toBe('completed');
    expect((await ledgerFor(orderId)).filter((l) => l.entry_type === 'available_credit')).toHaveLength(1);
    expect(paystackService.request).not.toHaveBeenCalled();
  });
});
