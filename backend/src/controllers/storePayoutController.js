'use strict';

// Partner stores Stage 0 PR 6 (FI-321 journey step 3, "Get paid"): where a
// store's share of every order settles.
//
// THE NON-NEGOTIABLE RULE. Flash never receives, holds or pays out a partner
// store's money. A customer's card payment SPLITS at the moment it is made and
// the store's share settles straight into the store's own bank account. This
// endpoint registers the Paystack SUBACCOUNT that makes that possible. It is
// not a payout destination Flash sends money to -- that shape
// (store_transfer_recipients) is retired for stores by this PR.
//
// NOTHING HERE MOVES MONEY. No charge, no transfer, no split is applied. The
// split at payment time is PR 7.
//
// WHAT PAYSTACK'S TEST API PROVED, 2026-12-27 (the numbers are in
// docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md s7):
//   - four required fields: business_name, bank_code, account_number,
//     percentage_charge; currency is derived from the ZA bank code;
//   - percentage_charge is what the MAIN account KEEPS. With 10, a R100.00
//     charge gave the store R90.00 and Flash R5.51 (R10.00 less the R4.49
//     inc-VAT fee). PR 7 overrides it per order with transaction_charge;
//   - South Africa has NO account-name resolution: /bank/resolve answers
//     "valid currencies: NGN, USD, GHS, KES", and the only ZA option,
//     /bank/validate, is a paid call the founder declined for Stage 0. So the
//     holder's name is what the owner typed and nothing verifies it, which is
//     exactly why the password step, the read-back warning and the email
//     matter more here than anywhere else in the portal;
//   - Paystack does NOT deduplicate bank accounts, so one-subaccount-per-store
//     is ours to enforce (v54's two unique indexes).
//
// FOUR CONTROLS, the same four the retired recipient page had, for the same
// reasons:
//   1. Owner only (route-level). Reading financials and REDIRECTING money are
//      different privileges, so Finance is deliberately excluded.
//   2. Password re-authentication. A hijacked session must not be enough to
//      redirect a shop's income.
//   3. Notify + audit. A real owner gets an immediate email if it was not
//      them, and every change leaves a store_actions row.
//   4. The kill switch. requireFeature('partner_stores') guards the whole
//      router, so no real store can register a LIVE subaccount before the
//      founder switches partner stores on (production's Paystack key is live).
//
// WHAT NEVER LEAVES THIS FILE: the full account number and the password. They
// exist in req.body and (the account number only) in the outbound Paystack
// call. Neither is persisted, logged, put in an audit row, sent in an email,
// or returned to the portal. Only the last four digits are kept. The request
// body reaches neither the logs (pino-http logs method, url and headers, not
// bodies) nor Sentry (errorHandler sends url, method and headers only, with
// sendDefaultPii false) -- proven in tests/unit/storePayoutNoLeak.test.js.

const bcrypt = require('bcryptjs');
const { validationResult } = require('express-validator');
const pool = require('../config/database');
const StoreSubaccount = require('../models/StoreSubaccount');
const StoreAction = require('../models/StoreAction');
const paystackService = require('../services/paystackService');
const { sendStorePayoutDestinationChangedEmail } = require('../services/emailService');
// FI-374: Flash is told when a shop changes where its money goes.
const alertService = require('../services/alertService');
const storeReview = require('../services/storeReview');

// What Flash's main account keeps when a transaction is routed to this
// subaccount WITHOUT a per-order transaction_charge. After PR 7 that never
// happens -- every partner-store payment carries a flat transaction_charge
// (10% of the items plus the whole delivery fee), which overrides this
// entirely, proven on the real test API.
//
// It cannot be omitted (Paystack requires it), so it is set to the agreed
// commission, and the direction of a mistake matters: on a R190.00 basket
// (R100.00 items + R90.00 delivery) the fallback pays the store R171.00 and
// Flash R11.51 instead of R90.00 and R92.51. Flash under-collects; the store
// is never short-paid. 100 would take a shop's money and 0 would not even
// cover the Paystack fee, so 10 is the only value that fails safely.
const FALLBACK_PERCENTAGE_CHARGE = 10;

const PROVIDER_DOWN = 'We could not reach our payment provider. Nothing was saved - please try again in a minute.';

class StorePayoutController {
  // GET /api/store-payout -- what is on file, if anything.
  static async getPayout(req, res) {
    try {
      const subaccount = await StoreSubaccount.getActiveForStore(req.storeId);
      // Explicitly null rather than 404: "this store has not set it up yet" is
      // a normal state the portal must render, not an error.
      return res.json({ payout: subaccount || null });
    } catch (err) {
      console.error('[StorePayout] getPayout error:', err.message);
      return res.status(500).json({ error: 'Could not load your bank details.' });
    }
  }

  // GET /api/store-payout/banks -- the dropdown's 33 ZA banks.
  static async listBanks(req, res) {
    try {
      const result = await paystackService.getBankList();
      if (!result || !result.status || !Array.isArray(result.data) || !result.data.length) {
        // An EMPTY list is a failure, not a success. Paystack answers 200 with
        // zero banks when the country parameter is wrong, which is how the
        // retired page shipped a dropdown with nothing in it for months.
        return res.status(502).json({ error: 'Could not load the bank list. Please try again.' });
      }
      return res.json({
        banks: result.data
          .map((b) => ({ name: b.name, code: b.code }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      });
    } catch (err) {
      console.error('[StorePayout] listBanks error:', err.message);
      return res.status(502).json({ error: 'Could not load the bank list. Please try again.' });
    }
  }

  // POST /api/store-payout -- register or replace the store's subaccount.
  static async setPayout(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      // errors.array() carries the SUBMITTED VALUE for each failed field by
      // default, so a mistyped account number (or the password, when it is
      // simply missing) would be echoed straight back in the response body.
      // Only the field and the message go back -- the retired banking
      // controller echoed the value, and nothing here should.
      return res.status(400).json({
        errors: errors.array().map(({ msg, path, param }) => ({ msg, path: path || param })),
      });
    }

    const { account_number: accountNumber, bank_code: bankCode, account_name: accountName, password } = req.body;
    let createdCode = null;

    try {
      // 1. Re-authenticate, and pick up the owner's email and the store's name
      //    in the same read so the notification needs no second round trip.
      //    Scoped by store_id as well as user id, on top of requireOwnStore.
      const userRes = await pool.query(
        `SELECT su.password_hash, su.email, su.name AS owner_name, s.name AS store_name
           FROM store_users su
           JOIN stores s ON s.id = su.store_id
          WHERE su.id = $1 AND su.store_id = $2 AND su.is_active = true`,
        [req.storeUserId, req.storeId],
      );
      if (!userRes.rows.length) return res.status(401).json({ error: 'Not authenticated' });

      const actor = userRes.rows[0];
      if (!(await bcrypt.compare(password, actor.password_hash))) {
        return res.status(401).json({ error: "That password isn't right. Nothing was changed." });
      }

      // 2. What is being replaced, read before anything changes, so it can be
      //    switched off at Paystack after the new one is safely attached.
      const supersededCode = await StoreSubaccount.getSupersededCode(req.storeId);

      // 3. Register with Paystack. The store's own name is sent as the
      //    business name so the founder can recognise it in the dashboard.
      let created;
      try {
        created = await paystackService.createSubaccount({
          businessName: actor.store_name,
          bankCode,
          accountNumber,
          percentageCharge: FALLBACK_PERCENTAGE_CHARGE,
        });
      } catch (providerErr) {
        // Never log the error's payload, only its message: a provider error
        // body can echo what was sent.
        console.error('[StorePayout] createSubaccount threw:', providerErr.message);
        return res.status(502).json({ error: PROVIDER_DOWN });
      }

      createdCode = created && created.data && created.data.subaccount_code;
      if (!created.status || !createdCode) {
        // Paystack refuses a malformed account number or an unknown bank code
        // itself ("Account number is invalid", "Settlement Bank is invalid").
        // Its wording is shown as-is only when it is safe and useful; anything
        // else becomes the generic provider message.
        const refusal = typeof created.message === 'string' && /account number|settlement bank/i.test(created.message)
          ? 'That bank account was not accepted. Please check the bank and the account number.'
          : PROVIDER_DOWN;
        return res.status(502).json({ error: refusal });
      }

      // 4. Attach it to the store. If this fails -- including when a
      //    double-submit loses the race for v54's one-active-row index -- the
      //    subaccount Paystack just created belongs to nobody, and an orphan
      //    that stays live could still receive a split. Switch it off at once.
      let payout;
      try {
        payout = await StoreSubaccount.replaceForStore(req.storeId, {
          subaccountCode: createdCode,
          bankCode,
          // Paystack returns the bank's NAME in settlement_bank (not the code
          // it was sent), so the stored name is the provider's own.
          bankName: (created.data && created.data.settlement_bank) || null,
          // THE ONLY PART OF THE ACCOUNT NUMBER THAT IS EVER PERSISTED.
          accountLast4: String(accountNumber).slice(-4),
          // Paystack returns null for account_name in South Africa (no
          // resolution exists), so this is what the owner typed.
          accountName,
          createdBy: req.storeUserId,
        });
      } catch (dbErr) {
        await StorePayoutController._abandon(createdCode, 'our record could not be written');
        throw dbErr;
      }

      // 5. The replaced subaccount must never be able to receive a split
      //    again (founder, 2026-12-27). After the new row is committed, so a
      //    failure here can never leave a store with nothing active.
      if (supersededCode && supersededCode !== createdCode) {
        await StorePayoutController._deactivateAtProvider(supersededCode, 'superseded', req.storeId);
      }

      // 6. Audit, then notify. The audit row carries the bank code and the
      //    last four digits and nothing else -- no holder's name, no account
      //    number, no password.
      StoreAction.log(
        req.storeUserId, req.storeId, 'store_subaccount_set', 'store_subaccounts', payout.id,
        { bank_code: bankCode, account_last4: payout.account_last4 },
      );

      // FI-374 (Stage 0 PR 9): tell FLASH too, not just the owner. From PR 7
      // onwards this row decides which bank account every future order's split
      // settles into, and until now the only signal Flash got was none. Body
      // carries the bank code and the last four digits -- the same fields the
      // audit row holds, and all that is ever persisted of an account number.
      alertService.raise({
        event: 'store_bank_changed',
        lines: [
          `Store: ${req.storeId}`,
          `New payout account: ${bankCode} \u2022\u2022\u2022\u2022${payout.account_last4}`,
          'Every future order of theirs settles there.',
        ],
        link: storeReview.adminStoreLink(req.storeId),
      }).catch(() => null);

      // Fire-and-forget, after the write is committed: an email cannot be
      // rolled back, and a mail failure must not undo a change the owner made.
      // Carries the bank and the last four digits only.
      sendStorePayoutDestinationChangedEmail(actor.email, {
        ownerName: actor.owner_name,
        storeName: actor.store_name,
        bankName: payout.bank_name,
        accountLast4: payout.account_last4,
      }).catch((mailErr) => {
        console.error(`[StorePayout] change notification failed for store ${req.storeId}:`, mailErr.message);
      });

      return res.json({
        payout,
        message: `Saved. Your share of every order will be paid into ${payout.bank_name || 'your bank'} ****${payout.account_last4}.`,
      });
    } catch (err) {
      console.error('[StorePayout] setPayout error:', err.message);
      return res.status(500).json({ error: 'Could not save your bank details. Please try again.' });
    }
  }

  // An orphan at Paystack: created there, attached to no store here.
  static async _abandon(subaccountCode, why, storeId = null) {
    console.error(`[StorePayout] orphaned subaccount ${subaccountCode}: ${why}; deactivating at Paystack`);
    await StorePayoutController._deactivateAtProvider(subaccountCode, 'orphaned', storeId);
  }

  // Only the code is ever logged -- never the account number, never the name.
  //
  // FI-374 (Stage 0 PR 9): a failure here used to be a console line and
  // nothing else. The old account can no longer receive a Flash split -- Flash
  // only ever sends the stored ACTIVE code -- but an account left live at the
  // provider is not a thing to find out about by reading logs. The alert
  // carries the store id and never the subaccount code: whoever holds a code
  // can build a split with it.
  static async _deactivateAtProvider(subaccountCode, why, storeId = null) {
    const alertFailure = () => {
      alertService.raise({
        event: 'store_subaccount_deactivate_failed',
        lines: [
          `Store: ${storeId || 'not attached to a store'}`,
          `An old payout account (${why}) could not be switched off at Paystack.`,
          'It can no longer receive a Flash split, but it should not be left active.',
          'Switch it off in the Paystack dashboard.',
        ],
        link: storeId ? storeReview.adminStoreLink(storeId) : null,
      }).catch(() => null);
    };

    try {
      const result = await paystackService.deactivateSubaccount(subaccountCode);
      if (!result || !result.status) {
        console.error(`[StorePayout] could not deactivate ${why} subaccount ${subaccountCode}: ${(result && result.message) || 'no status'}`);
        alertFailure();
      }
    } catch (err) {
      console.error(`[StorePayout] could not deactivate ${why} subaccount ${subaccountCode}: ${err.message}`);
      alertFailure();
    }
  }
}

module.exports = StorePayoutController;
module.exports.FALLBACK_PERCENTAGE_CHARGE = FALLBACK_PERCENTAGE_CHARGE;
module.exports.PROVIDER_DOWN = PROVIDER_DOWN;
