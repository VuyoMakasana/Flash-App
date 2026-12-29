'use strict';
/**
 * tests/integration/eveningDigestCounts.test.js
 *
 * The 19:30 evening digest against a REAL local Postgres (alert centre
 * Stage A PR 3). Two things an emulated pool cannot prove:
 *
 *   1. THE CLAIM IS ATOMIC. Two concurrent transactions both run the
 *      ON CONFLICT DO NOTHING insert; exactly one gets a row back. That is
 *      the whole of FI-349's fix, and a mock cannot test a race.
 *
 *   2. THE SAST DAY BOUNDARY IS RIGHT. This schema mixes timestamptz with
 *      timestamp-without-zone columns holding UTC digits, and the two need
 *      different expressions. 22:30 UTC is already 00:30 SAST the NEXT day,
 *      so a row written then must count towards tomorrow, not today. Getting
 *      this wrong would silently misfile every order placed after 22:00 SAST.
 *
 * Every row it writes is removed again, and the claim rows it takes are
 * released, so the shared test database is left exactly as it was found.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * isn't a local database).
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('the evening digest against a real database', () => {
  let pool;
  let DailyJobRun;
  let DigestStats;
  let dailyRunService;

  // Two instants that fall on DIFFERENT SAST days but the SAME UTC day.
  const EVENING_UTC = '2026-06-10T21:30:00.000Z'; // 23:30 SAST on the 10th
  const LATE_UTC = '2026-06-10T22:30:00.000Z';    // 00:30 SAST on the 11th
  const SAST_DAY_1 = '2026-06-10';
  const SAST_DAY_2 = '2026-06-11';

  const JOB = 'test-evening-digest-claim';
  const createdOrderIds = [];
  const createdStoreIds = [];

  beforeAll(() => {
    pool = require('../../src/config/database');
    DailyJobRun = require('../../src/models/DailyJobRun');
    DigestStats = require('../../src/models/DigestStats');
    dailyRunService = require('../../src/services/dailyRunService');
  });

  afterAll(async () => {
    if (createdOrderIds.length) {
      await pool.query('DELETE FROM order_cancellations WHERE order_id = ANY($1::uuid[])', [createdOrderIds]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]);
    }
    if (createdStoreIds.length) {
      await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [createdStoreIds]);
    }
    await pool.query('DELETE FROM public.daily_job_runs WHERE job_name LIKE $1', ['test-%']);
    await pool.end();
  });

  // ─── 1. The claim ────────────────────────────────────────────────────────

  describe('claiming a SAST day', () => {
    afterEach(async () => {
      await pool.query('DELETE FROM public.daily_job_runs WHERE job_name LIKE $1', ['test-%']);
    });

    test('the first claim wins and the second gets nothing', async () => {
      await expect(DailyJobRun.claim(JOB, SAST_DAY_1)).resolves.toBe(true);
      await expect(DailyJobRun.claim(JOB, SAST_DAY_1)).resolves.toBe(false);
    });

    test('TWO CONCURRENT claims: exactly one wins', async () => {
      const a = await pool.connect();
      const b = await pool.connect();
      const sql = `INSERT INTO public.daily_job_runs (job_name, sast_date)
                   VALUES ($1, $2)
                   ON CONFLICT (job_name, sast_date) DO NOTHING
                   RETURNING sast_date`;
      try {
        await a.query('BEGIN');
        await b.query('BEGIN');

        // A inserts first but does not commit. B's identical insert must
        // block on the uncommitted key rather than duplicate it.
        const first = await a.query(sql, [JOB, SAST_DAY_1]);
        const pending = b.query(sql, [JOB, SAST_DAY_1]);
        await a.query('COMMIT');
        const second = await pending;
        await b.query('COMMIT');

        expect(first.rowCount + second.rowCount).toBe(1);
        expect(first.rowCount).toBe(1);
        expect(second.rowCount).toBe(0);
      } finally {
        a.release();
        b.release();
      }

      const rows = await pool.query(
        'SELECT count(*)::int AS n FROM public.daily_job_runs WHERE job_name = $1 AND sast_date = $2',
        [JOB, SAST_DAY_1],
      );
      expect(rows.rows[0].n).toBe(1);
    });

    test('a different SAST day is a different claim', async () => {
      await expect(DailyJobRun.claim(JOB, SAST_DAY_1)).resolves.toBe(true);
      await expect(DailyJobRun.claim(JOB, SAST_DAY_2)).resolves.toBe(true);
    });

    test('findRun returns when the day was claimed', async () => {
      await DailyJobRun.claim(JOB, SAST_DAY_1);
      const at = await DailyJobRun.findRun(JOB, SAST_DAY_1);
      expect(at).toBeInstanceOf(Date);
      await expect(DailyJobRun.findRun(JOB, SAST_DAY_2)).resolves.toBeNull();
    });

    test('releasing deletes ONLY that one job and day', async () => {
      await DailyJobRun.claim(JOB, SAST_DAY_1);
      await DailyJobRun.claim(JOB, SAST_DAY_2);
      await DailyJobRun.claim(`${JOB}-other`, SAST_DAY_1);

      await expect(dailyRunService.releaseToday(JOB, SAST_DAY_1)).resolves.toBe(1);

      const left = await pool.query(
        `SELECT job_name, sast_date::text AS sast_date FROM public.daily_job_runs
          WHERE job_name LIKE 'test-%' ORDER BY job_name, sast_date`,
      );
      expect(left.rows).toEqual([
        { job_name: JOB, sast_date: SAST_DAY_2 },
        { job_name: `${JOB}-other`, sast_date: SAST_DAY_1 },
      ]);
    });

    test('releasing a day nobody claimed deletes nothing and does not throw', async () => {
      await expect(dailyRunService.releaseToday(JOB, SAST_DAY_1)).resolves.toBe(0);
    });
  });

  // ─── 2. The SAST day boundary ────────────────────────────────────────────

  describe('the SAST day boundary (22:30 UTC is already tomorrow in SAST)', () => {
    let baseline1;
    let baseline2;

    // orders.created_at is `timestamp WITHOUT time zone` holding UTC digits,
    // so the value is written as the UTC instant and the query has to
    // re-tag it as UTC before converting. A row at 21:30 UTC belongs to the
    // 10th in SAST; one at 22:30 UTC belongs to the 11th.
    const insertOrder = async (createdAtUtc, paymentMethod) => {
      const result = await pool.query(
        `INSERT INTO orders (order_number, subtotal, delivery_fee, total, payment_method, status, created_at)
         VALUES ($1, 100, 50, 150, $2, 'created', $3::timestamptz AT TIME ZONE 'UTC')
         RETURNING id`,
        [`TEST-DIGEST-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, paymentMethod, createdAtUtc],
      );
      createdOrderIds.push(result.rows[0].id);
      return result.rows[0].id;
    };

    beforeAll(async () => {
      // Counted as a delta against whatever the shared database already
      // holds, so the test does not depend on it being empty.
      baseline1 = await DigestStats.ordersPlaced(SAST_DAY_1);
      baseline2 = await DigestStats.ordersPlaced(SAST_DAY_2);
    });

    test('an order at 21:30 UTC counts towards the SAST day it is still in', async () => {
      await insertOrder(EVENING_UTC, 'card');

      const day1 = await DigestStats.ordersPlaced(SAST_DAY_1);
      const day2 = await DigestStats.ordersPlaced(SAST_DAY_2);

      expect(day1.placed - baseline1.placed).toBe(1);
      expect(day1.card - baseline1.card).toBe(1);
      expect(day2.placed - baseline2.placed).toBe(0);
    });

    test('an order at 22:30 UTC counts towards the NEXT SAST day', async () => {
      const before1 = await DigestStats.ordersPlaced(SAST_DAY_1);
      const before2 = await DigestStats.ordersPlaced(SAST_DAY_2);

      await insertOrder(LATE_UTC, 'cash');

      const after1 = await DigestStats.ordersPlaced(SAST_DAY_1);
      const after2 = await DigestStats.ordersPlaced(SAST_DAY_2);

      // This is the assertion that fails if the UTC re-tagging is dropped.
      expect(after1.placed - before1.placed).toBe(0);
      expect(after2.placed - before2.placed).toBe(1);
      expect(after2.cash - before2.cash).toBe(1);
    });

    test('a timestamptz column uses the other expression and lands the same way', async () => {
      const orderId = await insertOrder(EVENING_UTC, 'card');
      const before1 = await DigestStats.cancellations(SAST_DAY_1);
      const before2 = await DigestStats.cancellations(SAST_DAY_2);

      // order_cancellations.created_at IS timestamptz.
      await pool.query(
        `INSERT INTO order_cancellations (order_id, cancelled_by_role, reason, created_at)
         VALUES ($1, 'system', 'no_driver_available_timeout', $2::timestamptz)`,
        [orderId, LATE_UTC],
      );

      const after1 = await DigestStats.cancellations(SAST_DAY_1);
      const after2 = await DigestStats.cancellations(SAST_DAY_2);

      expect(after1.total - before1.total).toBe(0);
      expect(after2.total - before2.total).toBe(1);
      expect(after2.noDriver - before2.noDriver).toBe(1);
    });

    // Stage 0 PR 10 (FI-354). stores.created_at is timestamptz -- checked
    // against information_schema, not assumed -- so storeApplicationsToday
    // uses tzDay(). A shop that applied at 22:30 UTC applied on the NEXT SAST
    // day, which is the assertion that fails if the wrong expression is used.
    test('a shop that applied at 22:30 UTC counts towards the NEXT SAST day', async () => {
      const before1 = await DigestStats.storeApplicationsToday(SAST_DAY_1);
      const before2 = await DigestStats.storeApplicationsToday(SAST_DAY_2);

      const r = await pool.query(
        `INSERT INTO stores (name, status, is_active, owner_name, owner_email, owner_phone, address, created_at)
         VALUES ($1, 'pending', false, 'Boundary Owner', $2, '0800000000', '1 Test Road', $3::timestamptz)
         RETURNING id`,
        [`digest-boundary-${Date.now()}`, `digest-boundary-${Date.now()}@flash.invalid`, LATE_UTC],
      );
      createdStoreIds.push(r.rows[0].id);

      const after1 = await DigestStats.storeApplicationsToday(SAST_DAY_1);
      const after2 = await DigestStats.storeApplicationsToday(SAST_DAY_2);

      expect(after1 - before1).toBe(0);
      expect(after2 - before2).toBe(1);
    });

    test('a shop that applied at 21:30 UTC counts towards the day it is still in', async () => {
      const before1 = await DigestStats.storeApplicationsToday(SAST_DAY_1);
      const before2 = await DigestStats.storeApplicationsToday(SAST_DAY_2);

      const r = await pool.query(
        `INSERT INTO stores (name, status, is_active, owner_name, owner_email, owner_phone, address, created_at)
         VALUES ($1, 'pending', false, 'Boundary Owner', $2, '0800000000', '1 Test Road', $3::timestamptz)
         RETURNING id`,
        [`digest-boundary-e-${Date.now()}`, `digest-boundary-e-${Date.now()}@flash.invalid`, EVENING_UTC],
      );
      createdStoreIds.push(r.rows[0].id);

      expect(await DigestStats.storeApplicationsToday(SAST_DAY_1) - before1).toBe(1);
      expect(await DigestStats.storeApplicationsToday(SAST_DAY_2) - before2).toBe(0);
    });
  });

  // ─── 3. Every counting query actually runs ───────────────────────────────
  //
  // Each method is executed against the real schema. A column renamed or a
  // table missing would throw here, which is the point: the unit suite stubs
  // these, so nothing else proves the SQL is valid against the real tables.

  describe('every counting query is valid against the real schema', () => {
    const shapes = [
      ['ordersPlaced', ['placed', 'card', 'cash', 'reachedReady', 'codeCancelled']],
      ['orderEvents', ['delivered', 'completed', 'escalated', 'stuckAtDelivered']],
      ['cancellations', ['total', 'byCustomer', 'noDriver', 'storeNotAccepted', 'paymentNotCompleted', 'other']],
      ['money', ['cardPayments', 'refundsStarted', 'refundsCompleted']],
      ['reports', ['chatReports', 'feedReports', 'returnsRequested', 'storeApplications', 'driversSuspended']],
      ['digestTier', ['lowRatings', 'driverSignups', 'contactMessages', 'waitlistSignups']],
    ];

    test('storeApplicationsToday returns a number against the real stores table', async () => {
      await expect(DigestStats.storeApplicationsToday(SAST_DAY_1)).resolves.toEqual(expect.any(Number));
    });

    test.each(shapes)('%s returns numbers for every field', async (method, fields) => {
      const result = await DigestStats[method](SAST_DAY_1);
      for (const field of fields) {
        expect(typeof result[field]).toBe('number');
        expect(Number.isFinite(result[field])).toBe(true);
      }
    });

    test('awaitingReturnReview returns a number', async () => {
      await expect(DigestStats.awaitingReturnReview()).resolves.toEqual(expect.any(Number));
    });

    test('activeCatalogueStock returns only stock fields — no name, no price, no id', async () => {
      const rows = await DigestStats.activeCatalogueStock();
      expect(Array.isArray(rows)).toBe(true);
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual(['sizes', 'stock_by_size']);
      }
    });

    test('the wallet check runs against the real wallet tables', async () => {
      const DriverWallet = require('../../src/models/DriverWallet');
      const result = await DriverWallet.findLedgerMismatches();
      expect(typeof result.count).toBe('number');
      expect(typeof result.total).toBe('number');
      expect(Array.isArray(result.rows)).toBe(true);
    });
  });
});
