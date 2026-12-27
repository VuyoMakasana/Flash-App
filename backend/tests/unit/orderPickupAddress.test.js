'use strict';
/**
 * tests/unit/orderPickupAddress.test.js
 *
 * E1 (pre-TestFlight): the pickup text drivers see comes from the store's own
 * row ("<name>, <address>"), never from the app (older apps sent the
 * placeholder 'Store Address').
 *
 * FI-094 (partner stores Stage 0 PR 2): the pickup COORDINATES come from that
 * same row too, and the delivery fee is priced from them. A store with no
 * coordinates has no pickup point, so the order is refused.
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
      if (text.includes('FROM stores WHERE id')) {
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
  // pickup_lat/pickup_lng are no longer accepted from the caller (FI-094).
  dropoff_lat: -33.95,
  dropoff_lng: 25.61,
});

afterEach(() => jest.clearAllMocks());

describe('E1: pickup address set from the store row', () => {
  const FLASH_CLOSET = {
    name: 'Flash Closet',
    address: '12B Mkele Street, Kwazakhele, 6205',
    // Production's row carries exactly the old constant (migrate.js v41).
    lat: FLASH_STORE_LOCATION.lat,
    lng: FLASH_STORE_LOCATION.lng,
  };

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
    const captured = makeClient({ storeRow: { ...FLASH_CLOSET, address: null } });
    await order('Store Address');
    expect(captured.insert[PICKUP_ADDRESS]).toBe(`Flash Closet, ${FLASH_STORE_ADDRESS}`);
  });

  test('a blank address counts as no address', async () => {
    const captured = makeClient({ storeRow: { ...FLASH_CLOSET, address: '   ' } });
    await order('Store Address');
    expect(captured.insert[PICKUP_ADDRESS]).toBe(`Flash Closet, ${FLASH_STORE_ADDRESS}`);
  });

  test("Flash Closet's own row still produces the same coordinates and fee", async () => {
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

describe('FI-094: the pickup point is the store\'s own location', () => {
  // Far enough from the dropoff (-33.95, 25.61) to cross the 5 km band, so
  // the fee itself proves which coordinate was used, not just the stamp.
  const FAR_STORE = { name: 'Far Shop', address: '9 Far Road, Kariega', lat: -33.7577, lng: 25.3920 };
  const NEAR_STORE = { name: 'Near Shop', address: '3 Near Road', lat: -33.9480, lng: 25.6050 };

  test("the store's coordinates are stamped on the order, not Flash's", async () => {
    const captured = makeClient({ storeRow: FAR_STORE });
    await order();
    expect(captured.insert[PICKUP_LAT]).toBe(FAR_STORE.lat);
    expect(captured.insert[PICKUP_LNG]).toBe(FAR_STORE.lng);
    expect(captured.insert[PICKUP_LAT]).not.toBe(FLASH_STORE_LOCATION.lat);
  });

  test('the delivery fee is priced from the store, so a far shop costs R180', async () => {
    const captured = makeClient({ storeRow: FAR_STORE });
    await order();
    expect(captured.insert[DELIVERY_FEE]).toBe(180);
  });

  test('a shop near the customer costs R90 even though Flash Closet is far', async () => {
    const captured = makeClient({ storeRow: NEAR_STORE });
    await order();
    expect(captured.insert[DELIVERY_FEE]).toBe(90);
    // Flash Closet to this dropoff is over 5 km, so the old fixed constant
    // would have charged R180 for the very same basket.
    expect(Order.calculateDeliveryFee({
      pickupLat: FLASH_STORE_LOCATION.lat, pickupLng: FLASH_STORE_LOCATION.lng, dropoffLat: -33.95, dropoffLng: 25.61,
    })).toBe(180);
  });

  test.each([
    ['no coordinates at all', { lat: null, lng: null }],
    ['a latitude but no longitude', { lat: -33.9, lng: null }],
    ['a longitude but no latitude', { lat: null, lng: 25.6 }],
    ['coordinates that are not numbers', { lat: 'somewhere', lng: 'else' }],
  ])('a store with %s is refused, and nothing is written', async (_label, coords) => {
    const captured = makeClient({ storeRow: { name: 'No Pin Shop', address: '1 Nowhere', ...coords } });
    const err = await order().catch((e) => e);
    expect(err.code).toBe('STORE_NO_LOCATION');
    expect(err.message).toBe('This shop cannot take orders right now. Please try again shortly.');
    expect(err.storeId).toBe(STORE);
    expect(captured.insert).toBeNull();
  });

  test('no store row at all is refused too', async () => {
    const captured = makeClient({ storeRow: null });
    const err = await order().catch((e) => e);
    expect(err.code).toBe('STORE_NO_LOCATION');
    expect(captured.insert).toBeNull();
  });

  test('the caller cannot supply a pickup coordinate any more', async () => {
    const captured = makeClient({ storeRow: FAR_STORE });
    await Order.create({
      userId: 'user-1',
      items: [{ productId: P1, name: 'FLASH CORE', size: 'One Size', quantity: 1 }],
      delivery_mode: 'fleet',
      dropoff_address: '1 Customer Road',
      pickup_lat: FLASH_STORE_LOCATION.lat,   // ignored
      pickup_lng: FLASH_STORE_LOCATION.lng,   // ignored
      dropoff_lat: -33.95,
      dropoff_lng: 25.61,
    });
    expect(captured.insert[PICKUP_LAT]).toBe(FAR_STORE.lat);
    expect(captured.insert[PICKUP_LNG]).toBe(FAR_STORE.lng);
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
        if (text.includes('FROM stores WHERE id')) throw new Error('returns must not look up the store pickup text');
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
