const express = require("express");
const router = express.Router();
const { validateId } = require("../middleware/validation");
const { cache } = require("../middleware/cache");
const { storeTestWindowContext } = require("../middleware/storeTestWindow");
const StorefrontController = require("../controllers/storefrontController");

// Public, unauthenticated — same trust boundary as /api/inventory (real
// data, customer-browsable, no auth). Same 60s cache precedent for the
// same reason: read-heavy, changes infrequently, and any admin-side store
// edit is expected to be rare enough that a short TTL is a fine trade-off
// (no invalidation wiring exists yet since no store-edit endpoint exists
// yet either — add clearCache() there if/when one is built).

// Partner stores Stage 0 PR 8: storeTestWindowContext runs BEFORE cache(),
// because the field it may set is part of the cache key (middleware/cache.js's
// cacheKeyFor). It short-circuits on a cached boolean -- normally false, always,
// except while the founder is placing a test order -- so for every ordinary
// request it returns without parsing a token and this route behaves exactly as
// it did: same key, same SQL, same cost. See middleware/storeTestWindow.js.
router.get("/", storeTestWindowContext, cache(60), StorefrontController.listStores);
router.get("/:storeId", validateId, storeTestWindowContext, cache(60), StorefrontController.getStore);

module.exports = router;
