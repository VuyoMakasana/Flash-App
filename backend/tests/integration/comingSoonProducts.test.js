'use strict';
/**
 * tests/integration/comingSoonProducts.test.js
 *
 * Coming-soon products (PR B, founder plan 2026-12-17) against a REAL local
 * Postgres with v49 applied. Customer calls go through the real Express app
 * over HTTP (supertest + a real signed JWT), so these are exactly the "direct
 * API calls" a client could make. Store calls go through the real controller.
 *
 *   D2  GET /api/inventory and /:id never show a coming-soon product unless
 *       the client asks (?include_coming_soon=1 / ?coming_soon=only); asked,
 *       it comes after the available products, with no stock information.
 *   ORDER  POST /api/orders refuses a coming-soon item (alone or in a mixed
 *       basket): 400 ITEM_UNAVAILABLE reason coming_soon, no order, no stock
 *       taken.
 *   PAY  card, saved card and cash all refuse an order holding a coming-soon
 *       item with 409 ITEM_COMING_SOON; Paystack is never called and the order
 *       is unchanged. (D1 + D5 make that state impossible; it is forced here.)
 *   D1  a store can't switch a product to coming soon while it is in a
 *       payment_pending order (409, nothing changes); once the order is paid
 *       the switch works and the paid order still goes through the store's
 *       accept unchanged.
 *   BACK  switching back to available keeps photos, description, price,
 *       sizes and stock, and the product can be ordered again.
 *   D4  at most 100 coming-soon products per store, deactivated ones
 *       included: the 101st (add or switch) is refused with 409.
 *   ADD  a store can add a coming-soon product with a description, several
 *       sizes with stock, and a photo; customers don't see it by default.
 *   SCOPE  another store's product is a 404.
 *
 * Paystack, push, email and storage are mocked; no network call is made.
 * Every row is tagged and deleted in afterAll. Skipped without DATABASE_URL
 * (tests/setup/testEnv.js refuses anything that isn't a local database).
 */
const crypto = require('crypto');
const request = require('supertest');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/emailService', () => new Proxy({}, { get: () => jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/services/notificationService', () => new Proxy({}, { get: () => jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/services/s3Service', () => ({
  uploadPublicFile: jest.fn(),
  deletePublicFile: jest.fn().mockResolvedValue(),
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
  getSignedUrl: jest.fn(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
jest.mock('../../src/utils/fileSignature', () => ({ detectRealMimeType: jest.fn(() => 'image/jpeg') }));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('coming-soon products (real database, real HTTP)', () => {
  let pool;
  let app;
  let token;
  let paystackService;
  let Payment;
  let Order;
  let s3Service;
  let StoreInventoryController;
  let StoreOrderController;

  const tag = `cs-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let storeId;
  let otherStoreId;
  let userId;
  let available;   // an ordinary product, size M, 5 in stock
  let upcoming;    // coming soon, sizes S/M, 3 of M, two photos and a description
  const PHOTOS = ['https://cdn.test/a.jpg', 'https://cdn.test/b.jpg'];

  const DROPOFF = { dropoff_lat: -33.95, dropoff_lng: 25.61, dropoff_address: '1 Test Street' };
  const line = (p, size = 'M', quantity = 1) => ({ productId: p.id, name: p.product_name, size, quantity, price: 1 });
  const placeOrder = (items) => request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send({ items, delivery_mode: 'fleet', ...DROPOFF });
  const ordersOfUser = async () => (await pool.query('SELECT id FROM orders WHERE user_id = $1', [userId])).rows.map((r) => r.id);
  const product = async (id) => (await pool.query('SELECT * FROM flash_inventory WHERE id = $1', [id])).rows[0];
  const stockOf = async (p, size = 'M') => (await product(p.id)).stock_by_size[size];
  const setComingSoonSql = (id, value) => pool.query('UPDATE flash_inventory SET coming_soon = $2 WHERE id = $1', [id, value]);

  function resRecorder() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; return res; };
    return res;
  }
  const storeReq = (extra = {}) => ({
    storeId, storeUserId: crypto.randomUUID(), params: {}, body: {}, query: {}, app: { get: () => null }, ...extra,
  });
  async function switchTo(productId, comingSoon, sId = storeId) {
    const res = resRecorder();
    await StoreInventoryController.setComingSoon(storeReq({ storeId: sId, params: { productId }, body: { coming_soon: comingSoon } }), res);
    return res;
  }
  async function insertProduct(sId, name, { comingSoon = false, isActive = true, stock = { M: 5 }, sizes = ['M'], extra = {} } = {}) {
    const r = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, coming_soon, is_active,
                                    description, image_url, image_urls)
       VALUES ($1, $2, 250.00, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [`${tag} ${name}`, tag, JSON.stringify(sizes), JSON.stringify(stock), sId, comingSoon, isActive,
        extra.description || null, extra.image_url || null, JSON.stringify(extra.image_urls || [])],
    );
    return r.rows[0];
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    paystackService = require('../../src/services/paystackService');
    Payment = require('../../src/models/Payment');
    Order = require('../../src/models/Order');
    s3Service = require('../../src/services/s3Service');
    StoreInventoryController = require('../../src/controllers/storeInventoryController');
    StoreOrderController = require('../../src/controllers/storeOrderController');
    const { generateToken } = require('../../src/utils/helpers');
    ({ app } = require('../../src/server').createApp());

    const s = await pool.query(`INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng) VALUES ($1, 'approved', true, true, -33.884221, 25.5853185) RETURNING id`, [tag]);
    storeId = s.rows[0].id;
    const o = await pool.query(`INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng) VALUES ($1, 'approved', true, true, -33.884221, 25.5853185) RETURNING id`, [`${tag}-other`]);
    otherStoreId = o.rows[0].id;
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    userId = u.rows[0].id;
    token = generateToken(userId, 'user');

    available = await insertProduct(storeId, 'available');
    upcoming = await insertProduct(storeId, 'upcoming', {
      comingSoon: true,
      sizes: ['S', 'M'],
      stock: { S: 0, M: 3 },
      extra: { description: 'Arrives Friday', image_url: PHOTOS[0], image_urls: PHOTOS },
    });
  });

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(paystackService, 'initializePayment');
    jest.spyOn(paystackService, 'chargeAuthorization');
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    const ids = userId ? await ordersOfUser().catch(() => []) : [];
    if (ids.length) {
      for (const sql of [
        'DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM payments WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM order_cancellations WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM order_items WHERE order_id = ANY($1::uuid[])',
        'DELETE FROM orders WHERE id = ANY($1::uuid[])',
      ]) {
        await pool.query(sql, [ids]).catch(() => {});
      }
    }
    await pool.query('DELETE FROM flash_inventory WHERE category = $1 OR product_name LIKE $2', [tag, `${tag}%`]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE name LIKE $1', [`${tag}%`]).catch(() => {});
    if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
  });

  // ─── D2: the catalog ──────────────────────────────────────────────────────
  describe('D2: customers see coming-soon products only when the app asks', () => {
    test('the default list (every app released before this feature) is unchanged: no coming-soon product', async () => {
      const res = await request(app).get(`/api/inventory?category=${tag}`);
      expect(res.status).toBe(200);
      expect(res.body.products.map((p) => p.id)).toEqual([available.id]);
      expect(res.body.products[0].coming_soon).toBe(false);
    });

    test('?include_coming_soon=1: available first, then coming soon, with no stock information', async () => {
      const res = await request(app).get(`/api/inventory?category=${tag}&include_coming_soon=1&limit=100`);
      expect(res.status).toBe(200);
      expect(res.body.products.map((p) => p.id)).toEqual([available.id, upcoming.id]);
      const p = res.body.products[1];
      expect(p).toMatchObject({ coming_soon: true, stock: [], sold_out: false, description: 'Arrives Friday', images: PHOTOS });
      expect(p).not.toHaveProperty('stock_by_size');
      expect(p).not.toHaveProperty('cost_price');
    });

    test('?coming_soon=only: just the coming-soon products', async () => {
      const res = await request(app).get(`/api/inventory?category=${tag}&coming_soon=only`);
      expect(res.body.products.map((p) => p.id)).toEqual([upcoming.id]);
    });

    test('GET /:id is a 404 for a coming-soon product unless the app asks', async () => {
      expect((await request(app).get(`/api/inventory/${upcoming.id}`)).status).toBe(404);
      const asked = await request(app).get(`/api/inventory/${upcoming.id}?include_coming_soon=1`);
      expect(asked.status).toBe(200);
      expect(asked.body.product).toMatchObject({ id: upcoming.id, coming_soon: true, stock: [] });
      expect((await request(app).get(`/api/inventory/${available.id}`)).body.product.id).toBe(available.id);
    });
  });

  // ─── Ordering: a direct API call can't order a coming-soon item ───────────
  describe('POST /api/orders refuses coming-soon items', () => {
    test('a coming-soon item alone: 400 ITEM_UNAVAILABLE / coming_soon, no order, no stock taken', async () => {
      const before = await ordersOfUser();
      const res = await placeOrder([line(upcoming)]);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: `"${upcoming.product_name}" is coming soon and can't be ordered yet. Please remove it from your cart.`,
        code: 'ITEM_UNAVAILABLE',
        items: [{ productId: upcoming.id, size: 'M', reason: 'coming_soon' }],
      });
      expect(await ordersOfUser()).toEqual(before);
      expect(await stockOf(upcoming)).toBe(3);
    });

    test('a mixed basket is refused whole: the available item keeps its stock too', async () => {
      const res = await placeOrder([line(available), line(upcoming)]);
      expect(res.status).toBe(400);
      expect(res.body.items).toEqual([{ productId: upcoming.id, size: 'M', reason: 'coming_soon' }]);
      expect(await stockOf(available)).toBe(5);
      expect(await stockOf(upcoming)).toBe(3);
    });

    test('control: the available item alone is ordered as today (201, one taken from stock)', async () => {
      const res = await placeOrder([line(available)]);
      expect(res.status).toBe(201);
      expect(await stockOf(available)).toBe(4);
    });
  });

  // ─── Payment start: never for a coming-soon item ──────────────────────────
  describe('payment start refuses an order holding a coming-soon item (409, Paystack never called)', () => {
    let orderId;
    beforeAll(async () => {
      // A real unpaid order for the available product, which is then forced
      // to coming soon behind the portal's back: the state D1 + D5 prevent.
      const order = await Order.create({ userId, items: [line(available)], delivery_mode: 'fleet', ...DROPOFF });
      orderId = order.id;
      await setComingSoonSql(available.id, true);
    });
    afterAll(async () => {
      await setComingSoonSql(available.id, false);
      // Cancel it so it no longer counts as "in checkout" for the D1 tests.
      await pool.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [orderId]);
    });
    const orderRow = async () => (await pool.query(
      'SELECT status, payment_status, paystack_reference, payment_method FROM orders WHERE id = $1', [orderId],
    )).rows[0];
    const COMING_SOON_BODY = () => ({
      error: `"${available.product_name}" is coming soon and can't be bought yet. Please cancel this order and order again without it.`,
      code: 'ITEM_COMING_SOON',
    });

    test('card: POST /api/payments/initialize', async () => {
      const before = await orderRow();
      const res = await request(app).post('/api/payments/initialize').set('Authorization', `Bearer ${token}`).send({ orderId });
      expect(res.status).toBe(409);
      expect(res.body).toEqual(COMING_SOON_BODY());
      expect(paystackService.initializePayment).not.toHaveBeenCalled();
      expect(await orderRow()).toEqual(before);
    });

    test('saved card: POST /api/payments/charge-saved-card', async () => {
      jest.spyOn(Payment, 'getSavedCardById').mockResolvedValue({ id: 'card-1', authorization_code: 'AUTH_test' });
      const before = await orderRow();
      const res = await request(app).post('/api/payments/charge-saved-card').set('Authorization', `Bearer ${token}`).send({ orderId, cardId: 'card-1' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual(COMING_SOON_BODY());
      expect(paystackService.chargeAuthorization).not.toHaveBeenCalled();
      expect(await orderRow()).toEqual(before);
    });

    test('cash: POST /api/payments/cash-on-delivery', async () => {
      const before = await orderRow();
      const res = await request(app).post('/api/payments/cash-on-delivery').set('Authorization', `Bearer ${token}`).send({ orderId });
      expect(res.status).toBe(409);
      expect(res.body).toEqual(COMING_SOON_BODY());
      expect(await orderRow()).toEqual(before);
    });

    test("another customer's order reveals nothing (the check is scoped to the caller)", async () => {
      expect(await Order.comingSoonItemNames(orderId, crypto.randomUUID())).toEqual([]);
      expect(await Order.comingSoonItemNames(orderId, userId)).toEqual([available.product_name]);
    });
  });

  // ─── D1: the store's switch ───────────────────────────────────────────────
  describe('D1: switching to coming soon is refused while the item is in an unpaid order', () => {
    let product1;
    let orderId;
    beforeAll(async () => {
      product1 = await insertProduct(storeId, 'd1', { stock: { M: 4 } });
      const order = await Order.create({ userId, items: [line(product1)], delivery_mode: 'fleet', ...DROPOFF });
      orderId = order.id;
    });

    test('payment_pending: 409 PRODUCT_IN_CHECKOUT, nothing changes', async () => {
      const res = await switchTo(product1.id, true);
      expect(res.statusCode).toBe(409);
      expect(res.body).toEqual({
        error: "This item is in a customer's checkout right now. Try again in a few minutes.",
        code: 'PRODUCT_IN_CHECKOUT',
      });
      expect((await product(product1.id)).coming_soon).toBe(false);
    });

    test('once the order is paid, the switch works and the paid order is untouched (the store can still accept it)', async () => {
      await pool.query(`UPDATE orders SET status = 'pending_store_acceptance', payment_status = 'paid' WHERE id = $1`, [orderId]);
      const before = (await pool.query('SELECT status, payment_status, total, store_id FROM orders WHERE id = $1', [orderId])).rows[0];
      const items = (await pool.query('SELECT product_id, size, quantity, unit_price FROM order_items WHERE order_id = $1', [orderId])).rows;

      const res = await switchTo(product1.id, true);
      expect(res.statusCode).toBe(200);
      expect(res.body.product.coming_soon).toBe(true);
      expect((await pool.query('SELECT status, payment_status, total, store_id FROM orders WHERE id = $1', [orderId])).rows[0]).toEqual(before);
      expect((await pool.query('SELECT product_id, size, quantity, unit_price FROM order_items WHERE order_id = $1', [orderId])).rows).toEqual(items);

      const accept = resRecorder();
      await StoreOrderController.accept(storeReq({ params: { orderId } }), accept);
      expect(accept.statusCode).toBe(200);
      expect((await pool.query('SELECT status FROM orders WHERE id = $1', [orderId])).rows[0].status).not.toBe('pending_store_acceptance');
    });
  });

  // ─── Back to available ────────────────────────────────────────────────────
  test('BACK: switching to available keeps photos, description, price, sizes and stock, and it can be ordered', async () => {
    const before = await product(upcoming.id);
    const res = await switchTo(upcoming.id, false);
    expect(res.statusCode).toBe(200);
    const after = await product(upcoming.id);
    expect(after.coming_soon).toBe(false);
    for (const field of ['image_url', 'image_urls', 'description', 'price', 'sizes', 'stock_by_size', 'product_name', 'is_active']) {
      expect(after[field]).toEqual(before[field]);
    }
    const listed = await request(app).get(`/api/inventory?category=${tag}`);
    expect(listed.body.products.map((p) => p.id)).toContain(upcoming.id);

    const order = await placeOrder([line(upcoming)]);
    expect(order.status).toBe(201);
    expect(await stockOf(upcoming)).toBe(2);
  });

  // ─── D4: at most 100 per store ────────────────────────────────────────────
  describe('D4: at most 100 coming-soon products per store (deactivated ones count)', () => {
    let capStore;
    let plain;
    beforeAll(async () => {
      const s = await pool.query(`INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng) VALUES ($1, 'approved', true, true, -33.884221, 25.5853185) RETURNING id`, [`${tag}-cap`]);
      capStore = s.rows[0].id;
      // 99 active + 1 deactivated = 100 coming soon.
      await pool.query(
        `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, coming_soon, is_active)
         SELECT $1 || ' cap ' || g, $2, 100.00, '["M"]', '{"M":1}', $3, true, g <> 100
         FROM generate_series(1, 100) g`,
        [tag, tag, capStore],
      );
      plain = await insertProduct(capStore, 'cap-plain');
    });

    test('switching a 101st product is refused (409 COMING_SOON_LIMIT), nothing changes', async () => {
      const res = await switchTo(plain.id, true, capStore);
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('COMING_SOON_LIMIT');
      expect((await product(plain.id)).coming_soon).toBe(false);
    });

    test('adding a 101st is refused before any photo is uploaded', async () => {
      const res = resRecorder();
      await StoreInventoryController.addProduct(storeReq({
        storeId: capStore,
        body: { product_name: `${tag} cap-new`, price: '120', sizes: '["M"]', stock_by_size: '{"M":0}', coming_soon: 'true' },
        file: { buffer: Buffer.from('jpg'), mimetype: 'image/jpeg', originalname: 'a.jpg' },
      }), res);
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('COMING_SOON_LIMIT');
      expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
      expect((await pool.query('SELECT 1 FROM flash_inventory WHERE product_name = $1', [`${tag} cap-new`])).rows).toEqual([]);
    });

    test('making one available frees a place', async () => {
      const one = (await pool.query(
        `SELECT id FROM flash_inventory WHERE store_id = $1 AND coming_soon AND is_active LIMIT 1`, [capStore],
      )).rows[0];
      expect((await switchTo(one.id, false, capStore)).statusCode).toBe(200);
      expect((await switchTo(plain.id, true, capStore)).statusCode).toBe(200);
    });
  });

  // ─── Adding a coming-soon product ─────────────────────────────────────────
  test('ADD: a coming-soon product with a description, several sizes with stock and a photo', async () => {
    s3Service.uploadPublicFile.mockResolvedValueOnce({ url: 'https://cdn.test/new.jpg', publicId: 'flash-product-images/new' });
    const res = resRecorder();
    await StoreInventoryController.addProduct(storeReq({
      body: {
        product_name: `${tag} new arrival`,
        price: '399.99',
        category: tag,
        description: 'Linen, lined, arrives next week',
        sizes: '["S","M","L"]',
        stock_by_size: '{"S":2,"M":4,"L":0}',
        coming_soon: 'true',
      },
      file: { buffer: Buffer.from('jpg'), mimetype: 'image/jpeg', originalname: 'a.jpg' },
    }), res);
    expect(res.statusCode).toBe(201);
    const row = await product(res.body.product.id);
    expect(row).toMatchObject({
      coming_soon: true,
      description: 'Linen, lined, arrives next week',
      sizes: ['S', 'M', 'L'],
      stock_by_size: { S: 2, M: 4, L: 0 },
      image_url: 'https://cdn.test/new.jpg',
      image_urls: ['https://cdn.test/new.jpg'],
      store_id: storeId,
    });
    const listed = await request(app).get(`/api/inventory?category=${tag}`);
    expect(listed.body.products.map((p) => p.id)).not.toContain(row.id);
  });

  test('ADD: an ordinary product is still created available, exactly as before', async () => {
    s3Service.uploadPublicFile.mockResolvedValueOnce({ url: 'https://cdn.test/plain.jpg', publicId: 'flash-product-images/plain' });
    const res = resRecorder();
    await StoreInventoryController.addProduct(storeReq({
      body: { product_name: `${tag} plain new`, price: '100', category: tag, sizes: '["M"]', stock_by_size: '{"M":1}' },
      file: { buffer: Buffer.from('jpg'), mimetype: 'image/jpeg', originalname: 'a.jpg' },
    }), res);
    expect(res.statusCode).toBe(201);
    expect((await product(res.body.product.id)).coming_soon).toBe(false);
  });

  test('SCOPE: another store\'s product is a 404 and is not changed', async () => {
    const theirs = await insertProduct(otherStoreId, 'theirs');
    const res = await switchTo(theirs.id, true);
    expect(res.statusCode).toBe(404);
    expect((await product(theirs.id)).coming_soon).toBe(false);
  });

  test('the store portal list says the switch is ready and shows each product\'s flag', async () => {
    const res = resRecorder();
    await StoreInventoryController.listProducts(storeReq({ query: { limit: '100' } }), res);
    expect(res.body.coming_soon_ready).toBe(true);
    expect(res.body.coming_soon_limit).toBe(100);
    const real = (await pool.query('SELECT count(*)::int AS n FROM flash_inventory WHERE store_id = $1 AND coming_soon', [storeId])).rows[0].n;
    expect(res.body.coming_soon_count).toBe(real);
    expect(real).toBeGreaterThan(0);
    const flags = Object.fromEntries(res.body.products.map((p) => [p.id, p.coming_soon]));
    expect(flags[available.id]).toBe(false);
    expect(typeof flags[upcoming.id]).toBe('boolean');
  });
});
