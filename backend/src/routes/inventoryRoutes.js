const express = require("express");
const router = express.Router();
const { authenticate, requireRole } = require("../middleware/auth");
const { validateId } = require("../middleware/validation");
const { cache } = require("../middleware/cache");
const { storeTestWindowContext } = require("../middleware/storeTestWindow");
const InventoryController = require("../controllers/inventoryController");

// This is the highest-traffic read in the app — every customer hits it on
// every catalogue page load — and it previously had no caching at all despite
// cache.js already existing (unused anywhere). 60s balances freshness
// (stock/price changes show up quickly) against load; admin mutations below
// also explicitly invalidate it so a change is never masked by a stale hit.

// Partner stores Stage 0 PR 8: storeTestWindowContext runs BEFORE cache(),
// because the field it may set is part of the cache key (middleware/cache.js's
// cacheKeyFor). It short-circuits on a cached boolean -- normally false, always,
// except while the founder is placing a test order -- so for every ordinary
// request it returns without parsing a token and this route behaves exactly as
// it did: same key, same SQL, same cost. See middleware/storeTestWindow.js.
router.get("/", storeTestWindowContext, cache(60), InventoryController.getProducts);
router.get("/:productId", validateId, storeTestWindowContext, cache(60), InventoryController.getProduct);
router.post(
  "/",
  authenticate,
  requireRole("admin"),
  InventoryController.addProduct,
);
router.patch(
  "/:productId/stock",
  authenticate,
  requireRole("admin"),
  validateId,
  InventoryController.updateStock,
);
router.delete(
  "/:productId",
  authenticate,
  requireRole("admin"),
  validateId,
  InventoryController.deleteProduct,
);

module.exports = router;
