'use strict';
/**
 * tests/unit/storeComingSoon.test.js
 *
 * Coming-soon products (PR B), the branches the integration test
 * (tests/integration/comingSoonProducts.test.js) can't reach cheaply:
 *
 *   - PATCH /:productId/coming-soon: input check, "v49 not applied yet",
 *     lock order, D1 and D4 refusals, switching off with no checks, a failure
 *     rolling back.
 *   - addProduct with coming_soon: the new field checks (sizes, description,
 *     coming_soon), and the D4 refusal under the lock discarding the upload.
 *   - The public catalog: the limit is capped at 100 (D4) and only a client
 *     that asks sees coming-soon products (D2).
 *   - Inventory.getProducts / getProduct build the right filter per mode.
 *   - The product-photo upload wrapper answers every upload problem with a 400
 *     instead of a 500 (FI-273).
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/s3Service', () => ({
  uploadPublicFile: jest.fn(),
  deletePublicFile: jest.fn().mockResolvedValue(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn(), cache: () => (req, res, next) => next() }));
jest.mock('../../src/utils/fileSignature', () => ({ detectRealMimeType: jest.fn(() => 'image/jpeg') }));
jest.mock('../../src/services/inventorySchema', () => ({
  hasProductPhotosColumn: jest.fn().mockResolvedValue(true),
  hasComingSoonColumn: jest.fn().mockResolvedValue(true),
  comingSoonSql: (row) => `COALESCE((to_jsonb(${row}) ->> 'coming_soon')::boolean, false)`,
  resetInventorySchemaCache: jest.fn(),
}));

const db = require('../../src/config/database');
const s3Service = require('../../src/services/s3Service');
const StoreAction = require('../../src/models/StoreAction');
const { clearCache } = require('../../src/middleware/cache');
const { hasComingSoonColumn } = require('../../src/services/inventorySchema');
const StoreInventoryController = require('../../src/controllers/storeInventoryController');

const MY_STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PRODUCT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}
const mockReq = (o = {}) => ({ storeId: MY_STORE, storeUserId: 'u1', query: {}, params: {}, body: {}, ...o });

// A pg client whose answers are picked by what the SQL is doing.
function mockClient({ product = { id: PRODUCT_ID, coming_soon: false }, inCheckout = false, count = 0, failOn = null } = {}) {
  const client = {
    query: jest.fn(async (sql) => {
      const s = String(sql);
      if (failOn && s.includes(failOn)) throw new Error('boom');
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(s)) return { rows: [] };
      if (s.includes('FROM stores')) return { rows: [{ id: MY_STORE }] };
      if (s.includes('FROM flash_inventory WHERE id = $1 AND store_id = $2 FOR UPDATE')) return { rows: product ? [product] : [] };
      if (s.includes("o.status = 'payment_pending'")) return { rows: inCheckout ? [{ '?column?': 1 }] : [] };
      if (s.includes('count(*)')) return { rows: [{ n: count }] };
      if (s.startsWith('UPDATE flash_inventory') || s.trim().startsWith('UPDATE flash_inventory')) {
        return { rows: [{ id: PRODUCT_ID, coming_soon: s && true, image_url: null, image_urls: [] }] };
      }
      if (s.includes('INSERT INTO flash_inventory')) return { rows: [{ id: PRODUCT_ID, coming_soon: true, image_url: 'u', image_urls: ['u'] }] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  db.connect.mockResolvedValue(client);
  return client;
}
const sqlOf = (client) => client.query.mock.calls.map(([s]) => String(s).replace(/\s+/g, ' ').trim());

beforeEach(() => {
  jest.clearAllMocks();
  hasComingSoonColumn.mockResolvedValue(true);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// ─── PATCH /:productId/coming-soon ──────────────────────────────────────────
describe('setComingSoon', () => {
  const run = async (body) => {
    const res = mockRes();
    await StoreInventoryController.setComingSoon(mockReq({ params: { productId: PRODUCT_ID }, body }), res);
    return res;
  };

  test.each([[{}], [{ coming_soon: 'yes' }], [{ coming_soon: 1 }], [{ coming_soon: null }]])(
    'anything but true/false is a 400 before the database is touched (%j)', async (body) => {
      const res = await run(body);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].errors[0].path).toBe('coming_soon');
      expect(db.connect).not.toHaveBeenCalled();
    });

  test('before v49 is applied: 409 COMING_SOON_NOT_READY, asked fresh, nothing opened', async () => {
    hasComingSoonColumn.mockResolvedValue(false);
    const res = await run({ coming_soon: true });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('COMING_SOON_NOT_READY');
    expect(hasComingSoonColumn).toHaveBeenCalledWith({ throwOnError: true, fresh: true });
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('switching on: store row lock, then product row lock, then the checks, then the write', async () => {
    const client = mockClient();
    const res = await run({ coming_soon: true });
    expect(res.status).not.toHaveBeenCalled();
    const sql = sqlOf(client);
    const at = (re) => sql.findIndex((s) => re.test(s));
    expect(at(/^BEGIN/)).toBe(0);
    expect(at(/FROM stores WHERE id = \$1 FOR UPDATE/)).toBe(1);
    expect(at(/FROM flash_inventory WHERE id = \$1 AND store_id = \$2 FOR UPDATE/)).toBe(2);
    expect(at(/payment_pending/)).toBe(3);
    expect(at(/count\(\*\)/)).toBe(4);
    expect(at(/^UPDATE flash_inventory SET coming_soon = \$1/)).toBe(5);
    expect(at(/^COMMIT/)).toBe(6);
    const update = client.query.mock.calls[5];
    expect(update[1]).toEqual([true, PRODUCT_ID, MY_STORE]);
    expect(clearCache).toHaveBeenCalledWith('cache:*/inventory*');
    expect(StoreAction.log).toHaveBeenCalledWith('u1', MY_STORE, 'product_coming_soon_on', 'flash_inventory', PRODUCT_ID);
    expect(client.release).toHaveBeenCalled();
  });

  test('D1: in a payment_pending order: 409 PRODUCT_IN_CHECKOUT, rolled back, nothing written or logged', async () => {
    const client = mockClient({ inCheckout: true });
    const res = await run({ coming_soon: true });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      error: "This item is in a customer's checkout right now. Try again in a few minutes.",
      code: 'PRODUCT_IN_CHECKOUT',
    });
    const sql = sqlOf(client);
    expect(sql).toContain('ROLLBACK');
    expect(sql.some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(StoreAction.log).not.toHaveBeenCalled();
    expect(clearCache).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalled();
  });

  test('D1 looks only at payment_pending orders, by the product id as text', async () => {
    const client = mockClient();
    await run({ coming_soon: true });
    const call = client.query.mock.calls.find(([s]) => String(s).includes('payment_pending'));
    expect(call[1]).toEqual([PRODUCT_ID]);
    expect(String(call[0])).toMatch(/o\.status = 'payment_pending' AND oi\.product_id = \$1/);
  });

  test('D4: the store already has 100: 409 COMING_SOON_LIMIT, rolled back', async () => {
    const client = mockClient({ count: 100 });
    const res = await run({ coming_soon: true });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('COMING_SOON_LIMIT');
    expect(sqlOf(client).some((s) => s.startsWith('UPDATE'))).toBe(false);
  });

  test('99 is still under the limit', async () => {
    mockClient({ count: 99 });
    const res = await run({ coming_soon: true });
    expect(res.status).not.toHaveBeenCalled();
  });

  test('already coming soon: no checks (it is not a new one), the write is a no-op', async () => {
    const client = mockClient({ product: { id: PRODUCT_ID, coming_soon: true }, inCheckout: true, count: 100 });
    const res = await run({ coming_soon: true });
    expect(res.status).not.toHaveBeenCalled();
    const sql = sqlOf(client);
    expect(sql.some((s) => s.includes('payment_pending'))).toBe(false);
    expect(sql.some((s) => s.includes('count(*)'))).toBe(false);
  });

  test('switching off: no store lock, no checks, logged as _off', async () => {
    const client = mockClient({ product: { id: PRODUCT_ID, coming_soon: true }, inCheckout: true, count: 100 });
    const res = await run({ coming_soon: false });
    expect(res.status).not.toHaveBeenCalled();
    const sql = sqlOf(client);
    expect(sql.some((s) => s.includes('FROM stores'))).toBe(false);
    expect(sql.some((s) => s.includes('payment_pending'))).toBe(false);
    expect(client.query.mock.calls.find(([s]) => String(s).includes('UPDATE flash_inventory'))[1]).toEqual([false, PRODUCT_ID, MY_STORE]);
    expect(StoreAction.log).toHaveBeenCalledWith('u1', MY_STORE, 'product_coming_soon_off', 'flash_inventory', PRODUCT_ID);
  });

  test('"true" / "false" strings are accepted too', async () => {
    const client = mockClient({ product: { id: PRODUCT_ID, coming_soon: true } });
    await run({ coming_soon: 'false' });
    expect(client.query.mock.calls.find(([s]) => String(s).includes('UPDATE flash_inventory'))[1][0]).toBe(false);
  });

  test("another store's product (or none): 404, rolled back, nothing written", async () => {
    const client = mockClient({ product: null });
    const res = await run({ coming_soon: true });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(sqlOf(client)).toContain('ROLLBACK');
    expect(sqlOf(client).some((s) => s.startsWith('UPDATE'))).toBe(false);
  });

  test('a database failure mid-way rolls back, releases the client and is a 500', async () => {
    const client = mockClient({ failOn: 'payment_pending' });
    const res = await run({ coming_soon: true });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to update the product' });
    expect(sqlOf(client)).toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalled();
    expect(StoreAction.log).not.toHaveBeenCalled();
  });
});

// ─── addProduct with the new fields ─────────────────────────────────────────
describe('addProduct: coming soon, sizes and description', () => {
  const base = { product_name: 'Linen shirt', price: '399', sizes: '["S","M"]', stock_by_size: '{"S":1,"M":2}' };
  const file = { buffer: Buffer.from('x'), mimetype: 'image/jpeg', originalname: 'a.jpg' };
  const add = async (body, extra = {}) => {
    const res = mockRes();
    await StoreInventoryController.addProduct(mockReq({ body: { ...base, ...body }, ...extra }), res);
    return res;
  };
  const errorPaths = (res) => res.json.mock.calls[0][0].errors.map((e) => e.path);

  test.each([
    ['more than 20 sizes', JSON.stringify(Array.from({ length: 21 }, (_, i) => `S${i}`)), 'Add at most 20 sizes.'],
    ['an empty size', '["S",""]', 'Each size must be 1-20 characters.'],
    ['a size over 20 characters', JSON.stringify(['x'.repeat(21)]), 'Each size must be 1-20 characters.'],
    ['a repeated size', '["M"," M"]', 'Each size can only be listed once.'],
    ['sizes that are not a list', '{"S":1}', 'Add at most 20 sizes.'],
  ])('%s is a 400 on sizes', async (_label, sizes, msg) => {
    const res = await add({ sizes });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].errors).toContainEqual({ path: 'sizes', msg });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('a description over 2000 characters is a 400', async () => {
    const res = await add({ description: 'x'.repeat(2001) });
    expect(errorPaths(res)).toEqual(['description']);
  });

  test('coming_soon that is not true/false is a 400', async () => {
    const res = await add({ coming_soon: 'soon' });
    expect(errorPaths(res)).toEqual(['coming_soon']);
  });

  test('before v49: 409 COMING_SOON_NOT_READY before any upload', async () => {
    hasComingSoonColumn.mockResolvedValue(false);
    const res = await add({ coming_soon: 'true' }, { file });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('COMING_SOON_NOT_READY');
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });

  test('D4 pre-check: 100 already: 409 before any upload', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ n: 100 }] });
    const res = await add({ coming_soon: 'true' }, { file });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('COMING_SOON_LIMIT');
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });

  test('D4 under the lock (another add won the race): 409, rolled back, the upload is discarded', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ n: 99 }] });
    s3Service.uploadPublicFile.mockResolvedValueOnce({ url: 'https://cdn.test/a.jpg', publicId: 'flash-product-images/a' });
    const client = mockClient({ count: 100 });
    const res = await add({ coming_soon: 'true' }, { file });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('COMING_SOON_LIMIT');
    expect(sqlOf(client)).toContain('ROLLBACK');
    expect(sqlOf(client).some((s) => s.startsWith('INSERT'))).toBe(false);
    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('flash-product-images/a');
    expect(client.release).toHaveBeenCalled();
  });

  test('coming soon: inserted with coming_soon = true under the store lock, photo list = the cover', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ n: 3 }] });
    s3Service.uploadPublicFile.mockResolvedValueOnce({ url: 'https://cdn.test/a.jpg', publicId: 'p' });
    const client = mockClient({ count: 3 });
    const res = await add({ coming_soon: 'true', description: 'Arrives Friday' }, { file });
    expect(res.status).toHaveBeenCalledWith(201);
    const sql = sqlOf(client);
    expect(sql.indexOf(sql.find((s) => s.includes('FROM stores')))).toBeLessThan(sql.indexOf(sql.find((s) => s.startsWith('INSERT'))));
    const [insertSql, params] = client.query.mock.calls.find(([s]) => String(s).includes('INSERT INTO flash_inventory'));
    expect(insertSql).toMatch(/image_urls, coming_soon\)/);
    expect(insertSql).toMatch(/\$11,true\)/);
    expect(params[0]).toBe(MY_STORE);
    expect(params[9]).toBe('Arrives Friday');
    expect(params[10]).toBe(JSON.stringify(['https://cdn.test/a.jpg']));
    expect(StoreAction.log).toHaveBeenCalledWith('u1', MY_STORE, 'product_create', 'flash_inventory', PRODUCT_ID, { coming_soon: true });
    expect(res.json.mock.calls[0][0].product.coming_soon).toBe(true);
  });

  test('coming soon without a photo: an empty photo list', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ n: 0 }] });
    const client = mockClient();
    await add({ coming_soon: true });
    const [, params] = client.query.mock.calls.find(([s]) => String(s).includes('INSERT INTO flash_inventory'));
    expect(params[8]).toBeNull();
    expect(params[10]).toBe('[]');
  });

  test('coming_soon false (or absent): the old insert, no coming_soon column named, no transaction', async () => {
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: null }] });
    const res = await add({ coming_soon: 'false' });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(db.connect).not.toHaveBeenCalled();
    expect(hasComingSoonColumn).not.toHaveBeenCalled();
    expect(String(db.query.mock.calls[0][0])).not.toMatch(/coming_soon/);
    expect(StoreAction.log).toHaveBeenCalledWith('u1', MY_STORE, 'product_create', 'flash_inventory', PRODUCT_ID);
    expect(res.json.mock.calls[0][0].product.coming_soon).toBe(false);
  });
});

// ─── The public catalog: D2 and the D4 page cap ─────────────────────────────
describe('public catalog (GET /api/inventory)', () => {
  let Inventory;
  let InventoryController;
  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../../src/models/Inventory', () => ({ getProducts: jest.fn(), getProduct: jest.fn() }));
      Inventory = require('../../src/models/Inventory');
      InventoryController = require('../../src/controllers/inventoryController');
    });
  });
  const list = async (query) => {
    Inventory.getProducts.mockResolvedValue([]);
    const res = mockRes();
    await InventoryController.getProducts({ query }, res);
    return Inventory.getProducts.mock.calls.at(-1);
  };

  test.each([
    [{}, 1, 20],
    [{ limit: '100' }, 1, 100],
    [{ limit: '5000' }, 1, 100],
    [{ limit: '0' }, 1, 20],
    [{ limit: '-3' }, 1, 20],
    [{ limit: 'all' }, 1, 20],
    [{ page: '3', limit: '50' }, 3, 50],
    [{ page: '0' }, 1, 20],
    [{ page: 'x' }, 1, 20],
  ])('paging %j -> page %i, limit %i', async (query, page, limit) => {
    const [, p, l] = await list(query);
    expect([p, l]).toEqual([page, limit]);
  });

  test.each([
    [{}, 'exclude'],
    [{ include_coming_soon: '0' }, 'exclude'],
    [{ include_coming_soon: 'yes' }, 'exclude'],
    [{ include_coming_soon: '1' }, 'include'],
    [{ include_coming_soon: 'true' }, 'include'],
    [{ coming_soon: 'only' }, 'only'],
    [{ coming_soon: 'all' }, 'exclude'],
  ])('%j -> %s', async (query, mode) => {
    const [, , , opts] = await list(query);
    // Stage 0 PR 8: an ordinary request carries no viewer, which is also
    // what keeps the shared catalog cache entry shared.
    // Stage 0 PR 12: and no storeId, so the unfiltered catalog stays the
    // unfiltered catalog. This is an exact-equality assertion on purpose --
    // it is what catches a new option reaching the model unnoticed.
    expect(opts).toEqual({ comingSoon: mode, viewerId: null, storeId: null });
  });

  test('GET /:id includes coming soon only when asked', async () => {
    Inventory.getProduct.mockResolvedValue(null);
    await InventoryController.getProduct({ params: { productId: PRODUCT_ID }, query: {} }, mockRes());
    expect(Inventory.getProduct).toHaveBeenLastCalledWith(PRODUCT_ID, { includeComingSoon: false, viewerId: null });
    await InventoryController.getProduct({ params: { productId: PRODUCT_ID }, query: { include_coming_soon: '1' } }, mockRes());
    expect(Inventory.getProduct).toHaveBeenLastCalledWith(PRODUCT_ID, { includeComingSoon: true, viewerId: null });
  });
});

// ─── Inventory model SQL ────────────────────────────────────────────────────
describe('Inventory model filters', () => {
  const Inventory = jest.requireActual('../../src/models/Inventory');
  const IS = "COALESCE((to_jsonb(flash_inventory) ->> 'coming_soon')::boolean, false)";
  const lastSql = () => String(db.query.mock.calls.at(-1)[0]);

  beforeEach(() => db.query.mockResolvedValue({ rows: [] }));

  test('default (exclude): NOT coming soon, so old apps see exactly what they saw', async () => {
    await Inventory.getProducts(undefined, 1, 20);
    expect(lastSql()).toContain(`AND NOT ${IS}`);
  });

  test('include: no filter, coming soon sorted after available', async () => {
    await Inventory.getProducts('Shirts', 1, 100, { comingSoon: 'include' });
    expect(lastSql()).not.toContain(`AND NOT ${IS}`);
    expect(lastSql()).toContain(`ORDER BY ${IS} ASC, `);
  });

  test('only: just coming soon', async () => {
    await Inventory.getProducts(undefined, 1, 100, { comingSoon: 'only' });
    expect(lastSql()).toContain(`AND ${IS}`);
    expect(lastSql()).not.toContain(`AND NOT ${IS}`);
  });

  test('an unknown mode falls back to exclude', async () => {
    await Inventory.getProducts(undefined, 1, 20, { comingSoon: 'everything' });
    expect(lastSql()).toContain(`AND NOT ${IS}`);
  });

  test('getProduct hides coming soon unless asked', async () => {
    await Inventory.getProduct(PRODUCT_ID);
    expect(lastSql()).toContain(`AND NOT ${IS}`);
    await Inventory.getProduct(PRODUCT_ID, { includeComingSoon: true });
    expect(lastSql()).not.toContain(`AND NOT ${IS}`);
  });

  test('every public row carries coming_soon', async () => {
    await Inventory.getProducts(undefined, 1, 20);
    expect(lastSql()).toContain(`${IS} AS coming_soon`);
  });
});

// ─── The product-photo upload wrapper (FI-273) ──────────────────────────────
describe('product photo uploads answer problems with a 400, not a 500', () => {
  let app;
  let request;
  beforeAll(() => {
    request = require('supertest');
    jest.isolateModules(() => {
      const pass = (req, res, next) => { req.storeId = MY_STORE; req.storeUserId = 'u1'; next(); };
      jest.doMock('../../src/middleware/auth', () => ({
        authenticateStore: pass,
        requireOwnStore: pass,
        requireStorePasswordCurrent: pass,
        requireStoreRole: () => pass,
      }));
      jest.doMock('../../src/middleware/rateLimiter', () => ({ storeWriteLimiter: (req, res, next) => next() }));
      jest.doMock('../../src/middleware/requireFeature', () => ({ requireFeature: () => (req, res, next) => next() }));
      jest.doMock('../../src/controllers/storeInventoryController', () => ({
        listProducts: jest.fn(), getProduct: jest.fn(), updateStock: jest.fn(), updatePhotos: jest.fn(),
        updateProduct: jest.fn(), deactivateProduct: jest.fn(), reactivateProduct: jest.fn(), setComingSoon: jest.fn(),
        addProduct: jest.fn((req, res) => res.status(201).json({ got: Boolean(req.file) })),
        updateImage: jest.fn((req, res) => res.json({ got: Boolean(req.file) })),
        addPhoto: jest.fn((req, res) => res.json({ got: Boolean(req.file) })),
      }));
      const express = require('express');
      app = express();
      app.use('/api/store/inventory', require('../../src/routes/storeInventoryRoutes'));
      // Same shape as the real global handler: anything reaching it is a 500.
      app.use((err, req, res, _next) => res.status(500).json({ error: 'Internal server error' }));
    });
  });

  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

  test('a JPG goes through to the controller', async () => {
    const res = await request(app).post('/api/store/inventory').attach('image', jpg, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ got: true });
  });

  test.each([
    ['POST /', 'post', '/api/store/inventory'],
    ['PATCH /:id/image', 'patch', `/api/store/inventory/${PRODUCT_ID}/image`],
    ['POST /:id/photos', 'post', `/api/store/inventory/${PRODUCT_ID}/photos`],
  ])('%s: a non-image file is a 400 BAD_PHOTO', async (_label, method, url) => {
    const res = await request(app)[method](url).attach('image', Buffer.from('hello'), { filename: 'a.txt', contentType: 'text/plain' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Only JPG and PNG images are allowed.', code: 'BAD_PHOTO' });
  });

  test('over 10 MB is a 400 with the size limit in words', async () => {
    const big = Buffer.alloc(10 * 1024 * 1024 + 1);
    const res = await request(app).post('/api/store/inventory').attach('image', big, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Each photo must be 10 MB or smaller.', code: 'BAD_PHOTO' });
  });

  test('two photos in one request is a 400', async () => {
    const res = await request(app).post(`/api/store/inventory/${PRODUCT_ID}/photos`)
      .attach('image', jpg, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .attach('image', jpg, { filename: 'b.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Send one photo at a time.', code: 'BAD_PHOTO' });
  });

  test('a photo under another field name is a 400', async () => {
    const res = await request(app).post('/api/store/inventory').attach('photo', jpg, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_PHOTO');
  });

  test('the coming-soon switch route exists and runs the store id check first', async () => {
    const res = await request(app).patch('/api/store/inventory/not-a-uuid/coming-soon').send({ coming_soon: true });
    expect(res.status).toBe(400);
  });
});

// ─── The portal list: readiness and the store's real coming-soon total ─────
describe('listProducts tells the portal about coming soon', () => {
  test('after v49: ready, the limit, and the store-wide count (not just this page)', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: PRODUCT_ID, coming_soon: true }] })
      .mockResolvedValueOnce({ rows: [{ n: 42 }] });
    const res = mockRes();
    await StoreInventoryController.listProducts(mockReq(), res);
    const body = res.json.mock.calls[0][0];
    expect(body).toMatchObject({ coming_soon_ready: true, coming_soon_limit: 100, coming_soon_count: 42 });
    expect(body.products[0].coming_soon).toBe(true);
    const [countSql, countParams] = db.query.mock.calls[1];
    expect(countSql).toMatch(/WHERE store_id = \$1 AND coming_soon/);
    expect(countParams).toEqual([MY_STORE]);
  });

  test('before v49: not ready, count 0, and no count query (the column does not exist)', async () => {
    hasComingSoonColumn.mockResolvedValue(false);
    db.query.mockResolvedValueOnce({ rows: [{ id: PRODUCT_ID }] });
    const res = mockRes();
    await StoreInventoryController.listProducts(mockReq(), res);
    expect(res.json.mock.calls[0][0]).toMatchObject({ coming_soon_ready: false, coming_soon_count: 0 });
    expect(res.json.mock.calls[0][0].products[0].coming_soon).toBe(false);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
