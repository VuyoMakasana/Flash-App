'use strict';
/**
 * tests/unit/serviceAreaRefusal.test.js
 *
 * The two places that use the service area (geoBoundary.js), after the
 * 2026-12-18 polygon:
 *   - creating an order: a Fernglen drop-off is accepted (it was refused by
 *     the old box), a Despatch one is refused with 400;
 *   - a driver going online: from Bethelsdorp is allowed (refused before),
 *     from Kariega is refused with 403.
 * Each refusal logs one line, rounded to ~1 km, with no user id, driver id,
 * address or name. Coordinates: OSM / Wikipedia, as in geoBoundary.test.js.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn(), cache: () => (req, res, next) => next() }));
jest.mock('../../src/services/subscriptionService', () => ({ checkDriverSubscriptionAllowed: jest.fn() }));
jest.mock('../../src/services/driverCommissionService', () => ({
  checkCommissionBlock: jest.fn().mockResolvedValue({ blocked: false }),
  getWalletWithDebt: jest.fn(),
}));
jest.mock('../../src/services/operatingHoursService', () => ({ isClosedNow: jest.fn(() => false) }));
jest.mock('../../src/services/s3Service', () => ({}));
jest.mock('../../src/services/autoMatchService', () => ({ autoAssignNearestDriver: jest.fn() }));
jest.mock('../../src/services/notificationService', () => ({
  saveDriverPushToken: jest.fn(), sendPushNotification: jest.fn(), reportPushFailure: jest.fn(),
  notifyDriverOrderCancelled: jest.fn(),
}));
jest.mock('../../src/models/Driver', () => ({ setOnlineStatus: jest.fn().mockResolvedValue() }));

const Order = require('../../src/models/Order');
const Driver = require('../../src/models/Driver');
const OrderController = require('../../src/controllers/orderController');
const DriverController = require('../../src/controllers/driverController');
const { OUTSIDE_SERVICE_AREA_MESSAGE } = require('../../src/utils/geoBoundary');

const FERNGLEN = { lat: -33.9477778, lng: 25.5475 }; // OSM node 26155017
const DESPATCH = { lat: -33.798352, lng: 25.4687529 }; // OSM way 1020410004, centre
const BETHELSDORP = { lat: -33.88333333, lng: 25.5 }; // Wikipedia "Bethelsdorp"
const KARIEGA = { lat: -33.7678979, lng: 25.3978174 }; // OSM node 946025154

const USER_ID = 'user-secret-id-1';
const DRIVER_ID = 'driver-secret-id-1';
const ADDRESS = '1 Example Street, Fernglen';

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function orderReq(point) {
  return {
    userId: USER_ID,
    body: {
      items: [{ productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', name: 'Tee', size: 'M', quantity: 1 }],
      delivery_mode: 'fleet',
      dropoff_address: ADDRESS,
      dropoff_lat: point.lat,
      dropoff_lng: point.lng,
    },
  };
}

let warn;
let createSpy;
beforeEach(() => {
  jest.clearAllMocks();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  createSpy = jest.spyOn(Order, 'create').mockResolvedValue({ id: 'order-1', order_number: 'FL-TEST' });
});
afterEach(() => {
  warn.mockRestore();
  createSpy.mockRestore();
});

const serviceAreaLines = () => warn.mock.calls.filter(([line]) => String(line).startsWith('[ServiceArea]'));

describe('creating an order', () => {
  test('a Fernglen drop-off (refused by the old box) is accepted', async () => {
    const res = makeRes();
    await OrderController.createOrder(orderReq(FERNGLEN), res);
    expect(Order.create).toHaveBeenCalledWith(expect.objectContaining({ dropoff_lat: FERNGLEN.lat, dropoff_lng: FERNGLEN.lng }));
    expect(res.status).toHaveBeenCalledWith(201);
    expect(serviceAreaLines()).toHaveLength(0);
  });

  test('a Despatch drop-off is refused with 400, nothing is created, one rounded line is logged', async () => {
    const res = makeRes();
    await OrderController.createOrder(orderReq(DESPATCH), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: OUTSIDE_SERVICE_AREA_MESSAGE });
    expect(Order.create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[ServiceArea] refused order dropoff ~-33.80,25.47');
  });

  test('a drop-off with no coordinates is refused and logged without echoing input', async () => {
    const res = makeRes();
    await OrderController.createOrder(orderReq({ lat: undefined, lng: 'x' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(warn).toHaveBeenCalledWith('[ServiceArea] refused order dropoff (no valid coordinates)');
  });

  test('the log line never carries the user id, the address or full-precision coordinates', async () => {
    await OrderController.createOrder(orderReq(DESPATCH), makeRes());
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(USER_ID);
    expect(logged).not.toContain('Fernglen');
    expect(logged).not.toContain('Example Street');
    expect(logged).not.toContain('-33.798352');
    expect(logged).not.toContain('25.4687529');
  });
});

describe('a driver going online', () => {
  test('from Bethelsdorp (refused by the old box) is allowed', async () => {
    const res = makeRes();
    await DriverController.setOnlineStatus({ userId: DRIVER_ID, body: { online: true, ...BETHELSDORP } }, res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ online: true });
    expect(Driver.setOnlineStatus).toHaveBeenCalledWith(DRIVER_ID, true, BETHELSDORP.lat, BETHELSDORP.lng);
    expect(serviceAreaLines()).toHaveLength(0);
  });

  test('from Kariega is refused with 403 and logs one rounded line with no driver id', async () => {
    const res = makeRes();
    await DriverController.setOnlineStatus({ userId: DRIVER_ID, body: { online: true, ...KARIEGA } }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: OUTSIDE_SERVICE_AREA_MESSAGE });
    expect(Driver.setOnlineStatus).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[ServiceArea] refused driver go-online ~-33.77,25.40');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(DRIVER_ID);
  });

  test('going offline is never checked or logged, wherever the driver is', async () => {
    const res = makeRes();
    await DriverController.setOnlineStatus({ userId: DRIVER_ID, body: { online: false, ...KARIEGA } }, res);
    expect(res.json).toHaveBeenCalledWith({ online: false });
    expect(serviceAreaLines()).toHaveLength(0);
  });
});
