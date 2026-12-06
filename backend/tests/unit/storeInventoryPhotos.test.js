'use strict';
/**
 * Cap drop, store portal: up to 5 ordered photos per product (after v47), and
 * the stock edit refusing with 409 when the stock changed since the portal
 * read it (a sale meanwhile must never be overwritten).
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/s3Service', () => ({ uploadPublicFile: jest.fn(), deletePublicFile: jest.fn() }));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn(), cache: () => (req, res, next) => next() }));
jest.mock('../../src/utils/fileSignature', () => ({ detectRealMimeType: jest.fn() }));
jest.mock('../../src/services/inventorySchema', () => ({ hasProductPhotosColumn: jest.fn(), resetInventorySchemaCache: jest.fn() }));

const db = require('../../src/config/database');
const s3Service = require('../../src/services/s3Service');
const StoreAction = require('../../src/models/StoreAction');
const { clearCache } = require('../../src/middleware/cache');
const { detectRealMimeType } = require('../../src/utils/fileSignature');
const { hasProductPhotosColumn } = require('../../src/services/inventorySchema');
const C = require('../../src/controllers/storeInventoryController');

const MY_STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PRODUCT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const url = (n) => `https://cdn/p${n}.jpg`;

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}
const mockReq = (o = {}) => ({ storeId: MY_STORE, storeUserId: 'u1', query: {}, params: { productId: PRODUCT_ID }, body: {}, ...o });
const jpeg = { buffer: Buffer.from([0xff, 0xd8, 0xff]) };

// A pg client whose locked row is `row` (null = not this store's product).
function mockClient(row) {
  const client = {
    query: jest.fn(async (sql, params) => {
      const q = String(sql);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(q)) return { rows: [] };
      if (q.includes('FOR UPDATE')) return { rows: row ? [row] : [] };
      if (q.includes('UPDATE flash_inventory SET image_urls')) {
        return { rows: [{ ...row, image_urls: JSON.parse(params[0]), image_url: params[1] }] };
      }
      if (q.includes('UPDATE flash_inventory SET stock_by_size')) {
        return { rows: [{ ...row, stock_by_size: JSON.parse(params[0]) }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  db.connect.mockResolvedValue(client);
  return client;
}
const written = (client) => client.query.mock.calls.filter(([s]) => /^\s*UPDATE flash_inventory/.test(String(s)));

beforeEach(() => {
  jest.clearAllMocks();
  hasProductPhotosColumn.mockResolvedValue(true);
  detectRealMimeType.mockReturnValue('image/jpeg');
  s3Service.uploadPublicFile.mockResolvedValue({ url: url(9), publicId: 'flash-product-images/p9' });
  s3Service.deletePublicFile.mockResolvedValue({ result: 'ok' });
});

describe('addPhoto', () => {
  test('adds the photo at the end; the cover stays first', async () => {
    const row = { id: PRODUCT_ID, image_url: url(1), image_urls: [url(1), url(2)] };
    db.query.mockResolvedValue({ rows: [row] });
    const client = mockClient(row);
    const res = mockRes();

    await C.addPhoto(mockReq({ file: jpeg }), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].product.images).toEqual([url(1), url(2), url(9)]);
    const [, params] = written(client)[0];
    expect(params).toEqual([JSON.stringify([url(1), url(2), url(9)]), url(1), PRODUCT_ID, MY_STORE]);
    expect(clearCache).toHaveBeenCalledWith('cache:*/inventory*');
    expect(StoreAction.log).toHaveBeenCalledWith('u1', MY_STORE, 'product_add_photo', 'flash_inventory', PRODUCT_ID);
  });

  test('a product shown with only its old cover (pre-v47 row) keeps that cover first', async () => {
    const row = { id: PRODUCT_ID, image_url: url(1), image_urls: [] };
    db.query.mockResolvedValue({ rows: [row] });
    mockClient(row);
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.json.mock.calls[0][0].product.images).toEqual([url(1), url(9)]);
  });

  test('a sixth photo is refused before anything is uploaded', async () => {
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: url(1), image_urls: [1, 2, 3, 4, 5].map(url) }] });
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toMatch(/at most 5 photos/);
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });

  test('if the list filled up meanwhile, the locked re-check refuses and writes nothing', async () => {
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] }] });
    const client = mockClient({ id: PRODUCT_ID, image_url: url(1), image_urls: [1, 2, 3, 4, 5].map(url) });
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(written(client)).toHaveLength(0);
    // The upload is attached to nothing, so it is deleted from public storage.
    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('flash-product-images/p9');
  });

  test('a database failure after the upload keeps the upload (the outcome is unknown)', async () => {
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] }] });
    const client = mockClient({ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] });
    client.query.mockImplementation(async (sql) => {
      if (String(sql).includes('UPDATE flash_inventory SET image_urls')) throw new Error('db down');
      return String(sql).includes('FOR UPDATE') ? { rows: [{ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] }] } : { rows: [] };
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(s3Service.deletePublicFile).not.toHaveBeenCalled();
    console.error.mockRestore();
  });

  test('a successful add keeps the upload', async () => {
    const row = { id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] };
    db.query.mockResolvedValue({ rows: [row] });
    mockClient(row);
    await C.addPhoto(mockReq({ file: jpeg }), mockRes());
    expect(s3Service.deletePublicFile).not.toHaveBeenCalled();
  });

  test('another store\'s product is 404 and nothing is uploaded', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });

  test('a file whose real bytes are not JPG/PNG is refused before anything else', async () => {
    detectRealMimeType.mockReturnValue('text/html');
    const res = mockRes();
    await C.addPhoto(mockReq({ file: { buffer: Buffer.from('<html>') } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.query).not.toHaveBeenCalled();
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });

  test('no file is a 400', async () => {
    const res = mockRes();
    await C.addPhoto(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('before v47 is applied: 409 PHOTOS_NOT_READY, nothing uploaded', async () => {
    hasProductPhotosColumn.mockResolvedValue(false);
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('PHOTOS_NOT_READY');
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });
});

describe('updatePhotos (reorder / remove)', () => {
  const row = { id: PRODUCT_ID, image_url: url(1), image_urls: [url(1), url(2), url(3)] };

  test('reorders: the new first photo becomes the cover (image_url)', async () => {
    const client = mockClient(row);
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: [url(2), url(1), url(3)] } }), res);
    const [, params] = written(client)[0];
    expect(params).toEqual([JSON.stringify([url(2), url(1), url(3)]), url(2), PRODUCT_ID, MY_STORE]);
    expect(res.json.mock.calls[0][0].product.images[0]).toBe(url(2));
  });

  test('removes one', async () => {
    const client = mockClient(row);
    await C.updatePhotos(mockReq({ body: { image_urls: [url(1), url(3)] } }), mockRes());
    expect(written(client)[0][1][0]).toBe(JSON.stringify([url(1), url(3)]));
  });

  test('removing every photo clears the cover too', async () => {
    const client = mockClient(row);
    await C.updatePhotos(mockReq({ body: { image_urls: [] } }), mockRes());
    expect(written(client)[0][1].slice(0, 2)).toEqual(['[]', null]);
  });

  test('a URL the product does not have is refused (409), nothing written', async () => {
    const client = mockClient(row);
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: [url(1), 'https://evil.example/x.jpg'] } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(written(client)).toHaveLength(0);
  });

  test.each([
    ['not a list', 'x'],
    ['duplicates', [url(1), url(1)]],
    ['more than 5', [1, 2, 3, 4, 5, 6].map(url)],
    ['a non-string', [url(1), 7]],
  ])('%s is a 400 before any query', async (_l, list) => {
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: list } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('another store\'s product is 404', async () => {
    mockClient(null);
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: [url(1)] } }), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('updateImage after v47 replaces the cover in the list', () => {
  test('the first photo is replaced, the rest kept', async () => {
    const client = mockClient({ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1), url(2)] });
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg }), res);
    expect(written(client)[0][1].slice(0, 2)).toEqual([JSON.stringify([url(9), url(2)]), url(9)]);
    expect(res.json.mock.calls[0][0].product.images).toEqual([url(9), url(2)]);
  });
});

describe('addProduct after v47 starts the photo list with the cover', () => {
  test('image_urls = [cover]', async () => {
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: url(9), image_urls: [url(9)] }] });
    await C.addProduct(mockReq({ file: jpeg, body: { product_name: 'FLASH CORE', price: '220', sizes: '["One Size"]', stock_by_size: '{"One Size":7}' } }), mockRes());
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/image_urls\)/);
    expect(params[10]).toBe(JSON.stringify([url(9)]));
  });
});

describe('updateStock: the stock the portal last saw must still be current', () => {
  test('unchanged: the edit is written', async () => {
    const client = mockClient({ id: PRODUCT_ID, stock_by_size: { 'One Size': 7 } });
    const res = mockRes();
    await C.updateStock(mockReq({ body: { stock_by_size: { 'One Size': 10 }, expected_stock_by_size: { 'One Size': 7 } } }), res);
    expect(written(client)).toHaveLength(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('a sale happened meanwhile: 409 STOCK_CHANGED with the current stock, nothing written', async () => {
    const client = mockClient({ id: PRODUCT_ID, stock_by_size: { 'One Size': 6 } });
    const res = mockRes();
    await C.updateStock(mockReq({ body: { stock_by_size: { 'One Size': 10 }, expected_stock_by_size: { 'One Size': 7 } } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: 'Stock changed, reload', code: 'STOCK_CHANGED', stock_by_size: { 'One Size': 6 } });
    expect(written(client)).toHaveLength(0);
    expect(client.query.mock.calls.some(([s]) => String(s).includes('ROLLBACK'))).toBe(true);
    expect(clearCache).not.toHaveBeenCalled();
  });

  test('the comparison happens under the row lock', async () => {
    const client = mockClient({ id: PRODUCT_ID, stock_by_size: { M: 1 } });
    await C.updateStock(mockReq({ body: { stock_by_size: { M: 2 }, expected_stock_by_size: { M: 1 } } }), mockRes());
    const locked = client.query.mock.calls.map(([s]) => String(s)).find((s) => s.includes('FOR UPDATE'));
    expect(locked).toMatch(/SELECT id, stock_by_size FROM flash_inventory WHERE id = \$1 AND store_id = \$2 FOR UPDATE/);
  });

  test('"3" and 3 are the same stock; a missing size counts as 0', async () => {
    const client = mockClient({ id: PRODUCT_ID, stock_by_size: { M: '3', L: 0 } });
    await C.updateStock(mockReq({ body: { stock_by_size: { M: 2 }, expected_stock_by_size: { M: 3 } } }), mockRes());
    expect(written(client)).toHaveLength(1);
  });

  test.each([
    ['negative', { M: -1 }],
    ['not whole', { M: 1.5 }],
    ['not a number', { M: 'lots' }],
  ])('a %s count is a 400 before any query', async (_l, stock) => {
    const res = mockRes();
    await C.updateStock(mockReq({ body: { stock_by_size: stock } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.connect).not.toHaveBeenCalled();
  });
});

describe('cap drop review: stale photo lists and string counts', () => {
  const row = { id: PRODUCT_ID, image_url: url(1), image_urls: [url(1), url(2), url(3)] };

  test('a reorder based on the list the page loaded is written', async () => {
    const client = mockClient(row);
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: [url(2), url(1), url(3)], expected_image_urls: [url(1), url(2), url(3)] } }), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(written(client)).toHaveLength(1);
  });

  test('another tab added a photo since the page loaded: 409, so the new photo is not dropped', async () => {
    const client = mockClient({ ...row, image_urls: [url(1), url(2), url(3), url(4)] });
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: [url(2), url(1), url(3)], expected_image_urls: [url(1), url(2), url(3)] } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(written(client)).toHaveLength(0);
  });

  test('a malformed expected list is a 400', async () => {
    const res = mockRes();
    await C.updatePhotos(mockReq({ body: { image_urls: [url(1)], expected_image_urls: 'nope' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('a product whose counts are stored as strings can still be edited, and is written as numbers', async () => {
    const client = mockClient({ id: PRODUCT_ID, stock_by_size: { M: '3', L: '2' } });
    const res = mockRes();
    await C.updateStock(mockReq({ body: { stock_by_size: { M: 5, L: '2' }, expected_stock_by_size: { M: '3', L: '2' } } }), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(JSON.parse(written(client)[0][1][0])).toEqual({ M: 5, L: 2 });
  });

  test('addProduct refuses a bad stock map with a field error', async () => {
    const res = mockRes();
    await C.addProduct(mockReq({ body: { product_name: 'FLASH CORE', price: '220', sizes: '["One Size"]', stock_by_size: '{"One Size": -1}' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].errors).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'stock_by_size' })]));
  });
});

describe('cap drop review 2: replacing the cover', () => {
  const row = { id: PRODUCT_ID, image_url: url(1), image_urls: [url(1), url(2)] };

  test('the cover the owner saw is replaced, the rest kept', async () => {
    const client = mockClient(row);
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg, body: { expected_cover: url(1) } }), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(JSON.parse(written(client)[0][1][0])).toEqual([url(9), url(2)]);
    expect(s3Service.deletePublicFile).not.toHaveBeenCalled();
  });

  test('another tab changed the cover meanwhile: 409, nothing replaced, the upload deleted', async () => {
    const client = mockClient({ ...row, image_url: url(2), image_urls: [url(2), url(1)] });
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg, body: { expected_cover: url(1) } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(written(client)).toHaveLength(0);
    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('flash-product-images/p9');
  });

  test('v47 rolled back while "applied" is cached: falls back to the one-photo write', async () => {
    const client = mockClient(row);
    client.query.mockImplementation(async (sql) => {
      if (String(sql).includes('FOR UPDATE')) throw Object.assign(new Error('column "image_urls" does not exist'), { code: '42703' });
      return { rows: [] };
    });
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: url(9) }] });
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg }), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(String(db.query.mock.calls[0][0])).toMatch(/UPDATE flash_inventory SET image_url = \$1/);
    expect(res.json.mock.calls[0][0].product.images).toEqual([url(9)]);
  });
});

describe('cap drop review 3: the cover expectation holds everywhere', () => {
  test('the expected cover was removed by another tab: 409, the upload deleted', async () => {
    const client = mockClient({ id: PRODUCT_ID, image_url: null, image_urls: [] });
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg, body: { expected_cover: url(1) } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(written(client)).toHaveLength(0);
    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('flash-product-images/p9');
  });

  test('adding the first photo when another tab already added one: 409, nothing replaced', async () => {
    const client = mockClient({ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] });
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg, body: { expected_empty: 'true' } }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(written(client)).toHaveLength(0);
  });

  test('before v47: the expected cover is checked in the same UPDATE; a mismatch is 409', async () => {
    hasProductPhotosColumn.mockResolvedValue(false);
    db.query
      .mockResolvedValueOnce({ rows: [] }) // the conditional UPDATE matched nothing
      .mockResolvedValueOnce({ rows: [{ id: PRODUCT_ID }] }); // but the product is this store's
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg, body: { expected_cover: url(1) } }), res);
    const [sql, params] = db.query.mock.calls[0];
    expect(String(sql)).toMatch(/image_url IS NOT DISTINCT FROM \$4/);
    expect(params).toEqual([url(9), PRODUCT_ID, MY_STORE, url(1), false]);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('flash-product-images/p9');
  });

  test('before v47, no expectation: replaced unconditionally as before; another store is 404', async () => {
    hasProductPhotosColumn.mockResolvedValue(false);
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await C.updateImage(mockReq({ file: jpeg }), res);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('v47 rolled back between the check and the locked append: 409 PHOTOS_NOT_READY, the upload deleted', async () => {
    db.query.mockResolvedValue({ rows: [{ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] }] });
    const client = mockClient(null);
    client.query.mockImplementation(async (sql) => {
      if (String(sql).includes('FOR UPDATE')) throw Object.assign(new Error('column "image_urls" does not exist'), { code: '42703' });
      return { rows: [] };
    });
    const res = mockRes();
    await C.addPhoto(mockReq({ file: jpeg }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].code).toBe('PHOTOS_NOT_READY');
    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('flash-product-images/p9');
  });
});

describe('cap drop review 4', () => {
  test('before v47, a product whose cover is an empty string counts as having no photo', async () => {
    hasProductPhotosColumn.mockResolvedValue(false);
    db.query.mockResolvedValueOnce({ rows: [{ id: PRODUCT_ID, image_url: url(9) }] });
    await C.updateImage(mockReq({ file: jpeg, body: { expected_empty: 'true' } }), mockRes());
    expect(String(db.query.mock.calls[0][0])).toMatch(/image_url IS NULL OR image_url = ''/);
  });

  test('the cover write checks the schema fresh, not from the cache', async () => {
    mockClient({ id: PRODUCT_ID, image_url: url(1), image_urls: [url(1)] });
    await C.updateImage(mockReq({ file: jpeg }), mockRes());
    expect(hasProductPhotosColumn).toHaveBeenCalledWith({ throwOnError: true, fresh: true });
  });

  test('addProduct after a v47 rollback still cached as applied: inserted without image_urls', async () => {
    db.query
      .mockRejectedValueOnce(Object.assign(new Error('column "image_urls" does not exist'), { code: '42703' }))
      .mockResolvedValueOnce({ rows: [{ id: PRODUCT_ID, image_url: url(9) }] });
    const res = mockRes();
    await C.addProduct(mockReq({ file: jpeg, body: { product_name: 'FLASH CORE', price: '220', sizes: '["One Size"]', stock_by_size: '{"One Size": 7}' } }), res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(String(db.query.mock.calls[0][0])).toMatch(/image_urls/);
    expect(String(db.query.mock.calls[1][0])).not.toMatch(/image_urls/);
  });
});

test('cap drop review 5: a failed schema check on a cover write happens before uploading', async () => {
  hasProductPhotosColumn.mockRejectedValue(new Error('db down'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const res = mockRes();
  await C.updateImage(mockReq({ file: jpeg }), res);
  expect(res.status).toHaveBeenCalledWith(500);
  expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  console.error.mockRestore();
});
