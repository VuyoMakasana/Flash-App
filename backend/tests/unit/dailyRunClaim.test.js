'use strict';

// FI-349 — the at-most-once-per-SAST-day claim (alert centre Stage A PR 3).
//
// The bug this pins: cronRunner.dueForCatchUp() returns every daily job whose
// SAST time has passed, on every start, so a deploy re-runs them. In
// production on 2026-12-24 the 06:56 wallet/refund reconciliation emailed its
// mismatch alert again at 13:33 and 19:17 SAST. These tests prove the claim
// stops the second and third send, and that a BROKEN claim stops the job
// rather than letting it run unclaimed.

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  connect: jest.fn(),
  on: jest.fn(),
  end: jest.fn(),
}));

const pool = require('../../src/config/database');
const dailyRunService = require('../../src/services/dailyRunService');
const DailyJobRun = require('../../src/models/DailyJobRun');

// 2026-12-26 10:00 UTC = 12:00 SAST, comfortably inside one SAST day.
const MIDDAY = new Date('2026-12-26T10:00:00.000Z');

describe('the daily-run claim', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  test('the winner gets the day: one row back means claimed', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ sast_date: '2026-12-26' }], rowCount: 1 });

    const result = await dailyRunService.claimToday('evening-digest', MIDDAY);

    expect(result).toEqual({ claimed: true, sastDate: '2026-12-26', failed: false });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('ON CONFLICT (job_name, sast_date) DO NOTHING');
    expect(sql).toContain('RETURNING sast_date');
    expect(params).toEqual(['evening-digest', '2026-12-26']);
  });

  test('the loser gets nothing back and does not run', async () => {
    // ON CONFLICT DO NOTHING: the insert did not happen, so no row returns.
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const result = await dailyRunService.claimToday('evening-digest', MIDDAY);

    expect(result.claimed).toBe(false);
    expect(result.failed).toBe(false);
  });

  test('a database error means the job does NOT run, and nothing throws', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection terminated unexpectedly'));

    const result = await dailyRunService.claimToday('evening-digest', MIDDAY);

    expect(result).toEqual({ claimed: false, sastDate: '2026-12-26', failed: true });
  });

  test('the table missing after a v53 rollback also means do not run', async () => {
    const missing = Object.assign(new Error('relation "public.daily_job_runs" does not exist'), { code: '42P01' });
    pool.query.mockRejectedValueOnce(missing);

    const result = await dailyRunService.claimToday('evening-digest', MIDDAY);

    expect(result.claimed).toBe(false);
    expect(result.failed).toBe(true);
  });

  test('the claim uses the SAST day, not the UTC day, at the boundary', async () => {
    // 22:30 UTC on the 26th is already 00:30 SAST on the 27th.
    pool.query.mockResolvedValue({ rows: [{ sast_date: '2026-12-27' }], rowCount: 1 });

    const result = await dailyRunService.claimToday('evening-digest', new Date('2026-12-26T22:30:00.000Z'));

    expect(result.sastDate).toBe('2026-12-27');
    expect(pool.query.mock.calls[0][1]).toEqual(['evening-digest', '2026-12-27']);
  });

  test('nothing it logs carries personal data', async () => {
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await dailyRunService.claimToday('evening-digest', MIDDAY);
    pool.query.mockRejectedValueOnce(new Error('boom'));
    await dailyRunService.claimToday('wallet-and-refund-reconciliation', MIDDAY);

    const logged = [...console.log.mock.calls, ...console.warn.mock.calls, ...console.error.mock.calls]
      .flat().join('\n');
    expect(logged).not.toMatch(/@/);
    expect(logged).not.toMatch(/\+?\d{9,}/);
  });

  describe('releasing a claim', () => {
    test('deletes exactly one job and day, by the full primary key', async () => {
      pool.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });

      const deleted = await dailyRunService.releaseToday('evening-digest', '2026-12-26');

      expect(deleted).toBe(1);
      const [sql, params] = pool.query.mock.calls[0];
      expect(sql).toContain('DELETE FROM public.daily_job_runs');
      expect(sql).toContain('WHERE job_name = $1 AND sast_date = $2');
      expect(params).toEqual(['evening-digest', '2026-12-26']);
    });

    test('a failed release leaves the claim standing rather than throwing', async () => {
      pool.query.mockRejectedValueOnce(new Error('deadlock detected'));

      await expect(dailyRunService.releaseToday('evening-digest', '2026-12-26')).resolves.toBe(0);
    });
  });

  describe('the model itself', () => {
    test('claim() is a single statement — no read-then-write', async () => {
      pool.query.mockResolvedValueOnce({ rows: [{ sast_date: '2026-12-26' }], rowCount: 1 });

      await DailyJobRun.claim('evening-digest', '2026-12-26');

      expect(pool.query).toHaveBeenCalledTimes(1);
      expect(pool.query.mock.calls[0][0]).not.toMatch(/SELECT/i);
      expect(pool.query.mock.calls[0][0]).not.toMatch(/FOR UPDATE/i);
    });

    test('findRun() returns the time the day was claimed, or null', async () => {
      const at = new Date('2026-12-26T04:56:00.000Z');
      pool.query.mockResolvedValueOnce({ rows: [{ ran_at: at }], rowCount: 1 });
      await expect(DailyJobRun.findRun('wallet-and-refund-reconciliation', '2026-12-26')).resolves.toBe(at);

      pool.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      await expect(DailyJobRun.findRun('wallet-and-refund-reconciliation', '2026-12-26')).resolves.toBeNull();
    });
  });
});
