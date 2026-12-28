const BaseModel = require("./BaseModel");
const { hasProductPhotosColumn, resetInventorySchemaCache, comingSoonSql } = require("../services/inventorySchema");
const { customerStoreFilterSql } = require("../services/partnerStores");

// Public-facing reads (getProducts/getProduct) must never return cost_price —
// it's Flash's internal wholesale/margin data, not something either public
// endpoint should expose to an unauthenticated caller. Admin-only writes
// (addProduct/updateStock) still return it via RETURNING * since that's an
// admin action that legitimately needs to see what it just set.
//
// Cap drop: stock_by_size is read here only so the controller can derive
// "in stock / only N left" (utils/productCatalog.toPublicProduct); the exact
// counts are never sent to customers. image_urls (v47) is read once it exists.
// coming_soon (v49) is read through comingSoonSql, which works whether or not
// the column exists (false without it).
const IS_COMING_SOON = comingSoonSql("flash_inventory");

// Stage 0 PR 12 -- WHICH SHOP SELLS THIS. A correlated subquery, deliberately,
// rather than a LEFT JOIN: `stores` and `flash_inventory` share five column
// names (id, description, is_active, created_at, updated_at), so joining would
// make every unqualified name in PUBLIC_COLUMNS ambiguous and force a rewrite
// of the whole list. This way the existing list is untouched and one object
// comes back per row.
//
// Only the three fields a customer needs to recognise a shop. `address` and
// `banner_url` are deliberately left out: the card shows a name, and a small
// shop's address may be someone's home -- the shop page reads those from
// GET /api/stores/:id, which already applies the same visibility filter.
//
// NULL when the product has no store row, which the app treats as "no shop
// to show" rather than an error. In practice STORE_IS_LIVE below already
// requires one, so a visible product always has a store; this stays truthful
// if that ever changes.
const PRODUCT_STORE = `(
    SELECT jsonb_build_object('id', ps.id, 'name', ps.name, 'logo_url', ps.logo_url)
      FROM stores ps WHERE ps.id = flash_inventory.store_id
  ) AS store`;

const PUBLIC_COLUMNS = `id, product_name, category, brand, price, sizes,
  stock_by_size, image_url, description, is_active, created_at, updated_at,
  ${IS_COMING_SOON} AS coming_soon,
  ${PRODUCT_STORE}`;

async function publicColumns() {
  return (await hasProductPhotosColumn()) ? `${PUBLIC_COLUMNS}, image_urls` : PUBLIC_COLUMNS;
}

// Runs a public read with the right column list. If v47 was rolled back while
// this process still has "applied" cached (up to 60 s), the query fails with
// undefined_column (42703): forget the cached answer and read again without
// image_urls, so the catalog never fails because of a rollback.
async function publicQuery(model, buildSql, params) {
  const columns = await publicColumns();
  try {
    return await model.query(buildSql(columns), params);
  } catch (err) {
    if (err.code !== "42703" || columns === PUBLIC_COLUMNS) throw err;
    resetInventorySchemaCache();
    return model.query(buildSql(PUBLIC_COLUMNS), params);
  }
}

// H4 (#94): customers only see products whose store is active and approved —
// the same rule Store.listActive applies to stores. A suspended, rejected or
// pending store's products are hidden here and refused by Order.create.
//
// Partner stores Stage 0 PR 4: `partnerFilter` adds one more condition on the
// same store row — "and it is Flash's own stock" — while the `partner_stores`
// switch is off, so a partner store's products drop out of the catalog for
// exactly the same reason, and in exactly the same place, as a suspended
// store's. It is '' when partner stores are live, so the SQL is then
// character-for-character today's. See services/partnerStores.js.
const storeIsLiveSql = (partnerFilter) => `EXISTS (
      SELECT 1 FROM stores s
      WHERE s.id = flash_inventory.store_id AND s.is_active = true AND s.status = 'approved'${partnerFilter}
    )`;

// Coming-soon products (v49). App versions released before this feature
// don't know the flag and would offer a working "Add to Cart", so they never
// see a coming-soon product: it is left out unless the caller asks for it.
//   "exclude" (default): available products only, exactly today's list;
//   "include": available products first, then coming-soon ones;
//   "only":    coming-soon products only.
const COMING_SOON_MODES = ["exclude", "include", "only"];

class Inventory extends BaseModel {
  // `storeId` (Stage 0 PR 12) narrows the list to one shop, for the shop page.
  // It NARROWS ONLY: it is ANDed on top of STORE_IS_LIVE, so asking for a
  // suspended, unapproved, partner-while-the-switch-is-off or gate-failing
  // shop by id returns an empty list, exactly as that shop's products are
  // absent from the unfiltered list. It can never widen what is visible.
  static async getProducts(category, page = 1, limit = 20, { comingSoon = "exclude", viewerId = null, storeId = null } = {}) {
    const mode = COMING_SOON_MODES.includes(comingSoon) ? comingSoon : "exclude";
    const offset = (page - 1) * limit;
    const STORE_IS_LIVE = storeIsLiveSql(await customerStoreFilterSql("s", { viewerId }));
    // Final admin-panel completion pass, §4 — a real, active boost
    // (Boost.activateBoost, product_id-targeted) now actually ranks its
    // product first, instead of store_boosts existing with no observable
    // effect on any listing. Correlated EXISTS against flash_inventory's
    // own id, so no join/column-list change is needed above.
    const boostedFirst = `EXISTS (
      SELECT 1 FROM store_boosts sb
      WHERE sb.product_id = flash_inventory.id AND sb.status = 'active' AND sb.expires_at > NOW()
    ) DESC`;
    // Params are built in step with the clauses so the placeholder numbers
    // cannot drift: $1 and $2 stay limit/offset, and each optional filter
    // takes the next number as it is added.
    const params = [limit, offset];
    const categoryFilter = category ? ` AND category=$${params.push(category)}` : "";
    const storeFilter = storeId ? ` AND flash_inventory.store_id=$${params.push(storeId)}` : "";
    const comingSoonFilter = {
      exclude: ` AND NOT ${IS_COMING_SOON}`,
      include: "",
      only: ` AND ${IS_COMING_SOON}`,
    }[mode];
    // Available first, then coming soon (only matters for "include").
    const comingSoonLast = mode === "include" ? `${IS_COMING_SOON} ASC, ` : "";
    const result = await publicQuery(
      this,
      (columns) => `SELECT ${columns} FROM flash_inventory WHERE is_active=true AND ${STORE_IS_LIVE}${comingSoonFilter}${categoryFilter}${storeFilter} ORDER BY ${comingSoonLast}${boostedFirst}, created_at DESC LIMIT $1 OFFSET $2`,
      params,
    );
    return result.rows;
  }

  // A coming-soon product is "not found" unless the caller asks for it, for
  // the same reason as the list above.
  static async getProduct(productId, { includeComingSoon = false, viewerId = null } = {}) {
    const comingSoonFilter = includeComingSoon ? "" : ` AND NOT ${IS_COMING_SOON}`;
    const STORE_IS_LIVE = storeIsLiveSql(await customerStoreFilterSql("s", { viewerId }));
    const result = await publicQuery(
      this,
      (columns) => `SELECT ${columns} FROM flash_inventory WHERE id=$1 AND is_active=true AND ${STORE_IS_LIVE}${comingSoonFilter}`,
      [productId],
    );
    return result.rows[0];
  }

  static async addProduct(productData) {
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
    } = productData;
    const result = await this.query(
      `INSERT INTO flash_inventory (product_name, category, brand, price, cost_price, sizes, stock_by_size, image_url, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        product_name,
        category,
        brand,
        price,
        cost_price,
        JSON.stringify(sizes || []),
        JSON.stringify(stock_by_size || {}),
        image_url,
        description,
      ],
    );
    return result.rows[0];
  }

  // F-05 remediation — was a bare, non-transactional UPDATE with no lock,
  // unlike Order.create()'s decrement of this same table. Wrapping it in a
  // real transaction with SELECT...FOR UPDATE first makes this write
  // correctly serialize against a concurrent customer checkout on the same
  // product (matching the exact locking primitive already proven correct
  // there) rather than racing it with no ordering guarantee at all.
  //
  // Residual limitation, not fixed by this change: this endpoint accepts a
  // full replacement of stock_by_size, not a per-size delta. Locking
  // guarantees the write is atomic and correctly ordered relative to a
  // concurrent checkout, but if an admin's request was built from a stock
  // count read before that checkout's decrement landed, applying their
  // full (now-stale) object can still overwrite the decrement once this
  // lock is acquired — the values themselves are stale, not the timing.
  // Fully closing that needs either per-size delta semantics or optimistic
  // concurrency (reject the write if the row changed since it was read),
  // both real API/UI changes beyond this fix's scope — flagged, not solved
  // silently, in the audit report this fix responds to.
  static async updateStock(productId, stockBySize) {
    return await this.transaction(async (client) => {
      const existing = await client.query(
        `SELECT id FROM flash_inventory WHERE id = $1 FOR UPDATE`,
        [productId],
      );
      if (!existing.rows.length) return null;

      const result = await client.query(
        `UPDATE flash_inventory SET stock_by_size=$1, updated_at=NOW() WHERE id=$2 RETURNING *`,
        [JSON.stringify(stockBySize), productId],
      );
      return result.rows[0];
    });
  }

  static async deleteProduct(productId) {
    await this.query(
      "UPDATE flash_inventory SET is_active=false, updated_at=NOW() WHERE id=$1",
      [productId],
    );
  }
}

module.exports = Inventory;
