'use strict';
/**
 * tests/unit/walletReconciliation.test.js
 *
 * The daily wallet-and-refund-reconciliation job rebuilds each driver's
 * wallet_balance from the ledger. On 2026-11-29 it reported R20 for one
 * driver: cash commission collected from the wallet had no ledger row. That
 * deduction is now ledgered as 'commission_debit', and the check subtracts it.
 */
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database');
jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn() }));

const cron = require('node-cron');
const pool = require('../../src/config/database');

let tick;
beforeAll(() => {
  const server = require('../../src/server');
  server.createApp({ withCronJobs: true });
  const i = server.cronJobs().map((j) => j.name).indexOf('wallet-and-refund-reconciliation');
  tick = cron.schedule.mock.calls[i][1];
});

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// Since Stage A PR 3 the job claims its SAST day in public.daily_job_runs
// before doing anything (FI-349), so the stub has to grant the claim or the
// job correctly returns without running. The wallet query itself moved to
// DriverWallet.findLedgerMismatches() but is byte-identical, so it is still
// matched on the same `FROM driver_wallets dw`.
function wallets(row) {
  pool.query = jest.fn(async (sql) => {
    const s = String(sql);
    if (/INTO public\.daily_job_runs/.test(s)) return { rows: [{ sast_date: '2026-12-26' }], rowCount: 1 };
    if (/FROM driver_wallets dw/.test(s)) return { rows: [row] };
    return { rows: [] }; // the refund spot-check finds nothing
  });
}
const mismatchLogged = () => console.error.mock.calls.some(([m]) => /Wallet balance mismatch/.test(String(m)));

test('the check subtracts commission debits from the ledger', async () => {
  wallets({ driver_id: 'd1', wallet_balance: '12.45', total_credits: '32.45', total_payout_debits: '0', total_commission_debits: '20.00' });
  await tick();
  const sql = String(pool.query.mock.calls.find(([s]) => /FROM driver_wallets dw/.test(String(s)))[0]);
  expect(sql).toMatch(/entry_type = 'commission_debit'/);
  expect(mismatchLogged()).toBe(false);
});

test('a real difference is still reported, with the commission debits in the message', async () => {
  wallets({ driver_id: 'd1', wallet_balance: '12.45', total_credits: '32.45', total_payout_debits: '0', total_commission_debits: '0' });
  await tick();
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(
    /wallet_balance=12\.45, expected from ledger=32\.45 \(credits=32\.45, payout_debits=0\.00, commission_debits=0\.00\)/,
  ));
});
