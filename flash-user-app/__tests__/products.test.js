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
    { id: 'uuid-1', name: 'Tee', category: 'Men', price: 199, sizes: ['S', 'M'], image: 'https://x/y.jpg', badge: 'Flash', description: 'Cotton', storeId: null },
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
