/**
 * Loads the shop's products from the backend (/api/inventory) and maps them
 * to the shape the screens use.
 *
 * Resolves with an array (possibly empty: the store has nothing listed).
 * Rejects when the request fails or the answer is not a product list, so the
 * caller can show "Couldn't load products" instead of anything made up. There
 * is deliberately no demo/fallback list: demo products could not be ordered.
 */
import api from './api';

const DEFAULT_IMAGE = 'https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=800';

function parseSizes(sizes) {
  if (Array.isArray(sizes)) return sizes;
  try {
    const parsed = JSON.parse(sizes || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

// Photos in order, cover first (`images` from the backend). An older backend
// only sends image_url, so that is the single photo.
function parsePhotos(p) {
  const list = Array.isArray(p.images)
    ? p.images.filter((u) => typeof u === 'string' && u.length > 0)
    : [];
  if (list.length) return list;
  return [p.image_url || DEFAULT_IMAGE];
}

// Per size: in stock or not, and `left` only when 3 or fewer remain (the
// backend never sends exact counts). null when the backend sent no stock
// (an older backend): treat everything as available, checkout still decides.
function parseStock(stock) {
  if (!Array.isArray(stock)) return null;
  return stock
    .filter((s) => s && typeof s.size === 'string')
    .map((s) => ({
      size: s.size,
      inStock: s.in_stock !== false,
      left: Number.isInteger(s.left) && s.left > 0 ? s.left : null,
    }));
}

// A size label such as "One Size", "One size" or "onesize".
export function isOneSizeLabel(size) {
  return typeof size === 'string' && /^one\s*size$/i.test(size.trim());
}

// What the screens need to know about one size: { inStock, left }.
// Unknown stock (older backend, or a size missing from the list) is shown as
// available; the order itself is still checked by the server.
export function sizeStock(product, size) {
  const entry = product?.stock?.find((s) => s.size === size);
  if (!entry) return { inStock: true, left: null };
  return { inStock: entry.inStock, left: entry.left };
}

// WHICH SHOP SELLS THIS (Stage 0 PR 12). The backend sends
// `store: { id, name, logo_url }` on every product. A build of this app may
// run against a backend that does not send it yet, and cached products from
// before the OTA have no `store` either -- so this answers null, and every
// screen treats null as "no shop to show" rather than an error. That is what
// makes the OTA safe to publish before or after the backend deploys.
export function normaliseStore(store) {
  if (!store || typeof store !== 'object') return null;
  const id = typeof store.id === 'string' && store.id ? store.id : null;
  if (!id) return null;
  const name = typeof store.name === 'string' && store.name.trim() ? store.name.trim() : null;
  // A shop with no name is not worth a pill: there would be nothing to read.
  if (!name) return null;
  return { id, name, logo: typeof store.logo_url === 'string' && store.logo_url ? store.logo_url : null };
}

export function normaliseProduct(p) {
  const images = parsePhotos(p);
  return {
    id:          p.id,
    name:        p.product_name,
    category:    p.category    || 'All',
    price:       parseFloat(p.price),
    sizes:       parseSizes(p.sizes),
    // `image` stays the cover (Home card, cart line); `images` is the gallery.
    image:       images[0],
    images,
    stock:       parseStock(p.stock),
    // Coming soon: shown with a label, never buyable (the server refuses it
    // anyway). Such a product is never "sold out": it isn't on sale yet.
    comingSoon:  p.coming_soon === true,
    soldOut:     p.coming_soon !== true && p.sold_out === true,
    // `badge` is the BRAND, and keeps its name so nothing that reads it has to
    // change. Since PR 12 the card's pill shows the SHOP instead (founder's
    // decision, 2026-12-28) and the brand moved to the product page -- it is
    // not deleted, and it is still the pill when no shop is known.
    badge:       p.brand       || null,
    description: p.description || '',
    // The shop, as an object. Replaces the old `storeId`, which was always
    // null: /api/inventory never sent a per-product store_id, only the
    // top-level "flash_closet" literal, so nothing ever read a real value
    // out of it.
    store:       normaliseStore(p.store),
  };
}

// Home's "Coming soon" chip. Any other chip is a category.
export const COMING_SOON_CHIP = 'Coming soon';

export function matchesChip(product, chip) {
  if (chip === 'All') return true;
  if (chip === COMING_SOON_CHIP) return product.comingSoon === true;
  return product.category === chip;
}

// Available products first, then coming soon; the order within each group is
// kept (the server's order: boosted first, then newest).
export function comingSoonLast(list) {
  return [...list.filter((p) => !p.comingSoon), ...list.filter((p) => p.comingSoon)];
}

// This app version knows how to show coming-soon products, so it asks for
// them (an older version never does, and never sees them). Up to 100
// products, the most the server sends in one list.
export const PRODUCT_LIST_QUERY = '?include_coming_soon=1&limit=100';

export async function fetchProducts() {
  const data = await api.products.getAll(PRODUCT_LIST_QUERY);
  if (!Array.isArray(data?.products)) {
    throw new Error('Unexpected product list');
  }
  return data.products.map(normaliseProduct);
}

// One shop's products, for the shop page. Deliberately the SAME endpoint and
// the same query as the catalog, with one more parameter: the server applies
// exactly the same visibility rule, so a shop page can never show a product
// the Home list would hide. A shop with nothing on sale resolves with [].
export async function fetchStoreProducts(storeId) {
  const data = await api.products.getAll(`${PRODUCT_LIST_QUERY}&storeId=${encodeURIComponent(storeId)}`);
  if (!Array.isArray(data?.products)) {
    throw new Error('Unexpected product list');
  }
  return data.products.map(normaliseProduct);
}
