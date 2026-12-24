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
 *   TWICE    a second confirm (after, or at the same moment) releases
 *            nothing; since FI-292 the order's own driver gets a calm
 *            "already completed" success instead of an error.
 *   WRONG    a wrong code is refused and counted; the right code still works.
 *   EXPIRED  an expired code is refused (driver and customer) and changes
 *            nothing; a resent code works.
 *
 * FI-292 / FI-294 (founder-approved fix, 2026-12-20), card AND cash:
 *   FIVE     wrong codes are counted in the database (they used to roll back,
 *            so the count was always 0); the 5th cancels the code and emails
 *            the admins; a new code gets 5 fresh tries.
 *   STRANGER another driver can neither use up nor lock the order's code.
 *   EARLY    confirming before 'delivered' doesn't use up the code (FI-294).
 *   ROLLBACK if the completion step fails, NOTHING is committed (code, cash
 *            paid, commission, payout release); the same code then completes
 *            the order with exactly one R135 release (card) / one R20
 *            commission (cash).
 *   LOST     a repeat confirm by the same driver after success answers
 *            "already completed" and moves nothing.
 *
 * The delivery-code rate limiters are passed through (they have their own
 * unit test): every request here comes from one test driver, and the limiters
 * are not what is under test. Push and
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
  deliveryCodeSendLimiter: (_req, _res, next) => next(),
  deliveryCodeConfirmLimiter: (_req, _res, next) => next(),
  cashFailLimiter: (_req, _res, next) => next(),
}));
// ROLLBACK tests: updateOrderStatus is the real one, except that while
// mockFailures.completion > 0 the next completion does ALL of its real work
// inside the confirm's transaction (payout release, store commission, status)
// and THEN throws: the worst moment to fail.
const mockFailures = { completion: 0 };
jest.mock('../../src/services/orderStateMachineService', () => {
  const actual = jest.requireActual('../../src/services/orderStateMachineService');
  return {
    ...actual,
    updateOrderStatus: async (...args) => {
      const updated = await actual.updateOrderStatus(...args);
      if (args[1] === 'completed' && mockFailures.completion > 0) {
        mockFailures.completion -= 1;
        throw new Error('injected failure after the completion step');
      }
      return updated;
    },
  };
});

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
  // FI-344: ordered by the entry's place in the payout lifecycle, not by
  // created_at. created_at cannot give a stable order here: it defaults to
  // NOW(), which is the TRANSACTION timestamp, so rows written in one
  // transaction tie, and under heavy load a tie or a clock adjustment can hand
  // the rows back either way round. A full integration run on 2026-12-23
  // returned this order's two rows reversed (release first, pending second,
  // same amounts) and reddened CI; the same file passed 12/12 on a re-run.
  // A ', id' tiebreaker would not have helped - id is a random UUID. Ranking
  // the entry types makes the order deterministic and still asserts what the
  // tests mean: a payout is staged pending, then released.
  const ledgerFor = async (orderId) => (await pool.query(
    `SELECT amount, entry_type, note FROM driver_wallet_ledger WHERE order_id = $1
     ORDER BY CASE entry_type
                WHEN 'pending_credit'    THEN 0
                WHEN 'available_credit'  THEN 1
                ELSE 2
              END, created_at, note, amount`,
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
    // The push never carries the code. (It used to check "no 6 digits in a
    // row", which failed whenever the random order UUID in the push happened
    // to contain 6 digits in a row, e.g. fe903678-...: CI on #142.)
    expect(sent.body.devOtp).toMatch(/^\d{6}$/);
    expect(JSON.stringify(notificationService.pushInBackground.mock.calls[0][0])).not.toContain(sent.body.devOtp);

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

    // TWICE (after): the same driver again (e.g. the first answer was lost)
    // gets a calm "already completed" and nothing more is released (FI-292).
    const again = await confirm(orderId, viewed.body.otp);
    expect(again.statusCode).toBe(200);
    expect(again.body).toEqual({ success: true, payment_status: 'paid', status: 'completed', already_completed: true });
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
    // Both are the order's driver: one completes it, the other (serialised on
    // the row lock) finds it completed and answers "already completed".
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(results.filter((r) => r.body.already_completed === true)).toHaveLength(1);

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
    expect(bad.body).toEqual({ error: 'That code is wrong. 4 tries left.', code: 'DELIVERY_CODE_WRONG', triesLeft: 4 });
    await expectUntouched(orderId);
    // FI-292: the wrong try is now really counted.
    expect((await orderRow(orderId)).cash_otp_attempts).toBe(1);
    // The customer can still read the same code.
    expect((await viewCode(orderId)).body.otp).toBe(otp);

    // Another driver with the right code can't complete it, and (FI-292) it
    // no longer uses the code up: the real driver's code still works.
    const stranger = await confirm(orderId, otp, otherDriverToken);
    expect(stranger.statusCode).toBe(403);
    expect((await orderRow(orderId)).status).toBe('delivered');
    expect(await wallet()).toEqual(WALLET_START);
    expect((await viewCode(orderId)).body.otp).toBe(otp);

    const done = await confirm(orderId, otp);
    expect(done.statusCode).toBe(200);
    expect((await ledgerFor(orderId)).filter((l) => l.entry_type === 'available_credit')).toHaveLength(1);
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
    expect(late.body).toEqual({ error: 'This code has expired. Send the customer a new code.', code: 'DELIVERY_CODE_EXPIRED' });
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

  // ── FI-292 / FI-294 ──────────────────────────────────────────────────────
  const wrongFor = (otp) => (otp === '123456' ? '654321' : '123456');
  const attempts = async (orderId) => (await orderRow(orderId)).cash_otp_attempts;
  const releases = async (orderId) => (await ledgerFor(orderId)).filter((l) => l.entry_type === 'available_credit');
  const codeFor = async (orderId) => {
    expect((await sendCode(orderId)).statusCode).toBe(200);
    const seen = await viewCode(orderId);
    expect(seen.statusCode).toBe(200);
    return seen.body.otp;
  };

  test('FIVE: wrong codes are counted; the 5th cancels the code and emails the admins; a new code has 5 fresh tries', async () => {
    const emailService = require('../../src/services/emailService');
    const orderId = await deliveredCardOrder();
    const otp = await codeFor(orderId);
    const wrong = wrongFor(otp);

    for (const left of [4, 3, 2]) {
      const r = await confirm(orderId, wrong);
      expect(r.statusCode).toBe(400);
      expect(r.body).toEqual({ error: `That code is wrong. ${left} tries left.`, code: 'DELIVERY_CODE_WRONG', triesLeft: left });
    }
    const one = await confirm(orderId, wrong);
    expect(one.body.error).toBe('That code is wrong. 1 try left.');
    expect(await attempts(orderId)).toBe(4);
    expect((await viewCode(orderId)).body.otp).toBe(otp); // still live after 4
    expect(emailService.sendAdminAlertEmail).not.toHaveBeenCalled();

    const fifth = await confirm(orderId, wrong);
    expect(fifth.statusCode).toBe(400);
    expect(fifth.body).toEqual({ error: 'Too many wrong codes. Send the customer a new code.', code: 'DELIVERY_CODE_CANCELLED' });
    const o = await orderRow(orderId);
    expect(o.cash_otp_attempts).toBe(5);
    expect(o.cash_otp_hash).toBeNull();
    expect(o.cash_otp_plain).toBeNull();
    await expectUntouched(orderId);

    // Decision C: both admin addresses (sendAdminAlertEmail adds the #132
    // extras itself), once, with no code and nothing about the customer.
    expect(emailService.sendAdminAlertEmail).toHaveBeenCalledTimes(1);
    const mail = emailService.sendAdminAlertEmail.mock.calls[0][0];
    expect(mail.subject).toBe('a delivery code was cancelled after 5 wrong tries');
    expect(mail.lines).toEqual(expect.arrayContaining([`Order ID: ${orderId}`, `Driver ID: ${driverId}`, 'Payment: card']));
    expect(JSON.stringify(mail)).not.toContain(otp);
    expect(JSON.stringify(mail)).not.toContain(wrong);
    expect(JSON.stringify(mail)).not.toContain(`${tag}-customer`);

    // The cancelled code is dead, even when it is the right one.
    const dead = await confirm(orderId, otp);
    expect(dead.statusCode).toBe(400);
    expect(dead.body.code).toBe('DELIVERY_CODE_MISSING');
    await expectUntouched(orderId);

    // A new code: 5 fresh tries, and it completes with one R135 release.
    const fresh = await codeFor(orderId);
    expect(await attempts(orderId)).toBe(0);
    const miss = await confirm(orderId, wrongFor(fresh));
    expect(miss.body.triesLeft).toBe(4);
    const done = await confirm(orderId, fresh);
    expect(done.statusCode).toBe(200);
    expect(await releases(orderId)).toEqual([{ amount: PAYOUT, entry_type: 'available_credit', note: 'delivery_completed_release' }]);
    expect(paystackService.request).not.toHaveBeenCalled();
  });

  test('FIVE (same moment): two wrong codes at once are both counted', async () => {
    const orderId = await deliveredCardOrder();
    const otp = await codeFor(orderId);
    const rs = await Promise.all([confirm(orderId, wrongFor(otp)), confirm(orderId, wrongFor(otp))]);
    expect(rs.map((r) => r.statusCode)).toEqual([400, 400]);
    expect(rs.map((r) => r.body.triesLeft).sort()).toEqual([3, 4]);
    expect(await attempts(orderId)).toBe(2);
  });

  test('STRANGER: another driver can neither use up nor lock the code', async () => {
    const emailService = require('../../src/services/emailService');
    const orderId = await deliveredCardOrder();
    const otp = await codeFor(orderId);

    for (let i = 0; i < 6; i += 1) {
      expect((await confirm(orderId, wrongFor(otp), otherDriverToken)).statusCode).toBe(403);
    }
    expect((await confirm(orderId, otp, otherDriverToken)).statusCode).toBe(403);
    expect(await attempts(orderId)).toBe(0);
    expect((await viewCode(orderId)).body.otp).toBe(otp);
    expect(emailService.sendAdminAlertEmail).not.toHaveBeenCalled();
    await expectUntouched(orderId);

    expect((await confirm(orderId, otp)).statusCode).toBe(200);
    expect(await releases(orderId)).toHaveLength(1);
  });

  test('EARLY (FI-294): confirming before the order is delivered does not use up or count against the code', async () => {
    const orderId = await deliveredCardOrder('in_transit');
    const otp = await codeFor(orderId); // a code can be sent while in transit

    const early = await confirm(orderId, otp);
    expect(early.statusCode).toBe(409);
    expect((await confirm(orderId, wrongFor(otp))).statusCode).toBe(409);
    expect(await attempts(orderId)).toBe(0);
    expect((await viewCode(orderId)).body.otp).toBe(otp);

    await pool.query(`UPDATE orders SET status = 'delivered', delivered_at = NOW() WHERE id = $1`, [orderId]);
    expect((await confirm(orderId, otp)).statusCode).toBe(200);
    expect((await orderRow(orderId)).status).toBe('completed');
    expect(await releases(orderId)).toHaveLength(1);
  });

  test('FORMAT: a code that is not 6 digits is refused without using a try', async () => {
    const orderId = await deliveredCardOrder();
    const otp = await codeFor(orderId);
    for (const bad of ['12345', '1234567', 'abcdef', '12 456']) {
      const r = await confirm(orderId, bad);
      expect(r.statusCode).toBe(400);
      expect(r.body.code).toBe('DELIVERY_CODE_FORMAT');
    }
    const empty = await confirm(orderId, '');
    expect(empty.statusCode).toBe(400);
    expect(await attempts(orderId)).toBe(0);
    expect((await confirm(orderId, ` ${otp} `)).statusCode).toBe(200); // spaces around are trimmed
  });

  test('ROLLBACK (card): the completion fails -> nothing committed; the same code then completes with exactly one R135 release', async () => {
    const orderId = await deliveredCardOrder();
    const otp = await codeFor(orderId);

    mockFailures.completion = 1;
    const failed = await confirm(orderId, otp);
    expect(failed.statusCode).toBe(500);
    expect(failed.body).toEqual({ error: "Couldn't confirm the delivery. Please try again. Nothing was charged or paid out." });
    expect(mockFailures.completion).toBe(0); // the injected failure really ran
    await expectUntouched(orderId);           // delivered, held, not paid out, wallet and ledger as before
    const o = await orderRow(orderId);
    expect(o.store_commission).toBeNull();
    expect(o.cash_otp_attempts).toBe(0);
    expect(o.cash_otp_verified_at).toBeNull();
    expect((await viewCode(orderId)).body.otp).toBe(otp); // the code was not used up

    const retry = await confirm(orderId, otp);
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toEqual({ success: true, payment_status: 'paid', status: 'completed' });
    expect((await orderRow(orderId)).status).toBe('completed');
    expect(await releases(orderId)).toEqual([{ amount: PAYOUT, entry_type: 'available_credit', note: 'delivery_completed_release' }]);
    expect(await wallet()).toEqual({
      ...WALLET_START,
      wallet: WALLET_START.wallet + PAYOUT,
      pending: WALLET_START.pending - PAYOUT,
    });
    expect(paystackService.request).not.toHaveBeenCalled();
  });

  // A cash order at 'delivered', awaiting the cash: delivery fee R80, so the
  // commission is R20 (max(10, 25% of the delivery fee)).
  async function deliveredCashOrder() {
    const { rows } = await pool.query(
      `INSERT INTO orders (order_number, user_id, driver_id, status, subtotal, delivery_fee, total,
                           driver_payout, payment_method, payment_status, is_cash_delivery, delivered_at)
       VALUES ($1, $2, $3, 'delivered', 220.00, 80.00, 300.00, 60.00, 'cash', 'pending_cash', true, NOW())
       RETURNING id`,
      [`${tag}-${orderIds.length}`, customerId, driverId],
    );
    orderIds.push(rows[0].id);
    return rows[0].id;
  }
  const debtRows = async (orderId) => (await pool.query(
    'SELECT commission_amount FROM driver_commission_debts WHERE order_id = $1', [orderId],
  )).rows.map((r) => Number(r.commission_amount));

  test('ROLLBACK (cash): the completion fails -> not marked paid, no commission; the same code then completes with exactly one R20 commission', async () => {
    const orderId = await deliveredCashOrder();
    const otp = await codeFor(orderId);

    mockFailures.completion = 1;
    const failed = await confirm(orderId, otp);
    expect(failed.statusCode).toBe(500);
    expect(mockFailures.completion).toBe(0);
    let o = await orderRow(orderId);
    expect(o.status).toBe('delivered');
    expect(o.payment_status).toBe('pending_cash');   // the "cash paid" step rolled back too
    expect(o.cash_received_at).toBeNull();
    expect(o.cash_otp_attempts).toBe(0);
    expect(await debtRows(orderId)).toEqual([]);
    expect(await wallet()).toEqual(WALLET_START);
    expect((await viewCode(orderId)).body.otp).toBe(otp);

    const retry = await confirm(orderId, otp);
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toEqual(expect.objectContaining({
      success: true, payment_status: 'paid', status: 'completed',
      commission: expect.objectContaining({ recorded: true, amount: 20 }),
    }));
    o = await orderRow(orderId);
    expect(o.status).toBe('completed');
    expect(o.payment_status).toBe('paid');
    expect(o.cash_received_at).not.toBeNull();
    expect(await debtRows(orderId)).toEqual([20]);
    expect(await wallet()).toEqual({
      ...WALLET_START,
      debt: WALLET_START.debt + 20,
      unpaid: WALLET_START.unpaid + 1,
    });

    // LOST (cash): the same driver again: "already completed", no second commission.
    const again = await confirm(orderId, otp);
    expect(again.statusCode).toBe(200);
    expect(again.body).toEqual({ success: true, payment_status: 'paid', status: 'completed', already_completed: true });
    expect(await debtRows(orderId)).toEqual([20]);
    expect((await wallet()).debt).toBe(WALLET_START.debt + 20);
    // Another driver still gets 403 on a completed order.
    expect((await confirm(orderId, otp, otherDriverToken)).statusCode).toBe(403);
    expect(paystackService.request).not.toHaveBeenCalled();
  });

  test('FIVE (cash): the 5th wrong code cancels it; nothing is marked paid and no commission is recorded', async () => {
    const orderId = await deliveredCashOrder();
    const otp = await codeFor(orderId);
    for (let i = 0; i < 5; i += 1) await confirm(orderId, wrongFor(otp));
    const o = await orderRow(orderId);
    expect(o.cash_otp_attempts).toBe(5);
    expect(o.cash_otp_hash).toBeNull();
    expect(o.payment_status).toBe('pending_cash');
    expect(o.status).toBe('delivered');
    expect(await debtRows(orderId)).toEqual([]);
    expect((await confirm(orderId, otp)).body.code).toBe('DELIVERY_CODE_MISSING');
  });
});
