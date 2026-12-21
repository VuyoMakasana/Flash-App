'use strict';

const express = require('express');
const router = express.Router();
const { authenticateStore, requireStoreRole, requireOwnStore, requireStorePasswordCurrent } = require('../middleware/auth');
const { validateId } = require('../middleware/validation');
const { storeWriteLimiter } = require('../middleware/rateLimiter');
const { requireFeature } = require('../middleware/requireFeature');
const { withOneImage } = require('../middleware/upload');
const StoreFeedController = require('../controllers/storeFeedController');

// Feed phase 1, PR 2: a store's own Feed posts (/api/store-feed).
// Decision 1: owner and store_manager post; every other store role gets 403.
// Writes are store settings, so they carry the same kill switch and limiter
// as inventory (store_portal_writes, storeWriteLimiter). They are NOT behind
// the `feed` switch: stores can prepare posts before customers see the Feed
// (the list says feed_live).
const FEED_POST_ROLES = ['owner', 'store_manager'];
const storeSettingsWrite = requireFeature('store_portal_writes');

router.use(authenticateStore, requireOwnStore, requireStorePasswordCurrent, requireStoreRole(...FEED_POST_ROLES));

router.get('/', StoreFeedController.listPosts);
router.get('/:postId', validateId, StoreFeedController.getPost);
router.post('/', storeSettingsWrite, storeWriteLimiter, withOneImage, StoreFeedController.createPost);
router.patch('/:postId', storeSettingsWrite, storeWriteLimiter, validateId, StoreFeedController.updatePost);
router.post('/:postId/photos', storeSettingsWrite, storeWriteLimiter, validateId, withOneImage, StoreFeedController.addPhoto);
router.patch('/:postId/photos', storeSettingsWrite, storeWriteLimiter, validateId, StoreFeedController.updatePhotos);
router.delete('/:postId', storeSettingsWrite, storeWriteLimiter, validateId, StoreFeedController.deletePost);

module.exports = router;
