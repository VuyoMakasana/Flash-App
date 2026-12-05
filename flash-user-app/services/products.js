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

export function normaliseProduct(p) {
  return {
    id:          p.id,
    name:        p.product_name,
    category:    p.category    || 'All',
    price:       parseFloat(p.price),
    sizes:       parseSizes(p.sizes),
    image:       p.image_url   || DEFAULT_IMAGE,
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
