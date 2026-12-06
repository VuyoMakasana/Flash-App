'use strict';
/**
 * tests/integration/capDropStock.test.js
 *
 * Cap drop, against a REAL local Postgres (locking is the thing under test,
 * so a mock would prove nothing):
 *   - 7 caps in stock, 10 orders of 1 at the same time: exactly 7 succeed,
 *     3 are told it's sold out, stock ends at 0 and never goes negative;
 *   - a cart with 2 when only 1 is left fails cleanly and takes nothing;
 *   - cancelling an unpaid order returns its stock exactly once, even when
 *     two cancellations race;
 *   - a deactivated product is never listed and can't be ordered;
 *   - the store portal's stock edit refuses (409) when a sale happened since
 *     the portal read the stock, and works when nothing changed;
 *   - v47: image_urls exists, the public product carries the photos in order,
 *     and the database refuses a sixth photo.
 * Every row this test creates is tagged and deleted in afterAll. Skipped when
 * DATABASE_URL is not set (tests/setup/testEnv.js refuses anything that is
 * not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('cap drop: limited identical stock under real concurrency', () => {
  let pool;
  let Order;
  let Inventory;
  let StoreInventoryController;
  let updateOrderStatus;
  let toPublicProduct;
  const tag = `cap-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let storeId;
  let productId;
  const userIds = [];

  const stockOf = async () => {
    const r = await pool.query('SELECT stock_by_size FROM flash_inventory WHERE id = $1', [productId]);
    return r.rows[0].stock_by_size['One Size'];
  };
  const setStock = (n) => pool.query(
    `UPDATE flash_inventory SET stock_by_size = jsonb_build_object('One Size', $2::int) WHERE id = $1`,
    [productId, n],
  );
  const orderOne = (userId, quantity = 1) => Order.create({
    userId,
    items: [{ productId, name: 'FLASH CORE', size: 'One Size', quantity }],
    delivery_mode: 'fleet',
    pickup_lat: -33.884221,
    pickup_lng: 25.5853185,
    dropoff_lat: -33.95,
    dropoff_lng: 25.61,
  });
  const ordersOf = async () => (await pool.query(
    'SELECT id FROM orders WHERE user_id = ANY($1::uuid[])', [userIds],
  )).rows.map((r) => r.id);

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Order = require('../../src/models/Order');
    Inventory = require('../../src/models/Inventory');
    StoreInventoryController = require('../../src/controllers/storeInventoryController');
    ({ updateOrderStatus } = require('../../src/services/orderStateMachineService'));
    ({ toPublicProduct } = require('../../src/utils/productCatalog'));

    const s = await pool.query(
      `INSERT INTO stores (name, status, is_active) VALUES ($1, 'approved', true) RETURNING id`, [tag],
    );
    storeId = s.rows[0].id;
    const p = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active, image_url, image_urls)
       VALUES ('FLASH CORE', $1, 220.00, '["One Size"]', '{"One Size": 7}', $2, true,
               'https://cdn.test/side.jpg', '["https://cdn.test/side.jpg","https://cdn.test/front.jpg","https://cdn.test/strap.jpg"]')
       RETURNING id`,
      [tag, storeId],
    );
    productId = p.rows[0].id;
    for (let i = 0; i < 10; i += 1) {
      const u = await pool.query(
        `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
        [`${tag}-${i}`, `${tag}-${i}@flash.invalid`],
      );
      userIds.push(u.rows[0].id);
    }
  });

  afterAll(async () => {
    if (!pool) return;
    const ids = userIds.length ? await ordersOf() : [];
    if (ids.length) {
      await pool.query('DELETE FROM order_cancellations WHERE order_id = ANY($1::uuid[])', [ids]).catch(() => {});
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1::uuid[])', [ids]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [ids]);
    }
    await pool.query('DELETE FROM store_actions WHERE store_id = $1', [storeId]).catch(() => {});
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM stores WHERE name = $1', [tag]);
    if (userIds.length) await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
    await pool.end();
  });

  test('7 in stock, 10 orders of 1 at once: exactly 7 succeed, 3 are told sold out, stock ends at 0', async () => {
    const results = await Promise.allSettled(userIds.map((u) => orderOne(u)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected').map((r) => r.reason);

    expect(ok).toHaveLength(7);
    expect(refused).toHaveLength(3);
    for (const err of refused) {
      expect(err.code).toBe('OUT_OF_STOCK');
      expect(err.items).toEqual([expect.objectContaining({ productId, size: 'One Size', reason: 'sold_out' })]);
      expect(err.message).toBe('FLASH CORE size One Size is out of stock.');
    }
    expect(await stockOf()).toBe(0);
    expect(await ordersOf()).toHaveLength(7);
  });

  test('the public product now says sold out, and still shows (not hidden)', async () => {
    const listed = (await Inventory.getProducts(tag, 1, 10)).map(toPublicProduct);
    expect(listed).toHaveLength(1);
    expect(listed[0].sold_out).toBe(true);
    expect(listed[0].stock).toEqual([{ size: 'One Size', in_stock: false }]);
    expect(listed[0]).not.toHaveProperty('stock_by_size');
  });

  test('cancelling an unpaid order returns its stock exactly once, even when two cancels race', async () => {
    const [orderId] = await ordersOf();
    const before = await stockOf();
    const racing = await Promise.allSettled([
      updateOrderStatus(orderId, 'cancelled', { actorRole: 'system', actorId: 'system' }),
      updateOrderStatus(orderId, 'cancelled', { actorRole: 'system', actorId: 'system' }),
    ]);
    expect(racing.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await stockOf()).toBe(before + 1);

    // A third, later cancel is a no-op (cancelled is terminal).
    await updateOrderStatus(orderId, 'cancelled', { actorRole: 'system', actorId: 'system' });
    expect(await stockOf()).toBe(before + 1);
  });

  test('a cart with 2 when only 1 is left fails cleanly and takes nothing', async () => {
    await setStock(1);
    const ordersBefore = (await ordersOf()).length;
    const err = await orderOne(userIds[9], 2).catch((e) => e);

    expect(err.code).toBe('OUT_OF_STOCK');
    expect(err.items).toEqual([{ productId, name: 'FLASH CORE', size: 'One Size', requested: 2, available: 1, reason: 'not_enough' }]);
    expect(await stockOf()).toBe(1);
    expect(await ordersOf()).toHaveLength(ordersBefore);
  });

  test('store portal stock edit: 409 after a sale it did not see; written when nothing changed', async () => {
    await setStock(3);
    const seen = { 'One Size': 3 };
    await orderOne(userIds[8]); // a customer buys one while the owner is typing

    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await StoreInventoryController.updateStock({
      storeId, storeUserId: null, params: { productId },
      body: { stock_by_size: { 'One Size': 10 }, expected_stock_by_size: seen },
    }, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'Stock changed, reload', code: 'STOCK_CHANGED', stock_by_size: { 'One Size': 2 } });
    expect(await stockOf()).toBe(2); // the sale was not overwritten

    const res2 = { status: jest.fn(() => res2), json: jest.fn(() => res2) };
    await StoreInventoryController.updateStock({
      storeId, storeUserId: null, params: { productId },
      body: { stock_by_size: { 'One Size': 10 }, expected_stock_by_size: { 'One Size': 2 } },
    }, res2);
    expect(res2.status).not.toHaveBeenCalled();
    expect(await stockOf()).toBe(10);
  });

  test('v47: photos come back in order with the cover first, and a sixth is refused by the database', async () => {
    const p = toPublicProduct(await Inventory.getProduct(productId));
    expect(p.images).toEqual(['https://cdn.test/side.jpg', 'https://cdn.test/front.jpg', 'https://cdn.test/strap.jpg']);
    expect(p.image_url).toBe('https://cdn.test/side.jpg');

    await expect(pool.query(
      `UPDATE flash_inventory SET image_urls = '["a","b","c","d","e","f"]' WHERE id = $1`, [productId],
    )).rejects.toThrow(/flash_inventory_image_urls_check/);
    await expect(pool.query(
      `UPDATE flash_inventory SET image_urls = '{"a":1}' WHERE id = $1`, [productId],
    )).rejects.toThrow(/flash_inventory_image_urls_check/);
  });

  test('a deactivated product is never listed and cannot be ordered', async () => {
    await pool.query('UPDATE flash_inventory SET is_active = false WHERE id = $1', [productId]);
    expect(await Inventory.getProducts(tag, 1, 10)).toEqual([]);
    expect(await Inventory.getProduct(productId)).toBeUndefined();
    const stock = await stockOf();
    const err = await orderOne(userIds[7]).catch((e) => e);
    expect(err.code).toBe('ITEM_UNAVAILABLE');
    expect(await stockOf()).toBe(stock);
  });
});
