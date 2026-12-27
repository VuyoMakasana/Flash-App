'use strict';

// Partner stores Stage 0 PR 5 (FI-321): the shop's own profile — its pickup
// pin, its address, its logo, its cover photo and its description.
//
// Owner-only, matching the portal's existing rule that store settings belong
// to the Owner (utils/roleNav.js, DOMAIN_OWNERSHIP_AUTHORITY_SPECIFICATION.md
// §5.3). Same middleware chain, in the same order, as
// storeInventoryRoutes.js: the store is taken from the login token, never
// from the request, so tenant isolation does not depend on anything a caller
// can send.

const express = require('express');
const router = express.Router();
const {
  authenticateStore, requireStoreRole, requireOwnStore, requireStorePasswordCurrent,
} = require('../middleware/auth');
const { storeWriteLimiter } = require('../middleware/rateLimiter');
const { requireFeature } = require('../middleware/requireFeature');
const { withOneImage } = require('../middleware/upload');
const StoreProfileController = require('../controllers/storeProfileController');

// Kill switch (L0.5b): every write here is a store setting, so every write
// carries it. The GET deliberately does not — an owner must still be able to
// see their own shop while writes are paused.
const storeSettingsWrite = requireFeature('store_portal_writes');

router.use(authenticateStore, requireOwnStore, requireStorePasswordCurrent, requireStoreRole('owner'));

router.get('/', StoreProfileController.getProfile);
router.patch('/', storeSettingsWrite, storeWriteLimiter, StoreProfileController.updateProfile);
// PUT, not PATCH: a pin is replaced whole, never partly. The controller
// refuses Flash's own shop with 403 STORE_PIN_LOCKED (founder, 2026-12-27).
router.put('/location', storeSettingsWrite, storeWriteLimiter, StoreProfileController.updateLocation);
router.patch('/logo', storeSettingsWrite, storeWriteLimiter, withOneImage, StoreProfileController.updateLogo);
router.patch('/cover', storeSettingsWrite, storeWriteLimiter, withOneImage, StoreProfileController.updateCover);

module.exports = router;
