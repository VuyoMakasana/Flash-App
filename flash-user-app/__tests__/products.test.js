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
import { fetchProducts } from '../services/products';

beforeEach(() => jest.clearAllMocks());

test('maps backend rows to the shape the screens use', async () => {
  api.products.getAll.mockResolvedValueOnce({
    products: [
      { id: 'uuid-1', product_name: 'Tee', category: 'Men', price: '199.00', sizes: '["S","M"]', image_url: 'https://x/y.jpg', brand: 'Flash', description: 'Cotton', store_id: null },
      { id: 'uuid-2', product_name: 'Cap', price: '99.5', sizes: ['One'] },
    ],
  });

  const list = await fetchProducts();

  expect(list).toEqual([
    { id: 'uuid-1', name: 'Tee', category: 'Men', price: 199, sizes: ['S', 'M'], image: 'https://x/y.jpg', images: ['https://x/y.jpg'], stock: null, comingSoon: false, soldOut: false, badge: 'Flash', description: 'Cotton', storeId: null },
    expect.objectContaining({ id: 'uuid-2', name: 'Cap', category: 'All', price: 99.5, sizes: ['One'], badge: null, description: '', storeId: null }),
  ]);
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
