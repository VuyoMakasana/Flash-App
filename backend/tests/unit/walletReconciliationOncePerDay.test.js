'use strict';

// FI-349, the observed bug: the daily 06:56 SAST wallet/refund reconciliation
// emailed its mismatch alert three times on 2026-12-24 — at 06:56, then at
// 13:33 and 19:17 after two deploys — because the startup catch-up asks
// whether 06:56 has passed, never whether the job already ran today.
//
// This drives the REAL registered cron body, by invoking the tick that
// src/server.js handed to node-cron, so it tests the job as production runs
// it rather than a copy of its logic.

jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database', () => ({
  query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  connect: jest.fn(),
  on: jest.fn(),
  end: jest.fn(),
}));

const cron = require('node-cron');
const dailyRunService = require('../../src/services/dailyRunService');
const DriverWallet = require('../../src/models/DriverWallet');
const alertService = require('../../src/services/alertService');

const RECONCILIATION_EXPR = '56 6 * * *'; // dailySast('06:56')

describe('wallet-and-refund-reconciliation runs at most once per SAST day', () => {
  let tick;

  beforeAll(() => {
    const server = require('../../src/server');
    server.createApp({ withCronJobs: true });
    const call = cron.schedule.mock.calls.find(([expr]) => expr === RECONCILIATION_EXPR);
    expect(call).toBeDefined();
    tick = call[1];
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  test('it claims the SAST day before doing any work', async () => {
    const claim = jest.spyOn(dailyRunService, 'claimToday')
      .mockResolvedValue({ claimed: true, sastDate: '2026-12-26', failed: false });
    jest.spyOn(DriverWallet, 'findLedgerMismatches').mockResolvedValue({ count: 0, total: 0, rows: [] });

    await tick();

    expect(claim).toHaveBeenCalledWith('wallet-and-refund-reconciliation');
  });

  test('a second run on the same day does NOTHING — no query, no alert', async () => {
    jest.spyOn(dailyRunService, 'claimToday')
      .mockResolvedValue({ claimed: false, sastDate: '2026-12-26', failed: false });
    const wallets = jest.spyOn(DriverWallet, 'findLedgerMismatches');
    const raise = jest.spyOn(alertService, 'raise');

    await tick();

    expect(wallets).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
  });

  test('a failed claim also stops it, rather than running unclaimed', async () => {
    jest.spyOn(dailyRunService, 'claimToday')
      .mockResolvedValue({ claimed: false, sastDate: '2026-12-26', failed: true });
    const wallets = jest.spyOn(DriverWallet, 'findLedgerMismatches');

    await tick();

    expect(wallets).not.toHaveBeenCalled();
  });

  test('when it does have the day, a mismatch still raises exactly one alert', async () => {
    jest.spyOn(dailyRunService, 'claimToday')
      .mockResolvedValue({ claimed: true, sastDate: '2026-12-26', failed: false });
    jest.spyOn(DriverWallet, 'findLedgerMismatches').mockResolvedValue({
      count: 2,
      total: 45.5,
      rows: [
        { driverId: 'a', actual: 90, expected: 100, credits: 100, payoutDebits: 0, commissionDebits: 0, difference: 10 },
        { driverId: 'b', actual: 64.5, expected: 100, credits: 100, payoutDebits: 0, commissionDebits: 0, difference: 35.5 },
      ],
    });
    const raise = jest.spyOn(alertService, 'raise').mockResolvedValue({ delivered: 1, results: [] });

    await tick();

    expect(raise).toHaveBeenCalledTimes(1);
    const { event, lines } = raise.mock.calls[0][0];
    expect(event).toBe('wallet_reconciliation_mismatch');
    // One combined email per run, with the count and the total only — never
    // one per driver, and never a driver id (founder's answer 3, 2026-12-24).
    expect(lines).toContain('Wallets that disagree with their ledger: 2');
    expect(lines).toContain('Total difference: R45.50');
    expect(lines.join('\n')).not.toContain('driver-a');
  });

  test('a clean run raises nothing at all', async () => {
    jest.spyOn(dailyRunService, 'claimToday')
      .mockResolvedValue({ claimed: true, sastDate: '2026-12-26', failed: false });
    jest.spyOn(DriverWallet, 'findLedgerMismatches').mockResolvedValue({ count: 0, total: 0, rows: [] });
    const raise = jest.spyOn(alertService, 'raise');

    await tick();

    expect(raise).not.toHaveBeenCalled();
  });
});
