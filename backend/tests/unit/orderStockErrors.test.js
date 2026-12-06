'use strict';
/**
 * Cap drop: when checkout refuses a basket for stock or availability, the
 * answer names each line (code + items) so the app can mark it and offer to
 * remove it or lower the quantity. A count is given only when 3 or fewer are
 * left. Nothing is taken when any line fails.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn(), cache: () => (req, res, next) => next() }));

const db = require('../../src/config/database');
const { clearCache } = require('../../src/middleware/cache');
const Order = require('../../src/models/Order');
const OrderController = require('../../src/controllers/orderController');

const STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CAP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const rows = {
  [CAP]: { id: CAP, price: '220.00', product_name: 'FLASH CORE', sizes: ['One Size'], stock_by_size: { 'One Size': 1 }, store_id: STORE },
  [TEE]: { id: TEE, price: '50.00', product_name: 'Tee', sizes: ['M'], stock_by_size: { M: 0 }, store_id: STORE },
};
const base = { userId: 'u1', delivery_mode: 'fleet', pickup_lat: -33.88, pickup_lng: 25.58, dropoff_lat: -33.95, dropoff_lng: 25.61 };

function mockClient(inventory = rows) {
  const client = {
    query: jest.fn(async (sql, params) => {
      const q = String(sql);
      if (q.includes('FROM flash_inventory') && q.includes('WHERE id = $1')) {
        return { rows: inventory[params[0]] ? [inventory[params[0]]] : [] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  db.connect.mockResolvedValue(client);
  return client;
}
const stockWrites = (client) => client.query.mock.calls.filter(([s]) => /UPDATE flash_inventory SET stock_by_size/.test(String(s)));

beforeEach(() => jest.clearAllMocks());

test('2 in the cart, 1 left: OUT_OF_STOCK, the line named with its count, nothing taken', async () => {
  const client = mockClient();
  const err = await Order.create({ ...base, items: [{ productId: CAP, name: 'FLASH CORE', size: 'One Size', quantity: 2 }] }).catch((e) => e);
  expect(err.code).toBe('OUT_OF_STOCK');
  expect(err.message).toBe('Only 1 left of FLASH CORE size One Size. Please lower the quantity.');
  expect(err.items).toEqual([{ productId: CAP, name: 'FLASH CORE', size: 'One Size', requested: 2, available: 1, reason: 'not_enough' }]);
  expect(stockWrites(client)).toHaveLength(0);
});

test('every short line is reported at once, and a fine line is not taken either', async () => {
  const client = mockClient();
  const err = await Order.create({ ...base, items: [
    { productId: CAP, name: 'FLASH CORE', size: 'One Size', quantity: 1 },
    { productId: TEE, name: 'Tee', size: 'M', quantity: 1 },
  ] }).catch((e) => e);
  expect(err.items).toEqual([{ productId: TEE, name: 'Tee', size: 'M', requested: 1, reason: 'sold_out' }]);
  expect(err.message).toBe('Tee size M is out of stock.');
  // The cap line was fine and was decremented inside the transaction, but the
  // whole transaction is rolled back (BaseModel.transaction), so nothing sticks.
  expect(client.query.mock.calls.some(([s]) => /ROLLBACK/.test(String(s)))).toBe(true);
});

test('two short lines: both are reported; after the first, later lines are read but not locked or taken', async () => {
  const OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const client = mockClient({
    ...rows,
    [OTHER]: { id: OTHER, price: '80.00', product_name: 'Socks', sizes: ['M'], stock_by_size: { M: 9 }, store_id: STORE },
  });
  const err = await Order.create({ ...base, items: [
    { productId: TEE, name: 'Tee', size: 'M', quantity: 1 },
    { productId: CAP, name: 'FLASH CORE', size: 'One Size', quantity: 2 },
    { productId: OTHER, name: 'Socks', size: 'M', quantity: 1 },
  ] }).catch((e) => e);
  expect(err.items).toEqual([
    { productId: TEE, name: 'Tee', size: 'M', requested: 1, reason: 'sold_out' },
    { productId: CAP, name: 'FLASH CORE', size: 'One Size', requested: 2, available: 1, reason: 'not_enough' },
  ]);
  expect(err.message).toBe('Tee size M is out of stock. Only 1 left of FLASH CORE size One Size. Please lower the quantity.');
  const reads = client.query.mock.calls.map(([q]) => String(q)).filter((q) => q.includes('FROM flash_inventory'));
  expect(reads.map((q) => q.includes('FOR UPDATE'))).toEqual([true, false, false]);
  expect(stockWrites(client)).toHaveLength(0);
});

test('a failing basket still counts lines it does not take: the same cap twice after a short line', async () => {
  mockClient({ ...rows, [CAP]: { ...rows[CAP], stock_by_size: { 'One Size': 2 } } });
  const err = await Order.create({ ...base, items: [
    { productId: TEE, name: 'Tee', size: 'M', quantity: 1 },
    { productId: CAP, name: 'FLASH CORE', size: 'One Size', quantity: 2 },
    { productId: CAP, name: 'FLASH CORE', size: 'One Size', quantity: 1 },
  ] }).catch((e) => e);
  expect(err.items).toEqual([
    { productId: TEE, name: 'Tee', size: 'M', requested: 1, reason: 'sold_out' },
    { productId: CAP, name: 'FLASH CORE', size: 'One Size', requested: 1, reason: 'sold_out' },
  ]);
});

test('more than 3 left: no count is given', async () => {
  mockClient({ [CAP]: { ...rows[CAP], stock_by_size: { 'One Size': 5 } } });
  const err = await Order.create({ ...base, items: [{ productId: CAP, name: 'FLASH CORE', size: 'One Size', quantity: 6 }] }).catch((e) => e);
  expect(err.items[0]).not.toHaveProperty('available');
  expect(err.message).toBe("There aren't 6 of FLASH CORE size One Size left. Please lower the quantity.");
});

test('a hidden (deactivated) product: ITEM_UNAVAILABLE naming the line', async () => {
  mockClient({});
  const err = await Order.create({ ...base, items: [{ productId: CAP, name: 'Old sample', size: 'M', quantity: 1 }] }).catch((e) => e);
  expect(err.code).toBe('ITEM_UNAVAILABLE');
  expect(err.items).toEqual([{ productId: CAP, size: 'M', reason: 'unavailable' }]);
});

describe('createOrder answers 400 with code and items, and refreshes the cached list', () => {
  function mockRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  }
  const req = { userId: 'u1', body: { items: [{ productId: CAP, size: 'One Size', quantity: 2 }], dropoff_lat: -33.95, dropoff_lng: 25.61 } };

  test('stock problem', async () => {
    const e = Object.assign(new Error('Only 1 left of FLASH CORE size One Size. Please lower the quantity.'), {
      code: 'OUT_OF_STOCK', items: [{ productId: CAP, size: 'One Size', requested: 2, available: 1, reason: 'not_enough' }],
    });
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(e);
    const res = mockRes();
    await OrderController.createOrder(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: e.message, code: 'OUT_OF_STOCK', items: e.items });
    expect(clearCache).toHaveBeenCalledWith('cache:*/inventory*');
    spy.mockRestore();
  });

  test('refusals refresh the list at most once every 10 s (any customer can cause one)', async () => {
    const e = Object.assign(new Error('x'), { code: 'OUT_OF_STOCK', items: [{ productId: CAP, size: 'One Size', reason: 'sold_out' }] });
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(e);
    // A clock of its own, far from any other test's refusal.
    const t0 = Date.now() + 3_600_000;
    const clock = jest.spyOn(Date, 'now');
    for (const [offset, refreshed] of [[0, true], [9_999, false], [10_000, true]]) {
      clearCache.mockClear();
      clock.mockReturnValue(t0 + offset);
      await OrderController.createOrder(req, mockRes());
      expect(clearCache).toHaveBeenCalledTimes(refreshed ? 1 : 0);
    }
    clock.mockRestore();
    spy.mockRestore();
  });

  test('the answer never waits for Redis', async () => {
    clearCache.mockReturnValueOnce(new Promise(() => {})); // Redis hangs
    const spy = jest.spyOn(Order, 'create').mockResolvedValue({ id: 'o2', order_number: 'FLASH-2' });
    const res = mockRes();
    await OrderController.createOrder(req, res);
    expect(res.status).toHaveBeenCalledWith(201);
    spy.mockRestore();
  });

  test('a successful order refreshes the cached list too', async () => {
    const spy = jest.spyOn(Order, 'create').mockResolvedValue({ id: 'o1', order_number: 'FLASH-1' });
    const res = mockRes();
    await OrderController.createOrder(req, res);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(clearCache).toHaveBeenCalledWith('cache:*/inventory*');
    spy.mockRestore();
  });
});
