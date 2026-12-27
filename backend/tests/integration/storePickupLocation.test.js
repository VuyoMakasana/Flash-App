'use strict';
/**
 * tests/integration/storePickupLocation.test.js
 *
 * FI-094 (partner stores Stage 0 PR 2), against a REAL local Postgres: the
 * order's pickup point is the SERVING STORE's own lat/lng, not the one fixed
 * FLASH_STORE_LOCATION constant every order used to be stamped with.
 *
 *   - the store's coordinates are what lands in orders.pickup_lat/pickup_lng;
 *   - the delivery fee is priced from them, so two identical baskets from two
 *     different shops to the SAME customer cost R90 and R180;
 *   - a store with no coordinates has no pickup point, so checkout is refused
 *     and nothing is written -- no order row and no stock taken;
 *   - a pickup coordinate sent by the app is ignored, the same way its
 *     pickup_address and store_id already are.
 *
 * Every row this test creates is tagged and deleted in afterAll. Skipped when
 * DATABASE_URL is not set (tests/setup/testEnv.js refuses anything that is
 * not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// The customer. Both shops deliver to this one point, so the only thing that
// can change the fee is where the goods are collected from.
const DROPOFF = { dropoff_lat: -33.95, dropoff_lng: 25.61, dropoff_address: '1 Customer Road' };

// Roughly 0.5 km from the dropoff -- inside the 5 km band.
const NEAR = { lat: -33.9480, lng: 25.6050 };
// Kariega, roughly 21 km away -- outside it.
const FAR = { lat: -33.7577, lng: 25.3920 };

d('FI-094: the pickup point is the serving store\'s own location', () => {
  let pool;
  let Order;
  const tag = `pickup-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const stores = {};
  const products = {};
  let userId;

  const stockOf = async (key) => (await pool.query(
    'SELECT stock_by_size FROM flash_inventory WHERE id = $1', [products[key]],
  )).rows[0].stock_by_size.M;

  const orderFrom = (key, extra = {}) => Order.create({
    userId,
    items: [{ productId: products[key], name: 'Tee', size: 'M', quantity: 1 }],
    delivery_mode: 'fleet',
    ...DROPOFF,
    ...extra,
  });

  const orderIds = async () => (await pool.query(
    'SELECT id FROM orders WHERE user_id = $1', [userId],
  )).rows.map((r) => r.id);

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Order = require('../../src/models/Order');

    const shops = {
      near:  { address: '3 Near Road, Gqeberha', lat: NEAR.lat, lng: NEAR.lng },
      far:   { address: '9 Far Road, Kariega',   lat: FAR.lat,  lng: FAR.lng },
      noPin: { address: '1 Nowhere Street',      lat: null,     lng: null },
    };
    for (const [key, shop] of Object.entries(shops)) {
      const s = await pool.query(
        `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng)
         VALUES ($1, $2, 'approved', true, true, $3, $4) RETURNING id`,
        [`${tag}-${key}`, shop.address, shop.lat, shop.lng],
      );
      stores[key] = s.rows[0].id;
      const p = await pool.query(
        `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
         VALUES ('Tee', $1, 150.00, '["M"]', '{"M": 5}', $2, true) RETURNING id`,
        [tag, stores[key]],
      );
      products[key] = p.rows[0].id;
    }

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@flash.invalid`],
    );
    userId = u.rows[0].id;
  });

  afterAll(async () => {
    if (!pool) return;
    const ids = userId ? await orderIds() : [];
    if (ids.length) {
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1::uuid[])', [ids]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [ids]);
    }
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM stores WHERE name LIKE $1', [`${tag}-%`]);
    if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });

  test('the far shop: its own coordinates are stamped, and the fee is R180', async () => {
    const order = await orderFrom('far');
    expect(Number(order.pickup_lat)).toBeCloseTo(FAR.lat, 6);
    expect(Number(order.pickup_lng)).toBeCloseTo(FAR.lng, 6);
    expect(Number(order.delivery_fee)).toBe(180);
    expect(order.pickup_address).toBe(`${tag}-far, 9 Far Road, Kariega`);
    expect(order.store_id).toBe(stores.far);
  });

  test('the near shop: the SAME customer pays R90', async () => {
    const order = await orderFrom('near');
    expect(Number(order.pickup_lat)).toBeCloseTo(NEAR.lat, 6);
    expect(Number(order.pickup_lng)).toBeCloseTo(NEAR.lng, 6);
    expect(Number(order.delivery_fee)).toBe(90);
    // The whole point: one fixed pickup constant could not have produced both.
    const far = await pool.query(
      `SELECT delivery_fee FROM orders WHERE user_id = $1 AND store_id = $2`,
      [userId, stores.far],
    );
    expect(Number(far.rows[0].delivery_fee)).toBe(180);
  });

  test('a store with no coordinates: refused, with nothing written and no stock taken', async () => {
    const before = await stockOf('noPin');
    const ordersBefore = (await orderIds()).length;

    const err = await orderFrom('noPin').catch((e) => e);

    expect(err.code).toBe('STORE_NO_LOCATION');
    expect(err.storeId).toBe(stores.noPin);
    expect(err.message).toBe('This shop cannot take orders right now. Please try again shortly.');
    expect(await stockOf('noPin')).toBe(before);
    expect((await orderIds()).length).toBe(ordersBefore);
  });

  test('a pickup coordinate sent by the app is ignored', async () => {
    const order = await orderFrom('far', { pickup_lat: NEAR.lat, pickup_lng: NEAR.lng });
    expect(Number(order.pickup_lat)).toBeCloseTo(FAR.lat, 6);
    expect(Number(order.delivery_fee)).toBe(180);
  });
});
