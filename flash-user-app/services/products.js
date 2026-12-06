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
    soldOut:     p.sold_out === true,
    badge:       p.brand       || null,
    description: p.description || '',
    // No default here: flash_inventory has no store_id column today (it's a
    // single-store table), so the backend never actually returns one. A
    // 'flash_closet' fallback previously masqueraded as a real per-product
    // store id, which defeated HomeScreen's own `stores.length > 1` check
    // meant to hide the shop-filter row until real multi-store data exists.
    storeId:     p.store_id    || null,
  };
}

export async function fetchProducts() {
  const data = await api.products.getAll();
  if (!Array.isArray(data?.products)) {
    throw new Error('Unexpected product list');
  }
  return data.products.map(normaliseProduct);
}
