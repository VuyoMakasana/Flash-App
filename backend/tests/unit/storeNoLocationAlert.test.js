'use strict';
/**
 * tests/unit/storeNoLocationAlert.test.js
 *
 * FI-094 (partner stores Stage 0 PR 2): when Order.create refuses a basket
 * because the serving store has no pickup coordinates, createOrder answers
 * 400 with a code the app can read, AND raises one instant admin alert --
 * in production that can only mean a store's coordinates were removed, and
 * until they are put back every checkout from that store fails the same way.
 *
 * The alert is raised ONCE per store per process: without that, a single
 * cleared coordinate would spend the whole daily alert-email budget on the
 * same message and silence every other alert. Each test therefore uses a
 * store id of its own.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn(), cache: () => (req, res, next) => next() }));
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({ delivered: 1 }) }));

const alertService = require('../../src/services/alertService');
const Order = require('../../src/models/Order');
const OrderController = require('../../src/controllers/orderController');

const PRODUCT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MESSAGE = 'This shop cannot take orders right now. Please try again shortly.';

const req = () => ({
  userId: 'u1',
  body: { items: [{ productId: PRODUCT, size: 'M', quantity: 1 }], dropoff_lat: -33.95, dropoff_lng: 25.61 },
});

function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}

// The shape Order.create really throws (models/Order.js, StoreLocationError).
const refusalFor = (storeId) => Object.assign(new Error(MESSAGE), { code: 'STORE_NO_LOCATION', storeId });

afterEach(() => jest.clearAllMocks());

describe('createOrder: the serving store has no pickup location', () => {
  test('answers 400 with the code (not a 500) and alerts an admin once', async () => {
    const store = '11111111-1111-4111-8111-111111111111';
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(refusalFor(store));

    const r = res();
    await OrderController.createOrder(req(), r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(r.json).toHaveBeenCalledWith({ error: MESSAGE, code: 'STORE_NO_LOCATION' });

    expect(alertService.raise).toHaveBeenCalledTimes(1);
    const [{ event, lines, link }] = alertService.raise.mock.calls[0];
    expect(event).toBe('store_location_missing');
    expect(lines[0]).toBe(`Store ID: ${store}`);
    expect(lines.join(' ')).toContain('no pickup coordinates');
    // Outside production there is no admin host to link to -- a localhost
    // link in an admin's inbox is worse than none (sosController's rule).
    expect(link).toBeNull();
    spy.mockRestore();
  });

  test('the alert body carries no name, address or coordinate', async () => {
    const store = '22222222-2222-4222-8222-222222222222';
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(refusalFor(store));

    await OrderController.createOrder(req(), res());

    const [{ lines, title = null }] = alertService.raise.mock.calls[0];
    const body = `${title || ''} ${lines.join(' ')}`;
    expect(body).toContain(store);
    for (const leak of ['-33.', '25.5', '@', 'Street', 'Road']) {
      expect(body).not.toContain(leak);
    }
    spy.mockRestore();
  });

  test('the same store failing twice raises only one alert', async () => {
    const store = '33333333-3333-4333-8333-333333333333';
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(refusalFor(store));

    await OrderController.createOrder(req(), res());
    await OrderController.createOrder(req(), res());

    expect(alertService.raise).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('a different store gets its own alert', async () => {
    const store = '44444444-4444-4444-8444-444444444444';
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(refusalFor(store));

    await OrderController.createOrder(req(), res());

    expect(alertService.raise).toHaveBeenCalledTimes(1);
    expect(alertService.raise.mock.calls[0][0].lines[0]).toBe(`Store ID: ${store}`);
    spy.mockRestore();
  });

  test('a refusal with no store id still answers 400, and raises nothing', async () => {
    const spy = jest.spyOn(Order, 'create').mockRejectedValue(refusalFor(null));

    const r = res();
    await OrderController.createOrder(req(), r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(alertService.raise).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
