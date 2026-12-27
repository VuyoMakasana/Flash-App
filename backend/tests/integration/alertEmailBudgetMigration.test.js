'use strict';
/**
 * tests/integration/alertEmailBudgetMigration.test.js
 *
 * v51 (alert centre Stage A: persist the alert-email budget, FI-347) against
 * a REAL local Postgres, applied through applyMigrationFile (the same bytes
 * and sha as production's step D):
 *   - public.alert_email_budget has the expected columns, constraints and
 *     single index, RLS is on, it has no policies, it starts empty, and the
 *     ledger records v51 with its SHA256SUMS hash;
 *   - the database itself enforces the design: exactly one row ever (a
 *     second row is refused whether it uses id = true or id = false),
 *     sent/suppressed can never go negative, id and sast_date can never be
 *     NULL, and the defaults are id = true, sent = 0, suppressed = 0,
 *     updated_at = now();
 *   - the SQL is idempotent (a re-run changes nothing and leaves one ledger
 *     row), a wrong file_sha is refused, and a table of another shape is
 *     refused rather than silently skipped;
 *   - the skip rule (founder decision 9, v50): applyMigrationFile skips a
 *     file the ledger records with the same sha256 and refuses a different
 *     one;
 *   - the rollback drops the table and its ledger row even with the day's
 *     counter row present (that row is deliberately not protected: it holds
 *     only today's two counts), a second rollback is refused, and v51
 *     applies again afterwards.
 * afterAll re-applies v51 if a failure left it rolled back, so later test
 * files see the full schema.
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * isn't a local database).
 */
const fs = require('fs');
const path = require('path');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = path.join(__dirname, '..', '..', 'src', 'db', 'migrations');
const V51 = 'v51_alert_email_budget.sql';
const ROLLBACK = path.join(MIGRATIONS, 'rollback', 'v51_alert_email_budget.rollback.sql');
// Migrations after v51. v51's rollback refuses while any of them is recorded
// (the same mechanism as returnsPolicy.test.js, productComingSoonMigration
// .test.js and feedStorePostsMigration.test.js), so they are rolled back
// first, newest first, and applied again after v51. A new migration adds one
// line here.
const LATER = [
  { version: 'v52', file: 'v52_wallet_test_data_correction.sql' },
  { version: 'v53', file: 'v53_daily_job_runs.sql' },
  { version: 'v54', file: 'v54_partner_stores.sql' },
];
const rollbackFile = (file) => path.join(MIGRATIONS, 'rollback', file.replace(/\.sql$/, '.rollback.sql'));

d('v51 alert_email_budget (local Postgres)', () => {
  let pool;
  let mf;

  const ledger = async () => (await pool.query(
    "SELECT sha256 FROM public.schema_migrations_ledger WHERE version = 'v51'",
  )).rows[0] || null;
  const hasTable = async () => (await pool.query(
    "SELECT to_regclass('public.alert_email_budget') AS r",
  )).rows[0].r !== null;
  const rows = async () => (await pool.query('SELECT * FROM public.alert_email_budget')).rows;

  async function inTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function apply() {
    const client = await pool.connect();
    try {
      const m = await mf.applyMigrationFile(client, V51);
      for (const later of LATER) await mf.applyMigrationFile(client, later.file);
      return m;
    } finally {
      client.release();
    }
  }
  // The file's SQL itself, bypassing the skip rule (as psql in step D runs it).
  const runSql = (sha, extra) => inTransaction(async (client) => {
    if (extra) await client.query(extra);
    return client.query(mf.bindFileSha(fs.readFileSync(path.join(MIGRATIONS, V51), 'utf8'), sha));
  });
  // Exactly as D-Apply.ps1 -Rollback runs it: the whole file in one
  // transaction (later migrations' rollbacks first, newest first).
  const rollbackV51 = () => inTransaction(async (client) => {
    for (const later of [...LATER].reverse()) {
      const recorded = await client.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]);
      if (recorded.rows.length) await client.query(fs.readFileSync(rollbackFile(later.file), 'utf8'));
    }
    return client.query(fs.readFileSync(ROLLBACK, 'utf8'));
  });

  // Columns, constraints and indexes: equal before and after a re-run means
  // the re-run changed nothing.
  async function snapshot() {
    const cols = await pool.query(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef,
              pg_get_expr(ad.adbin, ad.adrelid) AS default_expr
         FROM pg_attribute a
         LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE a.attrelid = 'public.alert_email_budget'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`);
    const cons = await pool.query(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conrelid = 'public.alert_email_budget'::regclass
        ORDER BY conname`);
    const idx = await pool.query(
      `SELECT indexrelid::regclass::text AS name, indisunique, pg_get_indexdef(indexrelid) AS def
         FROM pg_index WHERE indrelid = 'public.alert_email_budget'::regclass
        ORDER BY 1`);
    const rls = await pool.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.alert_email_budget'::regclass");
    const pol = await pool.query(
      "SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'public.alert_email_budget'::regclass");
    return {
      cols: cols.rows, cons: cons.rows, idx: idx.rows, rls: rls.rows[0], policies: pol.rows[0].n,
    };
  }

  const refused = async (sql, pattern) => {
    await expect(pool.query(sql)).rejects.toThrow(pattern);
    // Nothing is left behind: the failed statement is its own transaction.
    expect(await hasTable()).toBe(true);
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    mf = require('../../src/db/migrationFile');
  });

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    if (await hasTable()) await pool.query('DELETE FROM public.alert_email_budget');
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    // Never leave the shared test database without v51.
    if (!(await hasTable().catch(() => true))) await apply().catch(() => {});
    // ...and any later migration a failure left rolled back.
    for (const later of LATER) {
      const recorded = await pool.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]).catch(() => ({ rows: [1] }));
      if (!recorded.rows.length) {
        const client = await pool.connect();
        try { await mf.applyMigrationFile(client, later.file); } catch (_) { /* reported by the failing test */ } finally { client.release(); }
      }
    }
    await pool.query('DELETE FROM public.alert_email_budget').catch(() => {});
    const own = await ledger().catch(() => null);
    const sums = mf.readChecksums();
    if (own && own.sha256 !== sums[V51]) {
      await pool.query(
        "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v51'", [sums[V51]],
      ).catch(() => {});
    }
  });

  test('the ledger records the SHA256SUMS hash; the table has the expected shape and is empty', async () => {
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V51]);
    const s = await snapshot();
    expect(s.cols).toEqual([
      { attname: 'id', type: 'boolean', attnotnull: true, atthasdef: true, default_expr: 'true' },
      { attname: 'sast_date', type: 'date', attnotnull: true, atthasdef: false, default_expr: null },
      { attname: 'sent', type: 'integer', attnotnull: true, atthasdef: true, default_expr: '0' },
      { attname: 'suppressed', type: 'integer', attnotnull: true, atthasdef: true, default_expr: '0' },
      { attname: 'updated_at', type: 'timestamp with time zone', attnotnull: true, atthasdef: true, default_expr: 'now()' },
    ]);
    // One primary key and three CHECKs, nothing else: no foreign key, so this
    // table can never block or cascade from another.
    expect(s.cons.map((c) => [c.conname, c.contype])).toEqual([
      ['alert_email_budget_one_row_check', 'c'],
      ['alert_email_budget_pkey', 'p'],
      ['alert_email_budget_sent_check', 'c'],
      ['alert_email_budget_suppressed_check', 'c'],
    ]);
    expect(s.cons.find((c) => c.conname === 'alert_email_budget_pkey').def).toBe('PRIMARY KEY (id)');
    expect(s.cons.find((c) => c.conname === 'alert_email_budget_one_row_check').def).toBe('CHECK (id)');
    expect(s.idx.map((i) => i.name)).toEqual(['alert_email_budget_pkey']);
    expect(s.idx[0].indisunique).toBe(true);
    // Rule 9: RLS on, no FORCE, no policies, so only roles that bypass RLS
    // (the backend's own) can read it.
    expect(s.rls).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
    expect(s.policies).toBe(0);
    expect(await rows()).toEqual([]);
  });

  test('the defaults are id = true, 0 sent, 0 suppressed and now()', async () => {
    await pool.query('INSERT INTO public.alert_email_budget (sast_date) VALUES (current_date)');
    const [r] = await rows();
    expect(r.id).toBe(true);
    expect(r.sent).toBe(0);
    expect(r.suppressed).toBe(0);
    expect(r.sast_date).toBeInstanceOf(Date);
    // Against the database's own clock, never the test machine's: this suite
    // runs against Postgres in a container, whose clock can sit a second or
    // two off the host's.
    const fresh = await pool.query(
      "SELECT updated_at > now() - interval '1 minute' AND updated_at <= now() AS ok FROM public.alert_email_budget");
    expect(fresh.rows[0].ok).toBe(true);
  });

  test('the database allows exactly one row, forever', async () => {
    await pool.query("INSERT INTO public.alert_email_budget (sast_date, sent) VALUES (current_date, 7)");
    // id = true collides with the primary key; id = false is the only other
    // value a second row could use, and the CHECK refuses it. Together they
    // make a second counter impossible, so no code can ever pick the wrong row.
    await refused(
      "INSERT INTO public.alert_email_budget (id, sast_date) VALUES (true, current_date)",
      /alert_email_budget_pkey/,
    );
    await refused(
      "INSERT INTO public.alert_email_budget (id, sast_date) VALUES (false, current_date)",
      /alert_email_budget_one_row_check/,
    );
    expect((await rows()).map((r) => r.sent)).toEqual([7]);
  });

  test('the counts can never go negative and the key columns can never be NULL', async () => {
    await pool.query('INSERT INTO public.alert_email_budget (sast_date) VALUES (current_date)');
    await refused('UPDATE public.alert_email_budget SET sent = -1', /alert_email_budget_sent_check/);
    await refused('UPDATE public.alert_email_budget SET suppressed = -1', /alert_email_budget_suppressed_check/);
    await refused('UPDATE public.alert_email_budget SET sast_date = NULL', /null value in column "sast_date"/);
    await refused('UPDATE public.alert_email_budget SET id = NULL', /null value in column "id"/);
    const [r] = await rows();
    expect([r.sent, r.suppressed]).toEqual([0, 0]);
  });

  test('re-running the SQL changes nothing, keeps the row and leaves one ledger row', async () => {
    await pool.query("INSERT INTO public.alert_email_budget (sast_date, sent, suppressed) VALUES (current_date, 12, 3)");
    const before = await snapshot();
    await runSql(mf.readChecksums()[V51]);
    expect(await snapshot()).toEqual(before);
    expect((await rows()).map((r) => [r.sent, r.suppressed])).toEqual([[12, 3]]);
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.schema_migrations_ledger WHERE version = 'v51'",
    )).rows[0].n).toBe(1);
  });

  test('a wrong file_sha is refused and changes nothing', async () => {
    const before = await snapshot();
    const wrong = 'f'.repeat(64);
    await expect(runSql(wrong)).rejects.toThrow(/the ledger already records a different sha256 for v51/);
    expect(await snapshot()).toEqual(before);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V51]);
  });

  test('a table of another shape is refused, never silently skipped', async () => {
    // Inside the same transaction as the apply, so the test database keeps the
    // real table: drop it, create a half-right one, then apply.
    await expect(runSql(mf.readChecksums()[V51], `
      DROP TABLE public.alert_email_budget;
      DELETE FROM public.schema_migrations_ledger WHERE version = 'v51';
      CREATE TABLE public.alert_email_budget (id boolean PRIMARY KEY, sast_date date NOT NULL);
    `)).rejects.toThrow(/public\.alert_email_budget exists with an unexpected shape/);
    expect(await hasTable()).toBe(true);
    expect((await snapshot()).cols).toHaveLength(5);
  });

  test('applyMigrationFile skips a file the ledger already records, and refuses a changed one', async () => {
    const m = await apply();
    expect(m.skipped).toBe(true);
    await pool.query(
      "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v51'", ['a'.repeat(64)],
    );
    await expect(apply()).rejects.toThrow(/the ledger records a different sha256 for v51/);
    await pool.query(
      "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v51'", [mf.readChecksums()[V51]],
    );
    expect((await apply()).skipped).toBe(true);
  });

  test('the rollback drops the table and its ledger row even with the day\'s counter in it; a second one is refused; v51 applies again', async () => {
    await pool.query("INSERT INTO public.alert_email_budget (sast_date, sent) VALUES (current_date, 42)");
    const before = await snapshot();
    await rollbackV51();
    expect(await hasTable()).toBe(false);
    expect(await ledger()).toBeNull();
    // Deliberately no row guard: once the counter is live the row always
    // exists, and a rollback that could never run would be no rollback.
    await expect(rollbackV51()).rejects.toThrow(/v51 rollback: the ledger has no v51 row/);

    const m = await apply();
    expect(m.skipped).toBeUndefined();
    expect(await hasTable()).toBe(true);
    expect(await rows()).toEqual([]);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V51]);
    expect(await snapshot()).toEqual(before);
  });
});
