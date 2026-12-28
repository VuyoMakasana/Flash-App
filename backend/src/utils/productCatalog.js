'use strict';

// Cap drop: what a product looks like to customers, and its photo list.
//
// PHOTOS. flash_inventory.image_urls (v47) holds up to MAX_PRODUCT_PHOTOS
// photos in order; the first is the cover. image_url is kept as the cover so
// app versions that only read image_url keep working. Before v47, or for a
// product whose photos were never managed, image_urls is empty (or absent)
// and image_url is the only photo. If something else changed image_url (the
// admin panel, the legacy admin route), that cover still leads the list.
//
// STOCK. Customers never see exact counts or any store-only data (cost_price,
// store_id, stock_by_size). Per size they see whether it is in stock, and how
// many are left only when LOW_STOCK_THRESHOLD or fewer remain ("Only 2 left").
// A sizeless product's stock isn't tracked (Order.create caps it per order
// instead), so it is never shown as sold out.
//
// COMING SOON (v49). A coming-soon product can be seen but not bought yet:
// `coming_soon: true`, and no stock information at all (no "in stock", no
// "Only 2 left", never "sold out"), whatever stock the store has entered.

const MAX_PRODUCT_PHOTOS = 5;
const LOW_STOCK_THRESHOLD = 3;

// sizes / stock_by_size / image_urls are jsonb, but older writes stored JSON
// strings (same helper as Order.js / storeInventoryController).
function jsonField(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function productPhotos(row) {
  const raw = jsonField(row?.image_urls, []);
  const urls = Array.isArray(raw) ? raw.filter((u) => typeof u === 'string' && u.length > 0) : [];
  const cover = typeof row?.image_url === 'string' && row.image_url.length > 0 ? row.image_url : null;
  const ordered = cover && urls[0] !== cover ? [cover, ...urls.filter((u) => u !== cover)] : urls;
  return [...new Set(ordered)].slice(0, MAX_PRODUCT_PHOTOS);
}

function publicStock(row) {
  const sizes = jsonField(row?.sizes, []);
  if (!Array.isArray(sizes) || sizes.length === 0) {
    return { stock: [], sold_out: false };
  }
  const counts = jsonField(row?.stock_by_size, {}) || {};
  const stock = sizes.map((size) => {
    const n = Math.max(0, parseInt(counts[size] ?? 0, 10) || 0);
    const entry = { size: String(size), in_stock: n > 0 };
    if (n > 0 && n <= LOW_STOCK_THRESHOLD) entry.left = n;
    return entry;
  });
  return { stock, sold_out: stock.every((s) => !s.in_stock) };
}

// WHICH SHOP SELLS THIS (Stage 0 PR 12). Inventory.js builds this as one
// jsonb object per row; here it is rebuilt field by field, for the same reason
// everything else on this shape is: a column added to that subquery later
// cannot reach a customer by accident. Three fields, and never the address or
// the owner's details -- a small shop may be trading from someone's home.
//
// Null when the row has no shop. The app reads this defensively and shows the
// card exactly as it does today when it is missing, which is what makes the
// OTA safe to publish before or after this backend ships.
function publicStore(value) {
  const store = jsonField(value, null);
  if (!store || typeof store !== 'object' || !store.id) return null;
  return {
    id: store.id,
    name: typeof store.name === 'string' ? store.name : null,
    logo_url: typeof store.logo_url === 'string' ? store.logo_url : null,
  };
}

// Built from an explicit list of fields, so a column added to the query later
// can never leak to customers by accident.
function toPublicProduct(row) {
  const images = productPhotos(row);
  const comingSoon = row.coming_soon === true;
  const { stock, sold_out } = comingSoon ? { stock: [], sold_out: false } : publicStock(row);
  return {
    id: row.id,
    product_name: row.product_name,
    category: row.category,
    brand: row.brand,
    price: row.price,
    sizes: jsonField(row.sizes, []),
    image_url: images[0] || null,
    images,
    stock,
    sold_out,
    coming_soon: comingSoon,
    description: row.description,
    is_active: row.is_active,
    created_at: row.created_at,
    updated_at: row.updated_at,
    store: publicStore(row.store),
  };
}

module.exports = {
  MAX_PRODUCT_PHOTOS,
  LOW_STOCK_THRESHOLD,
  jsonField,
  productPhotos,
  publicStock,
  publicStore,
  toPublicProduct,
};
