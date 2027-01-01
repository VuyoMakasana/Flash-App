'use strict';

// L0.3 (#75) / FI-014 regression: production starts through the root
// server.js wrapper, which REQUIRES src/server.js (so require.main !== module)
// and then calls startServer(). Before this fix, requiring the module ran
// createApp() — registering all 16 crons — and startServer() ran createApp()
// again, registering all 16 a second time: every job ran twice.

jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database', () => ({
  query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  connect: jest.fn(),
  on: jest.fn(),
  end: jest.fn(),
}));

const cron = require('node-cron');
const { AWAKE_WINDOW, sastMinutes } = require('../../src/jobs/cronRunner');

const toMinutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

describe('cron registration (FI-014)', () => {
  let server;
  beforeAll(() => {
    server = require('../../src/server');
  });

  test('requiring src/server.js registers no cron job', () => {
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  test('createApp() without the cron option (tests, importers) registers no cron job', () => {
    server.createApp();
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  test('reading the exported app does not register cron jobs either', () => {
    expect(server.app).toBeDefined();
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  test('createApp({ withCronJobs: true }) registers every job exactly once, even if called twice', () => {
    server.createApp({ withCronJobs: true });
    const once = cron.schedule.mock.calls.length;
    // 17 since #118 added the cancelled-order payment safety net as its own
    // job; 18 since G-C added push-receipts; 19 since Stage A PR 3 added the
    // 19:30 evening digest; 20 since partner stores Stage 0 PR 8 added the
    // hourly store-gate-watch; 21 since Stage 0 PR 14 added the Monday
    // store-weekly-email.
    expect(once).toBe(21);
    server.createApp({ withCronJobs: true });
    expect(cron.schedule).toHaveBeenCalledTimes(once);
  });

  test('every job has a unique name, and every daily job is inside the awake window in SAST', () => {
    const jobs = server.cronJobs();
    expect(jobs).toHaveLength(21);
    expect(new Set(jobs.map((j) => j.name)).size).toBe(21);
    const daily = jobs.filter((j) => j.dailyAtSast);
    expect(daily.map((j) => j.name).sort()).toEqual([
      'evening-digest',
      'morning-release',
      'prune-browsing-events',
      'prune-driver-locations',
      'purge-expired-tokens',
      'store-weekly-email',
      'wallet-and-refund-reconciliation',
    ].sort());
    for (const j of daily) {
      expect(j.timezone).toBe('Africa/Johannesburg');
      const m = toMinutes(j.dailyAtSast);
      expect(m).toBeGreaterThanOrEqual(toMinutes(AWAKE_WINDOW.start));
      expect(m).toBeLessThanOrEqual(toMinutes(AWAKE_WINDOW.end));
    }
    // Every other job is an interval job, which runs whenever the process is
    // awake and needs no catch-up. `*/N * * * *` every N minutes, or
    // `0 * * * *` on the hour (store-gate-watch, Stage 0 PR 8) -- what matters
    // is that it has no fixed daily slot that could fall outside the window.
    for (const j of jobs.filter((x) => !x.dailyAtSast)) {
      expect(j.expr).toMatch(/^(\*\/\d+ \* \* \* \*|0 \* \* \* \*)$/);
    }
    expect(typeof sastMinutes).toBe('function');
  });

  // Stage A PR 3. 19:30 is inside the awake window (which ends at 19:45), so
  // dailySast() accepts it; a slot after 19:45 would throw at registration.
  // The catch-up is deliberately NOT vetoed here — the job claims its SAST day
  // in daily_job_runs instead, which also covers the tick racing the catch-up.
  test('the evening digest is registered at 19:30 Africa/Johannesburg, with the catch-up left on', () => {
    const job = server.cronJobs().find((j) => j.name === 'evening-digest');
    expect(job).toBeDefined();
    expect(job.dailyAtSast).toBe('19:30');
    expect(job.timezone).toBe('Africa/Johannesburg');
    expect(job.expr).toBe('30 19 * * *');
    expect(job.hasCatchUpCondition).toBe(false);
  });

  // Stage 0 PR 14. Registered daily at 08:00 and the service itself does
  // nothing unless the SAST day is a Monday, so the shared awake-window and
  // catch-up rules apply to it like every other daily job.
  test('the weekly shop email is registered at 08:00 Africa/Johannesburg', () => {
    const job = server.cronJobs().find((j) => j.name === 'store-weekly-email');
    expect(job).toBeDefined();
    expect(job.dailyAtSast).toBe('08:00');
    expect(job.timezone).toBe('Africa/Johannesburg');
    expect(job.expr).toBe('0 8 * * *');
  });

  test('morning release keeps 07:00 SAST and only catches up during operating hours', () => {
    const job = server.cronJobs().find((j) => j.name === 'morning-release');
    expect(job.dailyAtSast).toBe('07:00');
    expect(job.hasCatchUpCondition).toBe(true);
  });
});
