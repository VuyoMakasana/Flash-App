'use strict';
/**
 * tests/integration/productComingSoonMigration.test.js
 *
 * v49 (coming-soon products, PR A: migration only) against a REAL local
 * Postgres, applied through applyMigrationFile (the same bytes and sha as
 * production's step D):
 *   - flash_inventory.coming_soon exists as boolean NOT NULL DEFAULT false,
 *     and the ledger records v49 with the file's SHA256SUMS hash;
 *   - an existing-style insert (no coming_soon) reads false: today's
 *     behaviour for every existing product is unchanged;
 *   - re-applying v49 is a no-op;
 *   - the founder's rollback refuses (and changes nothing) while an ACTIVE
 *     product is marked coming soon, because dropping the column would make
 *     it buyable; once that product is deactivated it drops the column and
 *     the ledger row, and v49 applies again cleanly.
 * Every row is tagged and deleted in afterAll, and afterAll re-applies v49 if
 * a failure left it rolled back, so later test files see the full schema.
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * isn't a local database).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = path.join(__dirname, '..', '..', 'src', 'db', 'migrations');
const V49 = 'v49_product_coming_soon.sql';
const ROLLBACK = path.join(MIGRATIONS, 'rollback', 'v49_product_coming_soon.rollback.sql');
// Migrations after v49. v49's rollback refuses while any of them is recorded
// (the same mechanism as returnsPolicy.test.js), so they are rolled back
// first and applied again after v49. A new migration adds one line here.
const LATER = [
  { version: 'v50', file: 'v50_feed_store_posts.sql' },
  { version: 'v51', file: 'v51_alert_email_budget.sql' },
  { version: 'v52', file: 'v52_wallet_test_data_correction.sql' },
  { version: 'v53', file: 'v53_daily_job_runs.sql' },
  { version: 'v54', file: 'v54_partner_stores.sql' },
];
const rollbackFile = (file) => path.join(MIGRATIONS, 'rollback', file.replace(/\.sql$/, '.rollback.sql'));

d('v49 flash_inventory.coming_soon (local Postgres)', () => {
  let pool;
  let applyMigrationFile;
  const tag = `v49-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let storeId;

  const column = async () => (await pool.query(
    `SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef
     FROM pg_attribute a
     WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped AND a.attname = 'coming_soon'`,
  )).rows[0] || null;
  const ledger = async () => (await pool.query(
    `SELECT sha256 FROM public.schema_migrations_ledger WHERE version = 'v49'`,
  )).rows[0] || null;

  async function applyV49() {
    const client = await pool.connect();
    try {
      const m = await applyMigrationFile(client, V49);
      for (const later of LATER) await applyMigrationFile(client, later.file);
      return m;
    } finally {
      client.release();
    }
  }
  // Exactly as D-Apply.ps1 -Rollback runs it: the whole file in one
  // transaction (later migrations' rollbacks first, newest first).
  async function rollbackV49() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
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
  }
  async function product(name, extra = '') {
    const r = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id${extra ? ', coming_soon, is_active' : ''})
       VALUES ($1, 'Dresses', 150.00, '["M"]', '{"M": 2}', $2${extra ? `, ${extra}` : ''}) RETURNING *`,
      [`${tag} ${name}`, storeId],
    );
    return r.rows[0];
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ applyMigrationFile } = require('../../src/db/migrationFile'));
    const s = await pool.query(
      `INSERT INTO stores (name, status, is_active) VALUES ($1, 'approved', true) RETURNING id`,
      [tag],
    );
    storeId = s.rows[0].id;
  });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    // Never leave the shared test database without v49.
    if (!(await column().catch(() => true))) await applyV49().catch(() => {});
    // ...and any later migration a failure left rolled back.
    for (const later of LATER) {
      const recorded = await pool.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]).catch(() => ({ rows: [1] }));
      if (!recorded.rows.length) {
        const client = await pool.connect();
        try { await applyMigrationFile(client, later.file); } catch (_) { /* reported by the failing test */ } finally { client.release(); }
      }
    }
    await pool.query('DELETE FROM flash_inventory WHERE product_name LIKE $1', [`${tag}%`]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE name = $1', [tag]).catch(() => {});
  });

  test('the column is boolean NOT NULL with a default, and the ledger records the SHA256SUMS hash', async () => {
    expect(await column()).toEqual({ type: 'boolean', attnotnull: true, atthasdef: true });
    const sums = fs.readFileSync(path.join(MIGRATIONS, 'SHA256SUMS'), 'utf8');
    const line = sums.split('\n').find((l) => l.endsWith(`  ${V49}`));
    expect(line).toBeTruthy();
    expect((await ledger()).sha256).toBe(line.split('  ')[0]);
  });

  test('a product inserted the way every existing path does it (no coming_soon) is available', async () => {
    const p = await product('existing-style');
    expect(p.coming_soon).toBe(false);
  });

  test('re-applying v49 is a no-op', async () => {
    const before = await ledger();
    const m = await applyV49();
    expect(m.sha).toBe(before.sha256);
    expect(await column()).toEqual({ type: 'boolean', attnotnull: true, atthasdef: true });
    expect(await ledger()).toEqual(before);
  });

  test('the rollback refuses while an active product is coming soon, then works once it is deactivated', async () => {
    const upcoming = await product('upcoming', 'true, true');
    expect(upcoming.coming_soon).toBe(true);

    await expect(rollbackV49()).rejects.toThrow(/1 active product\(s\) are marked coming soon and would become buyable/);
    // Nothing changed: column, value and ledger row are all still there.
    expect(await column()).not.toBeNull();
    expect(await ledger()).not.toBeNull();
    const still = await pool.query('SELECT coming_soon FROM flash_inventory WHERE id = $1', [upcoming.id]);
    expect(still.rows[0].coming_soon).toBe(true);

    // A deactivated product stays hidden, so dropping the column is safe.
    await pool.query('UPDATE flash_inventory SET is_active = false WHERE id = $1', [upcoming.id]);
    await rollbackV49();
    expect(await column()).toBeNull();
    expect(await ledger()).toBeNull();

    // And v49 applies again cleanly; the product gets the default (false).
    await applyV49();
    expect(await column()).toEqual({ type: 'boolean', attnotnull: true, atthasdef: true });
    expect(await ledger()).not.toBeNull();
    const after = await pool.query('SELECT coming_soon, is_active FROM flash_inventory WHERE id = $1', [upcoming.id]);
    expect(after.rows[0]).toEqual({ coming_soon: false, is_active: false });
  });
});
