/**
 * FI-331 (T-03 + T-10) and FI-355: the two paths that write a driver's
 * position now validate what they are given.
 *
 * Before:
 *   - REST: the route had no validate() at all, and the controller's whole
 *     check was `if (!lat || !lng)` -- no type check, no range check, and
 *     falsy for a GENUINE 0, so a driver on the equator or the prime
 *     meridian was refused while "abc", NaN and 999 all went through to
 *     drivers.current_lat/lng, driver_locations, the ETA and the customer's
 *     map.
 *   - Socket: driver_location_update relayed {lat, lng} with no check, and
 *     passed orderId straight into `WHERE id = $1` on a uuid column.
 */

const { isValidCoordinate } = require('../../src/utils/helpers');

describe('isValidCoordinate', () => {
  test('accepts a real coordinate', () => {
    expect(isValidCoordinate(-33.9249, 25.5858)).toBe(true);
  });

  // The whole point of T-10: 0 is a real latitude and a real longitude.
  test('accepts a genuine 0, which the old falsy check rejected', () => {
    expect(isValidCoordinate(0, 0)).toBe(true);
    expect(isValidCoordinate(0, 25.5858)).toBe(true);
    expect(isValidCoordinate(-33.9249, 0)).toBe(true);
  });

  test('accepts numeric strings, which both clients can send', () => {
    expect(isValidCoordinate('-33.9249', '25.5858')).toBe(true);
    expect(isValidCoordinate('0', '0')).toBe(true);
  });

  test('accepts the exact bounds', () => {
    expect(isValidCoordinate(90, 180)).toBe(true);
    expect(isValidCoordinate(-90, -180)).toBe(true);
  });

  test('rejects anything off the globe', () => {
    expect(isValidCoordinate(90.1, 0)).toBe(false);
    expect(isValidCoordinate(-90.1, 0)).toBe(false);
    expect(isValidCoordinate(0, 180.1)).toBe(false);
    expect(isValidCoordinate(0, -180.1)).toBe(false);
    expect(isValidCoordinate(999, 999)).toBe(false);
  });

  test('rejects non-numbers', () => {
    expect(isValidCoordinate('abc', 'def')).toBe(false);
    expect(isValidCoordinate(NaN, 0)).toBe(false);
    expect(isValidCoordinate(0, NaN)).toBe(false);
    expect(isValidCoordinate(Infinity, 0)).toBe(false);
    expect(isValidCoordinate(0, -Infinity)).toBe(false);
    expect(isValidCoordinate({}, [])).toBe(false);
  });

  // Number(null) and Number('') are both 0, which would otherwise pass the
  // range test as a valid point off the coast of Africa.
  test('rejects missing values rather than reading them as 0', () => {
    expect(isValidCoordinate(null, null)).toBe(false);
    expect(isValidCoordinate(undefined, undefined)).toBe(false);
    expect(isValidCoordinate('', '')).toBe(false);
    expect(isValidCoordinate(-33.9249, null)).toBe(false);
    expect(isValidCoordinate(null, 25.5858)).toBe(false);
  });

  test('is not the service-area check', () => {
    const { isWithinNelsonMandelaBay } = require('../../src/utils/geoBoundary');
    // London: a real point on earth, nowhere near Gqeberha. A driver in
    // transit may legitimately sit outside the polygon, so this check must
    // not refuse what the service-area check refuses.
    expect(isValidCoordinate(51.5072, -0.1276)).toBe(true);
    expect(isWithinNelsonMandelaBay(51.5072, -0.1276)).toBe(false);
  });
});

describe('DriverController.updateLocation', () => {
  let DriverController;
  let Driver;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../src/models/Driver', () => ({
      updateLocation: jest.fn().mockResolvedValue(undefined),
    }));
    Driver = require('../../src/models/Driver');
    DriverController = require('../../src/controllers/driverController');
  });

  const call = async (body) => {
    const req = { body, userId: 'driver-1', app: { get: () => null } };
    const res = {
      statusCode: 200,
      payload: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; return this; },
    };
    await DriverController.updateLocation(req, res);
    return res;
  };

  test('writes a valid position', async () => {
    const res = await call({ lat: -33.9249, lng: 25.5858 });
    expect(res.statusCode).toBe(200);
    expect(Driver.updateLocation).toHaveBeenCalledWith(
      'driver-1', -33.9249, 25.5858, undefined, null,
    );
  });

  // T-10 directly: this used to 400.
  test('writes a position of exactly 0, instead of refusing it', async () => {
    const res = await call({ lat: 0, lng: 0 });
    expect(res.statusCode).toBe(200);
    expect(Driver.updateLocation).toHaveBeenCalledWith('driver-1', 0, 0, undefined, null);
  });

  test.each([
    ['a non-numeric string', { lat: 'abc', lng: 'def' }],
    ['NaN', { lat: NaN, lng: 0 }],
    ['out of range', { lat: 999, lng: 999 }],
    ['missing lng', { lat: -33.9249 }],
    ['nothing at all', {}],
  ])('refuses %s without writing anything', async (_label, body) => {
    const res = await call(body);
    expect(res.statusCode).toBe(400);
    expect(Driver.updateLocation).not.toHaveBeenCalled();
  });
});
