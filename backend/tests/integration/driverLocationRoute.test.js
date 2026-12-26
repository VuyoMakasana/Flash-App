/**
 * tests/integration/driverLocationRoute.test.js
 *
 * FI-331 (T-03 + T-10): POST /api/drivers/location through the REAL route
 * chain — express-validator's validate() in driverRoutes.js, then the
 * controller — not the controller in isolation.
 *
 * Before this, the route had no validate() at all and the controller's whole
 * check was `if (!lat || !lng)`: a string, NaN or a coordinate anywhere on
 * earth was written to drivers.current_lat/lng and broadcast to the
 * customer's map, while a GENUINE 0 was refused.
 *
 * Follows productionStateMachine.test.js: auth and the database are stubbed
 * so this exercises routing and validation, which is what changed. Real
 * driver auth is covered by its own suites.
 */
const request = require('supertest');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/socket/socketServer', () => jest.fn());

jest.mock('../../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.userId = 'driver-1';
    req.userRole = 'driver';
    req.driverStatus = 'approved';
    next();
  },
  requireRole: (...roles) => (req, res, next) =>
    (roles.includes(req.userRole) ? next() : res.status(403).json({ error: 'forbidden' })),
  requireApprovedDriver: (_req, _res, next) => next(),
  authenticateStore: (req, _res, next) => { req.storeUserId = 's1'; req.storeId = 's1'; req.storeRole = 'owner'; next(); },
  requireStoreRole: () => (_req, _res, next) => next(),
  requireOwnStore: (_req, _res, next) => next(),
  requireStorePasswordCurrent: (_req, _res, next) => next(),
}));

jest.mock('../../src/config/database', () => ({
  query: jest.fn(async () => ({ rows: [] })),
  connect: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [] })), release: jest.fn() })),
  end: jest.fn(),
}));

const mockUpdateLocation = jest.fn().mockResolvedValue(undefined);
jest.mock('../../src/models/Driver', () => ({
  updateLocation: (...args) => mockUpdateLocation(...args),
}));

const { createApp } = require('../../src/server');

let app;
beforeAll(() => {
  ({ app } = createApp());
});
beforeEach(() => {
  mockUpdateLocation.mockClear();
});

const post = (body) => request(app).post('/api/drivers/location').send(body);

describe('POST /api/drivers/location validation', () => {
  test('accepts a real coordinate', async () => {
    const res = await post({ lat: -33.9249, lng: 25.5858 });
    expect(res.status).toBe(200);
    expect(mockUpdateLocation).toHaveBeenCalledTimes(1);
  });

  // T-10: the old `if (!lat || !lng)` refused this.
  test('accepts a genuine 0 for both', async () => {
    const res = await post({ lat: 0, lng: 0 });
    expect(res.status).toBe(200);
    expect(mockUpdateLocation).toHaveBeenCalledTimes(1);
  });

  test('accepts numeric strings, which the apps can send', async () => {
    const res = await post({ lat: '-33.9249', lng: '25.5858' });
    expect(res.status).toBe(200);
    expect(mockUpdateLocation).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a non-numeric string', { lat: 'abc', lng: 'def' }],
    ['a latitude past 90', { lat: 90.1, lng: 25.5858 }],
    ['a latitude past -90', { lat: -90.1, lng: 25.5858 }],
    ['a longitude past 180', { lat: -33.9249, lng: 180.1 }],
    ['wildly out of range', { lat: 999, lng: 999 }],
    ['null', { lat: null, lng: null }],
    ['a missing lng', { lat: -33.9249 }],
    ['an empty body', {}],
    ['an object', { lat: { a: 1 }, lng: [2] }],
  ])('rejects %s with 400 and never writes', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(mockUpdateLocation).not.toHaveBeenCalled();
  });

  test('the 400 names the field that was wrong, and leaks nothing else', async () => {
    const res = await post({ lat: 'abc', lng: 25.5858 });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('lat');
    // No coordinates echoed back: the body carries field and message only.
    expect(JSON.stringify(res.body)).not.toContain('25.5858');
  });
});
