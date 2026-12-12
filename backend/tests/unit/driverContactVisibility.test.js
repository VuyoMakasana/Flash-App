'use strict';
/**
 * tests/unit/driverContactVisibility.test.js
 *
 * FI-028 (G-C, D4): a customer gets the driver's phone number and live
 * position only while that driver has the order (assigned to delivered).
 * Covered on all four customer reads; the driver's own read is unchanged.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/models/UserBlock', () => ({
  isBlockedPair: jest.fn().mockResolvedValue(false),
  getBlockedDriverIdsForUser: jest.fn().mockResolvedValue([]),
}));

const pool = require('../../src/config/database');
const Order = require('../../src/models/Order');
const User = require('../../src/models/User');
const Tracking = require('../../src/models/Tracking');
const { DRIVER_CONTACT_STATUSES } = require('../../src/utils/driverContact');

const orderRow = (status) => ({
  id: 'o1', user_id: 'u1', driver_id: 'd1', status,
  driver_name: 'Sam', driver_phone: '+27820000000',
  driver_lat: -33.9, driver_lng: 25.6, driver_location_updated_at: '2026-12-12T08:00:00Z',
});

const ACTIVE = ['driver_assigned', 'driver_arrived_store', 'en_route', 'picked_up', 'in_transit', 'delivered'];
const NOT_ACTIVE = ['paid', 'preparing', 'waiting_for_driver', 'completed', 'cancelled', 'refunded'];

beforeEach(() => {
  jest.clearAllMocks();
  pool.query = jest.fn();
});

test('the visible statuses are exactly assignment to delivery', () => {
  expect([...DRIVER_CONTACT_STATUSES].sort()).toEqual([...ACTIVE].sort());
});

describe('Order.getByIdWithDetails (the customer\'s order screen)', () => {
  test.each(ACTIVE)('%s: phone and position shown', async (status) => {
    pool.query.mockResolvedValue({ rows: [orderRow(status)] });
    const order = await Order.getByIdWithDetails('o1', 'u1');
    expect(order.driver_phone).toBe('+27820000000');
    expect(order.driver_lat).toBe(-33.9);
  });

  test.each(NOT_ACTIVE)('%s: phone and position hidden, name kept', async (status) => {
    pool.query.mockResolvedValue({ rows: [orderRow(status)] });
    const order = await Order.getByIdWithDetails('o1', 'u1');
    expect(order.driver_phone).toBeNull();
    expect(order.driver_lat).toBeNull();
    expect(order.driver_lng).toBeNull();
    expect(order.driver_location_updated_at).toBeNull();
    expect(order.driver_name).toBe('Sam');
  });

  test('the driver\'s own read is unchanged', async () => {
    pool.query.mockResolvedValue({ rows: [orderRow('completed')] });
    const order = await Order.getByIdWithDetails('o1', null, 'd1');
    expect(order.driver_phone).toBe('+27820000000');
  });
});

describe('order lists (Order.getUserOrders, User.getOrders)', () => {
  test.each([
    ['Order.getUserOrders', () => Order.getUserOrders('u1')],
    ['User.getOrders', () => User.getOrders('u1')],
  ])('%s: only the order a driver has now shows phone and position', async (_name, read) => {
    pool.query.mockResolvedValue({ rows: [orderRow('in_transit'), orderRow('completed'), orderRow('cancelled')] });
    const rows = await read();
    expect(rows.map((r) => r.driver_phone)).toEqual(['+27820000000', null, null]);
    expect(rows.map((r) => r.driver_lat)).toEqual([-33.9, null, null]);
  });
});

describe('Tracking.getOrderLocation', () => {
  const trackingRow = (status) => ({
    lat: -33.9, lng: 25.6, driver_name: 'Sam', driver_phone: '+27820000000',
    order_status: status, user_id: 'u1', driver_id: 'd1',
  });

  test('customer, order in transit: shown', async () => {
    pool.query.mockResolvedValue({ rows: [trackingRow('in_transit')] });
    const row = await Tracking.getOrderLocation('o1', 'u1', 'user');
    expect(row.lat).toBe(-33.9);
    expect(row.driver_phone).toBe('+27820000000');
  });

  test('customer, order completed: hidden', async () => {
    pool.query.mockResolvedValue({ rows: [trackingRow('completed')] });
    const row = await Tracking.getOrderLocation('o1', 'u1', 'user');
    expect(row.lat).toBeNull();
    expect(row.lng).toBeNull();
    expect(row.driver_phone).toBeNull();
  });

  test('the assigned driver: unchanged', async () => {
    pool.query.mockResolvedValue({ rows: [trackingRow('completed')] });
    const row = await Tracking.getOrderLocation('o1', 'd1', 'driver');
    expect(row.lat).toBe(-33.9);
  });
});
