/**
 * UI skeletons PR: products come only from the backend. A failed request or
 * an unexpected answer rejects (so the app can say "Couldn't load products")
 * instead of falling back to demo products that could not be ordered.
 */
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { products: { getAll: jest.fn() } },
}));

import api from '../services/api';
import { fetchProducts, fetchStoreProducts, normaliseStore } from '../services/products';

beforeEach(() => jest.clearAllMocks());

test('maps backend rows to the shape the screens use', async () => {
  api.products.getAll.mockResolvedValueOnce({
    products: [
      { id: 'uuid-1', product_name: 'Tee', category: 'Men', price: '199.00', sizes: '["S","M"]', image_url: 'https://x/y.jpg', brand: 'Flash', description: 'Cotton', store: { id: 'shop-1', name: 'Flash Closet', logo_url: 'https://x/l.png' } },
      { id: 'uuid-2', product_name: 'Cap', price: '99.5', sizes: ['One'] },
    ],
  });

  const list = await fetchProducts();

  // Stage 0 PR 12: `storeId` (which the backend never sent, so it was always
  // null) is replaced by `store`. The second row has none, which is what a
  // product from an older backend or a stale cache looks like.
  expect(list).toEqual([
    { id: 'uuid-1', name: 'Tee', category: 'Men', price: 199, sizes: ['S', 'M'], image: 'https://x/y.jpg', images: ['https://x/y.jpg'], stock: null, comingSoon: false, soldOut: false, badge: 'Flash', description: 'Cotton', store: { id: 'shop-1', name: 'Flash Closet', logo: 'https://x/l.png' } },
    expect.objectContaining({ id: 'uuid-2', name: 'Cap', category: 'All', price: 99.5, sizes: ['One'], badge: null, description: '', store: null }),
  ]);
});

// ── the shop (Stage 0 PR 12) ──────────────────────────────────────────────

describe('normaliseStore', () => {
  test('keeps id, name and logo, and drops everything else', () => {
    expect(normaliseStore({ id: 's1', name: 'Shop', logo_url: 'https://x/l.png', address: '12 Home St' }))
      .toEqual({ id: 's1', name: 'Shop', logo: 'https://x/l.png' });
  });

  test('a name with spaces around it is trimmed', () => {
    expect(normaliseStore({ id: 's1', name: '  Shop  ' }).name).toBe('Shop');
  });

  test.each([
    ['nothing at all', undefined],
    ['null', null],
    ['not an object', 'Shop'],
    ['no id', { name: 'Shop' }],
    ['an empty id', { id: '', name: 'Shop' }],
    ['no name', { id: 's1' }],
    ['a blank name', { id: 's1', name: '   ' }],
  ])('%s becomes null, so a screen has one thing to check', (_label, value) => {
    expect(normaliseStore(value)).toBeNull();
  });

  test('a missing logo is null rather than undefined', () => {
    expect(normaliseStore({ id: 's1', name: 'Shop' }).logo).toBeNull();
  });
});

describe('fetchStoreProducts', () => {
  test('asks the catalog endpoint for one shop, with the same query as Home', async () => {
    api.products.getAll.mockResolvedValueOnce({ products: [] });
    await fetchStoreProducts('shop-1');
    // The same endpoint and the same visibility rule as Home, plus the shop.
    expect(api.products.getAll).toHaveBeenCalledWith('?include_coming_soon=1&limit=100&storeId=shop-1');
  });

  test('the shop id is URL-encoded, never pasted into the query raw', async () => {
    api.products.getAll.mockResolvedValueOnce({ products: [] });
    await fetchStoreProducts('a b&c=d');
    expect(api.products.getAll).toHaveBeenCalledWith('?include_coming_soon=1&limit=100&storeId=a%20b%26c%3Dd');
  });

  test('a shop with nothing on sale is an empty list, not an error', async () => {
    api.products.getAll.mockResolvedValueOnce({ products: [] });
    await expect(fetchStoreProducts('shop-1')).resolves.toEqual([]);
  });

  test('an unexpected answer rejects, the same way the catalog does', async () => {
    api.products.getAll.mockResolvedValueOnce({ nope: true });
    await expect(fetchStoreProducts('shop-1')).rejects.toThrow('Unexpected product list');
  });
});

test('an empty store is an empty list, not demo products', async () => {
  api.products.getAll.mockResolvedValueOnce({ products: [] });
  await expect(fetchProducts()).resolves.toEqual([]);
});

test('a failed request rejects', async () => {
  api.products.getAll.mockRejectedValueOnce(new Error('Request timed out'));
  await expect(fetchProducts()).rejects.toThrow('Request timed out');
});

test('an answer without a product list rejects', async () => {
  api.products.getAll.mockResolvedValueOnce({ error: 'nope' });
  await expect(fetchProducts()).rejects.toThrow('Unexpected product list');
});

test('bad sizes data gives no sizes instead of failing the whole list', async () => {
  api.products.getAll.mockResolvedValueOnce({ products: [{ id: 'a', product_name: 'A', price: '1', sizes: '{not json' }] });
  const [p] = await fetchProducts();
  expect(p.sizes).toEqual([]);
});

describe('cap drop: photos, stock and sold out', () => {
  const { normaliseProduct, sizeStock, isOneSizeLabel } = require('../services/products');
  const CAP = {
    id: 'cap', product_name: 'FLASH CORE', category: 'Casual', price: '220.00', sizes: ['One Size'],
    image_url: 'https://cdn/side.jpg', images: ['https://cdn/side.jpg', 'https://cdn/front.jpg', 'https://cdn/strap.jpg'],
    stock: [{ size: 'One Size', in_stock: true, left: 2 }], sold_out: false,
  };

  test('photos in order, the cover is `image`', () => {
    const p = normaliseProduct(CAP);
    expect(p.images).toEqual(CAP.images);
    expect(p.image).toBe('https://cdn/side.jpg');
  });

  test('per size: in stock, and the count only as the server sent it', () => {
    const p = normaliseProduct(CAP);
    expect(p.stock).toEqual([{ size: 'One Size', inStock: true, left: 2 }]);
    expect(sizeStock(p, 'One Size')).toEqual({ inStock: true, left: 2 });
    expect(p.soldOut).toBe(false);
  });

  test('sold out', () => {
    const p = normaliseProduct({ ...CAP, stock: [{ size: 'One Size', in_stock: false }], sold_out: true });
    expect(p.soldOut).toBe(true);
    expect(sizeStock(p, 'One Size')).toEqual({ inStock: false, left: null });
  });

  test('an older backend (no images, no stock): one photo, everything available', () => {
    const p = normaliseProduct({ id: 'a', product_name: 'A', price: '1', sizes: ['M'], image_url: 'https://cdn/a.jpg' });
    expect(p.images).toEqual(['https://cdn/a.jpg']);
    expect(p.stock).toBeNull();
    expect(sizeStock(p, 'M')).toEqual({ inStock: true, left: null });
  });

  test.each([['One Size', true], ['one size', true], ['OneSize', true], ['M', false], ['One', false], [undefined, false]])(
    'isOneSizeLabel(%p) is %p', (label, expected) => {
      expect(isOneSizeLabel(label)).toBe(expected);
    },
  );
});
