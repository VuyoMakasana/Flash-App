'use strict';

// DriverWallet.findLedgerMismatches() — the wallet-vs-ledger formula and its
// 1-cent tolerance, MOVED here unchanged from the daily reconciliation cron in
// server.js (Stage A PR 3, founder's decision D5) so the 19:30 evening digest
// can report the same figure without a second copy of a money formula.
//
// These tests exist because the formula is now read by two callers. They pin
// the accounting rule itself: which ledger entry types move wallet_balance,
// which are deliberately excluded, and where the tolerance sits.

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
  connect: jest.fn(),
  on: jest.fn(),
  end: jest.fn(),
}));

const pool = require('../../src/config/database');
const DriverWallet = require('../../src/models/DriverWallet');

// One aggregated row, as the GROUP BY returns it: numerics come back as
// strings from pg, which is why the formula parseFloat()s every one of them.
const walletRow = (over = {}) => ({
  driver_id: 'driver-1',
  wallet_balance: '100.00',
  total_credits: '100.00',
  total_payout_debits: '0.00',
  total_commission_debits: '0.00',
  ...over,
});

const returning = (...rows) => pool.query.mockResolvedValueOnce({ rows, rowCount: rows.length });

describe('the wallet-vs-ledger formula', () => {
  beforeEach(() => jest.clearAllMocks());

  test('expected = available_credit − payout_debit − commission_debit', async () => {
    returning(walletRow({
      wallet_balance: '55.00', total_credits: '100.00',
      total_payout_debits: '30.00', total_commission_debits: '15.00',
    }));

    const result = await DriverWallet.findLedgerMismatches();

    // 100 − 30 − 15 = 55, which is the balance: no mismatch.
    expect(result).toEqual({ count: 0, total: 0, rows: [] });
  });

  test('a real mismatch is reported with its difference', async () => {
    returning(walletRow({ wallet_balance: '80.00', total_credits: '100.00' }));

    const result = await DriverWallet.findLedgerMismatches();

    expect(result.count).toBe(1);
    expect(result.total).toBeCloseTo(20, 2);
    expect(result.rows[0]).toMatchObject({
      driverId: 'driver-1', actual: 80, expected: 100, difference: 20,
    });
  });

  test('a sub-cent difference is noise and is not reported', async () => {
    // Half a cent: rounding, not a discrepancy.
    returning(walletRow({ wallet_balance: '100.005' }));
    await expect(DriverWallet.findLedgerMismatches()).resolves.toMatchObject({ count: 0 });

    // Two cents: a real difference.
    returning(walletRow({ wallet_balance: '100.02' }));
    await expect(DriverWallet.findLedgerMismatches()).resolves.toMatchObject({ count: 1 });
  });

  test('a nominal one-cent difference lands just OVER the threshold — pinned as-is', async () => {
    // `Math.abs(100 - 100.01)` is 0.010000000000005 in IEEE-754, which is
    // > 0.01, so a 1c difference is reported rather than tolerated. That is
    // the behaviour the reconciliation cron has always had; the formula moved
    // byte-identically (founder's decision D5), so it is pinned here rather
    // than "fixed" — changing it would change what production reports.
    returning(walletRow({ wallet_balance: '100.01' }));
    await expect(DriverWallet.findLedgerMismatches()).resolves.toMatchObject({ count: 1 });
  });

  test('only the three balance-moving entry types are summed', async () => {
    returning(walletRow());
    await DriverWallet.findLedgerMismatches();
    const sql = pool.query.mock.calls[0][0];

    expect(sql).toContain("entry_type = 'available_credit'");
    expect(sql).toContain("entry_type = 'payout_debit'");
    expect(sql).toContain("entry_type = 'commission_debit'");
    // pending_credit/pending_debit only ever move pending_balance, and
    // payout_debit_reconcile_required exists to flag that NO deduction
    // happened — subtracting either would manufacture a false mismatch.
    expect(sql).not.toContain("entry_type = 'pending_credit'");
    expect(sql).not.toContain("entry_type = 'pending_debit'");
    expect(sql).not.toContain('payout_debit_reconcile_required');
  });

  test('every wallet is checked, not a sample — no LIMIT', async () => {
    returning(walletRow());
    await DriverWallet.findLedgerMismatches();
    const sql = pool.query.mock.calls[0][0];

    expect(sql).toContain('FROM driver_wallets dw');
    expect(sql).toContain('LEFT JOIN driver_wallet_ledger');
    expect(sql).toContain('GROUP BY dw.driver_id, dw.wallet_balance');
    expect(sql).not.toMatch(/\bLIMIT\b/i);
  });

  test('a wallet with no ledger rows at all is handled, not skipped', async () => {
    // The LEFT JOIN gives a row with zeroed sums; a non-zero balance with no
    // ledger behind it is exactly the mismatch worth catching.
    returning(walletRow({ wallet_balance: '40.00', total_credits: '0.00' }));

    await expect(DriverWallet.findLedgerMismatches()).resolves.toMatchObject({ count: 1, total: 40 });
  });

  test('several mismatched wallets are summed', async () => {
    returning(
      walletRow({ driver_id: 'a', wallet_balance: '90.00', total_credits: '100.00' }),
      walletRow({ driver_id: 'b', wallet_balance: '100.00', total_credits: '100.00' }),
      walletRow({ driver_id: 'c', wallet_balance: '75.50', total_credits: '100.00' }),
    );

    const result = await DriverWallet.findLedgerMismatches();

    expect(result.count).toBe(2);
    expect(result.total).toBeCloseTo(34.5, 2);
  });

  test('it is read-only', async () => {
    returning(walletRow());
    await DriverWallet.findLedgerMismatches();
    const sql = pool.query.mock.calls[0][0];

    expect(sql).toMatch(/^\s*SELECT/i);
    for (const forbidden of ['UPDATE', 'INSERT', 'DELETE']) {
      expect(sql.toUpperCase()).not.toContain(forbidden);
    }
  });
});
