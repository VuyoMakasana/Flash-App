'use strict';

// Partner stores Stage 0 PR 6: "Get paid" -- the store's own Paystack
// subaccount. Owner-only, store taken from the login token.

const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const {
  authenticateStore, requireStoreRole, requireOwnStore, requireStorePasswordCurrent,
} = require('../middleware/auth');
const { storeWriteLimiter } = require('../middleware/rateLimiter');
const { requireFeature } = require('../middleware/requireFeature');
const StorePayoutController = require('../controllers/storePayoutController');

// THE GATE (founder decision, 2026-12-27: option A + C).
//
// PRODUCTION'S PAYSTACK KEY IS LIVE -- proven on 23 December by a real R400
// card charge that was taken and refunded. Without this guard, the day this
// merges any approved store owner could create a REAL Paystack subaccount
// against a REAL bank account, before any agreement (PR 8) or admin review
// (PR 9) exists. So the whole router, the read included, is behind
// partner_stores, which is seeded OFF and FAILS CLOSED: no row, a cold start
// or a failed check all mean off.
//
// This is a deliberate, documented exception to the rule in
// docs/KILL_SWITCHES.md that partner_stores is not a route guard. Everywhere
// else it filters rows out of customer reads, because a 503 would break the
// catalog. Here a 503 is exactly right: there is nothing for a store to see
// until partner stores are real, and the portal hides the entry point by
// reading the same switch from GET /api/status/features (part C).
router.use(requireFeature('partner_stores'));

// OWNER ONLY, and deliberately narrower than the Finance role's access
// elsewhere: Finance can see financials, but redirecting where the money is
// SENT is a different privilege. The chain, and its order, is the one
// storeInventoryRoutes.js and storeProfileRoutes.js already use -- the store
// comes from the login token, never from the request, so tenant isolation
// does not depend on anything a caller can send. authenticateStore also
// re-checks the store's live status, so a suspended store cannot reach any
// of this with a valid token.
router.use(authenticateStore, requireOwnStore, requireStorePasswordCurrent, requireStoreRole('owner'));

// Kill switch (L0.5b): the writes are store settings, so they carry it. The
// reads deliberately do not -- an owner must still be able to SEE which
// account is on file while writes are paused for maintenance.
const storeSettingsWrite = requireFeature('store_portal_writes');

// What is on file. Never returns the subaccount code or an account number.
router.get('/', StorePayoutController.getPayout);

// The bank dropdown. Behind the same owner guard as the rest: it is only
// needed to render this form.
router.get('/banks', StorePayoutController.listBanks);

// Register or replace the subaccount.
//
// account_number is checked for SHAPE only -- 6 to 20 digits covers South
// African account numbers without hardcoding one bank's format. Paystack
// itself rejects a malformed number ("Account number is invalid", proven in
// test mode), and nothing can check that the account belongs to this shop:
// /bank/resolve does not support ZA at all.
router.post(
  '/',
  storeSettingsWrite, storeWriteLimiter,
  [
    body('account_number').isString().trim().matches(/^[0-9]{6,20}$/)
      .withMessage('Enter the account number as digits only.'),
    body('bank_code').isString().trim().isLength({ min: 1, max: 20 })
      .withMessage('Choose your bank.'),
    body('account_name').isString().trim().isLength({ min: 2, max: 200 })
      .withMessage('Enter the name on the account.'),
    // Re-authentication. Not a length rule -- the real check is bcrypt against
    // the stored hash, and a minimum here would reject a legacy password that
    // is shorter than today's policy.
    body('password').isString().isLength({ min: 1 })
      .withMessage('Your password is required to change where your money goes.'),
  ],
  StorePayoutController.setPayout,
);

module.exports = router;
