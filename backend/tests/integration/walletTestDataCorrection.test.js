'use strict';
/**
 * tests/integration/walletTestDataCorrection.test.js
 *
 * v52 (the July 2026 test-cash-order wallet correction) against a REAL local
 * Postgres. v52 is a one-off, data-only migration keyed to one production
 * driver and six named orders, so on any other database it must do nothing:
 *   - on this database (which has no such driver) it writes nothing but its
 *     ledger row, and that row carries its SHA256SUMS hash;
 *   - applyMigrationFile skips it once the ledger records it, and refuses a
 *     different sha256;
 *   - its rollback removes only the ledger row here, and a second rollback is
 *     refused.
 * Then the correction itself, on real rows: the measured state of 2026-12-24
 * is built inside ONE transaction, the file is run against it, the end state
 * is asserted, and the transaction is rolled back, so the shared test
 * database is left exactly as it was. The same transaction trick proves the
 * before-state guard and the payment-safety guard refuse.
 *
 * scripts/schema-baseline/v52_rehearsal.sh is the fuller proof (a
 * prod-shaped, network-less container, thirteen refusal cases, the rollback
 * and a byte-identical dump around every refused apply). This file is the
 * part of it that CI can run.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * isn't a local database).
 */
const fs = require('fs');
const path = require('path');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = path.join(__dirname, '..', '..', 'src', 'db', 'migrations');
const V52 = 'v52_wallet_test_data_correction.sql';
const ROLLBACK = path.join(MIGRATIONS, 'rollback', 'v52_wallet_test_data_correction.rollback.sql');
// Migrations after v52. v52's rollback refuses while any of them is recorded
// (the same mechanism as returnsPolicy.test.js, productComingSoonMigration
// .test.js, feedStorePostsMigration.test.js and alertEmailBudgetMigration
// .test.js), so they are rolled back first, newest first, and applied again
// after v52. A new migration adds one line here.
const LATER = [
  { version: 'v53', file: 'v53_daily_job_runs.sql' },
  { version: 'v54', file: 'v54_partner_stores.sql' },
];
const rollbackFile = (file) => path.join(MIGRATIONS, 'rollback', file.replace(/\.sql$/, '.rollback.sql'));

const DRIVER = '4f8c8b40-d6ed-4464-b225-40ccbeec8e32';
const REAL_NO = 'FLASH-MXUQK7V8-7B59';
const TEST_NOS = ['FLASH-MRNL4I6J-6BF9', 'FLASH-MRP5ERVJ-1A4B', 'FLASH-MRUSMTIV-EE13',
  'FLASH-MS35KTH9-CB70', 'FLASH-MSC1WOTA-FB1D'];

d('v52 wallet test-data correction (local Postgres)', () => {
  let pool;
  let mf;

  const ledger = async () => (await pool.query(
    "SELECT sha256 FROM public.schema_migrations_ledger WHERE version = 'v52'",
  )).rows[0] || null;

  async function apply() {
    const client = await pool.connect();
    try {
      return await mf.applyMigrationFile(client, V52);
    } finally {
      client.release();
    }
  }
  const sqlFor = (sha) => mf.bindFileSha(fs.readFileSync(path.join(MIGRATIONS, V52), 'utf8'), sha);
  const rollbackV52 = async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Exactly as D-Apply.ps1 -Rollback runs it: later migrations' rollbacks
      // first, newest first, or v52's own refuses while they are recorded.
      for (const later of [...LATER].reverse()) {
        const recorded = await client.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]);
        if (recorded.rows.length) await client.query(fs.readFileSync(rollbackFile(later.file), 'utf8'));
      }
      await client.query(fs.readFileSync(ROLLBACK, 'utf8'));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };

  // Builds the measured state of 2026-12-24, runs `body`, and ALWAYS rolls
  // back, so nothing here survives into the shared test database.
  async function inFixture(body) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO users (id, name, email, password_hash)
         VALUES ('00000000-0000-0000-0000-0000000000c1', 'Customer', 'v52@example.test', 'x')`);
      await client.query(
        `INSERT INTO drivers (id, name, email, password_hash, status, commission_blocked)
         VALUES ($1, 'Test Driver', 'v52d@example.test', 'x', 'approved', false)`, [DRIVER]);
      await client.query(
        `INSERT INTO driver_wallets (driver_id, wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries)
         VALUES ($1, 147.45, 202.50, 47.50, 2)`, [DRIVER]);
      const orderIds = {};
      const rows = [...TEST_NOS.map((n, i) => [n, 'cash', i]), [REAL_NO, 'card', 9]];
      for (const [no, method, i] of rows) {
        const r = await client.query(
          `INSERT INTO orders (user_id, order_number, subtotal, delivery_fee, total, status, payment_method)
           VALUES ('00000000-0000-0000-0000-0000000000c1', $1, 400, $2, $3, 'completed', $4) RETURNING id`,
          [no, i === 0 || method === 'card' ? 180 : 90, i === 0 || method === 'card' ? 580 : 490, method]);
        orderIds[no] = r.rows[0].id;
      }
      // The eleven TEST rows: 472.50 pending_credit, 270.00 pending_debit,
      // 32.45 available_credit.
      const L = [
        [TEST_NOS[0], 135.00, 'pending_credit'],
        [TEST_NOS[1], 67.50, 'pending_credit'], [TEST_NOS[1], 67.50, 'pending_debit'],
        [TEST_NOS[1], 67.50, 'pending_credit'], [TEST_NOS[1], 67.50, 'pending_debit'],
        [TEST_NOS[2], 67.50, 'pending_credit'], [TEST_NOS[2], 67.50, 'pending_debit'],
        [TEST_NOS[3], 67.50, 'pending_credit'], [TEST_NOS[3], 67.50, 'pending_debit'],
        [TEST_NOS[3], 32.45, 'available_credit'],
        [TEST_NOS[4], 67.50, 'pending_credit'],
        // The REAL order's two rows: these must come out untouched.
        [REAL_NO, 135.00, 'pending_credit'], [REAL_NO, 135.00, 'available_credit'],
      ];
      for (const [no, amount, type] of L) {
        await client.query(
          'INSERT INTO driver_wallet_ledger (driver_id, order_id, amount, entry_type, note) VALUES ($1, $2, $3, $4, $5)',
          [DRIVER, orderIds[no], amount, type, 'v52 fixture']);
      }
      await client.query(
        `INSERT INTO driver_commission_debts (driver_id, order_id, commission_amount, status)
         VALUES ($1, $2, 45.00, 'outstanding'), ($1, $3, 22.50, 'collected_wallet')`,
        [DRIVER, orderIds[TEST_NOS[0]], orderIds[TEST_NOS[4]]]);
      return await body(client, orderIds);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  const wallet = async (client) => (await client.query(
    `SELECT wallet_balance::text AS w, pending_balance::text AS p,
            cash_commission_debt::text AS c, unpaid_cash_deliveries AS u
       FROM driver_wallets WHERE driver_id = $1`, [DRIVER])).rows[0];
  const ledgerRows = async (client) => (await client.query(
    'SELECT order_id, amount::text, entry_type FROM driver_wallet_ledger WHERE driver_id = $1 ORDER BY entry_type, amount', [DRIVER])).rows;

  beforeAll(async () => {
    pool = require('../../src/config/database');
    mf = require('../../src/db/migrationFile');
  });
  beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (!pool) return;
    if (!(await ledger().catch(() => true))) await apply().catch(() => {});
    // ...and any later migration this suite's rollback test removed.
    for (const later of LATER) {
      const recorded = await pool.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]).catch(() => ({ rows: [1] }));
      if (!recorded.rows.length) {
        const client = await pool.connect();
        try { await mf.applyMigrationFile(client, later.file); } catch (_) { /* reported by the failing test */ } finally { client.release(); }
      }
    }
    const own = await ledger().catch(() => null);
    const sums = mf.readChecksums();
    if (own && own.sha256 !== sums[V52]) {
      await pool.query("UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v52'", [sums[V52]]).catch(() => {});
    }
  });

  test('on a database without that driver it writes nothing but its ledger row', async () => {
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V52]);
    // Nothing of the production driver or its orders exists here, before or after.
    const n = await pool.query(
      `SELECT (SELECT count(*) FROM drivers WHERE id = $1)::int AS d,
              (SELECT count(*) FROM driver_wallets WHERE driver_id = $1)::int AS w,
              (SELECT count(*) FROM orders WHERE order_number = ANY ($2))::int AS o`,
      [DRIVER, [...TEST_NOS, REAL_NO]]);
    expect(n.rows[0]).toEqual({ d: 0, w: 0, o: 0 });
  });

  test('applyMigrationFile skips it once recorded, and refuses a changed one', async () => {
    expect((await apply()).skipped).toBe(true);
    await pool.query("UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v52'", ['a'.repeat(64)]);
    await expect(apply()).rejects.toThrow(/the ledger records a different sha256 for v52/);
    await pool.query("UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v52'", [mf.readChecksums()[V52]]);
    expect((await apply()).skipped).toBe(true);
  });

  test('the rollback removes only its ledger row here; a second one is refused', async () => {
    await rollbackV52();
    expect(await ledger()).toBeNull();
    await expect(rollbackV52()).rejects.toThrow(/v52 rollback: the ledger has no v52 row/);
    expect((await apply()).skipped).toBeUndefined();
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V52]);
    // Put the later migrations back, so the rest of this suite and every
    // other suite sees the database it expects.
    for (const later of LATER) {
      const client = await pool.connect();
      try { await mf.applyMigrationFile(client, later.file); } finally { client.release(); }
    }
  });

  test('on the measured rows it ends at 135.00 / 0 / 0 / 0 with the real order untouched', async () => {
    await inFixture(async (client, orderIds) => {
      await client.query("DELETE FROM public.schema_migrations_ledger WHERE version = 'v52'");
      expect(await wallet(client)).toEqual({ w: '147.45', p: '202.50', c: '47.50', u: 2 });
      expect(await ledgerRows(client)).toHaveLength(13);

      await client.query(sqlFor(mf.readChecksums()[V52]));

      expect(await wallet(client)).toEqual({ w: '135.00', p: '0.00', c: '0.00', u: 0 });
      const left = await ledgerRows(client);
      expect(left).toHaveLength(2);
      // Both belong to the REAL order, and both still hold R135.00.
      expect(left.every((r) => r.order_id === orderIds[REAL_NO])).toBe(true);
      expect(left.map((r) => `${r.entry_type}:${r.amount}`).sort())
        .toEqual(['available_credit:135.00', 'pending_credit:135.00']);
      // No debt row left for the test orders, and every order row survived.
      expect((await client.query(
        'SELECT count(*)::int AS n FROM driver_commission_debts WHERE driver_id = $1', [DRIVER],
      )).rows[0].n).toBe(0);
      expect((await client.query(
        'SELECT count(*)::int AS n FROM orders WHERE order_number = ANY ($1)', [[...TEST_NOS, REAL_NO]],
      )).rows[0].n).toBe(6);
      // The wallet now equals its ledger.
      expect((await client.query(
        `SELECT (w.wallet_balance = COALESCE(sum(l.amount) FILTER (WHERE l.entry_type = 'available_credit'), 0)) AS ok
           FROM driver_wallets w LEFT JOIN driver_wallet_ledger l ON l.driver_id = w.driver_id
          WHERE w.driver_id = $1 GROUP BY w.wallet_balance`, [DRIVER],
      )).rows[0].ok).toBe(true);
      // ...and running it again on the corrected state is a clean no-op.
      await client.query("DELETE FROM public.schema_migrations_ledger WHERE version = 'v52'");
      await client.query(sqlFor(mf.readChecksums()[V52]));
      expect(await wallet(client)).toEqual({ w: '135.00', p: '0.00', c: '0.00', u: 0 });
      expect(await ledgerRows(client)).toHaveLength(2);
    });
  });

  test('it refuses, and corrects nothing, when the before-state differs', async () => {
    await inFixture(async (client) => {
      await client.query("DELETE FROM public.schema_migrations_ledger WHERE version = 'v52'");
      await client.query('UPDATE driver_wallets SET wallet_balance = 147.46 WHERE driver_id = $1', [DRIVER]);
      await expect(client.query(sqlFor(mf.readChecksums()[V52])))
        .rejects.toThrow(/but 147\.45 \/ 202\.50 \/ 47\.50 \/ 2 was measured/);
    });
  });

  test('PAYMENT SAFETY: it refuses a test order that is not cash, or has a settled Paystack payment', async () => {
    await inFixture(async (client) => {
      await client.query("DELETE FROM public.schema_migrations_ledger WHERE version = 'v52'");
      await client.query('UPDATE orders SET payment_method = $1 WHERE order_number = $2', ['card', TEST_NOS[3]]);
      await expect(client.query(sqlFor(mf.readChecksums()[V52])))
        .rejects.toThrow(/are not payment_method cash/);
    });
    await inFixture(async (client, orderIds) => {
      await client.query("DELETE FROM public.schema_migrations_ledger WHERE version = 'v52'");
      await client.query(
        `INSERT INTO payments (order_id, user_id, amount, provider, status)
         VALUES ($1, '00000000-0000-0000-0000-0000000000c1', 490, 'Paystack', 'SUCCESS')`,
        [orderIds[TEST_NOS[3]]]);
      await expect(client.query(sqlFor(mf.readChecksums()[V52])))
        .rejects.toThrow(/settled Paystack payment row/);
    });
    await inFixture(async (client, orderIds) => {
      await client.query("DELETE FROM public.schema_migrations_ledger WHERE version = 'v52'");
      await client.query('UPDATE orders SET paystack_reference = $1 WHERE id = $2', ['ref_x', orderIds[TEST_NOS[1]]]);
      await expect(client.query(sqlFor(mf.readChecksums()[V52])))
        .rejects.toThrow(/carry a paystack_reference/);
    });
  });
});
