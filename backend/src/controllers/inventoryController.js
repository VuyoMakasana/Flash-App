const Inventory = require("../models/Inventory");
const AdminAction = require("../models/AdminAction");
const { clearCache } = require("../middleware/cache");
const { validateProductPrice, validateProductCostPrice } = require("../utils/helpers");
const { toPublicProduct } = require("../utils/productCatalog");
const { UUID_RE } = require("../middleware/validation");

// THIS LITERAL IS A WIRE-COMPATIBILITY PROMISE, NOT A FACT ABOUT THE DATA.
// The installed TestFlight build (1.1.0) reads this top-level `storeId` and
// sends it back when it places an order, so it cannot change or disappear
// while that build is in anyone's hands -- which is why Stage 0 PR 12 adds the
// real per-product `store` object ALONGSIDE it rather than in its place.
// FI-396 retires the literal once every installed build reads the new field.
const FLASH_STORE_ID = "flash_closet";

// D4 (coming-soon products, founder 2026-12-17): at most 100 products per
// request. The limit used to be passed straight to SQL, so any caller could
// ask for every row in one go. Out-of-range or non-numeric values fall back
// to the old defaults rather than failing, so no existing caller breaks.
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
function listPaging(query) {
  const page = parseInt(query.page, 10);
  const limit = parseInt(query.limit, 10);
  return {
    page: Number.isInteger(page) && page >= 1 ? page : 1,
    limit: Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT,
  };
}

// D2: coming-soon products are shown only to a client that asks for them
// (the app version that knows how to show them). Anything else = today's list.
const asksForComingSoon = (query = {}) => query.include_coming_soon === "1" || query.include_coming_soon === "true";
function comingSoonMode(query = {}) {
  if (query.coming_soon === "only") return "only";
  return asksForComingSoon(query) ? "include" : "exclude";
}

class InventoryController {
  static async getProducts(req, res) {
    const { category } = req.query;
    const { page, limit } = listPaging(req.query);
    // Stage 0 PR 12: the shop page asks for one shop's products.
    //
    // A malformed id is a 400, not an ignored filter. Ignoring it would answer
    // a shop page with the WHOLE catalog, presenting other shops' products as
    // if they were this shop's -- a wrong answer is worse than a refusal here.
    // It is also a bound parameter against a uuid column, so an unchecked
    // value would otherwise surface as a 500 from Postgres (22P02).
    const storeId = req.query.storeId;
    if (storeId !== undefined && !UUID_RE.test(String(storeId))) {
      return res.status(400).json({ error: "Invalid storeId format" });
    }
    try {
      const products = await Inventory.getProducts(category, page, limit, {
        comingSoon: comingSoonMode(req.query),
        // Stage 0 PR 8: set only for a customer with an open test window
        // (middleware/storeTestWindow.js), and null for everyone else.
        viewerId: req.testWindowUserId || null,
        // Narrows only -- never widens. See Inventory.getProducts.
        storeId: storeId || null,
      });
      // Cap drop: photos in order, and per size "in stock" plus a count only
      // when 3 or fewer are left. Exact stock counts are never returned.
      res.json({ products: products.map(toPublicProduct), storeId: FLASH_STORE_ID });
    } catch (err) {
      console.error("[Inventory] getProducts error:", err.message);
      res.status(500).json({ error: "Failed to fetch inventory" });
    }
  }

  static async getProduct(req, res) {
    const { productId } = req.params;
    try {
      const product = await Inventory.getProduct(productId, {
        includeComingSoon: asksForComingSoon(req.query || {}),
        viewerId: req.testWindowUserId || null,
      });
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }
      res.json({ product: toPublicProduct(product), storeId: FLASH_STORE_ID });
    } catch (err) {
      console.error("[Inventory] getProduct error:", err.message);
      res.status(500).json({ error: "Failed to fetch product" });
    }
  }

  static async addProduct(req, res) {
    const {
      product_name,
      category,
      brand,
      price,
      cost_price,
      sizes,
      stock_by_size,
      image_url,
      description,
    } = req.body;
    if (!product_name || !price) {
      return res.status(400).json({ error: "product_name and price required" });
    }

    // OPEN_FOLLOWUPS #21. `!price` above rejects 0 (falsy) but accepts -5, and
    // this route writes the same flash_inventory.price that feeds
    // store_commission. Same shared validator as the store portal's two
    // paths, so one rule covers all three.
    //
    // This is not redundant with v40's CHECK (price > 0): without it, a
    // negative here reaches Postgres, raises, and is caught by the generic
    // handler below as a 500 — a client error reported as a server fault.
    // Validating first keeps it a 400 and says which field.
    const priceCheck = validateProductPrice(price);
    if (!priceCheck.ok) return res.status(400).json({ error: priceCheck.msg });
    const costCheck = validateProductCostPrice(cost_price);
    if (!costCheck.ok) return res.status(400).json({ error: costCheck.msg });

    try {
      const product = await Inventory.addProduct({
        product_name,
        category,
        brand,
        price: priceCheck.value,
        cost_price: costCheck.value,
        sizes,
        stock_by_size,
        image_url,
        description,
      });
      await clearCache("cache:*/inventory*");
      AdminAction.log(req.userId, "inventory_add_product", "flash_inventory", product.id, { product_name });
      res.status(201).json({ product });
    } catch (err) {
      console.error("[Inventory] addProduct error:", err.message);
      res.status(500).json({ error: "Failed to add product" });
    }
  }

  static async updateStock(req, res) {
    const { productId } = req.params;
    const { stock_by_size } = req.body;
    try {
      const product = await Inventory.updateStock(productId, stock_by_size);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }
      await clearCache("cache:*/inventory*");
      AdminAction.log(req.userId, "inventory_update_stock", "flash_inventory", productId, { stock_by_size });
      res.json({ product });
    } catch (err) {
      console.error("[Inventory] updateStock error:", err.message);
      res.status(500).json({ error: "Failed to update stock" });
    }
  }

  static async deleteProduct(req, res) {
    const { productId } = req.params;
    try {
      await Inventory.deleteProduct(productId);
      await clearCache("cache:*/inventory*");
      AdminAction.log(req.userId, "inventory_delete_product", "flash_inventory", productId);
      res.json({ success: true });
    } catch (err) {
      console.error("[Inventory] deleteProduct error:", err.message);
      res.status(500).json({ error: "Failed to remove product" });
    }
  }
}

module.exports = InventoryController;
