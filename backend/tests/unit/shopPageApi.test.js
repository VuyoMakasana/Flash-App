'use strict';
/**
 * tests/unit/shopPageApi.test.js -- partner stores Stage 0 PR 12.
 *
 * The API contract the customer app's shop page depends on, and the one
 * promise it must not break on the way.
 *
 * THE COMPATIBILITY PROMISE. The build already in TestFlight (1.1.0) reads
 * `storeId` at the top level of /api/inventory's response and sends it back
 * when it places an order. The new per-product `store` object is therefore
 * added ALONGSIDE it, never in place of it, and the first test here is the one
 * that would fail if anybody ever removed it (FI-396 retires it deliberately,
 * once every installed build reads the new field).
 */

const path = require('path');

// Same automock the other inventory unit tests use. The SQL block below reads
// the real model through requireActual, so the query strings it asserts on
// are the real ones; only the pool underneath is a mock.
jest.mock('../../src/config/database');

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const STORE_ID = '22222222-2222-4222-8222-222222222222';

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

describe('GET /api/inventory: the shop page\'s contract', () => {
  let InventoryController;
  let Inventory;

  beforeEach(() => {
    jest.resetModules();
    jest.isolateModules(() => {
      jest.doMock('../../src/models/Inventory', () => ({
        getProducts: jest.fn().mockResolvedValue([]),
        getProduct: jest.fn().mockResolvedValue(null),
      }));
      Inventory = require('../../src/models/Inventory');
      InventoryController = require('../../src/controllers/inventoryController');
    });
  });

  const list = async (query) => {
    const res = mockRes();
    await InventoryController.getProducts({ query }, res);
    return res;
  };
  const optsOf = () => Inventory.getProducts.mock.calls.at(-1)[3];

  // ------------------------------------------------- the compatibility promise

  test('the top-level storeId literal is still sent, for the installed 1.1.0 build', async () => {
    const res = await list({});
    expect(res.body.storeId).toBe('flash_closet');
    expect(res.statusCode).toBe(200);
  });

  test('and on the single-product read too', async () => {
    Inventory.getProduct.mockResolvedValue({ id: PRODUCT_ID, product_name: 'Tee', sizes: [] });
    const res = mockRes();
    await InventoryController.getProduct({ params: { productId: PRODUCT_ID }, query: {} }, res);
    expect(res.body.storeId).toBe('flash_closet');
  });

  test('the literal is a wire promise, and the source says so where it is defined', () => {
    const fs = require('fs');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'src', 'controllers', 'inventoryController.js'),
      'utf8',
    );
    // If somebody deletes the literal, this comment goes with it and this
    // test fails -- which is the point: the reason must not be lost.
    expect(src).toMatch(/WIRE-COMPATIBILITY PROMISE/);
    expect(src).toMatch(/FI-396/);
  });

  // --------------------------------------------------------------- ?storeId=

  test('a valid storeId is passed through to the model', async () => {
    await list({ storeId: STORE_ID });
    expect(optsOf().storeId).toBe(STORE_ID);
  });

  test('no storeId means no filter -- the unfiltered catalog stays unfiltered', async () => {
    await list({});
    expect(optsOf().storeId).toBeNull();
  });

  test.each([
    ['not-a-uuid'],
    [''],
    ['11111111-1111-4111-8111'],
    ['11111111-1111-4111-8111-111111111111x'],
    ["' OR 1=1 --"],
  ])('a malformed storeId (%j) is REFUSED, not ignored', async (bad) => {
    const res = await list({ storeId: bad });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid storeId format' });
    // The crucial half: the model was never asked. Ignoring a bad id would
    // answer a shop page with the whole catalog, showing other shops' goods
    // as if they were this shop's.
    expect(Inventory.getProducts).not.toHaveBeenCalled();
  });

  test('an array storeId (?storeId=a&storeId=b) is refused rather than coerced', async () => {
    const res = await list({ storeId: [STORE_ID, STORE_ID] });
    expect(res.statusCode).toBe(400);
    expect(Inventory.getProducts).not.toHaveBeenCalled();
  });

  test('a valid storeId does not disturb category or paging', async () => {
    await list({ storeId: STORE_ID, category: 'Shirts', page: '2', limit: '50' });
    const [category, page, limit, opts] = Inventory.getProducts.mock.calls.at(-1);
    expect([category, page, limit]).toEqual(['Shirts', 2, 50]);
    expect(opts).toEqual({ comingSoon: 'exclude', viewerId: null, storeId: STORE_ID });
  });
});

// --------------------------------------------------------------- the SQL shape

describe('Inventory.getProducts: the storeId clause', () => {
  const db = require('../../src/config/database');
  const Inventory = jest.requireActual('../../src/models/Inventory');

  beforeEach(() => {
    db.query.mockReset();
    db.query.mockResolvedValue({ rows: [] });
  });

  const sqlOf = () => String(db.query.mock.calls.at(-1)[0]);
  const paramsOf = () => db.query.mock.calls.at(-1)[1];

  test('no storeId: no store_id clause at all', async () => {
    await Inventory.getProducts(undefined, 1, 20);
    expect(sqlOf()).not.toMatch(/flash_inventory\.store_id=\$/);
    expect(paramsOf()).toEqual([20, 0]);
  });

  test('with storeId: one bound clause, and the id is a parameter and never inlined', async () => {
    await Inventory.getProducts(undefined, 1, 20, { storeId: STORE_ID });
    expect(sqlOf()).toMatch(/AND flash_inventory\.store_id=\$3/);
    expect(sqlOf()).not.toContain(STORE_ID);
    expect(paramsOf()).toEqual([20, 0, STORE_ID]);
  });

  test('with category AND storeId: the placeholders are $3 and $4, in that order', async () => {
    await Inventory.getProducts('Shirts', 1, 20, { storeId: STORE_ID });
    expect(sqlOf()).toMatch(/AND category=\$3/);
    expect(sqlOf()).toMatch(/AND flash_inventory\.store_id=\$4/);
    expect(paramsOf()).toEqual([20, 0, 'Shirts', STORE_ID]);
  });

  test('the clause is ANDed onto the visibility rule, never ORed -- it can only narrow', async () => {
    await Inventory.getProducts(undefined, 1, 20, { storeId: STORE_ID });
    const sql = sqlOf();
    // The store_id clause comes after the EXISTS visibility rule, joined by
    // AND. An OR anywhere in the WHERE would make a shop page able to read a
    // hidden shop's catalog by guessing its id.
    const where = sql.slice(sql.indexOf('WHERE'), sql.indexOf('ORDER BY'));
    expect(where).toContain('EXISTS');
    expect(where).toContain('AND flash_inventory.store_id=');
    expect(where).not.toMatch(/\bOR\b/);
  });

  test('every product read carries the shop subquery, and it selects three fields only', async () => {
    await Inventory.getProducts(undefined, 1, 20);
    const sql = sqlOf();
    expect(sql).toMatch(/jsonb_build_object\('id', ps\.id, 'name', ps\.name, 'logo_url', ps\.logo_url\)/);
    // The columns a customer must never see are on that same row.
    for (const forbidden of ['ps.address', 'ps.owner_name', 'ps.owner_email', 'ps.owner_phone']) {
      expect(sql).not.toContain(forbidden);
    }
  });

  test('getProduct carries it too', async () => {
    await Inventory.getProduct(PRODUCT_ID);
    expect(sqlOf()).toContain('jsonb_build_object');
  });
});

// ------------------------------------------------------------- the shape itself

describe('publicStore: what the app actually receives', () => {
  const { publicStore, toPublicProduct } = require('../../src/utils/productCatalog');

  test('a full object keeps exactly its three fields', () => {
    expect(publicStore({ id: STORE_ID, name: 'Flash Closet', logo_url: 'https://i/x.png' }))
      .toEqual({ id: STORE_ID, name: 'Flash Closet', logo_url: 'https://i/x.png' });
  });

  test('anything else on the object is dropped, whatever the query grows into', () => {
    expect(publicStore({
      id: STORE_ID, name: 'Shop', logo_url: null,
      address: '12 Someone\u2019s House', owner_email: 'a@b.c', bank_code: '058',
    })).toEqual({ id: STORE_ID, name: 'Shop', logo_url: null });
  });

  test('a JSON string is parsed, the way sizes and image_urls already are', () => {
    expect(publicStore(JSON.stringify({ id: STORE_ID, name: 'Shop' })))
      .toEqual({ id: STORE_ID, name: 'Shop', logo_url: null });
  });

  test.each([
    [undefined], [null], ['not json'], [{}], [{ name: 'No id' }], [42],
  ])('%j becomes null, so the app has one thing to check for', (value) => {
    expect(publicStore(value)).toBeNull();
  });

  test('a non-string name or logo becomes null rather than reaching the UI', () => {
    expect(publicStore({ id: STORE_ID, name: { a: 1 }, logo_url: 7 }))
      .toEqual({ id: STORE_ID, name: null, logo_url: null });
  });

  test('toPublicProduct always has a store key, present or null', () => {
    expect(toPublicProduct({ id: PRODUCT_ID, sizes: [] })).toHaveProperty('store', null);
    expect(toPublicProduct({ id: PRODUCT_ID, sizes: [], store: { id: STORE_ID, name: 'Shop' } }).store)
      .toEqual({ id: STORE_ID, name: 'Shop', logo_url: null });
  });
});
