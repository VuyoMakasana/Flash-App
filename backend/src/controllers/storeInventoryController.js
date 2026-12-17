'use strict';

const db = require("../config/database");
const StoreAction = require("../models/StoreAction");
const { clearCache } = require("../middleware/cache");
const s3Service = require("../services/s3Service");
const { detectRealMimeType } = require("../utils/fileSignature");
const { validateProductPrice, validateProductCostPrice } = require("../utils/helpers");
const {
  hasProductPhotosColumn, hasComingSoonColumn, comingSoonSql, resetInventorySchemaCache,
} = require("../services/inventorySchema");
const { MAX_PRODUCT_PHOTOS, jsonField, productPhotos } = require("../utils/productCatalog");

const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png"];
const BAD_IMAGE_MESSAGE = "File content does not match an allowed image type (JPG or PNG).";
const PHOTOS_NOT_READY = {
  error: "More than one photo per product isn't available yet. Please try again later.",
  code: "PHOTOS_NOT_READY",
};

// Coming-soon products (v49, founder plan 2026-12-17).
//   D1: a product can't be switched to coming soon while it is in an unpaid
//       (payment_pending) order, so no existing order is ever affected.
//   D4: a store can have at most MAX_COMING_SOON_PER_STORE coming-soon
//       products, deactivated ones included (so reactivating one can never
//       go over), checked under a lock on the store's row.
//   D5: only this portal switches the flag (the admin panel shows it
//       read-only), so the D1 check can't be bypassed.
const MAX_COMING_SOON_PER_STORE = 100;
const COMING_SOON_NOT_READY = {
  error: "Coming soon isn't available yet. Please try again later.",
  code: "COMING_SOON_NOT_READY",
};
const COMING_SOON_LIMIT = {
  error: `A store can have at most ${MAX_COMING_SOON_PER_STORE} coming-soon products. Make some available first.`,
  code: "COMING_SOON_LIMIT",
};
const IN_CHECKOUT = {
  error: "This item is in a customer's checkout right now. Try again in a few minutes.",
  code: "PRODUCT_IN_CHECKOUT",
};

// true / false (JSON), "true" / "false" (multipart form), or absent (null).
// Anything else is undefined: a client error.
function parseComingSoon(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
}

// Every coming-soon product of the store, deactivated ones included. Only
// called once v49 is known to be applied.
async function comingSoonCount(runner, storeId) {
  const result = await runner.query(
    `SELECT count(*)::int AS n FROM flash_inventory WHERE store_id = $1 AND coming_soon`,
    [storeId],
  );
  return result.rows[0].n;
}

// D3: what a new product may be created with. Sizes are labels a customer
// picks (stored on the order line, at most 20 characters), each listed once.
const MAX_SIZES = 20;
function sizesError(sizes) {
  if (!Array.isArray(sizes) || sizes.length > MAX_SIZES) return `Add at most ${MAX_SIZES} sizes.`;
  const labels = sizes.map((x) => (typeof x === "string" ? x.trim() : ""));
  if (labels.some((x) => x.length === 0 || x.length > 20)) return "Each size must be 1-20 characters.";
  if (new Set(labels).size !== labels.length) return "Each size can only be listed once.";
  return null;
}

// The portal sees the photo list in order (cover first), whether or not v47's
// image_urls column exists yet (before it, image_url is the only photo), and
// coming_soon as a real boolean (false before v49).
function withPhotos(row) {
  return { ...row, images: productPhotos(row), coming_soon: row.coming_soon === true };
}

// Two stock maps say the same thing when every size has the same count
// (a missing size counts as 0, and "3" equals 3).
function sameStock(a, b) {
  const x = jsonField(a, {}) || {};
  const y = jsonField(b, {}) || {};
  const sizes = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const size of sizes) {
    if ((parseInt(x[size] ?? 0, 10) || 0) !== (parseInt(y[size] ?? 0, 10) || 0)) return false;
  }
  return true;
}

// A stock count: a whole number 0-100000, or the same written as digits
// ("5"). Older rows can hold counts as strings, and the portal sends back the
// map it loaded, so those must stay editable (cap drop review).
function stockCount(n) {
  const v = typeof n === "string" && /^\d+$/.test(n.trim()) ? Number(n.trim()) : n;
  return Number.isInteger(v) && v >= 0 && v <= 100000 ? v : null;
}

function isStockMap(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every((n) => stockCount(n) !== null);
}

// Written as integers whatever the input spelling.
function normalizeStockMap(value) {
  return Object.fromEntries(Object.entries(value).map(([size, n]) => [size, stockCount(n)]));
}

// Deletes a photo that was uploaded but definitely not attached to any
// product. Best effort: a failure here never changes the response.
async function discardUpload(publicId) {
  try {
    await s3Service.deletePublicFile(publicId);
  } catch (e) {
    console.warn("[StoreInventory] could not delete an unattached product photo:", e.message);
  }
}

const samePhotos = (a, b) => a.length === b.length && a.every((u, i) => u === b[i]);

// Admin Platform Phase 3 (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §5.3/§6.2) —
// the Store Admin Portal's real Inventory screen backend, mirroring
// storeOrderController.js's exact shape: every handler derives store scope
// from req.storeId (set by authenticateStore), never from req.params/body/
// query. A cross-store mismatch is reported as 404, not 403, matching the
// same anti-enumeration convention used throughout this codebase.
//
// Deliberately does NOT reuse Inventory.addProduct/updateStock/deleteProduct
// (backend/src/models/Inventory.js) — those back the existing, unscoped,
// platform-wide Flash-admin REST endpoints (/api/inventory, requireRole
// admin) and the public customer catalog, and must keep behaving exactly as
// they do today. This controller owns its own store-scoped queries instead.
function parsePagination(query) {
  const page  = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  return { page, limit, offset: (page - 1) * limit };
}

class StoreInventoryController {
  static async listProducts(req, res) {
    const { page, limit, offset } = parsePagination(req.query);
    try {
      const photosColumn = (await hasProductPhotosColumn()) ? ", image_urls" : "";
      const result = await db.query(
        `SELECT id, product_name, category, brand, price, cost_price, sizes,
                stock_by_size, image_url${photosColumn}, description, is_active, created_at, updated_at,
                ${comingSoonSql("flash_inventory")} AS coming_soon
         FROM flash_inventory
         WHERE store_id = $1
         ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [req.storeId, limit, offset],
      );
      // coming_soon_ready tells the portal it may offer the "Coming soon"
      // switch: this backend knows the feature and v49 is applied. A portal
      // talking to an older backend never gets it, so it never shows a
      // switch that backend would silently ignore.
      // coming_soon_count is the store's real total (deactivated included,
      // as D4 counts them), not just the rows on this page.
      const comingSoonReady = await hasComingSoonColumn();
      res.json({
        products: result.rows.map(withPhotos),
        page,
        limit,
        coming_soon_ready: comingSoonReady,
        coming_soon_limit: MAX_COMING_SOON_PER_STORE,
        coming_soon_count: comingSoonReady ? await comingSoonCount(db, req.storeId) : 0,
      });
    } catch (err) {
      console.error("[StoreInventory] listProducts error:", err.message);
      res.status(500).json({ error: "Failed to fetch products" });
    }
  }

  static async getProduct(req, res) {
    try {
      const result = await db.query(`SELECT * FROM flash_inventory WHERE id = $1`, [req.params.productId]);
      if (!result.rows.length) return res.status(404).json({ error: "Product not found" });

      const product = result.rows[0];
      if (String(product.store_id) !== String(req.storeId)) {
        return res.status(404).json({ error: "Product not found" });
      }
      res.json({ product: withPhotos(product) });
    } catch (err) {
      console.error("[StoreInventory] getProduct error:", err.message);
      res.status(500).json({ error: "Failed to fetch product" });
    }
  }

  // sizes/stock_by_size arrive as JSON-encoded strings when this request is
  // multipart/form-data (the image-upload path) but as real objects if a
  // caller ever posts plain JSON instead — accepting both means addProduct
  // doesn't silently double-encode or crash depending on content-type.
  static _parseJsonField(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === "string") {
      try { return JSON.parse(value); } catch (_) { return fallback; }
    }
    return value;
  }

  static async addProduct(req, res) {
    const { product_name, category, brand, price, cost_price, description } = req.body;
    const sizes = StoreInventoryController._parseJsonField(req.body.sizes, []);
    const stock_by_size = StoreInventoryController._parseJsonField(req.body.stock_by_size, {});
    const comingSoon = parseComingSoon(req.body.coming_soon);
    if (!product_name || price === undefined || price === null) {
      return res.status(400).json({ error: "product_name and price are required" });
    }

    // OPEN_FOLLOWUPS #21. Presence was the only check here, so a product could
    // be CREATED at any price even though it could not be EDITED to one — and
    // nothing downstream catches it: the schema has no CHECK beyond v40's, and
    // checkout trusts an inventory row's price rather than re-validating it.
    // Same validator as updateProduct, reported in the same
    // { errors: [{ path, msg }] } shape the portal already renders per-field.
    const priceCheck = validateProductPrice(price);
    const costCheck = validateProductCostPrice(cost_price);
    const errors = [];
    if (!priceCheck.ok) errors.push({ path: 'price', msg: priceCheck.msg });
    if (!costCheck.ok) errors.push({ path: 'cost_price', msg: costCheck.msg });
    if (!isStockMap(stock_by_size)) {
      errors.push({ path: 'stock_by_size', msg: 'Stock must be a whole number of 0 or more for every size.' });
    }
    const badSizes = sizesError(sizes);
    if (badSizes) errors.push({ path: 'sizes', msg: badSizes });
    if (description !== undefined && description !== null
        && (typeof description !== 'string' || description.length > 2000)) {
      errors.push({ path: 'description', msg: 'description must be at most 2000 characters' });
    }
    if (comingSoon === undefined) {
      errors.push({ path: 'coming_soon', msg: 'coming_soon must be true or false.' });
    }
    if (errors.length) return res.status(400).json({ errors });

    try {
      // Coming soon: checked before the photo is uploaded, so a refusal here
      // never leaves a stray file. Checked again under the store lock below.
      if (comingSoon === true) {
        if (!(await hasComingSoonColumn({ throwOnError: true, fresh: true }))) {
          return res.status(409).json(COMING_SOON_NOT_READY);
        }
        if ((await comingSoonCount(db, req.storeId)) >= MAX_COMING_SOON_PER_STORE) {
          return res.status(409).json(COMING_SOON_LIMIT);
        }
      }

      // Image is optional at creation time — real magic-byte verification,
      // not just multer's client-declared mimetype, same discipline as
      // driver documents/order photos.
      let imageUrl = null;
      let uploadedPublicId = null;
      if (req.file) {
        const realType = detectRealMimeType(req.file.buffer);
        if (!ALLOWED_IMAGE_TYPES.includes(realType)) {
          return res.status(400).json({ error: BAD_IMAGE_MESSAGE });
        }
        const uploadResult = await s3Service.uploadPublicFile(req.file, "flash-product-images");
        imageUrl = uploadResult.url;
        uploadedPublicId = uploadResult.publicId;
      }

      // After v47 the cover is also the first entry of the photo list.
      // If v47 was rolled back while "applied" is still cached, the INSERT
      // fails on the missing column before writing anything: forget the
      // cached answer and insert without it (the uploaded cover is kept).
      // A coming-soon product (only ever inserted with v47 and v49 applied:
      // v49 requires v47) names the coming_soon column too; an available
      // product is inserted exactly as before, so the default (false) applies.
      const insert = (photosColumn, runner = db, asComingSoon = false) => runner.query(
        asComingSoon
          ? `INSERT INTO flash_inventory (store_id, product_name, category, brand, price, cost_price, sizes, stock_by_size, image_url, description, image_urls, coming_soon)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true) RETURNING *`
          : photosColumn
          ? `INSERT INTO flash_inventory (store_id, product_name, category, brand, price, cost_price, sizes, stock_by_size, image_url, description, image_urls)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`
          : `INSERT INTO flash_inventory (store_id, product_name, category, brand, price, cost_price, sizes, stock_by_size, image_url, description)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          // priceCheck.value / costCheck.value, not the raw body values: these
          // are the parsed, cent-rounded numbers. costCheck.value also fixes a
          // real bug — `cost_price || null` turned a submitted 0 into NULL,
          // because 0 is falsy, so the same input meant "free to us" through
          // updateProduct and "cost unknown" through here.
          req.storeId, product_name, category || null, brand || null, priceCheck.value, costCheck.value,
          JSON.stringify(sizes), JSON.stringify(normalizeStockMap(stock_by_size)), imageUrl, description || null,
          ...(photosColumn || asComingSoon ? [JSON.stringify(imageUrl ? [imageUrl] : [])] : []),
        ],
      );
      let result;
      if (comingSoon === true) {
        // D4 under a lock on the store's row, so two coming-soon adds (or an
        // add and a switch) can't both slip under the limit.
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          await client.query(`SELECT id FROM stores WHERE id = $1 FOR UPDATE`, [req.storeId]);
          if ((await comingSoonCount(client, req.storeId)) >= MAX_COMING_SOON_PER_STORE) {
            await client.query("ROLLBACK");
            // Definitely refused: the upload is attached to nothing.
            if (uploadedPublicId) await discardUpload(uploadedPublicId);
            return res.status(409).json(COMING_SOON_LIMIT);
          }
          result = await insert(true, client, true);
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      } else {
        const withColumn = Boolean(imageUrl) && (await hasProductPhotosColumn());
        try {
          result = await insert(withColumn);
        } catch (err) {
          if (!withColumn || err.code !== "42703") throw err;
          resetInventorySchemaCache();
          result = await insert(false);
        }
      }
      const product = result.rows[0];
      // The public customer catalog (GET /api/inventory) caches this same
      // table for 60s — a store-created product/stock change must not be
      // invisible to real customers for up to a minute.
      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_create", "flash_inventory", product.id,
        ...(comingSoon === true ? [{ coming_soon: true }] : []));
      res.status(201).json({ product: withPhotos(product) });
    } catch (err) {
      console.error("[StoreInventory] addProduct error:", err.message);
      res.status(500).json({ error: "Failed to add product" });
    }
  }

  // Replaces the cover photo. Before v47 that is the only photo (image_url);
  // after it, the first entry of the photo list is replaced too, so the
  // list and image_url never disagree.
  static async updateImage(req, res) {
    const { productId } = req.params;
    if (!req.file) {
      return res.status(400).json({ error: "An image file is required" });
    }
    const realType = detectRealMimeType(req.file.buffer);
    if (!ALLOWED_IMAGE_TYPES.includes(realType)) {
      return res.status(400).json({ error: BAD_IMAGE_MESSAGE });
    }
    // What the portal showed (optional): `expected_cover` is the cover the
    // owner chose to replace; `expected_empty` = "true" means the product had
    // no photo (the owner is adding the first). If the product no longer
    // matches (another tab changed it), nothing is written: 409. Without
    // either field the cover is replaced unconditionally, as before.
    const expectedCover = typeof req.body?.expected_cover === "string" && req.body.expected_cover
      ? req.body.expected_cover : null;
    const expectedEmpty = !expectedCover && String(req.body?.expected_empty) === "true";
    const COVER_CHANGED = { status: 409, error: "The cover changed. Please reload and try again." };
    try {
      // Checked fresh, not from the 60 s cache: during the minute after v47
      // is applied, a stale "not applied" would write only image_url and
      // leave the old cover in a gallery another instance already built.
      // Checked BEFORE uploading, so a failed check leaves no stray file.
      const photosApplied = await hasProductPhotosColumn({ throwOnError: true, fresh: true });
      const uploadResult = await s3Service.uploadPublicFile(req.file, "flash-product-images");
      // Before v47: one atomic UPDATE that also checks the expectation.
      // No row means either not this store's product (404) or the cover
      // changed (409); a plain read tells which.
      const legacyWrite = async () => {
        const result = await db.query(
          `UPDATE flash_inventory SET image_url = $1, updated_at = NOW()
           WHERE id = $2 AND store_id = $3
             AND (CASE WHEN $5::boolean THEN (image_url IS NULL OR image_url = '')
                       WHEN $4::text IS NOT NULL THEN image_url IS NOT DISTINCT FROM $4::text
                       ELSE true END)
           RETURNING *`,
          [uploadResult.url, productId, req.storeId, expectedCover, expectedEmpty],
        );
        if (result.rows[0]) return result.rows[0];
        if (!expectedCover && !expectedEmpty) return null;
        const exists = await db.query(
          `SELECT id FROM flash_inventory WHERE id = $1 AND store_id = $2`,
          [productId, req.storeId],
        );
        return exists.rows.length ? COVER_CHANGED : null;
      };
      let product;
      if (photosApplied) {
        try {
          product = await StoreInventoryController._writePhotos(productId, req.storeId, (photos) => {
            if (expectedCover && photos[0] !== expectedCover) return COVER_CHANGED;
            if (expectedEmpty && photos.length) return COVER_CHANGED;
            return photos.length ? [uploadResult.url, ...photos.slice(1)] : [uploadResult.url];
          });
        } catch (err) {
          // v47 was rolled back while "applied" was still cached: the locked
          // read failed before anything was written, so use the one-photo path.
          if (err.code !== "42703") throw err;
          resetInventorySchemaCache();
          product = await legacyWrite();
        }
      } else {
        product = await legacyWrite();
      }
      // A definite refusal: the upload is attached to nothing, so delete it.
      if (!product || product.error) {
        await discardUpload(uploadResult.publicId);
      }
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (product.error) return res.status(product.status).json({ error: product.error });

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_update_image", "flash_inventory", productId);
      res.json({ product: withPhotos(product) });
    } catch (err) {
      console.error("[StoreInventory] updateImage error:", err.message);
      res.status(500).json({ error: "Failed to update image" });
    }
  }

  // Locked, store-scoped read-modify-write of a product's photo list (v47).
  // `change(photos)` gets the current list (cover first) and returns the new
  // one, or an { error, status } object to refuse without writing. image_url
  // is always kept equal to the first photo. Returns the updated row, null
  // when the product isn't this store's, or the refusal object.
  static async _writePhotos(productId, storeId, change) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        `SELECT id, image_url, image_urls FROM flash_inventory WHERE id = $1 AND store_id = $2 FOR UPDATE`,
        [productId, storeId],
      );
      if (!locked.rows.length) {
        await client.query("ROLLBACK");
        return null;
      }
      const next = change(productPhotos(locked.rows[0]));
      if (!Array.isArray(next)) {
        await client.query("ROLLBACK");
        return next;
      }
      const result = await client.query(
        `UPDATE flash_inventory SET image_urls = $1, image_url = $2, updated_at = NOW()
         WHERE id = $3 AND store_id = $4 RETURNING *`,
        [JSON.stringify(next), next[0] || null, productId, storeId],
      );
      await client.query("COMMIT");
      return result.rows[0];
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // POST /:productId/photos -- add one photo at the end of the list (up to
  // MAX_PRODUCT_PHOTOS). Same upload checks as every product image: multer's
  // type and 10MB limit, then the real bytes (magic number) must be JPG/PNG,
  // and the product must belong to the token's store (404 otherwise).
  static async addPhoto(req, res) {
    const { productId } = req.params;
    if (!req.file) {
      return res.status(400).json({ error: "An image file is required" });
    }
    const realType = detectRealMimeType(req.file.buffer);
    if (!ALLOWED_IMAGE_TYPES.includes(realType)) {
      return res.status(400).json({ error: BAD_IMAGE_MESSAGE });
    }
    try {
      if (!(await hasProductPhotosColumn({ throwOnError: true }))) {
        return res.status(409).json(PHOTOS_NOT_READY);
      }
      // Checked before uploading so a full or foreign product never leaves a
      // stray file in storage; checked again under the lock below.
      const current = await db.query(
        `SELECT id, image_url, image_urls FROM flash_inventory WHERE id = $1 AND store_id = $2`,
        [productId, req.storeId],
      );
      if (!current.rows.length) return res.status(404).json({ error: "Product not found" });
      if (productPhotos(current.rows[0]).length >= MAX_PRODUCT_PHOTOS) {
        return res.status(400).json({ error: `A product can have at most ${MAX_PRODUCT_PHOTOS} photos.` });
      }

      const uploadResult = await s3Service.uploadPublicFile(req.file, "flash-product-images");
      // If the locked append is definitely refused (another tab filled the
      // gallery since the check above), the uploaded file is attached to
      // nothing: delete it. On a thrown error the outcome is unknown (a
      // COMMIT can succeed even if its acknowledgment is lost), so the file
      // is kept rather than risk deleting a photo the gallery uses.
      let product;
      try {
        product = await StoreInventoryController._writePhotos(productId, req.storeId, (photos) => (
          photos.length >= MAX_PRODUCT_PHOTOS
            ? { status: 400, error: `A product can have at most ${MAX_PRODUCT_PHOTOS} photos.` }
            : [...photos, uploadResult.url]
        ));
      } catch (err) {
        // v47 was rolled back after the check above: the locked read failed
        // before any write, so the outcome is definite. Delete the upload.
        if (err.code !== "42703") throw err;
        resetInventorySchemaCache();
        await discardUpload(uploadResult.publicId);
        return res.status(409).json(PHOTOS_NOT_READY);
      }
      if (!product || product.error) {
        await discardUpload(uploadResult.publicId);
      }
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (product.error) return res.status(product.status).json({ error: product.error });

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_add_photo", "flash_inventory", productId);
      res.status(201).json({ product: withPhotos(product) });
    } catch (err) {
      console.error("[StoreInventory] addPhoto error:", err.message);
      res.status(500).json({ error: "Failed to add photo" });
    }
  }

  // PATCH /:productId/photos { image_urls: [...] } -- reorder and/or remove.
  // Only photos the product already has may appear, each at most once, so this
  // can never point a product at an arbitrary URL. The first is the cover.
  //
  // expected_image_urls (optional, sent by the portal) is the list the page
  // loaded. Under the lock, if the product's photos are no longer exactly
  // that list (e.g. another tab added one), nothing is written: 409, so a
  // stale reorder can't silently drop a photo added meanwhile.
  static async updatePhotos(req, res) {
    const { productId } = req.params;
    const list = req.body?.image_urls;
    const expected = req.body?.expected_image_urls;
    const isPhotoList = (v) => Array.isArray(v) && v.length <= MAX_PRODUCT_PHOTOS
      && v.every((u) => typeof u === "string" && u.length > 0)
      && new Set(v).size === v.length;
    if (!isPhotoList(list)) {
      return res.status(400).json({
        error: `image_urls must be a list of up to ${MAX_PRODUCT_PHOTOS} of this product's photos, each once.`,
      });
    }
    if (expected !== undefined && !isPhotoList(expected)) {
      return res.status(400).json({ error: "expected_image_urls must be the list of photos the page loaded." });
    }
    try {
      if (!(await hasProductPhotosColumn({ throwOnError: true }))) {
        return res.status(409).json(PHOTOS_NOT_READY);
      }
      const product = await StoreInventoryController._writePhotos(productId, req.storeId, (photos) => (
        list.every((u) => photos.includes(u)) && (expected === undefined || samePhotos(photos, expected))
          ? list
          : { status: 409, error: "The photos changed. Please reload and try again." }
      ));
      if (!product) return res.status(404).json({ error: "Product not found" });
      if (product.error) return res.status(product.status).json({ error: product.error });

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_update_photos", "flash_inventory", productId,
        { count: list.length });
      res.json({ product: withPhotos(product) });
    } catch (err) {
      console.error("[StoreInventory] updatePhotos error:", err.message);
      res.status(500).json({ error: "Failed to update photos" });
    }
  }

  // Sets a product's stock per size. Locked (SELECT ... FOR UPDATE inside a
  // transaction), so it is correctly ordered against a concurrent checkout.
  //
  // The lock alone can't stop a lost sale: the portal reads the stock, the
  // owner types for a few seconds, a customer buys meanwhile, and the portal
  // then sends the whole old map. So the portal also sends the stock it last
  // saw (expected_stock_by_size). Under the lock, if the current stock differs
  // from it, nothing is written and the answer is 409 STOCK_CHANGED with the
  // current stock, so the owner reloads and sees the sale.
  //
  // expected_stock_by_size is optional only so a portal tab opened before
  // this change keeps working; that tab gets the old, unchecked overwrite
  // (FOUND_ISSUES). The current portal always sends it.
  static async updateStock(req, res) {
    const { productId } = req.params;
    const { stock_by_size, expected_stock_by_size } = req.body;
    if (!stock_by_size || typeof stock_by_size !== "object" || Array.isArray(stock_by_size)) {
      return res.status(400).json({ error: "stock_by_size object is required" });
    }
    if (!isStockMap(stock_by_size)) {
      return res.status(400).json({ error: "Stock must be a whole number of 0 or more for every size." });
    }
    if (expected_stock_by_size !== undefined && !isStockMap(expected_stock_by_size)) {
      return res.status(400).json({ error: "expected_stock_by_size must map each size to a whole number." });
    }
    const client = await db.connect();
    try {
      await client.query("BEGIN");

      const existing = await client.query(
        `SELECT id, stock_by_size FROM flash_inventory WHERE id = $1 AND store_id = $2 FOR UPDATE`,
        [productId, req.storeId],
      );
      if (!existing.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Product not found" });
      }

      if (expected_stock_by_size !== undefined
          && !sameStock(existing.rows[0].stock_by_size, expected_stock_by_size)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: "Stock changed, reload",
          code: "STOCK_CHANGED",
          stock_by_size: jsonField(existing.rows[0].stock_by_size, {}) || {},
        });
      }

      const result = await client.query(
        `UPDATE flash_inventory SET stock_by_size = $1, updated_at = NOW()
         WHERE id = $2 AND store_id = $3 RETURNING *`,
        [JSON.stringify(normalizeStockMap(stock_by_size)), productId, req.storeId],
      );

      await client.query("COMMIT");

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_update_stock", "flash_inventory", productId);
      res.json({ product: withPhotos(result.rows[0]) });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("[StoreInventory] updateStock error:", err.message);
      res.status(500).json({ error: "Failed to update stock" });
    } finally {
      client.release();
    }
  }

  // PATCH /:productId — correct a product's details after creation.
  //
  // Until this existed a store could add a product but never fix it. A
  // mistyped price could only be resolved by deactivating and re-adding,
  // which loses the product's id and its order history. In a marketplace
  // whose commission is a percentage OF THAT PRICE, an uncorrectable price
  // is the sharpest gap in the portal.
  //
  // WHITELISTED FIELDS ONLY, built as a parameterised SET list. The column
  // names come from EDITABLE_FIELDS below and never from the request, so a
  // caller cannot reach store_id, is_active, id or the timestamps by adding
  // keys to the body. Deliberately excluded:
  //   stock_by_size / image_url — own endpoints, with their own semantics
  //   is_active                 — deactivate/reactivate, so the change is audited as itself
  //   store_id                  — reassigning a product to another store is not an edit
  static async updateProduct(req, res) {
    const { productId } = req.params;

    const EDITABLE_FIELDS = {
      product_name: (v) => (typeof v === 'string' && v.trim().length >= 2 && v.trim().length <= 200
        ? { ok: true, value: v.trim() } : { ok: false, msg: 'product_name must be 2-200 characters' }),
      // Parsed and range-checked rather than passed through: price drives
      // commission, so a NaN or a negative reaching NUMERIC(10,2) would be a
      // money bug, not a validation nicety.
      //
      // Shared with addProduct below and with the legacy admin REST route
      // (OPEN_FOLLOWUPS #21) — one rule, three call sites, so they cannot
      // drift. The reasoning about why the write path is the only place a
      // bound can be enforced lives with the function in utils/helpers.js.
      price: validateProductPrice,
      cost_price: validateProductCostPrice,
      category: (v) => (v === null || v === '' || (typeof v === 'string' && v.length <= 100)
        ? { ok: true, value: v === '' ? null : v } : { ok: false, msg: 'category must be at most 100 characters' }),
      brand: (v) => (v === null || v === '' || (typeof v === 'string' && v.length <= 100)
        ? { ok: true, value: v === '' ? null : v } : { ok: false, msg: 'brand must be at most 100 characters' }),
      description: (v) => (v === null || v === '' || (typeof v === 'string' && v.length <= 2000)
        ? { ok: true, value: v === '' ? null : v } : { ok: false, msg: 'description must be at most 2000 characters' }),
    };

    const setFragments = [];
    const values = [];
    const errors = [];

    for (const [field, validate] of Object.entries(EDITABLE_FIELDS)) {
      // Only fields actually present are touched, so a partial PATCH cannot
      // blank out a column the caller never mentioned.
      if (!Object.prototype.hasOwnProperty.call(req.body, field)) continue;
      const result = validate(req.body[field]);
      if (!result.ok) {
        // `path`/`msg`, deliberately matching express-validator's wire shape
        // rather than inventing a second one: the portal's api.js already
        // normalizes that shape into per-field messages, so hand-rolled
        // validation here renders next to the offending input for free.
        errors.push({ path: field, msg: result.msg });
        continue;
      }
      values.push(result.value);
      setFragments.push(`${field} = $${values.length}`);
    }

    if (errors.length) return res.status(400).json({ errors });
    if (!setFragments.length) {
      return res.status(400).json({ error: 'No editable fields supplied.' });
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      // Locked and store-scoped before the write, matching updateStock. 404
      // rather than 403 so another store's product id is not confirmed to
      // exist.
      const existing = await client.query(
        `SELECT id, price FROM flash_inventory WHERE id = $1 AND store_id = $2 FOR UPDATE`,
        [productId, req.storeId],
      );
      if (!existing.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Product not found" });
      }

      values.push(productId, req.storeId);
      const result = await client.query(
        `UPDATE flash_inventory SET ${setFragments.join(', ')}, updated_at = NOW()
         WHERE id = $${values.length - 1} AND store_id = $${values.length} RETURNING *`,
        values,
      );

      await client.query("COMMIT");

      await clearCache("cache:*/inventory*");
      // The previous price is recorded in the audit metadata, because "why did
      // this order's commission not match the current price" is answerable
      // only if the price at the time is recoverable. Orders already freeze
      // their own unit_price, so this is for reconstructing the store's
      // intent, not the order's maths.
      StoreAction.log(
        req.storeUserId, req.storeId, "product_update", "flash_inventory", productId,
        { fields: setFragments.map((f) => f.split(' = ')[0]), previous_price: existing.rows[0].price },
      );
      res.json({ product: result.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("[StoreInventory] updateProduct error:", err.message);
      res.status(500).json({ error: "Failed to update product" });
    } finally {
      client.release();
    }
  }

  // PATCH /:productId/coming-soon { coming_soon: true | false }
  //
  // The only way the flag changes (D5: the admin panel shows it read-only).
  // Photos, description, price, sizes and stock are never touched, so making
  // an item available keeps everything the store entered.
  //
  // Switching ON is refused when:
  //   - the product is in an unpaid (payment_pending) order (D1), 409
  //     PRODUCT_IN_CHECKOUT: the customer can still pay for what they chose,
  //     and an unpaid order is cancelled after 30 minutes anyway;
  //   - the store already has MAX_COMING_SOON_PER_STORE coming-soon products
  //     (D4), 409 COMING_SOON_LIMIT.
  // Paid orders are not affected either way: nothing after payment reads the
  // flag.
  //
  // Locks, in the same order as checkout: the store row (for D4) only when
  // switching on, then the product row FOR UPDATE. Order.create locks the
  // product row before it writes the order, so the payment_pending check
  // below either sees that order or runs before it exists, and the order
  // then sees the product as coming soon and is refused.
  static async setComingSoon(req, res) {
    const { productId } = req.params;
    const want = parseComingSoon(req.body?.coming_soon);
    if (typeof want !== "boolean") {
      return res.status(400).json({ errors: [{ path: "coming_soon", msg: "coming_soon must be true or false." }] });
    }
    let client;
    try {
      if (!(await hasComingSoonColumn({ throwOnError: true, fresh: true }))) {
        return res.status(409).json(COMING_SOON_NOT_READY);
      }
      client = await db.connect();
      await client.query("BEGIN");
      if (want) {
        await client.query(`SELECT id FROM stores WHERE id = $1 FOR UPDATE`, [req.storeId]);
      }
      const existing = await client.query(
        `SELECT id, coming_soon FROM flash_inventory WHERE id = $1 AND store_id = $2 FOR UPDATE`,
        [productId, req.storeId],
      );
      if (!existing.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Product not found" });
      }
      if (want && existing.rows[0].coming_soon !== true) {
        const inCheckout = await client.query(
          `SELECT 1 FROM orders o
           JOIN order_items oi ON oi.order_id = o.id
           WHERE o.status = 'payment_pending' AND oi.product_id = $1
           LIMIT 1`,
          [String(productId)],
        );
        if (inCheckout.rows.length) {
          await client.query("ROLLBACK");
          return res.status(409).json(IN_CHECKOUT);
        }
        if ((await comingSoonCount(client, req.storeId)) >= MAX_COMING_SOON_PER_STORE) {
          await client.query("ROLLBACK");
          return res.status(409).json(COMING_SOON_LIMIT);
        }
      }
      const result = await client.query(
        `UPDATE flash_inventory SET coming_soon = $1, updated_at = NOW()
         WHERE id = $2 AND store_id = $3 RETURNING *`,
        [want, productId, req.storeId],
      );
      await client.query("COMMIT");

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId,
        want ? "product_coming_soon_on" : "product_coming_soon_off", "flash_inventory", productId);
      res.json({ product: withPhotos(result.rows[0]) });
    } catch (err) {
      if (client) await client.query("ROLLBACK").catch(() => {});
      console.error("[StoreInventory] setComingSoon error:", err.message);
      res.status(500).json({ error: "Failed to update the product" });
    } finally {
      if (client) client.release();
    }
  }

  static async deactivateProduct(req, res) {
    const { productId } = req.params;
    try {
      const result = await db.query(
        `UPDATE flash_inventory SET is_active = false, updated_at = NOW()
         WHERE id = $1 AND store_id = $2 RETURNING *`,
        [productId, req.storeId],
      );
      if (!result.rows.length) return res.status(404).json({ error: "Product not found" });

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_deactivate", "flash_inventory", productId);
      res.json({ product: result.rows[0] });
    } catch (err) {
      console.error("[StoreInventory] deactivateProduct error:", err.message);
      res.status(500).json({ error: "Failed to deactivate product" });
    }
  }

  // The inverse of deactivateProduct. Without it a product deactivated by
  // mistake was gone from the catalogue permanently — the row still there,
  // still correct, and only restorable with direct database access.
  //
  // Mirrors deactivateProduct exactly, including clearing the inventory cache:
  // a reactivated product must reappear on the customer storefront, and a
  // stale cache would make the button look broken.
  static async reactivateProduct(req, res) {
    const { productId } = req.params;
    try {
      const result = await db.query(
        `UPDATE flash_inventory SET is_active = true, updated_at = NOW()
         WHERE id = $1 AND store_id = $2 RETURNING *`,
        [productId, req.storeId],
      );
      if (!result.rows.length) return res.status(404).json({ error: "Product not found" });

      await clearCache("cache:*/inventory*");
      StoreAction.log(req.storeUserId, req.storeId, "product_reactivate", "flash_inventory", productId);
      res.json({ product: result.rows[0] });
    } catch (err) {
      console.error("[StoreInventory] reactivateProduct error:", err.message);
      res.status(500).json({ error: "Failed to reactivate product" });
    }
  }
}

module.exports = StoreInventoryController;
