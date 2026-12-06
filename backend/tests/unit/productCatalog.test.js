'use strict';
/**
 * Cap drop: what customers see of a product. Photos in order (cover first),
 * per size "in stock" plus a count only when 3 or fewer are left, and never
 * cost_price, store_id or the exact stock map.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/models/Inventory', () => ({ getProducts: jest.fn(), getProduct: jest.fn() }));
jest.mock('../../src/models/AdminAction', () => ({ log: jest.fn() }));
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn(), cache: () => (req, res, next) => next() }));

const { productPhotos, publicStock, toPublicProduct } = require('../../src/utils/productCatalog');
const Inventory = require('../../src/models/Inventory');
const InventoryController = require('../../src/controllers/inventoryController');

const CAP = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  product_name: 'FLASH CORE',
  category: 'Casual',
  brand: null,
  price: '220.00',
  cost_price: '80.00',
  store_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sizes: ['One Size'],
  stock_by_size: { 'One Size': 7 },
  image_url: 'https://cdn/side.jpg',
  image_urls: ['https://cdn/side.jpg', 'https://cdn/front.jpg', 'https://cdn/strap.jpg'],
  description: 'Black cap',
  is_active: true,
  created_at: '2026-12-06T08:00:00Z',
  updated_at: '2026-12-06T08:00:00Z',
};

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe('productPhotos', () => {
  test('returns the photos in order, cover first', () => {
    expect(productPhotos(CAP)).toEqual(['https://cdn/side.jpg', 'https://cdn/front.jpg', 'https://cdn/strap.jpg']);
  });

  test('before v47 (no image_urls) the cover is the only photo', () => {
    const { image_urls, ...legacy } = CAP;
    expect(productPhotos(legacy)).toEqual(['https://cdn/side.jpg']);
    expect(productPhotos({ ...legacy, image_url: null })).toEqual([]);
  });

  test('a cover changed elsewhere still leads, without duplicates, at most 5', () => {
    expect(productPhotos({ ...CAP, image_url: 'https://cdn/front.jpg' }))
      .toEqual(['https://cdn/front.jpg', 'https://cdn/side.jpg', 'https://cdn/strap.jpg']);
    const many = ['a', 'b', 'c', 'd', 'e'].map((x) => `https://cdn/${x}.jpg`);
    expect(productPhotos({ image_url: 'https://cdn/z.jpg', image_urls: many })).toHaveLength(5);
  });

  test('accepts a JSON-string column and ignores junk entries', () => {
    expect(productPhotos({ image_url: null, image_urls: '["https://cdn/a.jpg", 5, ""]' })).toEqual(['https://cdn/a.jpg']);
  });
});

describe('publicStock', () => {
  test.each([
    [7, { size: 'One Size', in_stock: true }, false],
    [3, { size: 'One Size', in_stock: true, left: 3 }, false],
    [1, { size: 'One Size', in_stock: true, left: 1 }, false],
    [0, { size: 'One Size', in_stock: false }, true],
  ])('%i left -> %j, sold out %s', (n, entry, soldOut) => {
    expect(publicStock({ sizes: ['One Size'], stock_by_size: { 'One Size': n } })).toEqual({ stock: [entry], sold_out: soldOut });
  });

  test('a size missing from the stock map, or negative, is out of stock', () => {
    expect(publicStock({ sizes: ['S', 'M'], stock_by_size: { S: -2 } }).stock)
      .toEqual([{ size: 'S', in_stock: false }, { size: 'M', in_stock: false }]);
  });

  test('a product with one size left in stock is not sold out', () => {
    expect(publicStock({ sizes: ['S', 'M'], stock_by_size: { S: 0, M: 9 } }).sold_out).toBe(false);
  });

  test('a sizeless product (stock not tracked) is never sold out', () => {
    expect(publicStock({ sizes: [], stock_by_size: {} })).toEqual({ stock: [], sold_out: false });
  });
});

describe('toPublicProduct', () => {
  test('never includes cost_price, store_id or the exact stock map', () => {
    const p = toPublicProduct(CAP);
    expect(p).not.toHaveProperty('cost_price');
    expect(p).not.toHaveProperty('store_id');
    expect(p).not.toHaveProperty('stock_by_size');
    expect(p).not.toHaveProperty('image_urls');
    expect(JSON.stringify(p)).not.toContain('80.00');
  });

  test('keeps image_url as the cover for older apps, and adds the ordered photos', () => {
    const p = toPublicProduct(CAP);
    expect(p.image_url).toBe('https://cdn/side.jpg');
    expect(p.images).toHaveLength(3);
    expect(p.stock).toEqual([{ size: 'One Size', in_stock: true }]);
    expect(p.sold_out).toBe(false);
    expect(p.price).toBe('220.00');
  });
});

describe('GET /api/inventory and /:id answer with the public shape', () => {
  test('the list', async () => {
    Inventory.getProducts.mockResolvedValue([{ ...CAP, stock_by_size: { 'One Size': 2 } }]);
    const res = mockRes();
    await InventoryController.getProducts({ query: {} }, res);
    const [body] = res.json.mock.calls[0];
    expect(body.products[0].stock).toEqual([{ size: 'One Size', in_stock: true, left: 2 }]);
    expect(body.products[0]).not.toHaveProperty('cost_price');
    expect(body.products[0]).not.toHaveProperty('stock_by_size');
  });

  test('one product', async () => {
    Inventory.getProduct.mockResolvedValue({ ...CAP, stock_by_size: { 'One Size': 0 } });
    const res = mockRes();
    await InventoryController.getProduct({ params: { productId: CAP.id } }, res);
    const [body] = res.json.mock.calls[0];
    expect(body.product.sold_out).toBe(true);
    expect(body.product.images[0]).toBe('https://cdn/side.jpg');
  });
});
