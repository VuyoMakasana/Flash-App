'use strict';
/**
 * tests/integration/dailyJobRunsMigration.test.js
 *
 * v53 (public.daily_job_runs), against a real Postgres.
 *
 * FI-349: cronRunner's startup catch-up runs every daily job whose SAST time
 * has passed, on every start -- it asks "has this time passed today?", never
 * "did this already run today?". On 2026-12-24 that sent the 06:56 wallet
 * reconciliation's alert again at 13:33 and 19:17 SAST, after two deploys.
 * This table is the durable at-most-once marker (founder's option A,
 * 2026-12-25).
 *
 * What is proved here, beyond the usual migration contract (exact shape, RLS
 * and rule 9, idempotence, wrong-sha refusal, rollback):
 *   - the PRIMARY KEY really is the whole mechanism: a second claim for the
 *     same (job_name, sast_date) gets no row back from
 *     INSERT ... ON CONFLICT DO NOTHING RETURNING, which is how the digest
 *     and the wallet job will decide whether to run;
 *   - two CONCURRENT claims against one day: exactly one wins, which is what
 *     makes it safe with a second Render instance, not just a restart;
 *   - a different job, or the next SAST day, claims freely.
 *
 * v54 now sits after v53, so LATER names it: v53's rollback refuses until
 * v54's has run, and every full rollback/re-apply cycle here takes both in
 * order (v54 down, v53 down, v53 up, v54 up).
 */
const fs = require('fs');
const path = require('path');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = path.join(__dirname, '..', '..', 'src', 'db', 'migrations');
const V53 = 'v53_daily_job_runs.sql';
const ROLLBACK = path.join(MIGRATIONS, 'rollback', 'v53_daily_job_runs.rollback.sql');
// Migrations after v53. Each new migration adds one line here: v53's rollback
// refuses while any of them is in the ledger, so each must come down first.
const LATER = [
  { version: 'v54', file: 'v54_partner_stores.sql' },
];
const rollbackFile = (file) => path.join(MIGRATIONS, 'rollback', file.replace(/\.sql$/, '.rollback.sql'));

const CLAIM = `INSERT INTO public.daily_job_runs (job_name, sast_date)
               VALUES ($1, $2)
               ON CONFLICT (job_name, sast_date) DO NOTHING
               RETURNING sast_date`;

d('v53 daily_job_runs (local Postgres)', () => {
  let pool;
  let mf;

  const ledger = async () => (await pool.query(
    "SELECT sha256 FROM public.schema_migrations_ledger WHERE version = 'v53'",
  )).rows[0] || null;
  const hasTable = async () => (await pool.query(
    "SELECT to_regclass('public.daily_job_runs') AS r",
  )).rows[0].r !== null;
  const rows = async () => (await pool.query(
    'SELECT * FROM public.daily_job_runs ORDER BY job_name, sast_date',
  )).rows;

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
      const m = await mf.applyMigrationFile(client, V53);
      for (const later of LATER) await mf.applyMigrationFile(client, later.file);
      return m;
    } finally {
      client.release();
    }
  }
  // The file's SQL itself, bypassing the skip rule (as psql in step D runs it).
  const runSql = (sha, extra) => inTransaction(async (client) => {
    if (extra) await client.query(extra);
    return client.query(mf.bindFileSha(fs.readFileSync(path.join(MIGRATIONS, V53), 'utf8'), sha));
  });
  // Exactly as D-Apply.ps1 -Rollback runs it: the whole file in one
  // transaction (later migrations' rollbacks first, newest first).
  const rollbackV53 = () => inTransaction(async (client) => {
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
        WHERE a.attrelid = 'public.daily_job_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`);
    const cons = await pool.query(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conrelid = 'public.daily_job_runs'::regclass
        ORDER BY conname`);
    const idx = await pool.query(
      `SELECT indexrelid::regclass::text AS name, indisunique, pg_get_indexdef(indexrelid) AS def
         FROM pg_index WHERE indrelid = 'public.daily_job_runs'::regclass
        ORDER BY 1`);
    const rls = await pool.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.daily_job_runs'::regclass");
    const pol = await pool.query(
      "SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'public.daily_job_runs'::regclass");
    return {
      cols: cols.rows, cons: cons.rows, idx: idx.rows, rls: rls.rows[0], policies: pol.rows[0].n,
    };
  }

  const refused = async (sql, pattern) => {
    await expect(pool.query(sql)).rejects.toThrow(pattern);
    expect(await hasTable()).toBe(true);
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    mf = require('../../src/db/migrationFile');
  });

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    if (await hasTable()) await pool.query('DELETE FROM public.daily_job_runs');
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    // Never leave the shared test database without v53.
    if (!(await hasTable().catch(() => true))) await apply().catch(() => {});
    await pool.query('DELETE FROM public.daily_job_runs').catch(() => {});
    const own = await ledger().catch(() => null);
    const sums = mf.readChecksums();
    if (own && own.sha256 !== sums[V53]) {
      await pool.query(
        "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v53'", [sums[V53]],
      ).catch(() => {});
    }
  });

  test('the ledger records the SHA256SUMS hash; the table has the expected shape and is empty', async () => {
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V53]);
    const s = await snapshot();
    expect(s.cols).toEqual([
      { attname: 'job_name', type: 'text', attnotnull: true, atthasdef: false, default_expr: null },
      { attname: 'sast_date', type: 'date', attnotnull: true, atthasdef: false, default_expr: null },
      { attname: 'ran_at', type: 'timestamp with time zone', attnotnull: true, atthasdef: true, default_expr: 'now()' },
    ]);
    // One primary key and nothing else: no CHECK, and no foreign key, so this
    // table can never block or cascade from another.
    expect(s.cons.map((c) => [c.conname, c.contype])).toEqual([['daily_job_runs_pkey', 'p']]);
    expect(s.cons[0].def).toBe('PRIMARY KEY (job_name, sast_date)');
    expect(s.idx.map((i) => i.name)).toEqual(['daily_job_runs_pkey']);
    expect(s.idx[0].indisunique).toBe(true);
    // Rule 9: RLS on, no FORCE, no policies, so only roles that bypass RLS
    // (the backend's own) can read it.
    expect(s.rls).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
    expect(s.policies).toBe(0);
    expect(await rows()).toEqual([]);
  });

  test('nothing is granted to anybody but the owner (rule 9)', async () => {
    // A NULL relacl is the default: owner only. The Supabase roles anon and
    // authenticated do not exist in this database, so the migration's own
    // in-transaction proof is what covers them in production; this asserts the
    // thing that is checkable here -- that the file granted nobody anything.
    const acl = await pool.query(
      "SELECT relacl FROM pg_class WHERE oid = 'public.daily_job_runs'::regclass");
    expect(acl.rows[0].relacl).toBeNull();
  });

  test('ran_at defaults to now() and the key columns can never be NULL', async () => {
    await pool.query("INSERT INTO public.daily_job_runs (job_name, sast_date) VALUES ('evening-digest', current_date)");
    const [r] = await rows();
    expect(r.job_name).toBe('evening-digest');
    expect(r.sast_date).toBeInstanceOf(Date);
    // Against the database's own clock, never the test machine's: this suite
    // runs against Postgres in a container, whose clock can sit a second or
    // two off the host's.
    const fresh = await pool.query(
      "SELECT ran_at > now() - interval '1 minute' AND ran_at <= now() AS ok FROM public.daily_job_runs");
    expect(fresh.rows[0].ok).toBe(true);
    await refused(
      "INSERT INTO public.daily_job_runs (job_name, sast_date) VALUES (NULL, current_date)",
      /null value in column "job_name"/,
    );
    await refused(
      "INSERT INTO public.daily_job_runs (job_name, sast_date) VALUES ('x', NULL)",
      /null value in column "sast_date"/,
    );
  });

  test('the claim is at-most-once per job per SAST day, and a second claim gets nothing', async () => {
    const first = await pool.query(CLAIM, ['evening-digest', '2026-12-25']);
    expect(first.rowCount).toBe(1);
    const second = await pool.query(CLAIM, ['evening-digest', '2026-12-25']);
    expect(second.rowCount).toBe(0);
    // Another job, and the next day, are free to claim.
    expect((await pool.query(CLAIM, ['wallet-and-refund-reconciliation', '2026-12-25'])).rowCount).toBe(1);
    expect((await pool.query(CLAIM, ['evening-digest', '2026-12-26'])).rowCount).toBe(1);
    expect((await rows()).map((r) => r.job_name)).toEqual([
      'evening-digest', 'evening-digest', 'wallet-and-refund-reconciliation',
    ]);
  });

  test('two concurrent claims on one day: exactly one wins', async () => {
    // What a second Render instance would do, or a restart's catch-up racing
    // the 19:30 tick. Both statements are in flight before either commits.
    const a = pool.connect();
    const b = pool.connect();
    const [ca, cb] = await Promise.all([a, b]);
    try {
      await ca.query('BEGIN');
      await cb.query('BEGIN');
      const ra = await ca.query(CLAIM, ['evening-digest', '2026-12-25']);
      // cb's identical INSERT blocks on ca's uncommitted key until ca commits,
      // then sees the conflict and does nothing: no deadlock, no duplicate.
      const pending = cb.query(CLAIM, ['evening-digest', '2026-12-25']);
      await ca.query('COMMIT');
      const rb = await pending;
      await cb.query('COMMIT');
      expect([ra.rowCount, rb.rowCount].sort()).toEqual([0, 1]);
      expect(await rows()).toHaveLength(1);
    } finally {
      ca.release();
      cb.release();
    }
  });

  test('re-running the SQL changes nothing, keeps the rows and leaves one ledger row', async () => {
    await pool.query("INSERT INTO public.daily_job_runs (job_name, sast_date) VALUES ('evening-digest', current_date)");
    const before = await snapshot();
    await runSql(mf.readChecksums()[V53]);
    expect(await snapshot()).toEqual(before);
    expect((await rows()).map((r) => r.job_name)).toEqual(['evening-digest']);
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.schema_migrations_ledger WHERE version = 'v53'",
    )).rows[0].n).toBe(1);
  });

  test('a wrong file_sha is refused and changes nothing', async () => {
    const before = await snapshot();
    const wrong = 'f'.repeat(64);
    await expect(runSql(wrong)).rejects.toThrow(/the ledger already records a different sha256 for v53/);
    expect(await snapshot()).toEqual(before);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V53]);
  });

  test('a table of another shape is refused, never silently skipped', async () => {
    // Inside the same transaction as the apply, so the test database keeps the
    // real table: drop it, create a half-right one, then apply.
    await expect(runSql(mf.readChecksums()[V53], `
      DROP TABLE public.daily_job_runs;
      DELETE FROM public.schema_migrations_ledger WHERE version = 'v53';
      CREATE TABLE public.daily_job_runs (job_name text PRIMARY KEY, sast_date date NOT NULL);
    `)).rejects.toThrow(/public\.daily_job_runs exists with an unexpected shape/);
    expect(await hasTable()).toBe(true);
    expect((await snapshot()).cols).toHaveLength(3);
  });

  test('applyMigrationFile skips a file the ledger already records, and refuses a changed one', async () => {
    const m = await apply();
    expect(m.skipped).toBe(true);
    await pool.query(
      "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v53'", ['a'.repeat(64)],
    );
    await expect(apply()).rejects.toThrow(/the ledger records a different sha256 for v53/);
    await pool.query(
      "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v53'", [mf.readChecksums()[V53]],
    );
    expect((await apply()).skipped).toBe(true);
  });

  test('the rollback refuses while a later migration is recorded', async () => {
    // v54 is really in the ledger, so running v53's rollback on its own -- the
    // mistake an operator makes by reaching for the wrong file -- must refuse
    // rather than drop a table v54's guards depend on.
    expect((await pool.query(
      'SELECT count(*)::int AS n FROM public.schema_migrations_ledger WHERE version = ANY($1)',
      [LATER.map((l) => l.version)],
    )).rows[0].n).toBe(LATER.length);
    await expect(inTransaction(
      (client) => client.query(fs.readFileSync(ROLLBACK, 'utf8')),
    )).rejects.toThrow(/v53 rollback: the ledger records migrations after v53/);
    expect(await hasTable()).toBe(true);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V53]);
  });

  test('the rollback drops the table and its ledger row even with markers in it; a second one is refused; v53 applies again', async () => {
    await pool.query("INSERT INTO public.daily_job_runs (job_name, sast_date) VALUES ('evening-digest', current_date)");
    const before = await snapshot();
    await rollbackV53();
    expect(await hasTable()).toBe(false);
    expect(await ledger()).toBeNull();
    // Deliberately no row guard: once the claim is live rows always exist, and
    // a rollback that could never run would be no rollback.
    await expect(rollbackV53()).rejects.toThrow(/v53 rollback: the ledger has no v53 row/);

    const m = await apply();
    expect(m.skipped).toBeUndefined();
    expect(await hasTable()).toBe(true);
    expect(await rows()).toEqual([]);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V53]);
    expect(await snapshot()).toEqual(before);
  });
});
