'use strict';

// Partner stores Stage 0 PR 8: the partner-store agreement, and the five-gate
// checklist that answers "why isn't my shop live yet".
//
// Owner-only, with the same middleware chain in the same order as
// storeProfileRoutes.js and storePayoutRoutes.js: the store is taken from the
// login token, never from the request, so tenant isolation does not depend on
// anything a caller can send. authenticateStore also re-checks the store's
// live status, so a suspended store cannot reach any of this.
//
// DELIBERATELY NOT BEHIND `partner_stores`, unlike /api/store-payout.
// Accepting the agreement is not a money action and creates nothing at a
// provider -- it writes one row saying a person read something. PR 6's router
// is guarded because registering a subaccount against production's LIVE
// Paystack key creates a real object against a real bank account; nothing of
// that kind happens here. The agreement is also one of the gates, so gating
// it on the switch would mean a store could never satisfy the gate that the
// switch's own filter asks for.

const express = require('express');
const router = express.Router();
const {
  authenticateStore, requireStoreRole, requireOwnStore, requireStorePasswordCurrent,
} = require('../middleware/auth');
const { storeWriteLimiter } = require('../middleware/rateLimiter');
const { requireFeature } = require('../middleware/requireFeature');
const StoreAgreementController = require('../controllers/storeAgreementController');

router.use(authenticateStore, requireOwnStore, requireStorePasswordCurrent, requireStoreRole('owner'));

// Kill switch (L0.5b): the write carries it, the reads deliberately do not --
// an owner must still be able to read the agreement and see why their shop is
// not live while writes are paused for maintenance.
const storeSettingsWrite = requireFeature('store_portal_writes');

router.get('/', StoreAgreementController.getAgreement);
router.get('/status', StoreAgreementController.getStatus);
router.post('/accept', storeSettingsWrite, storeWriteLimiter, StoreAgreementController.accept);

module.exports = router;
