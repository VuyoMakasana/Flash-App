'use strict';
/**
 * tests/integration/storeSplitDbFailure.test.js
 *
 * FI-389, from the founder's third review of PR 7 (2026-12-28): a DATABASE
 * failure inside the split recompute must never cost Flash the payment.
 *
 * `describeSplit` calls `splitForOrder(client, order)`, and that runs real
 * queries on the CHARGE TRANSACTION's own client -- `storeOwnership` and
 * `resolveCommissionRate` both use the runner they are given. Catching the
 * JavaScript error does nothing about what Postgres has already done to the
 * transaction, so the recompute now runs inside a SAVEPOINT.
 *
 * The failure here is a REAL one: `resolveCommissionRate` is replaced with a
 * version that runs `SELECT 1/0` on the transaction's client, which Postgres
 * answers with error 22012 and by aborting the transaction -- exactly what a
 * statement timeout or a connection blip would do, and the thing no mocked
 * query layer can reproduce.
 *
 * WHAT WAS ACTUALLY WRONG, measured rather than assumed (see the worklog): with
 * the transaction aborted, the paid UPDATE that follows throws 25P02, so the
 * payment was NOT silently committed as 'paid' -- applyOrderCharge threw and
 * the caller rolled back. The money was taken and the charge was left to a
 * webhook retry or the reconciliation job. The savepoint makes the payment
 * commit on the first attempt instead, with the split flagged and alerted.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * is not a local database).
 */
const crypto = require('crypto');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/paystackService', () => ({
  refundTransaction: jest.fn().mockResolvedValue({ status: true, data: { id: 626262 } }),
  request: jest.fn(),
  fetchTransactionStatus: jest.fn(),
  amountMatchesOrder: (charge, total) => Math.round(parseFloat(total) * 100) === Number(charge.amount)
    && String(charge.currency || 'ZAR').toUpperCase() === 'ZAR',
}));
jest.mock('../../src/services/emailService', () => new Proxy({}, {
  get: () => jest.fn().mockResolvedValue(null),
}));

// The whole point of the file. `storeSplitService` destructures this at load,
// so it has to be a module mock -- a spy would never be seen.
let mockFailTheRateQuery = false;
jest.mock('../../src/services/commissionService', () => {
  const real = jest.requireActual('../../src/services/commissionService');
  return {
    ...real,
    resolveCommissionRate: async (runner, storeId) => {
      if (mockFailTheRateQuery) {
        // A genuine Postgres error, on the transaction's own client. This is
        // what aborts the transaction; nothing in JavaScript can undo that.
        await runner.query('SELECT 1/0');
      }
      return real.resolveCommissionRate(runner, storeId);
    },
  };
});

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const CODE = 'ACCT_pr7dbfailure01';

d('a database failure inside the split recompute (FI-389)', () => {
  let pool;
  let applyOrderCharge;
  let alertService;
  let raiseSpy;

  const tag = `pr7db-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { orders: [] };
  let n = 0;
  let txn = 9900000;

  const money = (c) => (c / 100).toFixed(2);

  async function makeOrder({ storeId, status = 'payment_pending' }) {
    n += 1;
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, premium_discount_applied,
                           total, store_id, status, payment_status, payment_method)
       VALUES ($1, $2, $3, '100.00', '90.00', '0.00', '190.00', $4, $5, 'pending', 'card')`,
      [id, ids.user, `${tag}-${n}`, storeId, status],
    );
    ids.orders.push(id);
    return id;
  }

  function charge(orderId) {
    txn += 1;
    return {
      orderId,
      reference: `flash_${orderId}_${crypto.randomBytes(4).toString('hex')}`,
      transactionId: String(txn),
      amount: 19000,
      currency: 'ZAR',
      feesSplit: {
        paystack: 749, integration: 9251, subaccount: 9000,
        params: { bearer: 'account', transaction_charge: '10000', percentage_charge: '10' },
      },
      subaccountCode: CODE,
    };
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ applyOrderCharge } = require('../../src/services/orderChargeService'));
    alertService = require('../../src/services/alertService');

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

    await pool.query(
      `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, account_last4, account_name, is_active)
       VALUES ($1, $2, '632005', '7890', 'Partner Store CC', true)`,
      [ids.partner, CODE],
    );
  }, 120000);

  beforeEach(() => {
    mockFailTheRateQuery = false;
    raiseSpy = jest.spyOn(alertService, 'raise').mockResolvedValue({ delivered: 1 });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    mockFailTheRateQuery = false;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (!pool) return;
    const o = ids.orders;
    await pool.query('DELETE FROM store_refund_recoveries WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM store_subaccounts WHERE store_id = $1', [ids.partner]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = $1', [ids.partner]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [ids.user]).catch(() => {});
    await pool.end();
  });

  test('the sanity check: with no failure forced, the same order splits normally', async () => {
    const orderId = await makeOrder({ storeId: ids.partner });
    const result = await applyOrderCharge(charge(orderId));
    expect(result.outcome).toBe('paid');
    const p = (await pool.query(
      "SELECT metadata FROM payments WHERE order_id = $1 AND status = 'paid'", [orderId],
    )).rows[0];
    expect(p.metadata.split.store_share_c).toBe(9000);
    expect(p.metadata.split_mismatch).toBe(false);
  });

  test('the ORDER IS PAID, the payments row exists, and the founder is alerted', async () => {
    const orderId = await makeOrder({ storeId: ids.partner });
    mockFailTheRateQuery = true;

    const result = await applyOrderCharge(charge(orderId));

    // 1. The charge is recorded on the first attempt -- it used to throw here,
    //    leaving the money taken and the order unpaid until a retry.
    expect(result.outcome).toBe('paid');

    // 2. The order really is paid, on disk.
    const o = (await pool.query(
      'SELECT payment_status, store_commission FROM orders WHERE id = $1', [orderId],
    )).rows[0];
    expect(o.payment_status).toBe('paid');
    // No commission is stamped from a split that could not be derived.
    expect(o.store_commission).toBeNull();

    // 3. The payments row exists, and says plainly why the split is unknown.
    const p = (await pool.query(
      "SELECT * FROM payments WHERE order_id = $1 AND status = 'paid'", [orderId],
    )).rows[0];
    expect(p).toBeDefined();
    expect(p.metadata.split_mismatch).toBe(true);
    expect(p.metadata.mismatch_reasons).toEqual(['cannot_recompute:db_error']);
    // A database failure says nothing about the split, so it must NOT be
    // recorded as though the subaccount or the rate had been withdrawn.
    expect(p.metadata.mismatch_reasons[0]).not.toMatch(/subaccount|rate/);

    // 4. Somebody is told.
    expect(raiseSpy.mock.calls.map(([a]) => a.event)).toContain('split_mismatch');
  });

  test('the transaction is still healthy afterwards: the very next charge commits normally', async () => {
    const first = await makeOrder({ storeId: ids.partner });
    mockFailTheRateQuery = true;
    await applyOrderCharge(charge(first));

    mockFailTheRateQuery = false;
    const second = await makeOrder({ storeId: ids.partner });
    const result = await applyOrderCharge(charge(second));

    expect(result.outcome).toBe('paid');
    const p = (await pool.query(
      "SELECT metadata FROM payments WHERE order_id = $1 AND status = 'paid'", [second],
    )).rows[0];
    expect(p.metadata.split.store_share_c).toBe(9000);
    expect(p.metadata.split_mismatch).toBe(false);
  });

  test('a STRAY charge survives the same failure, and still records the stray fields', async () => {
    const orderId = await makeOrder({ storeId: ids.partner, status: 'cancelled' });
    mockFailTheRateQuery = true;

    const result = await applyOrderCharge(charge(orderId));

    expect(result.outcome).toBe('stray');
    const row = (await pool.query(
      "SELECT * FROM payments WHERE order_id = $1 AND status = 'stray'", [orderId],
    )).rows[0];
    expect(row).toBeDefined();
    expect(row.metadata.strayReason).toBe('late_charge_cancelled_order');
    expect(row.metadata.mismatch_reasons).toEqual(['cannot_recompute:db_error']);
  });
});
