'use strict';

const BaseModel = require('./BaseModel');
const { deductDebtBeforePayout } = require('../services/driverCommissionService');

class DriverWallet extends BaseModel {
  static async ensureWallet(client, driverId) {
    await client.query(
      `INSERT INTO driver_wallets
         (driver_id, wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries)
       VALUES ($1, 0, 0, 0, 0)
       ON CONFLICT (driver_id) DO NOTHING`,
      [driverId],
    );
  }

  static async addPending(client, driverId, amount, orderId, note = 'pending_credit') {
    await this.ensureWallet(client, driverId);
    await client.query(
      `UPDATE driver_wallets
       SET pending_balance = pending_balance + $1, updated_at = NOW()
       WHERE driver_id = $2`,
      [amount, driverId],
    );
    await client.query(
      `INSERT INTO driver_wallet_ledger (driver_id, order_id, amount, entry_type, note)
       VALUES ($1, $2, $3, 'pending_credit', $4)`,
      [driverId, orderId, amount, note],
    );
  }

  static async releasePending(client, driverId, amount, orderId, note = 'delivery_completed') {
    await this.ensureWallet(client, driverId);
    await client.query(
      `UPDATE driver_wallets
       SET pending_balance = GREATEST(0, pending_balance - $1),
           wallet_balance  = wallet_balance + $1,
           updated_at      = NOW()
       WHERE driver_id = $2`,
      [amount, driverId],
    );
    await client.query(
      `INSERT INTO driver_wallet_ledger (driver_id, order_id, amount, entry_type, note)
       VALUES ($1, $2, $3, 'available_credit', $4)`,
      [driverId, orderId, amount, note],
    );
  }

  // Immediate credit with no pending stage — used for compensation that
  // isn't tied to a future delivery-completion event (e.g. the driver's
  // pre-pickup cancellation share), where there's nothing left to "release"
  // later. Mirrors releasePending's wallet_balance credit exactly, minus the
  // pending_balance subtraction since nothing was ever added to pending for it.
  static async creditAvailable(client, driverId, amount, orderId, note = 'available_credit') {
    await this.ensureWallet(client, driverId);
    await client.query(
      `UPDATE driver_wallets
       SET wallet_balance = wallet_balance + $1, updated_at = NOW()
       WHERE driver_id = $2`,
      [amount, driverId],
    );
    await client.query(
      `INSERT INTO driver_wallet_ledger (driver_id, order_id, amount, entry_type, note)
       VALUES ($1, $2, $3, 'available_credit', $4)`,
      [driverId, orderId, amount, note],
    );
  }

  static async reversePending(client, driverId, amount, orderId, note = 'assignment_cancelled') {
    await this.ensureWallet(client, driverId);
    await client.query(
      `UPDATE driver_wallets
       SET pending_balance = GREATEST(0, pending_balance - $1), updated_at = NOW()
       WHERE driver_id = $2`,
      [amount, driverId],
    );
    await client.query(
      `INSERT INTO driver_wallet_ledger (driver_id, order_id, amount, entry_type, note)
       VALUES ($1, $2, $3, 'pending_debit', $4)`,
      [driverId, orderId, amount, note],
    );
  }

  static async getWallet(driverId) {
    const result = await this.query(
      `SELECT dw.driver_id, dw.wallet_balance, dw.pending_balance,
              COALESCE(dw.cash_commission_debt, 0)   AS cash_commission_debt,
              COALESCE(dw.unpaid_cash_deliveries, 0) AS unpaid_cash_deliveries,
              dw.updated_at
       FROM driver_wallets dw
       WHERE dw.driver_id = $1`,
      [driverId],
    );
    return result.rows[0] || {
      driver_id: driverId,
      wallet_balance: '0.00',
      pending_balance: '0.00',
      cash_commission_debt: '0.00',
      unpaid_cash_deliveries: 0,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // findLedgerMismatches
  //
  // Every wallet whose wallet_balance disagrees with the sum of its own
  // ledger. MOVED HERE UNCHANGED from the daily reconciliation cron in
  // server.js (Stage A PR 3, founder's decision D5, 2026-12-25) so that the
  // cron and the 19:30 evening digest ask ONE function instead of each
  // carrying its own copy of a money formula. The SQL and the tolerance are
  // byte-identical to what the cron ran before; only their address changed.
  // walletLedgerFormula.test.js pins both.
  //
  // THE ACCOUNTING RULE, confirmed by reading this file rather than assumed:
  // wallet_balance is only ever moved by 'available_credit' (addPending ->
  // releasePending / creditAvailable), 'payout_debit' (createPayoutRequest /
  // payoutService.finalizeSuccessfulPayout) and 'commission_debit'
  // (driverCommissionService.recordCashCommission, ledgered since the
  // 2026-11-29 R20 mismatch). 'pending_credit'/'pending_debit' only ever
  // touch the separate pending_balance column, so they are deliberately
  // excluded rather than forgotten, and so is
  // 'payout_debit_reconcile_required' — payoutService's own named edge case
  // for when a wallet_balance guard blocked the normal deduction, which
  // exists precisely to flag that no deduction happened. Subtracting it here
  // would manufacture a false mismatch instead of reporting a real one.
  //
  // EVERY wallet, not a sample (Addendum 1 §4.4). Read-only.
  //
  // @returns {{count, total, rows}} rows carry driver_id, because the cron
  //   still captures one Sentry exception per driver; the digest uses only
  //   count and total, and never reads rows.
  static async findLedgerMismatches() {
    const wallets = await this.query(`
        SELECT dw.driver_id, dw.wallet_balance,
               COALESCE(SUM(CASE WHEN dwl.entry_type = 'available_credit' THEN dwl.amount ELSE 0 END), 0) AS total_credits,
               COALESCE(SUM(CASE WHEN dwl.entry_type = 'payout_debit' THEN dwl.amount ELSE 0 END), 0) AS total_payout_debits,
               -- Cash commission collected from the wallet
               -- (driverCommissionService.recordCashCommission), ledgered since
               -- the 2026-11-29 R20 mismatch.
               COALESCE(SUM(CASE WHEN dwl.entry_type = 'commission_debit' THEN dwl.amount ELSE 0 END), 0) AS total_commission_debits
        FROM driver_wallets dw
        LEFT JOIN driver_wallet_ledger dwl ON dwl.driver_id = dw.driver_id
        GROUP BY dw.driver_id, dw.wallet_balance
      `);

    const rows = [];
    let total = 0;
    for (const row of wallets.rows) {
      const expected = parseFloat(row.total_credits) - parseFloat(row.total_payout_debits)
        - parseFloat(row.total_commission_debits || 0);
      const actual = parseFloat(row.wallet_balance);
      // 1 cent tolerance for floating-point/rounding noise, not a real
      // discrepancy allowance.
      if (Math.abs(expected - actual) > 0.01) {
        rows.push({
          driverId: row.driver_id,
          actual,
          expected,
          credits: parseFloat(row.total_credits),
          payoutDebits: parseFloat(row.total_payout_debits),
          commissionDebits: parseFloat(row.total_commission_debits || 0),
          difference: Math.abs(expected - actual),
        });
        total += Math.abs(expected - actual);
      }
    }
    return { count: rows.length, total, rows };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // createPayoutRequest
  //
  // COMMISSION DEDUCTION: any outstanding commission debt is deducted from
  // the requested payout amount before the net transfer is made.
  // ─────────────────────────────────────────────────────────────────────────
  static async createPayoutRequest(driverId, amount) {
    return await this.transaction(async (client) => {
      await this.ensureWallet(client, driverId);

      const walletRes = await client.query(
        `SELECT wallet_balance, cash_commission_debt
         FROM driver_wallets WHERE driver_id = $1 FOR UPDATE`,
        [driverId],
      );

      const walletBalance = parseFloat(walletRes.rows[0]?.wallet_balance || 0);
      const requested     = parseFloat(amount || 0);

      if (requested <= 0)            throw new Error('Invalid payout amount');
      if (walletBalance < requested) throw new Error('Insufficient available wallet balance');

      // Deduct commission debt — may throw if entire payout is absorbed
      const netPayout = await deductDebtBeforePayout(client, driverId, requested);

      // Deduct net payout from wallet balance
      await client.query(
        `UPDATE driver_wallets
         SET wallet_balance = wallet_balance - $1, updated_at = NOW()
         WHERE driver_id = $2`,
        [netPayout, driverId],
      );

      const payout = await client.query(
        `INSERT INTO driver_payout_requests (driver_id, amount, status)
         VALUES ($1, $2, 'requested') RETURNING *`,
        [driverId, netPayout],
      );

      await client.query(
        `INSERT INTO driver_wallet_ledger (driver_id, amount, entry_type, note)
         VALUES ($1, $2, 'payout_debit', 'payout_requested')`,
        [driverId, netPayout],
      );

      return payout.rows[0];
    });
  }
}

module.exports = DriverWallet;
