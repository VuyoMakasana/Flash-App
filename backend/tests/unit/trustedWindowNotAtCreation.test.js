'use strict';
/**
 * tests/unit/trustedWindowNotAtCreation.test.js
 *
 * The other half of FI-366: the two places that used to act too early.
 *
 *  1. Order.create stamped `preferred_driver_expires_at = now + 3 minutes` at
 *     checkout, three states before a driver can see the order. It now stores
 *     NULL and the state machine sets the window on entering
 *     waiting_for_driver (tests/unit/trustedWindowStart.test.js).
 *
 *  2. Payment.cashOnDelivery emitted `new_order_available` to drivers at
 *     PAYMENT time, for an order the same transaction then moves to
 *     pending_store_acceptance -- or to scheduled_for_morning when Flash is
 *     closed, hours before anyone could act. No driver could see it
 *     (getAvailableOrders requires waiting_for_driver) or accept it
 *     (assignDriver refuses any other state), so it was wrong for every
 *     driver, not only a trusted one. It also fired before COMMIT, on the
 *     controller's externalClient, so a rollback left drivers notified about
 *     an order that never reached that state. Removed.
 *
 * The real Order.create / Payment.cashOnDelivery run against a mocked pg
 * client; the assertions are on what is actually bound and emitted.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/refundService');

const pool = require('../../src/config/database');
const Order = require('../../src/models/Order');
const Payment = require('../../src/models/Payment');

const STORE = '11111111-1111-4111-8111-111111111111';
const P1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const TRUSTED = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';

// Bind params of INSERT INTO orders (0-indexed); pickup_address is 12, as
// tests/unit/orderPickupAddress.test.js also relies on.
const PREFERRED_DRIVER_ID = 10;
const PREFERRED_DRIVER_EXPIRES_AT = 11;

function makeOrderClient() {
  const captured = { insert: null };
  const client = {
    query: jest.fn(async (sql, params) => {
      const text = String(sql);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };
      if (text.includes('FROM store_promotions')) return { rows: [] };
      if (text.includes('FROM flash_inventory') && text.includes('FOR UPDATE')) {
        return { rows: [{ id: P1, price: '220.00', product_name: 'FLASH CORE', sizes: ['One Size'], stock_by_size: { 'One Size': 7 }, store_id: STORE }] };
      }
      if (text.includes('FROM stores WHERE id')) {
        // FI-094: lat/lng are read here now, and an order is refused without them.
        return { rows: [{ name: 'Flash Store', address: '1 Test Road', lat: -33.884221, lng: 25.5853185 }] };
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

const createOrder = (extra = {}) => Order.create({
  userId: 'user-1',
  items: [{ productId: P1, name: 'FLASH CORE', size: 'One Size', quantity: 1 }],
  delivery_mode: 'fleet',
  time_slot: 'asap',
  dropoff_address: '2 Somewhere Street',
  pickup_lat: -33.96,
  pickup_lng: 25.6,
  dropoff_lat: -33.97,
  dropoff_lng: 25.61,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  pool.query = jest.fn().mockResolvedValue({ rows: [] });
});

// ─── 1. Order.create no longer starts the clock ─────────────────────────────

describe('Order.create stores a NULL expiry', () => {
  test('with a trusted driver: the id is stored, the window is NOT', async () => {
    const captured = makeOrderClient();

    await createOrder({ preferred_driver_id: TRUSTED });

    expect(captured.insert[PREFERRED_DRIVER_ID]).toBe(TRUSTED);
    // The whole point of FI-366: the clock does not start here any more.
    expect(captured.insert[PREFERRED_DRIVER_EXPIRES_AT]).toBeNull();
  });

  test('with no trusted driver: both are NULL, as before', async () => {
    const captured = makeOrderClient();

    await createOrder();

    expect(captured.insert[PREFERRED_DRIVER_ID]).toBeNull();
    expect(captured.insert[PREFERRED_DRIVER_EXPIRES_AT]).toBeNull();
  });

  test('no Date is computed for the window anywhere in create', async () => {
    // Guards against someone re-adding a JS-side expiry later: the only
    // timestamp the INSERT may carry for this column is NULL, because the
    // database's own NOW() is the authority (see updateOrderStatus).
    const captured = makeOrderClient();

    await createOrder({ preferred_driver_id: TRUSTED });

    expect(captured.insert[PREFERRED_DRIVER_EXPIRES_AT]).not.toBeInstanceOf(Date);
  });
});

// ─── 2. The payment-time driver broadcast is gone ───────────────────────────

describe('Payment.cashOnDelivery no longer notifies drivers', () => {
  const ORDER = 'order-cash-1';
  const USER = 'user-1';

  function makeCashClient() {
    const calls = [];
    return {
      query: jest.fn(async (sql, params) => {
        calls.push([String(sql), params]);
        const text = String(sql);
        if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };
        if (text.includes('FROM orders')) {
          return { rows: [{ id: ORDER, delivery_fee: '90.00', driver_payout: '90.00', total: '400.00', user_id: USER, status: 'payment_pending' }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
      calls,
    };
  }

  test('nothing is emitted to any driver room', async () => {
    const emits = [];
    const io = { to: (room) => ({ emit: (event, payload) => emits.push([room, event, payload]) }) };
    const client = makeCashClient();

    await Payment.cashOnDelivery(ORDER, USER, io, client);

    expect(emits).toEqual([]);
  });

  test('the preferred-driver re-fetch that only existed to scope it is gone', async () => {
    const client = makeCashClient();

    await Payment.cashOnDelivery(ORDER, USER, null, client);

    const prefLookup = client.calls.find(([sql]) => /SELECT preferred_driver_id/i.test(sql));
    expect(prefLookup).toBeUndefined();
  });

  test('the cash order itself is still written, and the payload is unchanged', async () => {
    const client = makeCashClient();

    const result = await Payment.cashOnDelivery(ORDER, USER, null, client);

    expect(result).toEqual({
      success: true,
      paymentMethod: 'cash',
      isCashDelivery: true,
      deliveryFee: '90.00',
    });
    const update = client.calls.find(([sql]) => /UPDATE orders SET payment_method='cash'/i.test(sql));
    expect(update).toBeDefined();
    const insert = client.calls.find(([sql]) => /INSERT INTO payments/i.test(sql));
    expect(insert).toBeDefined();
  });

  test('it still works when called with no io at all', async () => {
    // io stays in the signature so every caller is unchanged; nothing uses it.
    const client = makeCashClient();
    await expect(Payment.cashOnDelivery(ORDER, USER, undefined, client)).resolves.toMatchObject({ success: true });
  });

  test('a caller that is not the owner is still refused', async () => {
    const client = makeCashClient();
    await expect(Payment.cashOnDelivery(ORDER, 'someone-else', null, client))
      .rejects.toThrow(/Not your order/);
  });
});
