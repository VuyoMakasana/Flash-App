'use strict';
/**
 * tests/unit/orderClientPriceTrust.test.js
 *
 * C3 (#94): a client price is never trusted. Order.create used to accept an
 * item with no productId, or with a productId that matched no active product
 * (unknown, inactive, or a suspended store's), at whatever price the app sent
 * (anything from R0.01 to R100,000). Now every item must be a real, active
 * product whose store is active and approved, and its price always comes from
 * the server.
 *
 * Calls the REAL Order.create against a mocked pg client, like
 * orderStoreAttribution.test.js. The store-status SQL filter itself is proven
 * against a real Postgres in tests/integration/storeProductVisibility.test.js.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const Order = require('../../src/models/Order');

const STORE_A = '11111111-1111-4111-8111-111111111111';
const P1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const UNKNOWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';
const SUBTOTAL_PARAM_INDEX = 4; // $5 of the INSERT INTO orders

function makeClient({ inventory }) {
  const captured = { insertOrderParams: null, inventoryLookups: [] };
  const client = {
    query: jest.fn(async (sql, params) => {
      const text = String(sql);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };
      if (text.includes('FROM store_promotions')) return { rows: [] };
      if (text.includes('FROM flash_inventory') && text.includes('FOR UPDATE')) {
        captured.inventoryLookups.push({ text, params });
        const row = inventory[params[0]];
        return { rows: row ? [row] : [] };
      }
      // FI-094: the pickup point is read off the serving store's own row.
      if (text.includes('FROM stores WHERE id')) {
        return { rows: [{ name: 'Flash Closet', address: '1 Test Road', lat: -33.884221, lng: 25.5853185 }] };
      }
      if (text.includes('premium_subscriptions')) return { rows: [] };
      if (text.includes('INSERT INTO orders')) {
        captured.insertOrderParams = params;
        return { rows: [{ id: 'order-1', order_number: 'FL-TEST' }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);
  return captured;
}

const baseArgs = {
  userId: 'user-1',
  delivery_mode: 'fleet',
  pickup_lat: -33.96,
  pickup_lng: 25.6,
  dropoff_lat: -33.95,
  dropoff_lng: 25.61,
};
const realProduct = { id: P1, price: '50.00', product_name: 'Tee', stock_by_size: { M: 5 }, store_id: STORE_A };

afterEach(() => jest.clearAllMocks());

describe('C3: Order.create never trusts a client price', () => {
  test('an item with no productId is refused, and no order is written', async () => {
    const captured = makeClient({ inventory: {} });
    await expect(Order.create({ ...baseArgs, items: [{ name: 'Anything', price: 1, quantity: 1 }] }))
      .rejects.toThrow(/is no longer available/);
    expect(captured.insertOrderParams).toBeNull();
  });

  test('a productId that matches no active product (unknown, inactive or a non-approved store) is refused', async () => {
    const captured = makeClient({ inventory: {} });
    await expect(Order.create({ ...baseArgs, items: [{ productId: UNKNOWN, name: 'Gone', price: 1, size: 'M', quantity: 1 }] }))
      .rejects.toThrow(/"Gone" is no longer available/);
    expect(captured.insertOrderParams).toBeNull();
  });

  test('a productId that is not a UUID is refused before any database lookup', async () => {
    const captured = makeClient({ inventory: {} });
    await expect(Order.create({ ...baseArgs, items: [{ productId: 'p1', name: 'Demo', price: 1299, quantity: 1 }] }))
      .rejects.toThrow(/is no longer available/);
    expect(captured.inventoryLookups).toHaveLength(0);
    expect(captured.insertOrderParams).toBeNull();
  });

  test('one bad item refuses the whole basket, even next to a real product', async () => {
    const captured = makeClient({ inventory: { [P1]: realProduct } });
    await expect(Order.create({
      ...baseArgs,
      items: [
        { productId: P1, name: 'Tee', size: 'M', quantity: 1 },
        { name: 'External item', price: 30, quantity: 1 },
      ],
    })).rejects.toThrow(/is no longer available/);
    expect(captured.insertOrderParams).toBeNull();
  });

  test('a real product is charged at the server price, whatever price the client sends', async () => {
    const captured = makeClient({ inventory: { [P1]: realProduct } });
    await Order.create({ ...baseArgs, subtotal: 1, items: [{ productId: P1, name: 'Tee', price: 1, size: 'M', quantity: 2 }] });
    expect(Number(captured.insertOrderParams[SUBTOTAL_PARAM_INDEX])).toBe(100);
  });

  test("the locked product lookup also requires the product's store to be active and approved", async () => {
    const captured = makeClient({ inventory: { [P1]: realProduct } });
    await Order.create({ ...baseArgs, items: [{ productId: P1, name: 'Tee', size: 'M', quantity: 1 }] });
    const { text } = captured.inventoryLookups[0];
    expect(text).toMatch(/is_active\s*=\s*true/);
    expect(text).toMatch(/FROM stores s/);
    expect(text).toMatch(/s\.is_active\s*=\s*true/);
    expect(text).toMatch(/s\.status\s*=\s*'approved'/);
  });

  test('the old client-price path is gone from Order.js', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../src/models/Order.js'), 'utf8');
    expect(src).not.toMatch(/validateExternalItemPrice/);
  });
});

// FI-113 (#94): sizes and stock. A sized product used to skip the stock check
// and decrement entirely when the item had no size (or a size the product
// doesn't come in), and a sizeless product had no quantity limit at all.
describe('FI-113: sizes are checked and stock is always enforced', () => {
  const P2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const sized = { id: P1, price: '50.00', product_name: 'Tee', sizes: ['S', 'M'], stock_by_size: { S: 1, M: 5 }, store_id: STORE_A };
  const sizeless = { id: P2, price: '20.00', product_name: 'Cap', sizes: [], stock_by_size: {}, store_id: STORE_A };
  const stockUpdates = (client) => client.mock.calls.filter(([sql]) => /UPDATE flash_inventory SET stock_by_size/.test(String(sql)));

  test('a sized product with no size is refused, and no stock or order is written', async () => {
    const captured = makeClient({ inventory: { [P1]: sized } });
    await expect(Order.create({ ...baseArgs, items: [{ productId: P1, name: 'Tee', quantity: 1 }] }))
      .rejects.toThrow('Please choose a size for "Tee".');
    expect(captured.insertOrderParams).toBeNull();
    const client = await pool.connect.mock.results[0].value;
    expect(stockUpdates(client.query)).toHaveLength(0);
  });

  test('a size the product does not come in is refused', async () => {
    const captured = makeClient({ inventory: { [P1]: sized } });
    await expect(Order.create({ ...baseArgs, items: [{ productId: P1, name: 'Tee', size: 'XXL', quantity: 1 }] }))
      .rejects.toThrow('"Tee" isn\'t available in size XXL.');
    expect(captured.insertOrderParams).toBeNull();
  });

  test('more than the stock of that size is refused (sized product)', async () => {
    const captured = makeClient({ inventory: { [P1]: sized } });
    // Cap drop: 5 are left (more than 3), so the message gives no count.
    await expect(Order.create({ ...baseArgs, items: [{ productId: P1, name: 'Tee', size: 'M', quantity: 6 }] }))
      .rejects.toThrow("There aren't 6 of Tee size M left. Please lower the quantity.");
    expect(captured.insertOrderParams).toBeNull();
  });

  test('a valid size within stock is accepted and its stock is decremented', async () => {
    const captured = makeClient({ inventory: { [P1]: sized } });
    await Order.create({ ...baseArgs, items: [{ productId: P1, name: 'Tee', size: 'M', quantity: 2 }] });
    expect(captured.insertOrderParams).not.toBeNull();
    const client = await pool.connect.mock.results[0].value;
    const updates = stockUpdates(client.query);
    expect(updates).toHaveLength(1);
    expect(JSON.parse(updates[0][1][0])).toEqual({ S: 1, M: 3 });
  });

  test('sizes stored as a JSON string are understood too', async () => {
    makeClient({ inventory: { [P1]: { ...sized, sizes: '["S","M"]' } } });
    await expect(Order.create({ ...baseArgs, items: [{ productId: P1, name: 'Tee', quantity: 1 }] }))
      .rejects.toThrow('Please choose a size for "Tee".');
  });

  test('a sizeless product is limited to 10 per order (over the limit, no size)', async () => {
    const captured = makeClient({ inventory: { [P2]: sizeless } });
    await expect(Order.create({ ...baseArgs, items: [{ productId: P2, name: 'Cap', quantity: 11 }] }))
      .rejects.toThrow('You can order at most 10 of "Cap" per order.');
    expect(captured.insertOrderParams).toBeNull();
  });

  test('the sizeless limit counts every line of the same product', async () => {
    const captured = makeClient({ inventory: { [P2]: sizeless } });
    await expect(Order.create({
      ...baseArgs,
      items: [{ productId: P2, name: 'Cap', quantity: 6 }, { productId: P2, name: 'Cap', quantity: 5 }],
    })).rejects.toThrow(/at most 10 of "Cap"/);
    expect(captured.insertOrderParams).toBeNull();
  });

  test('a sizeless product up to the limit is accepted; a client-sent size is ignored, not used for stock', async () => {
    const captured = makeClient({ inventory: { [P2]: sizeless } });
    await Order.create({ ...baseArgs, items: [{ productId: P2, name: 'Cap', size: 'M', quantity: 10 }] });
    expect(captured.insertOrderParams).not.toBeNull();
    const client = await pool.connect.mock.results[0].value;
    expect(stockUpdates(client.query)).toHaveLength(0);
    const itemInsert = client.query.mock.calls.find(([sql]) => /INSERT INTO order_items/.test(String(sql)));
    expect(itemInsert[1][3]).toBeNull(); // size column
  });

  test.each([
    'Please choose a size for "Tee".',
    '"Tee" isn\'t available in size XXL.',
    'You can order at most 10 of "Cap" per order.',
  ])('the API answers "%s" with 400, not 500', async (message) => {
    const OrderController = require('../../src/controllers/orderController');
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(new Error(message));
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await OrderController.createOrder({
      userId: 'user-1',
      body: { items: [{ productId: P1, quantity: 1 }], dropoff_lat: -33.95, dropoff_lng: 25.61 },
    }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: message });
    spy.mockRestore();
  });
});

describe('C3: the API answers a refused item with 400, not 500', () => {
  test('createOrder maps "is no longer available" to a 400 with the message', async () => {
    const OrderController = require('../../src/controllers/orderController');
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(new Error('"Tee" is no longer available. Please remove it from your cart.'));
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await OrderController.createOrder({
      userId: 'user-1',
      body: { items: [{ productId: P1, quantity: 1 }], dropoff_lat: -33.95, dropoff_lng: 25.61 },
    }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: '"Tee" is no longer available. Please remove it from your cart.' });
    spy.mockRestore();
  });
});
