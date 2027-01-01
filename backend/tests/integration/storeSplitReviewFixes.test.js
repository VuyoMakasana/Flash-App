'use strict';
/**
 * tests/integration/storeSplitReviewFixes.test.js
 *
 * The four bugs the founder's review of PR 7 found (2026-12-28), each proved
 * against a REAL local Postgres -- real transactions, real savepoints, real
 * constraint failures. Mocks cannot show any of this: the whole first bug is
 * about what POSTGRES does to a transaction after a failed statement, which a
 * stubbed query layer has no opinion about.
 *
 *   1  HIGH  A failing store_refund_recoveries INSERT aborted the refund's
 *            transaction (Postgres 25P02). The `.catch` hid the JavaScript
 *            error but not the database's state, so COMMIT silently became
 *            ROLLBACK: the payment_refunds row vanished while the refund was
 *            still sent to Paystack. Money out, no record, the new refund
 *            ceiling blind to it, and a second refund possible.
 *   2  HIGH  chargeSavedCard released the client twice on a refused split, so
 *            pg threw out of `finally` and the customer got a 500 instead of
 *            the 409 and the plain-words message.
 *   3  MED   adminRefund recorded nothing owed on a partner order.
 *   4  MED   A stray charge on a partner order was still split by Paystack --
 *            the store got its share -- but the stray payment row carried no
 *            split, so refundStrayPayment recorded nothing owed.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * is not a local database).
 */
const crypto = require('crypto');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/paystackService', () => ({
  refundTransaction: jest.fn().mockResolvedValue({ status: true, data: { id: 515151 } }),
  chargeAuthorization: jest.fn(),
  request: jest.fn(),
  fetchTransactionStatus: jest.fn(),
  amountMatchesOrder: (charge, total) => Math.round(parseFloat(total) * 100) === Number(charge.amount)
    && String(charge.currency || 'ZAR').toUpperCase() === 'ZAR',
}));
jest.mock('../../src/services/emailService', () => new Proxy({}, {
  get: () => jest.fn().mockResolvedValue(null),
}));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const CODE = 'ACCT_pr7reviewfix01';

d('PR 7 review fixes, against a real Postgres', () => {
  let pool;
  let applyOrderCharge;
  let RefundService;
  let paystackService;
  let alertService;
  let PaymentController;
  let Payment;
  let raiseSpy;

  const tag = `pr7fix-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { orders: [] };
  let n = 0;
  let txn = 8800000;

  const money = (c) => (c / 100).toFixed(2);

  async function makeOrder({ storeId, itemsC = 10000, deliveryC = 9000, status = 'payment_pending' }) {
    n += 1;
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, premium_discount_applied,
                           total, store_id, status, payment_status, payment_method)
       VALUES ($1, $2, $3, $4, $5, '0.00', $6, $7, $8, 'pending', 'card')`,
      [id, ids.user, `${tag}-${n}`, money(itemsC), money(deliveryC),
        money(itemsC + deliveryC), storeId, status],
    );
    ids.orders.push(id);
    return id;
  }

  function charge(orderId, totalC, over = {}) {
    txn += 1;
    return {
      orderId,
      reference: `flash_${orderId}_${crypto.randomBytes(4).toString('hex')}`,
      transactionId: String(txn),
      amount: totalC,
      currency: 'ZAR',
      feesSplit: {
        paystack: 749, integration: 9251, subaccount: 9000,
        params: { bearer: 'account', transaction_charge: '10000', percentage_charge: '10' },
      },
      subaccountCode: CODE,
      ...over,
    };
  }

  const recoveries = async (id) => (await pool.query(
    'SELECT * FROM store_refund_recoveries WHERE order_id = $1 ORDER BY created_at', [id],
  )).rows;
  const refundRows = async (id) => (await pool.query(
    'SELECT * FROM payment_refunds WHERE order_id = $1 ORDER BY created_at', [id],
  )).rows;
  const paidPayment = async (id) => (await pool.query(
    "SELECT * FROM payments WHERE order_id = $1 AND status = 'paid' ORDER BY created_at DESC LIMIT 1", [id],
  )).rows[0];

  // Makes the NEXT INSERT into store_refund_recoveries fail the way a real
  // constraint would: a genuine Postgres error, raised by Postgres, which puts
  // the surrounding transaction into the aborted state. That state is the
  // actual bug, and nothing short of a real database reproduces it.
  async function breakRecoveryInserts() {
    await pool.query(`
      CREATE OR REPLACE FUNCTION ${tag.replace(/-/g, '_')}_boom() RETURNS trigger AS $fn$
      BEGIN RAISE EXCEPTION 'forced failure for the PR 7 review test'; END;
      $fn$ LANGUAGE plpgsql;
    `);
    await pool.query(`
      CREATE TRIGGER ${tag.replace(/-/g, '_')}_boom_trg
      BEFORE INSERT ON store_refund_recoveries
      FOR EACH ROW EXECUTE FUNCTION ${tag.replace(/-/g, '_')}_boom();
    `);
  }
  async function unbreakRecoveryInserts() {
    await pool.query(`DROP TRIGGER IF EXISTS ${tag.replace(/-/g, '_')}_boom_trg ON store_refund_recoveries`);
    await pool.query(`DROP FUNCTION IF EXISTS ${tag.replace(/-/g, '_')}_boom()`);
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ applyOrderCharge } = require('../../src/services/orderChargeService'));
    RefundService = require('../../src/services/refundService');
    paystackService = require('../../src/services/paystackService');
    alertService = require('../../src/services/alertService');
    PaymentController = require('../../src/controllers/paymentController');
    Payment = require('../../src/models/Payment');

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    ids.user = u.rows[0].id;

    const partner = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, 'approved', true, false, -33.9608, 25.6022) RETURNING id`,
      [`${tag} partner`],
    );
    ids.partner = partner.rows[0].id;

    // A second partner store with NO subaccount at all: the refusal case.
    const bare = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, 'approved', true, false, -33.9608, 25.6022) RETURNING id`,
      [`${tag} no subaccount`],
    );
    ids.bare = bare.rows[0].id;

    await pool.query(
      `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, account_last4, account_name, is_active)
       VALUES ($1, $2, '632005', '7890', 'Partner Store CC', true)`,
      [ids.partner, CODE],
    );
  }, 120000);

  beforeEach(() => {
    raiseSpy = jest.spyOn(alertService, 'raise').mockResolvedValue({ delivered: 1 });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    paystackService.refundTransaction.mockClear();
    paystackService.chargeAuthorization.mockClear();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await unbreakRecoveryInserts().catch(() => {});
  });

  afterAll(async () => {
    if (!pool) return;
    const o = ids.orders;
    await unbreakRecoveryInserts().catch(() => {});
    await pool.query('DELETE FROM store_refund_recoveries WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM store_subaccounts WHERE store_id = $1', [ids.partner]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [[ids.partner, ids.bare]]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [ids.user]).catch(() => {});
    await pool.end();
  });

  // ── 1. HIGH: bookkeeping must never be able to undo a refund ────────────
  describe('a failing recovery INSERT cannot undo the refund (finding 1)', () => {
    test('the refund row is COMMITTED, Paystack is called once, and the founder is alerted', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      const paid = await applyOrderCharge(charge(orderId, 19000));
      expect(paid.outcome).toBe('paid');
      // The split really is on the payment, so recordOwed has work to do and
      // the INSERT below is genuinely reached.
      const payment = await paidPayment(orderId);
      expect(payment.metadata.split.store_share_c).toBe(9000);

      await breakRecoveryInserts();
      const attempt = await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');

      // THE BUG: before the savepoint this row was silently rolled back by the
      // COMMIT, while the refund below still went out.
      const rows = await refundRows(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('processing');
      expect(attempt.id).toBe(rows[0].id);

      // The money went out exactly once, and the row that proves it exists.
      expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);

      // Nothing recorded as owed -- the trigger saw to that -- but somebody is
      // told, because nothing else would ever notice.
      expect(await recoveries(orderId)).toHaveLength(0);
      const events = raiseSpy.mock.calls.map(([a]) => a.event);
      expect(events).toContain('recovery_record_failed');
      const alert = raiseSpy.mock.calls.find(([a]) => a.event === 'recovery_record_failed')[0];
      expect(alert.lines.join(' ')).toContain(orderId);
      // No personal data: no email, no name, no bank details.
      expect(JSON.stringify(alert)).not.toMatch(/@example\.test|account_number|7890/);
    });

    test('the money arithmetic can still SEE that refund, so the R190 cannot go out twice', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(charge(orderId, 19000));

      await breakRecoveryInserts();
      await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');
      await unbreakRecoveryInserts();
      expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);

      // Everything downstream depends on that row existing. Before the fix it
      // was silently rolled back, so the whole R190 could go out a second time
      // on a R190 charge. Two independent readers are checked here.

      // (a) refundOrderPayment's own 'processing'/'completed' short-circuit
      //     hands back the SAME attempt and sends nothing further.
      const again = await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');
      const rows = await refundRows(orderId);
      expect(rows).toHaveLength(1);
      expect(again.id).toBe(rows[0].id);
      expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);

      // (b) the admin path's own arithmetic, which reads completed refunds to
      //     work out what is left, finds nothing left to refund.
      await pool.query("UPDATE payment_refunds SET status = 'completed' WHERE order_id = $1", [orderId]);
      await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [orderId]);
      await expect(
        RefundService.adminRefund(orderId, { reason: 'second go', adminId: 'admin-1' }),
      ).rejects.toThrow(/already been refunded in full/i);
      expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    });

    test('the savepoint is released cleanly: the very next refund records normally', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(charge(orderId, 19000));

      // No trigger this time. Same code path, nothing left broken by the
      // rollback-to-savepoint in the tests above.
      await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');

      const rec = await recoveries(orderId);
      expect(rec).toHaveLength(1);
      expect(parseFloat(rec[0].amount)).toBe(90);
      expect(rec[0].status).toBe('owed');
      expect(raiseSpy.mock.calls.map(([a]) => a.event)).not.toContain('recovery_record_failed');
    });
  });

  // ── 2. HIGH: the refused saved-card split must answer 409, not 500 ───────
  describe('a refused saved-card split (finding 2)', () => {
    test('answers 409 PAYMENT_UNAVAILABLE, charges nothing, and leaks no client', async () => {
      // A partner store with no subaccount: splitForOrder refuses, which is
      // the branch that used to release the client twice.
      const orderId = await makeOrder({ storeId: ids.bare });
      jest.spyOn(Payment, 'getSavedCardById').mockResolvedValue({
        id: crypto.randomUUID(), authorization_code: 'AUTH_test123',
      });

      const before = { total: pool.totalCount, idle: pool.idleCount };

      const res = {
        statusCode: null, body: null,
        status(c) { this.statusCode = c; return this; },
        json(b) { this.body = b; return this; },
      };
      await PaymentController.chargeSavedCard(
        { body: { orderId, cardId: 'card-1' }, userId: ids.user },
        res,
      );

      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('PAYMENT_UNAVAILABLE');
      expect(res.body.error).toMatch(/Nothing has been charged/i);
      // Not a 500, and not a second answer after the first.
      expect(res.body.error).not.toMatch(/Failed to charge/i);

      // Nothing was sent to Paystack, and no reference was left behind.
      expect(paystackService.chargeAuthorization).not.toHaveBeenCalled();
      const o = (await pool.query(
        'SELECT paystack_reference, payment_status FROM orders WHERE id = $1', [orderId],
      )).rows[0];
      expect(o.paystack_reference).toBeNull();
      expect(o.payment_status).toBe('pending');

      // The client went back to the pool exactly once: a double release used
      // to throw here, and a missing one would leave the pool a client short.
      await new Promise((r) => setImmediate(r));
      expect(pool.idleCount).toBe(before.idle);
      expect(pool.totalCount).toBe(before.total);

      // The founder is told the payment was refused.
      expect(raiseSpy.mock.calls.map(([a]) => a.event)).toContain('split_refused');
    });
  });

  // ── 3. MEDIUM: an admin refund records what the store owes ───────────────
  describe('an admin refund on a partner order (finding 3)', () => {
    test('records the store share as owed, like every other refund', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(charge(orderId, 19000));
      await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [orderId]);

      await RefundService.adminRefund(orderId, { reason: 'Customer complained', adminId: 'admin-1' });

      const rec = await recoveries(orderId);
      expect(rec).toHaveLength(1);
      expect(parseFloat(rec[0].amount)).toBe(90);
      expect(rec[0].status).toBe('owed');
      // A FULL admin refund is a plain refund, not a partial one -- and the
      // admin's typed reason must not be read as a cause.
      expect(rec[0].cause).toBe('refund');
    });

    test('a PARTIAL admin refund records only its own part, and is caused as partial', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(charge(orderId, 19000));
      await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [orderId]);

      await RefundService.adminRefund(orderId, { parts: { goods: '50.00', delivery: '0', goodwill: '0' }, reason: 'One item', adminId: 'admin-1' });

      const rec = await recoveries(orderId);
      expect(rec).toHaveLength(1);
      expect(parseFloat(rec[0].amount)).toBe(45);   // FI-412: R50 of goods less 10%
      expect(rec[0].cause).toBe('partial_refund');
    });

    test('an admin refund on a FLASH-OWNED order records nothing', async () => {
      const flash = await pool.query(
        `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
         VALUES ($1, 'approved', true, true, -33.88, 25.58) RETURNING id`,
        [`${tag} closet`],
      );
      const orderId = await makeOrder({ storeId: flash.rows[0].id });
      await applyOrderCharge(charge(orderId, 19000, { feesSplit: null, subaccountCode: null }));
      await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [orderId]);

      await RefundService.adminRefund(orderId, { reason: 'Flash Closet return', adminId: 'admin-1' });

      expect(await recoveries(orderId)).toHaveLength(0);
      await pool.query('DELETE FROM stores WHERE id = $1', [flash.rows[0].id]).catch(() => {});
    });
  });

  // ── 4. MEDIUM: stray charges ─────────────────────────────────────────────
  describe('a stray charge on a partner order (finding 4)', () => {
    test('the stray payment row records the split, keeping its own stray fields', async () => {
      const orderId = await makeOrder({ storeId: ids.partner, status: 'cancelled' });
      const result = await applyOrderCharge(charge(orderId, 19000));
      expect(result.outcome).toBe('stray');

      const row = (await pool.query(
        "SELECT * FROM payments WHERE order_id = $1 AND status = 'stray'", [orderId],
      )).rows[0];
      // The split Paystack applied -- the whole point of the fix.
      expect(row.metadata.split.store_share_c).toBe(9000);
      expect(row.metadata.split.subaccount_code).toBe(CODE);
      // And nothing the stray record already carried was lost.
      expect(row.metadata.strayReason).toBe('late_charge_cancelled_order');
      expect(row.metadata.orderStatus).toBe('cancelled');
    });

    test('refunding it records the store share as owed', async () => {
      const orderId = await makeOrder({ storeId: ids.partner, status: 'cancelled' });
      const result = await applyOrderCharge(charge(orderId, 19000));

      await RefundService.refundStrayPayment(result.paymentId, { manual: true });

      const rec = await recoveries(orderId);
      expect(rec).toHaveLength(1);
      expect(parseFloat(rec[0].amount)).toBe(90);
      expect(rec[0].status).toBe('owed');
      expect(rec[0].cause).toBe('refund');
    });

    test('a stray that Paystack did NOT split records nothing owed', async () => {
      // fees_split null: nothing settled to the store, so the store owes
      // nothing however much the order says it should have received.
      const orderId = await makeOrder({ storeId: ids.partner, status: 'cancelled' });
      const result = await applyOrderCharge(
        charge(orderId, 19000, { feesSplit: null, subaccountCode: null }),
      );

      await RefundService.refundStrayPayment(result.paymentId, { manual: true });

      expect(await recoveries(orderId)).toHaveLength(0);
    });
  });
});
