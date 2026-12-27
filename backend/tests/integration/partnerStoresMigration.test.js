'use strict';
/**
 * tests/integration/partnerStoresMigration.test.js
 *
 * v54 (partner stores Stage 0 PR 3), against a real Postgres.
 *
 * One new column, three new tables, one widened CHECK and two seeded rows.
 * No application code reads any of it yet -- PR 4 is the first that does --
 * so what this suite proves is the migration contract itself plus the
 * database-level invariants the later PRs are going to lean on:
 *
 *   - stores.is_flash_owned exists, defaults false, and is true for EXACTLY
 *     the Flash Closet row. That flag is how every later PR tells Flash's own
 *     stock from a partner store's, so "the seed went to the right row" is
 *     the single most load-bearing fact in the file;
 *   - a store can have AT MOST ONE active subaccount, enforced by the
 *     database rather than by controller discipline -- two concurrent bank
 *     changes cannot both commit and leave a later split picking whichever
 *     active row it read first;
 *   - a subaccount code belongs to EXACTLY ONE store, active or superseded,
 *     so a split built from a code can never pay the wrong shop;
 *   - a Paystack refund id is recorded as owed ONCE, so a retried webhook
 *     cannot double what a store is asked to pay back, while NULLs stay
 *     free (the id is NULL until Paystack has issued the refund);
 *   - a store accepts a version of the agreement once, and a NEW version is a
 *     new row, so publishing v1 cannot inherit anyone's draft-0 acceptance;
 *   - store_refund_recoveries only accepts the four causes and three statuses
 *     the design record names, and a non-positive amount is refused;
 *   - feature_switches accepts 'partner_stores' and still refuses an unknown
 *     key, and the seeded row is OFF.
 *
 * v54 is the newest migration, so LATER is empty. The "rollback refuses while
 * a later migration is recorded" rule is proved by inserting a fake v55
 * ledger row inside a transaction instead, so nothing is left behind.
 */
const fs = require('fs');
const path = require('path');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const MIGRATIONS = path.join(__dirname, '..', '..', 'src', 'db', 'migrations');
const V54 = 'v54_partner_stores.sql';
const ROLLBACK = path.join(MIGRATIONS, 'rollback', 'v54_partner_stores.rollback.sql');
// Migrations after v54: none yet. A new migration adds one line here, and
// v54's rollback then refuses until that one is rolled back first.
const LATER = [];
const rollbackFile = (file) => path.join(MIGRATIONS, 'rollback', file.replace(/\.sql$/, '.rollback.sql'));

// Production's Flash Closet, the one store that is Flash's own. The same id
// is seeded into this database by migrate.js v41.
const FLASH_CLOSET = '91fff27c-c2bb-4f06-8147-c72cb9f8db7a';
const NEW_TABLES = ['store_subaccounts', 'store_agreement_acceptances', 'store_refund_recoveries'];

d('v54 partner stores (local Postgres)', () => {
  let pool;
  let mf;
  let tag;

  const ledger = async () => (await pool.query(
    "SELECT sha256 FROM public.schema_migrations_ledger WHERE version = 'v54'",
  )).rows[0] || null;
  const hasTable = async (t) => (await pool.query(
    'SELECT to_regclass($1) AS r', [`public.${t}`],
  )).rows[0].r !== null;
  const hasColumn = async () => (await pool.query(
    `SELECT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.stores'::regclass AND NOT a.attisdropped
                       AND a.attname = 'is_flash_owned') AS r`,
  )).rows[0].r;
  const switchRow = async () => (await pool.query(
    "SELECT enabled FROM public.feature_switches WHERE key = 'partner_stores'",
  )).rows[0] || null;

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
      const m = await mf.applyMigrationFile(client, V54);
      for (const later of LATER) await mf.applyMigrationFile(client, later.file);
      return m;
    } finally {
      client.release();
    }
  }
  // The file's SQL itself, bypassing the skip rule (as psql in step D runs it).
  const runSql = (sha, extra) => inTransaction(async (client) => {
    if (extra) await client.query(extra);
    return client.query(mf.bindFileSha(fs.readFileSync(path.join(MIGRATIONS, V54), 'utf8'), sha));
  });
  // Exactly as D-Apply.ps1 -Rollback runs it: the whole file in one
  // transaction (later migrations' rollbacks first, newest first).
  const rollbackV54 = () => inTransaction(async (client) => {
    for (const later of [...LATER].reverse()) {
      const recorded = await client.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]);
      if (recorded.rows.length) await client.query(fs.readFileSync(rollbackFile(later.file), 'utf8'));
    }
    return client.query(fs.readFileSync(ROLLBACK, 'utf8'));
  });

  // Columns, constraints, indexes, RLS and policies for one table: equal
  // before and after a re-run means the re-run changed nothing.
  async function tableSnapshot(t) {
    const rel = `public.${t}`;
    const cols = await pool.query(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef,
              pg_get_expr(ad.adbin, ad.adrelid) AS default_expr
         FROM pg_attribute a
         LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`, [rel]);
    const cons = await pool.query(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conrelid = $1::regclass ORDER BY conname`, [rel]);
    const idx = await pool.query(
      `SELECT indexrelid::regclass::text AS name, indisunique, pg_get_indexdef(indexrelid) AS def
         FROM pg_index WHERE indrelid = $1::regclass ORDER BY 1`, [rel]);
    const rls = await pool.query(
      'SELECT relrowsecurity, relforcerowsecurity, relacl FROM pg_class WHERE oid = $1::regclass', [rel]);
    const pol = await pool.query(
      'SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = $1::regclass', [rel]);
    return { cols: cols.rows, cons: cons.rows, idx: idx.rows, rls: rls.rows[0], policies: pol.rows[0].n };
  }

  async function snapshot() {
    const out = {};
    for (const t of NEW_TABLES) out[t] = await tableSnapshot(t);
    out.storesColumn = (await pool.query(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
              pg_get_expr(ad.adbin, ad.adrelid) AS default_expr
         FROM pg_attribute a
         LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE a.attrelid = 'public.stores'::regclass AND a.attname = 'is_flash_owned'`)).rows;
    out.switchCheck = (await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.feature_switches'::regclass AND conname = 'feature_switches_key_check'`)).rows;
    return out;
  }

  // One throwaway partner store per test that needs rows, deleted afterwards.
  async function makeStore(suffix) {
    const r = await pool.query(
      `INSERT INTO public.stores (name, status, is_active) VALUES ($1, 'pending', true) RETURNING id`,
      [`${tag}-${suffix}`]);
    return r.rows[0].id;
  }
  async function makeStoreUser(storeId) {
    const r = await pool.query(
      `INSERT INTO public.store_users (store_id, name, email, password_hash, role)
       VALUES ($1, 'Owner', $2, 'x', 'owner') RETURNING id`,
      [storeId, `${tag}-${storeId.slice(0, 8)}@flash.invalid`]);
    return r.rows[0].id;
  }
  const sub = (storeId, overrides = {}) => {
    const v = {
      subaccount_code: `ACCT_${storeId.slice(0, 8)}`,
      bank_code: '632005',
      bank_name: 'Absa',
      account_last4: '1234',
      account_name: 'Test Shop',
      is_active: true,
      ...overrides,
    };
    return pool.query(
      `INSERT INTO public.store_subaccounts
         (store_id, subaccount_code, bank_code, bank_name, account_last4, account_name, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [storeId, v.subaccount_code, v.bank_code, v.bank_name, v.account_last4, v.account_name, v.is_active]);
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    mf = require('../../src/db/migrationFile');
    tag = `v54-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    // Every row this suite makes, in dependency order. The tag means no other
    // suite's rows can be touched.
    if (await hasTable('store_refund_recoveries').catch(() => false)) {
      await pool.query('DELETE FROM public.store_refund_recoveries WHERE store_id IN (SELECT id FROM public.stores WHERE name LIKE $1)', [`${tag}-%`]).catch(() => {});
    }
    if (await hasTable('store_agreement_acceptances').catch(() => false)) {
      await pool.query('DELETE FROM public.store_agreement_acceptances WHERE store_id IN (SELECT id FROM public.stores WHERE name LIKE $1)', [`${tag}-%`]).catch(() => {});
    }
    if (await hasTable('store_subaccounts').catch(() => false)) {
      await pool.query('DELETE FROM public.store_subaccounts WHERE store_id IN (SELECT id FROM public.stores WHERE name LIKE $1)', [`${tag}-%`]).catch(() => {});
    }
    await pool.query('DELETE FROM public.store_users WHERE store_id IN (SELECT id FROM public.stores WHERE name LIKE $1)', [`${tag}-%`]).catch(() => {});
    await pool.query('DELETE FROM public.stores WHERE name LIKE $1', [`${tag}-%`]).catch(() => {});
  });

  afterAll(async () => {
    if (!pool) return;
    // Never leave the shared test database without v54.
    if (!(await hasColumn().catch(() => true))) await apply().catch(() => {});
    const own = await ledger().catch(() => null);
    const sums = mf.readChecksums();
    if (own && own.sha256 !== sums[V54]) {
      await pool.query(
        "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v54'", [sums[V54]],
      ).catch(() => {});
    }
    await pool.end();
  });

  test('the ledger records the SHA256SUMS hash and all five pieces are in place', async () => {
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V54]);
    expect(await hasColumn()).toBe(true);
    for (const t of NEW_TABLES) expect(await hasTable(t)).toBe(true);
    expect(await switchRow()).toEqual({ enabled: false });
  });

  test('stores.is_flash_owned: boolean, NOT NULL, defaults false', async () => {
    const s = await snapshot();
    expect(s.storesColumn).toEqual([
      { attname: 'is_flash_owned', type: 'boolean', attnotnull: true, default_expr: 'false' },
    ]);
  });

  test('ONLY Flash Closet is flash-owned, and a new store is not', async () => {
    const owned = await pool.query('SELECT id FROM public.stores WHERE is_flash_owned ORDER BY id');
    expect(owned.rows.map((r) => r.id)).toEqual([FLASH_CLOSET]);
    const fresh = await makeStore('not-owned');
    expect((await pool.query('SELECT is_flash_owned FROM public.stores WHERE id = $1', [fresh])).rows[0])
      .toEqual({ is_flash_owned: false });
  });

  test('the three new tables: RLS on, no FORCE, no policies, nothing granted (rule 9)', async () => {
    for (const t of NEW_TABLES) {
      const s = await tableSnapshot(t);
      expect({ table: t, rls: s.rls.relrowsecurity, force: s.rls.relforcerowsecurity, policies: s.policies })
        .toEqual({ table: t, rls: true, force: false, policies: 0 });
      // A NULL relacl is the default: owner only. anon and authenticated do
      // not exist in this database, so the migration's own in-transaction
      // proof is what covers them in production; this asserts the thing that
      // is checkable here -- that the file granted nobody anything.
      expect({ table: t, acl: s.rls.relacl }).toEqual({ table: t, acl: null });
    }
  });

  test('store_subaccounts has the expected shape and indexes', async () => {
    const s = await tableSnapshot('store_subaccounts');
    expect(s.cols.map((c) => [c.attname, c.type, c.attnotnull])).toEqual([
      ['id', 'uuid', true],
      ['store_id', 'uuid', true],
      ['subaccount_code', 'text', true],
      ['bank_code', 'text', true],
      ['bank_name', 'text', false],
      ['account_last4', 'text', true],
      ['account_name', 'text', true],
      ['is_active', 'boolean', true],
      ['created_by', 'uuid', false],
      ['created_at', 'timestamp with time zone', true],
      ['updated_at', 'timestamp with time zone', true],
    ]);
    expect(s.cons.map((c) => c.contype).sort()).toEqual(['c', 'c', 'c', 'f', 'f', 'p']);
    expect(s.idx.map((i) => i.name)).toEqual([
      'idx_store_subaccounts_code',
      'idx_store_subaccounts_one_active',
      'idx_store_subaccounts_store_created',
      'store_subaccounts_pkey',
    ]);
    const oneActive = s.idx.find((i) => i.name === 'idx_store_subaccounts_one_active');
    expect(oneActive.indisunique).toBe(true);
    expect(oneActive.def).toContain('WHERE is_active');
    // The code index is UNIQUE over EVERY row: a partial one would let a
    // superseded row's code be claimed by another store.
    const code = s.idx.find((i) => i.name === 'idx_store_subaccounts_code');
    expect(code.indisunique).toBe(true);
    expect(code.def).not.toContain('WHERE');
  });

  test('a store can have at most ONE active subaccount, enforced by the database', async () => {
    const storeId = await makeStore('one-active');
    await sub(storeId);
    await expect(sub(storeId, { subaccount_code: 'ACCT_second' }))
      .rejects.toThrow(/idx_store_subaccounts_one_active/);

    // Superseding it is the supported path: deactivate, then insert.
    await pool.query('UPDATE public.store_subaccounts SET is_active = false WHERE store_id = $1', [storeId]);
    await sub(storeId, { subaccount_code: 'ACCT_second' });
    const rows = await pool.query(
      'SELECT subaccount_code, is_active FROM public.store_subaccounts WHERE store_id = $1 ORDER BY created_at', [storeId]);
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.filter((r) => r.is_active)).toHaveLength(1);
    // The superseded row is kept, never deleted: "which account did this
    // store's money settle to in March" must stay answerable.
    expect(rows.rows.map((r) => r.subaccount_code)).toContain(`ACCT_${storeId.slice(0, 8)}`);
  });

  test('a subaccount code belongs to exactly ONE store, active or superseded', async () => {
    const a = await makeStore('code-a');
    const b = await makeStore('code-b');
    const shared = `ACCT_${tag.slice(-6)}_shared`;
    await sub(a, { subaccount_code: shared });

    // The failure this stops: store B's sales settling into store A's bank
    // account, because a split is built from the code alone.
    await expect(sub(b, { subaccount_code: shared }))
      .rejects.toThrow(/idx_store_subaccounts_code/);

    // Superseding A's row does NOT release the code -- the index is global,
    // not WHERE is_active, so the superseded row still holds it.
    await pool.query('UPDATE public.store_subaccounts SET is_active = false WHERE store_id = $1', [a]);
    await expect(sub(b, { subaccount_code: shared }))
      .rejects.toThrow(/idx_store_subaccounts_code/);
    // B can of course register its own code.
    await sub(b, { subaccount_code: `${shared}_b` });
    expect((await pool.query(
      'SELECT count(*)::int AS n FROM public.store_subaccounts WHERE subaccount_code = $1', [shared],
    )).rows[0].n).toBe(1);
  });

  test('two stores may each have an active subaccount', async () => {
    const a = await makeStore('two-a');
    const b = await makeStore('two-b');
    await sub(a);
    await sub(b);
    expect((await pool.query(
      'SELECT count(*)::int AS n FROM public.store_subaccounts WHERE is_active AND store_id = ANY($1::uuid[])', [[a, b]],
    )).rows[0].n).toBe(2);
  });

  test('account_last4 must be exactly four digits, and the codes are length-capped', async () => {
    const storeId = await makeStore('checks');
    for (const bad of ['123', '12345', 'abcd', '']) {
      await expect(sub(storeId, { account_last4: bad }))
        .rejects.toThrow(/store_subaccounts_account_last4_check/);
    }
    await expect(sub(storeId, { subaccount_code: 'A'.repeat(101) }))
      .rejects.toThrow(/store_subaccounts_subaccount_code_check/);
    await expect(sub(storeId, { account_name: '' }))
      .rejects.toThrow(/store_subaccounts_account_name_check/);
    // The full account number is deliberately not storable: there is no column.
    expect((await tableSnapshot('store_subaccounts')).cols.map((c) => c.attname))
      .not.toContain('account_number');
  });

  test('a subaccount must point at a real store', async () => {
    await expect(sub('00000000-0000-4000-8000-000000000000'))
      .rejects.toThrow(/store_subaccounts_store_id_fkey/);
  });

  test('an agreement is accepted once per version, and a new version is a new row', async () => {
    const storeId = await makeStore('agreement');
    const userId = await makeStoreUser(storeId);
    const accept = (version) => pool.query(
      'INSERT INTO public.store_agreement_acceptances (store_id, accepted_by, version) VALUES ($1, $2, $3)',
      [storeId, userId, version]);

    await accept('draft-0');
    await expect(accept('draft-0')).rejects.toThrow(/store_agreement_acceptances_store_id_version_key/);
    // Publishing v1 does not inherit the draft-0 acceptance: it is a new row,
    // which is the whole reason a version string is recorded, not a boolean.
    await accept('v1');
    expect((await pool.query(
      'SELECT version FROM public.store_agreement_acceptances WHERE store_id = $1 ORDER BY version', [storeId],
    )).rows.map((r) => r.version)).toEqual(['draft-0', 'v1']);
    await expect(accept('')).rejects.toThrow(/store_agreement_acceptances_version_check/);
  });

  test('an acceptance always names the person who accepted', async () => {
    const storeId = await makeStore('acceptance-nulls');
    await expect(pool.query(
      'INSERT INTO public.store_agreement_acceptances (store_id, version) VALUES ($1, $2)', [storeId, 'draft-0'],
    )).rejects.toThrow(/null value in column "accepted_by"/);
  });

  test('store_refund_recoveries takes only the four causes and three statuses', async () => {
    const storeId = await makeStore('recovery');
    const order = await pool.query(
      `INSERT INTO public.orders (order_number, status, delivery_mode, subtotal, delivery_fee, total, store_id)
       VALUES ($1, 'created', 'fleet', 100, 90, 190, $2) RETURNING id`,
      [`${tag}-ORDER`, storeId]);
    const orderId = order.rows[0].id;
    const row = (overrides = {}) => {
      const v = { amount: 190, cause: 'refund', status: 'owed', ...overrides };
      return pool.query(
        'INSERT INTO public.store_refund_recoveries (order_id, store_id, amount, cause, status) VALUES ($1, $2, $3, $4, $5)',
        [orderId, storeId, v.amount, v.cause, v.status]);
    };

    for (const cause of ['refund', 'partial_refund', 'return', 'chargeback']) await row({ cause });
    for (const status of ['owed', 'recovered', 'written_off']) await row({ status });
    await expect(row({ cause: 'something_else' })).rejects.toThrow(/store_refund_recoveries_cause_check/);
    await expect(row({ status: 'deducted' })).rejects.toThrow(/store_refund_recoveries_status_check/);
    await expect(row({ amount: 0 })).rejects.toThrow(/store_refund_recoveries_amount_check/);
    await expect(row({ amount: -5 })).rejects.toThrow(/store_refund_recoveries_amount_check/);
    // Several events on one order is the point: a partial refund now and a
    // chargeback later are two records, not one.
    expect((await pool.query(
      'SELECT count(*)::int AS n FROM public.store_refund_recoveries WHERE order_id = $1', [orderId],
    )).rows[0].n).toBe(7);
    // Nothing is deducted anywhere: this table has no link to a wallet, a
    // payout or a settlement, and status is the only thing that ever moves.
    expect((await tableSnapshot('store_refund_recoveries')).cols.map((c) => c.attname)).toEqual([
      'id', 'order_id', 'store_id', 'amount', 'cause', 'status',
      'paystack_refund_id', 'resolved_at', 'admin_notes', 'created_at', 'updated_at',
    ]);

    await pool.query('DELETE FROM public.store_refund_recoveries WHERE order_id = $1', [orderId]);
    await pool.query('DELETE FROM public.orders WHERE id = $1', [orderId]);
  });

  test('a Paystack refund is recorded as owed ONCE, and NULLs are still allowed', async () => {
    const storeId = await makeStore('refund-id');
    const order = await pool.query(
      `INSERT INTO public.orders (order_number, status, delivery_mode, subtotal, delivery_fee, total, store_id)
       VALUES ($1, 'created', 'fleet', 100, 90, 190, $2) RETURNING id`,
      [`${tag}-ORDER-RID`, storeId]);
    const orderId = order.rows[0].id;
    const row = (refundId) => pool.query(
      `INSERT INTO public.store_refund_recoveries (order_id, store_id, amount, cause, status, paystack_refund_id)
       VALUES ($1, $2, 100, 'refund', 'owed', $3)`,
      [orderId, storeId, refundId]);

    const rid = `RFND_${tag.slice(-6)}`;
    await row(rid);
    // The failure this stops: Paystack retries a webhook until it is
    // acknowledged, and a retry must not double what the store owes.
    await expect(row(rid)).rejects.toThrow(/idx_store_refund_recoveries_refund_id/);

    // NULL is still allowed many times over: the id is NULL until Paystack
    // has actually issued the refund, and several rows may be waiting.
    await row(null);
    await row(null);
    await row(null);
    const rows = await pool.query(
      'SELECT paystack_refund_id FROM public.store_refund_recoveries WHERE order_id = $1', [orderId]);
    expect(rows.rows).toHaveLength(4);
    expect(rows.rows.filter((r) => r.paystack_refund_id === null)).toHaveLength(3);

    // A different refund id on the same order is a separate record.
    await row(`${rid}_2`);
    expect((await pool.query(
      'SELECT count(*)::int AS n FROM public.store_refund_recoveries WHERE order_id = $1', [orderId],
    )).rows[0].n).toBe(5);

    const idx = (await tableSnapshot('store_refund_recoveries')).idx;
    expect(idx.map((i) => i.name)).toEqual([
      'idx_store_refund_recoveries_order',
      'idx_store_refund_recoveries_refund_id',
      'idx_store_refund_recoveries_store_status',
      'store_refund_recoveries_pkey',
    ]);
    const unique = idx.find((i) => i.name === 'idx_store_refund_recoveries_refund_id');
    expect(unique.indisunique).toBe(true);
    expect(unique.def).toContain('WHERE (paystack_refund_id IS NOT NULL)');

    await pool.query('DELETE FROM public.store_refund_recoveries WHERE order_id = $1', [orderId]);
    await pool.query('DELETE FROM public.orders WHERE id = $1', [orderId]);
  });

  test('feature_switches now allows partner_stores and still refuses an unknown key', async () => {
    const def = (await snapshot()).switchCheck[0].def;
    for (const k of ['card_payments', 'new_orders', 'cash_orders', 'driver_payouts', 'store_portal_writes',
      'signups', 'premium', 'boosts', 'feed', 'driver_free_month', 'partner_stores']) {
      expect(def).toContain(`'${k}'`);
    }
    await expect(pool.query(
      "INSERT INTO public.feature_switches (key, enabled) VALUES ('not_a_switch', false)",
    )).rejects.toThrow(/feature_switches_key_check/);
    // And the seeded row is OFF. PR 4 makes it fail closed in code as well.
    expect((await switchRow()).enabled).toBe(false);
  });

  test('re-running the SQL changes nothing and leaves one ledger row', async () => {
    const before = await snapshot();
    await runSql(mf.readChecksums()[V54]);
    expect(await snapshot()).toEqual(before);
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.schema_migrations_ledger WHERE version = 'v54'",
    )).rows[0].n).toBe(1);
  });

  test('a wrong file_sha is refused and changes nothing', async () => {
    const before = await snapshot();
    await expect(runSql('f'.repeat(64))).rejects.toThrow(/the ledger already records a different sha256 for v54/);
    expect(await snapshot()).toEqual(before);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V54]);
  });

  test('a table of another shape is refused, never silently skipped', async () => {
    await expect(runSql(mf.readChecksums()[V54], `
      DROP TABLE public.store_subaccounts;
      DELETE FROM public.schema_migrations_ledger WHERE version = 'v54';
      CREATE TABLE public.store_subaccounts (id uuid PRIMARY KEY, store_id uuid NOT NULL);
    `)).rejects.toThrow(/public\.store_subaccounts exists with an unexpected shape/);
    expect(await hasTable('store_subaccounts')).toBe(true);
    expect((await tableSnapshot('store_subaccounts')).cols).toHaveLength(11);
  });

  test('applyMigrationFile skips a file the ledger already records, and refuses a changed one', async () => {
    const m = await apply();
    expect(m.skipped).toBe(true);
    await pool.query(
      "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v54'", ['a'.repeat(64)]);
    await expect(apply()).rejects.toThrow(/the ledger records a different sha256 for v54/);
    await pool.query(
      "UPDATE public.schema_migrations_ledger SET sha256 = $1 WHERE version = 'v54'", [mf.readChecksums()[V54]]);
    expect((await apply()).skipped).toBe(true);
  });

  test('the rollback refuses while a later migration is recorded', async () => {
    // There is no v55 yet, so the rule is proved with a fake ledger row inside
    // a transaction that always rolls back -- nothing is left behind.
    await expect(inTransaction(async (client) => {
      await client.query("INSERT INTO public.schema_migrations_ledger (version, sha256) VALUES ('v55', $1)", ['b'.repeat(64)]);
      return client.query(fs.readFileSync(ROLLBACK, 'utf8'));
    })).rejects.toThrow(/v54 rollback: the ledger records migrations after v54/);
    expect(await hasColumn()).toBe(true);
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V54]);
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.schema_migrations_ledger WHERE version = 'v55'",
    )).rows[0].n).toBe(0);
  });

  test('the rollback undoes all five pieces even with rows in them; a second one is refused; v54 applies again', async () => {
    const storeId = await makeStore('rollback');
    await sub(storeId);
    const before = await snapshot();

    await rollbackV54();
    for (const t of NEW_TABLES) expect(await hasTable(t)).toBe(false);
    expect(await hasColumn()).toBe(false);
    expect(await switchRow()).toBeNull();
    expect(await ledger()).toBeNull();
    // The ten-key CHECK is back, so an attempt to seed the key again fails.
    await expect(pool.query(
      "INSERT INTO public.feature_switches (key, enabled) VALUES ('partner_stores', false)",
    )).rejects.toThrow(/feature_switches_key_check/);
    // Deliberately no row guard: once Stage 0 is live rows always exist, and
    // a rollback that could never run would be no rollback.
    await expect(rollbackV54()).rejects.toThrow(/v54 rollback: the ledger has no v54 row/);

    const m = await apply();
    expect(m.skipped).toBeUndefined();
    expect(await hasColumn()).toBe(true);
    expect(await switchRow()).toEqual({ enabled: false });
    expect((await ledger()).sha256).toBe(mf.readChecksums()[V54]);
    expect(await snapshot()).toEqual(before);
    // Flash Closet is flash-owned again after the re-apply.
    expect((await pool.query('SELECT is_flash_owned FROM public.stores WHERE id = $1', [FLASH_CLOSET])).rows[0])
      .toEqual({ is_flash_owned: true });
  });
});
