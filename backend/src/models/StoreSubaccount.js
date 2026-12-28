'use strict';

const BaseModel = require('./BaseModel');

// Partner stores Stage 0 PR 6 (FI-093 groundwork): a store's own Paystack
// SUBACCOUNT -- the destination Paystack settles the store's share to
// directly, so Flash never receives, holds or pays out a partner store's
// money. This REPLACES store_transfer_recipients for stores (a recipient is
// somewhere Flash sends money FROM ITS OWN BALANCE, which is the wrong
// shape). That table and its rows are deliberately left untouched.
//
// WHAT IS NOT HERE: the account number. Paystack keeps it; once the
// subaccount_code exists, the code is all a split needs. What is kept is only
// what an owner needs to recognise which account is on file -- bank, last
// four digits, holder's name. v54's CHECK constraints enforce the shape
// (account_last4 must match ^[0-9]{4}$).
const PUBLIC_COLUMNS = `
  id, bank_name, bank_code, account_last4, account_name, created_at, updated_at
`;

class StoreSubaccount extends BaseModel {
  // What the portal shows the owner. Never selects subaccount_code: that is
  // the payment credential a split is built from, needed server-side only.
  static async getActiveForStore(storeId) {
    const result = await this.query(
      `SELECT ${PUBLIC_COLUMNS} FROM store_subaccounts
        WHERE store_id = $1 AND is_active = true`,
      [storeId],
    );
    return result.rows[0] || null;
  }

  // Used at payment time (PR 7), server-side only.
  static async getActiveCode(storeId) {
    const result = await this.query(
      `SELECT subaccount_code FROM store_subaccounts
        WHERE store_id = $1 AND is_active = true`,
      [storeId],
    );
    return result.rows[0] ? result.rows[0].subaccount_code : null;
  }

  // The code of whatever row is being replaced, read BEFORE the replacement
  // so the controller can switch that subaccount off at Paystack too. A
  // superseded row that stays live at Paystack could still receive a split,
  // which is the one thing a bank-account change must not leave behind.
  static async getSupersededCode(storeId) {
    const result = await this.query(
      `SELECT subaccount_code FROM store_subaccounts
        WHERE store_id = $1 AND is_active = true`,
      [storeId],
    );
    return result.rows[0] ? result.rows[0].subaccount_code : null;
  }

  // Every subaccount code this store has ever had, active and superseded.
  //
  // Stage 0 PR 7 uses it for the after-payment check: the money must have gone
  // to an account belonging to THIS store. The active code alone is not the
  // right test, because a shop that changes its bank between the charge and
  // the webhook legitimately has a different active code by the time the
  // answer is read -- the charge went to what was then active, which is now
  // the superseded row. Anything outside this list is not this store's.
  static async allCodesForStore(storeId) {
    const result = await this.query(
      `SELECT subaccount_code FROM store_subaccounts WHERE store_id = $1`,
      [storeId],
    );
    return result.rows.map((r) => r.subaccount_code);
  }

  // Replaces whatever is on file, in ONE transaction.
  //
  // The deactivate-then-insert pair has to be atomic: committing the
  // deactivation on its own would leave a window with no active subaccount at
  // all, and a payment landing in that window would have nowhere to split to.
  // v54's partial unique index (one active row per store) turns the ordering
  // into a real guarantee -- two concurrent replacements cannot both insert
  // an active row, so the loser fails loudly instead of quietly creating a
  // second destination. v54's global unique index on subaccount_code does the
  // same for the code itself: one store per code, forever, including
  // superseded rows.
  //
  // The superseded row is KEPT, never deleted: "which account did this
  // store's money settle to in March" must stay answerable.
  static async replaceForStore(storeId, { subaccountCode, bankCode, bankName, accountLast4, accountName, createdBy }) {
    const pool = require('../config/database');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `UPDATE store_subaccounts
            SET is_active = false, updated_at = NOW()
          WHERE store_id = $1 AND is_active = true`,
        [storeId],
      );

      const inserted = await client.query(
        `INSERT INTO store_subaccounts
           (store_id, subaccount_code, bank_code, bank_name, account_last4, account_name, created_by, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, true)
         RETURNING ${PUBLIC_COLUMNS}`,
        [storeId, subaccountCode, bankCode, bankName || null, accountLast4, accountName, createdBy || null],
      );

      await client.query('COMMIT');
      return inserted.rows[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = StoreSubaccount;
module.exports.PUBLIC_COLUMNS = PUBLIC_COLUMNS;
