'use strict';
/**
 * tests/unit/orderPickupAddress.test.js
 *
 * E1 (pre-TestFlight): the pickup text drivers see comes from the store's own
 * row ("<name>, <address>"), never from the app (older apps sent the
 * placeholder 'Store Address'). The coordinates and the fee are unchanged.
 * Return orders (Return.approveReturn) don't go through Order.create and keep
 * using the customer's address as their pickup.
 *
 * The REAL Order.create / Return.approveReturn run against a mocked pg client;
 * the assertions are on the values actually bound into the INSERT.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/refundService');

const pool = require('../../src/config/database');
const Order = require('../../src/models/Order');
const Return = require('../../src/models/Return');
const { FLASH_STORE_ADDRESS, FLASH_STORE_LOCATION } = require('../../src/utils/geoBoundary');

const STORE = '11111111-1111-4111-8111-111111111111';
const P1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

// Bind params of the INSERT INTO orders (0-indexed).
const PICKUP_ADDRESS = 12;
const PICKUP_LAT = 14;
const PICKUP_LNG = 15;
const DELIVERY_FEE = 5;

function makeClient({ storeRow }) {
  const captured = { insert: null, storeLookups: [] };
  const client = {
    query: jest.fn(async (sql, params) => {
      const text = String(sql);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };
      if (text.includes('FROM store_promotions')) return { rows: [] };
      if (text.includes('FROM flash_inventory') && text.includes('FOR UPDATE')) {
        return { rows: [{ id: P1, price: '220.00', product_name: 'FLASH CORE', sizes: ['One Size'], stock_by_size: { 'One Size': 7 }, store_id: STORE }] };
      }
      if (text.includes('SELECT name, address FROM stores')) {
        captured.storeLookups.push(params);
        return { rows: storeRow ? [storeRow] : [] };
      }
      if (text.includes('premium_subscriptions')) return { rows: [] };
      if (text.includes('INSERT INTO orders')) {
        captured.insert = params;
        return { rows: [{ id: 'order-1', order_number: 'FL-TEST' }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);
  return captured;
}

const order = (pickupAddress) => Order.create({
  userId: 'user-1',
  items: [{ productId: P1, name: 'FLASH CORE', size: 'One Size', quantity: 1 }],
  delivery_mode: 'fleet',
  ...(pickupAddress !== undefined ? { pickup_address: pickupAddress } : {}),
  dropoff_address: '1 Customer Road',
  pickup_lat: FLASH_STORE_LOCATION.lat,
  pickup_lng: FLASH_STORE_LOCATION.lng,
  dropoff_lat: -33.95,
  dropoff_lng: 25.61,
});

afterEach(() => jest.clearAllMocks());

describe('E1: pickup address set from the store row', () => {
  const FLASH_CLOSET = { name: 'Flash Closet', address: '12B Mkele Street, Kwazakhele, 6205' };

  test.each([
    ['the old placeholder', 'Store Address'],
    ['some other text', 'Somewhere else entirely'],
    ['nothing at all', undefined],
  ])('the app sends %s: the store name and address are saved', async (_label, sent) => {
    const captured = makeClient({ storeRow: FLASH_CLOSET });
    await order(sent);
    expect(captured.insert[PICKUP_ADDRESS]).toBe('Flash Closet, 12B Mkele Street, Kwazakhele, 6205');
    expect(captured.storeLookups).toEqual([[STORE]]);
  });

  test('the store has no address: its name with the fixed store address', async () => {
    const captured = makeClient({ storeRow: { name: 'Flash Closet', address: null } });
    await order('Store Address');
    expect(captured.insert[PICKUP_ADDRESS]).toBe(`Flash Closet, ${FLASH_STORE_ADDRESS}`);
  });

  test('a blank address counts as no address', async () => {
    const captured = makeClient({ storeRow: { name: 'Flash Closet', address: '   ' } });
    await order('Store Address');
    expect(captured.insert[PICKUP_ADDRESS]).toBe(`Flash Closet, ${FLASH_STORE_ADDRESS}`);
  });

  test('no store row: the fixed store address alone', async () => {
    const captured = makeClient({ storeRow: null });
    await order('Store Address');
    expect(captured.insert[PICKUP_ADDRESS]).toBe(FLASH_STORE_ADDRESS);
  });

  test('coordinates and delivery fee are unchanged', async () => {
    const captured = makeClient({ storeRow: FLASH_CLOSET });
    await order('Store Address');
    expect(captured.insert[PICKUP_LAT]).toBe(FLASH_STORE_LOCATION.lat);
    expect(captured.insert[PICKUP_LNG]).toBe(FLASH_STORE_LOCATION.lng);
    expect(captured.insert[DELIVERY_FEE]).toBe(Order.calculateDeliveryFee({
      pickupLat: FLASH_STORE_LOCATION.lat, pickupLng: FLASH_STORE_LOCATION.lng, dropoffLat: -33.95, dropoffLng: 25.61,
    }));
  });

  test('pickupAddressFor', () => {
    expect(Order.pickupAddressFor({ name: ' Shop ', address: ' 1 Road ' })).toBe('Shop, 1 Road');
    expect(Order.pickupAddressFor({ name: '', address: '1 Road' })).toBe('1 Road');
    expect(Order.pickupAddressFor(undefined)).toBe(FLASH_STORE_ADDRESS);
  });
});

describe('E1: return orders are untouched', () => {
  test('a return order picks up at the customer and drops off at the original pickup', async () => {
    let returnInsert = null;
    const client = {
      query: jest.fn(async (sql, params) => {
        const text = String(sql).trim();
        if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };
        if (text.includes('FROM return_requests rr')) {
          return {
            rows: [{
              id: 'ret-1', order_id: 'order-1', status: 'requested', user_id: 'user-1', store_id: STORE,
              delivery_fee: '90', pickup_address: 'Flash Closet, 12B Mkele Street, Kwazakhele, 6205',
              dropoff_address: '1 Customer Road', pickup_lat: -33.88, pickup_lng: 25.58, dropoff_lat: -33.95, dropoff_lng: 25.61,
            }],
          };
        }
        if (text.includes('SELECT order_number FROM orders')) return { rows: [{ order_number: 'FL-1' }] };
        if (text.includes('INSERT INTO orders')) {
          returnInsert = params;
          return { rows: [{ id: 'ret-order-1', order_number: 'FL-1-RET', status: 'waiting_for_driver' }] };
        }
        if (text.includes('SELECT name, address FROM stores')) throw new Error('returns must not look up the store pickup text');
        return { rows: [{}] };
      }),
      release: jest.fn(),
    };
    pool.connect.mockResolvedValue(client);

    await Return.approveReturn('ret-1', 'admin-1').catch(() => {});

    expect(returnInsert).not.toBeNull();
    // pickup_address ($7) = the customer's address, dropoff_address ($8) = the original pickup.
    expect(returnInsert[6]).toBe('1 Customer Road');
    expect(returnInsert[7]).toBe('Flash Closet, 12B Mkele Street, Kwazakhele, 6205');
  });
});
