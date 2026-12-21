'use strict';

const express = require('express');
const router = express.Router();
const { authenticateStore, requireStoreRole, requireOwnStore, requireStorePasswordCurrent } = require('../middleware/auth');
const { validateId } = require('../middleware/validation');
const { storeWriteLimiter } = require('../middleware/rateLimiter');
const { requireFeature } = require('../middleware/requireFeature');
const { withOneImage: withProductImage } = require('../middleware/upload');
// Kill switch (L0.5b): every write here is a store setting. Order handling
// (store-orders accept/reject/mark ready) is deliberately NOT guarded.
const storeSettingsWrite = requireFeature('store_portal_writes');
const StoreInventoryController = require('../controllers/storeInventoryController');

// One product photo per request (JPG/PNG, 10 MB, every upload problem a
// clear 400 BAD_PHOTO). Shared with the store Feed since Feed phase 1 (PR 2),
// so it now lives in middleware/upload.js, unchanged.

// FLASH_STORE_ADMIN_DESIGN.md §5.3's RBAC table only grants inventory
// visibility ("Sees") to Owner, Store Manager, and Inventory Staff —
// different three roles than Orders' (Owner/Store Manager/Sales Staff),
// applied here literally. Finance/Marketing/Sales Staff get 403 on this
// whole route tree.
const INVENTORY_VISIBLE_ROLES = ['owner', 'store_manager', 'inventory_staff'];

router.use(authenticateStore, requireOwnStore, requireStorePasswordCurrent, requireStoreRole(...INVENTORY_VISIBLE_ROLES));

router.get('/', StoreInventoryController.listProducts);
router.get('/:productId', validateId, StoreInventoryController.getProduct);
router.post('/', storeSettingsWrite, storeWriteLimiter, withProductImage, StoreInventoryController.addProduct);
router.patch('/:productId/stock', storeSettingsWrite, storeWriteLimiter, validateId, StoreInventoryController.updateStock);
router.patch('/:productId/image', storeSettingsWrite, storeWriteLimiter, validateId, withProductImage, StoreInventoryController.updateImage);
// Cap drop (v47): up to 5 ordered photos per product, the first being the
// cover. Add one (same upload checks as the image above), or reorder/remove
// with the list of the product's own photos.
router.post('/:productId/photos', storeSettingsWrite, storeWriteLimiter, validateId, withProductImage, StoreInventoryController.addPhoto);
router.patch('/:productId/photos', storeSettingsWrite, storeWriteLimiter, validateId, StoreInventoryController.updatePhotos);
// Correcting a product after creation. Same guards as every other write on
// this router -- validateId first, so a malformed id is a 400 before any
// handler runs, and the store-scoped SELECT ... FOR UPDATE inside the handler
// is what enforces tenant isolation.
router.patch('/:productId', storeSettingsWrite, storeWriteLimiter, validateId, StoreInventoryController.updateProduct);
// Coming soon (v49): switch a product between "coming soon" (seen, not
// buyable) and available. Its own endpoint and audit action, like
// deactivate/reactivate, and the only way the flag changes (D5).
router.patch('/:productId/coming-soon', storeSettingsWrite, storeWriteLimiter, validateId, StoreInventoryController.setComingSoon);
router.patch('/:productId/deactivate', storeSettingsWrite, storeWriteLimiter, validateId, StoreInventoryController.deactivateProduct);
router.patch('/:productId/reactivate', storeSettingsWrite, storeWriteLimiter, validateId, StoreInventoryController.reactivateProduct);

module.exports = router;
