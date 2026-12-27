'use strict';
/**
 * tests/integration/feedStorePostsMigration.test.js
 *
 * v50 (Flash Feed phase 1, PR 1: migration only) against a REAL local
 * Postgres, applied through applyMigrationFile (the same bytes and sha as
 * production's step D):
 *   - the new columns, constraints, indexes and feed_reports table have the
 *     expected shape, and the ledger records v50 with its SHA256SUMS hash;
 *   - the switch rows are seeded (feed off, driver_free_month on), the
 *     switch reader reads both from their rows (feed since PR 2), and a
 *     re-run never overwrites a value;
 *   - the old Feed model method still creates customer posts, and posts and
 *     comments get the new defaults;
 *   - the database refuses a post with no author or two authors, more than 5
 *     photos, an unknown store, a half-set soft delete and duplicate reports;
 *   - the SQL itself is idempotent, a wrong file_sha changes nothing;
 *   - the skip rule (founder decision 9): applyMigrationFile skips every file
 *     the ledger records with the same sha256, refuses a different one; and
 *     v44's own SQL, re-run, now fails on the 10 switch rows, which is why
 *     migrate.js must skip it;
 *   - the rollback refuses while a store post, a removed comment, a report
 *     exists or driver_free_month is off; otherwise it restores the pre-v50
 *     schema, and v50 applies again.
 * Every row is tagged and deleted in afterAll, and afterAll re-applies v50 if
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
const V50 = 'v50_feed_store_posts.sql';
const V44 = 'v44_feature_switches.sql';
const ROLLBACK = path.join(MIGRATIONS, 'rollback', 'v50_feed_store_posts.rollback.sql');
const FEED_TABLES = ['feed_posts', 'feed_comments', 'feed_post_products', 'feed_likes', 'feed_reports', 'feature_switches'];
// Migrations after v50. v50's rollback refuses while any of them is recorded
// (the same mechanism as returnsPolicy.test.js and
// productComingSoonMigration.test.js), so they are rolled back first and
// applied again after v50. A new migration adds one line here.
const LATER = [
  { version: 'v51', file: 'v51_alert_email_budget.sql' },
  { version: 'v52', file: 'v52_wallet_test_data_correction.sql' },
  { version: 'v53', file: 'v53_daily_job_runs.sql' },
  { version: 'v54', file: 'v54_partner_stores.sql' },
];
const rollbackFile = (file) => path.join(MIGRATIONS, 'rollback', file.replace(/\.sql$/, '.rollback.sql'));

d('v50 Feed store posts (local Postgres)', () => {
  let pool;
  let mf;
  let Feed;
  let createFeatureSwitches;
  const tag = `v50-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let storeId;
  let userId;
  let otherUserId;
  let n = 0;

  const ledger = async (version = 'v50') => (await pool.query(
    'SELECT sha256 FROM public.schema_migrations_ledger WHERE version = $1', [version],
  )).rows[0] || null;
  const switches = async () => Object.fromEntries((await pool.query(
    "SELECT key, enabled FROM public.feature_switches WHERE key IN ('feed', 'driver_free_month')",
  )).rows.map((r) => [r.key, r.enabled]));
  const setSwitch = (key, enabled) => pool.query('UPDATE public.feature_switches SET enabled = $2 WHERE key = $1', [key, enabled]);
  const hasTable = async (t) => (await pool.query('SELECT to_regclass($1) AS r', [`public.${t}`])).rows[0].r !== null;

  // Columns, constraints and indexes of the tables v50 touches: equal before
  // and after a re-run means the re-run changed nothing.
  async function snapshot() {
    const cols = await pool.query(
      `SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1) AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY 1, 2`, [FEED_TABLES]);
    const cons = await pool.query(
      `SELECT c.relname, k.conname, pg_get_constraintdef(k.oid) AS def
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1) ORDER BY 1, 2`, [FEED_TABLES]);
    const idx = await pool.query(
      `SELECT tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = ANY ($1) ORDER BY 1, 2`, [FEED_TABLES]);
    return { cols: cols.rows, cons: cons.rows, idx: idx.rows };
  }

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
  async function apply(fileName) {
    const client = await pool.connect();
    try {
      const m = await mf.applyMigrationFile(client, fileName);
      if (fileName === V50) for (const later of LATER) await mf.applyMigrationFile(client, later.file);
      return m;
    } finally {
      client.release();
    }
  }
  // The file's SQL itself, bypassing the skip rule (as psql in step D runs it).
  const runSql = (fileName, sha) => inTransaction((client) => client.query(
    mf.bindFileSha(fs.readFileSync(path.join(MIGRATIONS, fileName), 'utf8'), sha),
  ));
  // Exactly as D-Apply.ps1 -Rollback runs it: the whole file in one
  // transaction (later migrations' rollbacks first, newest first).
  const rollbackV50 = () => inTransaction(async (client) => {
    for (const later of [...LATER].reverse()) {
      const recorded = await client.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]);
      if (recorded.rows.length) await client.query(fs.readFileSync(rollbackFile(later.file), 'utf8'));
    }
    return client.query(fs.readFileSync(ROLLBACK, 'utf8'));
  });

  async function customerPost() {
    n += 1;
    return Feed.createPost(userId, `https://example.test/${tag}-${n}.jpg`, `${tag} caption ${n}`);
  }
  async function storePost(extra = {}) {
    n += 1;
    const r = await pool.query(
      `INSERT INTO feed_posts (store_id, image_url, image_urls, caption)
       VALUES ($1, $2, $3::jsonb, $4) RETURNING *`,
      [extra.storeId === undefined ? storeId : extra.storeId, `https://example.test/${tag}-s${n}.jpg`,
        JSON.stringify(extra.photos || [`https://example.test/${tag}-s${n}.jpg`]), `${tag} store ${n}`],
    );
    return r.rows[0];
  }
  const removeStorePosts = () => pool.query('DELETE FROM feed_posts WHERE store_id = $1', [storeId]);
  // A comment written straight into the table. Since Feed PR 2, Feed.addComment
  // only comments on posts customers can see (store posts), and these schema
  // tests need comments on old customer posts too.
  async function addComment(postId, authorId, content) {
    const r = await pool.query(
      'INSERT INTO feed_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING *',
      [postId, authorId, content],
    );
    return r.rows[0];
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    mf = require('../../src/db/migrationFile');
    Feed = require('../../src/models/Feed');
    ({ createFeatureSwitches } = require('../../src/services/featureSwitches'));
    storeId = (await pool.query(
      `INSERT INTO stores (name, status, is_active) VALUES ($1, 'approved', true) RETURNING id`, [tag],
    )).rows[0].id;
    const user = async (k) => (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [`${tag} ${k}`, `${tag}-${k}@example.test`],
    )).rows[0].id;
    userId = await user('a');
    otherUserId = await user('b');
  });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    // Never leave the shared test database without v50, or with a switch
    // value a failed test changed.
    if (!(await hasTable('feed_reports').catch(() => true))) {
      await pool.query('DELETE FROM feed_posts WHERE store_id = $1', [storeId]).catch(() => {});
      await apply(V50).catch(() => {});
    }
    // ...and any later migration a failure left rolled back.
    for (const later of LATER) {
      const recorded = await pool.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]).catch(() => ({ rows: [1] }));
      if (!recorded.rows.length) {
        const client = await pool.connect();
        try { await mf.applyMigrationFile(client, later.file); } catch (_) { /* reported by the failing test */ } finally { client.release(); }
      }
    }
    await setSwitch('feed', false).catch(() => {});
    await setSwitch('driver_free_month', true).catch(() => {});
    const own = await pool.query('SELECT sha256 FROM public.schema_migrations_ledger WHERE version = $1', ['v50']).catch(() => ({ rows: [] }));
    const sums = mf.readChecksums();
    if (own.rows[0] && own.rows[0].sha256 !== sums[V50]) {
      await pool.query('UPDATE public.schema_migrations_ledger SET sha256 = $2 WHERE version = $1', ['v50', sums[V50]]).catch(() => {});
    }
    await pool.query('DELETE FROM feed_posts WHERE store_id = $1 OR user_id IN ($2, $3)', [storeId, userId, otherUserId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id IN ($1, $2)', [userId, otherUserId]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = $1', [storeId]).catch(() => {});
  });

  test('the ledger records the SHA256SUMS hash; the new columns, constraints and table are in place', async () => {
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V50]);
    const s = await snapshot();
    const col = (t, c) => s.cols.find((x) => x.relname === t && x.attname === c);
    expect(col('feed_posts', 'store_id')).toEqual(expect.objectContaining({ type: 'uuid', attnotnull: false }));
    expect(col('feed_posts', 'image_urls')).toEqual(expect.objectContaining({ type: 'jsonb', attnotnull: true, atthasdef: true }));
    expect(col('feed_posts', 'removed_by_admin')).toEqual(expect.objectContaining({ type: 'boolean', attnotnull: true }));
    expect(col('feed_posts', 'user_id').attnotnull).toBe(false);
    expect(col('feed_comments', 'deleted_at').type).toBe('timestamp with time zone');
    expect(col('feed_comments', 'deleted_by').type).toBe('text');
    expect(s.cols.filter((x) => x.relname === 'feed_reports')).toHaveLength(11);
    expect(s.idx.map((x) => x.indexname)).toEqual(expect.arrayContaining([
      'idx_feed_posts_store', 'idx_feed_post_products_post',
      'feed_reports_one_per_post', 'feed_reports_one_per_comment', 'idx_feed_reports_status']));
    const rls = await pool.query("SELECT relrowsecurity FROM pg_class WHERE oid = 'public.feed_reports'::regclass");
    expect(rls.rows[0].relrowsecurity).toBe(true);
  });

  test('switch rows: feed off and driver_free_month on; the code reads both from their rows', async () => {
    expect(await switches()).toEqual({ feed: false, driver_free_month: true });
    const reader = () => createFeatureSwitches({ query: (sql, p) => pool.query(sql, p), env: {}, log: { warn() {} } });

    expect(await reader().isEnabled('driver_free_month')).toBe(true);
    await setSwitch('driver_free_month', false);
    expect(await reader().isEnabled('driver_free_month')).toBe(false);
    // The Render env value still wins over the row.
    await setSwitch('driver_free_month', true);
    const forcedOff = createFeatureSwitches({ query: (sql, p) => pool.query(sql, p), env: { FEATURE_DRIVER_FREE_MONTH: 'off' }, log: { warn() {} } });
    expect(await forcedOff.isEnabled('driver_free_month')).toBe(false);

    // Feed PR 2: the code knows 'feed' and reads it from its row (off).
    const status = await reader().getStatus();
    expect(status.feed.enabled).toBe(false);
    expect(status.card_payments.enabled).toBe(true);
    expect(await reader().isEnabled('feed')).toBe(false);
    await setSwitch('feed', true);
    expect(await reader().isEnabled('feed')).toBe(true);
    await setSwitch('feed', false);
  });

  test('running the SQL again never overwrites a switch value', async () => {
    await setSwitch('feed', true);
    await setSwitch('driver_free_month', false);
    await runSql(V50, mf.readChecksums()[V50]);
    expect(await switches()).toEqual({ feed: true, driver_free_month: false });
    await setSwitch('feed', false);
    await setSwitch('driver_free_month', true);
  });

  test("today's Feed model still creates customer posts; posts and comments get the new defaults", async () => {
    const post = await customerPost();
    expect(post).toEqual(expect.objectContaining({ user_id: userId, store_id: null, removed_by_admin: false }));
    expect(post.image_urls).toEqual([]);
    const comment = await addComment(post.id, otherUserId, `${tag} nice`);
    const row = (await pool.query('SELECT deleted_at, deleted_by FROM feed_comments WHERE id = $1', [comment.id])).rows[0];
    expect(row).toEqual({ deleted_at: null, deleted_by: null });
  });

  test('a store post is allowed; no author, or a customer and a store, is refused', async () => {
    const p = await storePost();
    expect(p).toEqual(expect.objectContaining({ store_id: storeId, user_id: null }));
    await expect(pool.query(
      `INSERT INTO feed_posts (image_url) VALUES ('https://example.test/none.jpg')`,
    )).rejects.toThrow(/feed_posts_one_author_check/);
    await expect(pool.query(
      `INSERT INTO feed_posts (user_id, store_id, image_url) VALUES ($1, $2, 'https://example.test/both.jpg')`, [userId, storeId],
    )).rejects.toThrow(/feed_posts_one_author_check/);
    await removeStorePosts();
  });

  test('photos: at most 5, and only a JSON array; the store must exist', async () => {
    const five = Array.from({ length: 5 }, (_, i) => `https://example.test/${tag}-p${i}.jpg`);
    expect((await storePost({ photos: five })).image_urls).toHaveLength(5);
    await expect(storePost({ photos: [...five, 'https://example.test/6.jpg'] })).rejects.toThrow(/feed_posts_image_urls_check/);
    await expect(pool.query(
      `INSERT INTO feed_posts (store_id, image_url, image_urls) VALUES ($1, 'x', '{"a": 1}'::jsonb)`, [storeId],
    )).rejects.toThrow(/feed_posts_image_urls_check/);
    await expect(storePost({ storeId: crypto.randomUUID() })).rejects.toThrow(/feed_posts_store_id_fkey/);
    await removeStorePosts();
  });

  test('comment soft delete: both fields or neither, by the author or an admin only', async () => {
    const post = await customerPost();
    const c = await addComment(post.id, otherUserId, `${tag} to remove`);
    await pool.query("UPDATE feed_comments SET deleted_at = NOW(), deleted_by = 'admin' WHERE id = $1", [c.id]);
    await expect(pool.query("UPDATE feed_comments SET deleted_by = 'author', deleted_at = NULL WHERE id = $1", [c.id]))
      .rejects.toThrow(/feed_comments_deleted_check/);
    await expect(pool.query("UPDATE feed_comments SET deleted_by = 'someone' WHERE id = $1", [c.id]))
      .rejects.toThrow(/feed_comments_deleted_check/);
    await pool.query('DELETE FROM feed_comments WHERE id = $1', [c.id]);
  });

  test('reports: one per person per post and per comment; status, reason and details are checked', async () => {
    const post = await customerPost();
    const c1 = await addComment(post.id, otherUserId, `${tag} c1`);
    const c2 = await addComment(post.id, otherUserId, `${tag} c2`);
    const report = (commentId, reason = 'spam', details = null) => pool.query(
      'INSERT INTO feed_reports (post_id, comment_id, reporter_id, reason, details) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [post.id, commentId, userId, reason, details],
    );
    const r = (await report(null)).rows[0];
    expect(r.status).toBe('pending');
    await expect(report(null)).rejects.toThrow(/feed_reports_one_per_post/);
    await report(c1.id);
    await report(c2.id);
    await expect(report(c1.id)).rejects.toThrow(/feed_reports_one_per_comment/);
    await expect(pool.query("UPDATE feed_reports SET status = 'closed' WHERE id = $1", [r.id])).rejects.toThrow(/feed_reports_status_check/);
    await expect(report(null, '')).rejects.toThrow(/feed_reports_reason_check/);
    await expect(report(null, 'x'.repeat(51))).rejects.toThrow(/feed_reports_reason_check/);
    await expect(report(null, 'other', 'y'.repeat(1001))).rejects.toThrow(/feed_reports_details_check/);
    await pool.query('DELETE FROM feed_reports WHERE post_id = $1', [post.id]);
  });

  test('the SQL itself is idempotent: running it again changes nothing', async () => {
    const before = await snapshot();
    const ledgerBefore = await ledger();
    await runSql(V50, mf.readChecksums()[V50]);
    expect(await snapshot()).toEqual(before);
    expect(await ledger()).toEqual(ledgerBefore);
  });

  test('a wrong file_sha is refused and changes nothing', async () => {
    const before = await snapshot();
    await expect(runSql(V50, 'f'.repeat(64))).rejects.toThrow(/different sha256 for v50/);
    expect(await snapshot()).toEqual(before);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V50]);
  });

  test('skip rule: every recorded file is skipped; a different recorded sha is refused', async () => {
    for (const m of mf.listMigrations()) {
      const out = await apply(m.fileName);
      expect(out.skipped).toBe(true);
    }
    const real = (await ledger()).sha256;
    await pool.query('UPDATE public.schema_migrations_ledger SET sha256 = $2 WHERE version = $1', ['v50', 'e'.repeat(64)]);
    try {
      await expect(apply(V50)).rejects.toThrow(/ledger records a different sha256 for v50/);
    } finally {
      await pool.query('UPDATE public.schema_migrations_ledger SET sha256 = $2 WHERE version = $1', ['v50', real]);
    }
  });

  test("the v44 trap: v44's own SQL, re-run, fails on the 10 switch rows; the skip rule never re-runs it", async () => {
    await expect(runSql(V44, mf.readChecksums()[V44])).rejects.toThrow(/exactly the 8 known keys/);
    expect((await apply(V44)).skipped).toBe(true);
  });

  test('the rollback refuses while v50 is in use, then restores the pre-v50 schema; v50 applies again', async () => {
    const before = await switches();
    expect(before).toEqual({ feed: false, driver_free_month: true });

    // A store post.
    await storePost();
    await expect(rollbackV50()).rejects.toThrow(/1 store post\(s\) exist/);
    await removeStorePosts();

    // A removed comment.
    const post = await customerPost();
    const c = await addComment(post.id, otherUserId, `${tag} gone`);
    await pool.query("UPDATE feed_comments SET deleted_at = NOW(), deleted_by = 'author' WHERE id = $1", [c.id]);
    await expect(rollbackV50()).rejects.toThrow(/1 removed comment\(s\) would be shown again/);
    await pool.query('DELETE FROM feed_comments WHERE id = $1', [c.id]);

    // A report.
    await pool.query('INSERT INTO feed_reports (post_id, reporter_id, reason) VALUES ($1, $2, $3)', [post.id, otherUserId, 'spam']);
    await expect(rollbackV50()).rejects.toThrow(/1 Feed report\(s\) would be lost/);
    await pool.query('DELETE FROM feed_reports WHERE post_id = $1', [post.id]);

    // The free month switched off.
    await setSwitch('driver_free_month', false);
    await expect(rollbackV50()).rejects.toThrow(/driver_free_month is switched off/);
    await setSwitch('driver_free_month', true);

    // Nothing was changed by the refusals.
    expect(await hasTable('feed_reports')).toBe(true);
    expect(await ledger()).not.toBeNull();

    await rollbackV50();
    expect(await hasTable('feed_reports')).toBe(false);
    expect(await ledger()).toBeNull();
    expect(await switches()).toEqual({});
    const s = await snapshot();
    expect(s.cols.find((x) => x.relname === 'feed_posts' && x.attname === 'user_id').attnotnull).toBe(true);
    expect(s.cols.filter((x) => x.relname === 'feed_posts').map((x) => x.attname)).not.toEqual(expect.arrayContaining(['store_id']));
    expect(s.cols.filter((x) => x.relname === 'feed_comments').map((x) => x.attname)).not.toContain('deleted_at');
    const chk = s.cons.find((x) => x.conname === 'feature_switches_key_check').def;
    expect(chk).not.toMatch(/'feed'|'driver_free_month'/);
    expect(s.idx.map((x) => x.indexname)).not.toEqual(expect.arrayContaining(['idx_feed_posts_store']));
    // The customer post survived.
    expect((await pool.query('SELECT 1 FROM feed_posts WHERE id = $1', [post.id])).rows).toHaveLength(1);

    // And v50 applies again (not skipped: its ledger row is gone).
    const again = await apply(V50);
    expect(again.skipped).toBeUndefined();
    expect(await hasTable('feed_reports')).toBe(true);
    expect(await switches()).toEqual({ feed: false, driver_free_month: true });
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V50]);
  });
});
