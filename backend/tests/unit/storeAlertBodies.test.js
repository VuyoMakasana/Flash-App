'use strict';

/**
 * WHAT THE FI-374 ALERTS ACTUALLY SAY -- partner stores Stage 0 PR 9.
 *
 * WHY THIS FILE EXISTS, AND WHY alertStageA2's SWEEP WAS NOT ENOUGH.
 *
 * The founder's instruction (2026-12-28) is that the pin-moved alert carries
 * NO COORDINATES: a small shop may be trading from someone's home, and an
 * alert goes to an inbox. 'lat' and 'lng' are already in alertStageA2's
 * FORBIDDEN list, so adding storeProfileController.js to that sweep looked
 * like enough.
 *
 * IT IS NOT. That sweep matches PROPERTY READS -- its regex is
 * `[.\[]\s*['"`]?word\b` -- and updateLocation destructures `const { lat, lng }
 * = req.body`, so `${lat}` is a bare local variable the sweep cannot see.
 * Verified by putting the coordinates back into the alert body: the sweep
 * still passed, 26 of 26. (That blind spot is recorded as FI-399; it affects
 * any alert interpolating a bare variable, not just this one.)
 *
 * So these tests capture the REAL argument passed to alertService.raise and
 * read it, rather than reading the source around it.
 *
 * THE SAME METHOD, FOR THE SAME REASON, is used for the store_application
 * alert added in Stage 0 PR 10: see tests/unit/storeApplicationAlert.test.js.
 * It is a separate file because it exercises a different controller, not
 * because the rule differs -- and it was mutation-checked the same way, by
 * putting the shop's name, its owner and their address into the body and
 * watching it fail.
 */

jest.mock('../../src/config/database', () => ({
  query: jest.fn(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/middleware/cache', () => ({ clearCache: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/services/alertService', () => ({
  raise: jest.fn().mockResolvedValue({ delivered: 1 }),
}));

const db = require('../../src/config/database');
const alertService = require('../../src/services/alertService');
const StoreProfileController = require('../../src/controllers/storeProfileController');

// A real pin inside Nelson Mandela Bay, with digits that are easy to spot.
const LAT = -33.9608;
const LNG = 25.6022;

const res = () => {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
};

beforeEach(() => {
  jest.clearAllMocks();
  // The UPDATE returns the saved row, so afterWrite proceeds.
  db.query.mockResolvedValue({ rows: [{ id: 'store-1', lat: LAT, lng: LNG }] });
});

describe('store_pin_moved', () => {
  test('is raised when an approved shop moves its pin', async () => {
    const req = { storeId: 'store-1', storeUserId: 'u1', body: { lat: LAT, lng: LNG } };

    await StoreProfileController.updateLocation(req, res());

    expect(alertService.raise).toHaveBeenCalledTimes(1);
    expect(alertService.raise.mock.calls[0][0].event).toBe('store_pin_moved');
  });

  test('THE BODY CARRIES NO COORDINATES -- not the numbers, not any part of them', async () => {
    const req = { storeId: 'store-1', storeUserId: 'u1', body: { lat: LAT, lng: LNG } };

    await StoreProfileController.updateLocation(req, res());

    const payload = alertService.raise.mock.calls[0][0];
    const body = JSON.stringify(payload);

    // The literal values, in the forms they could plausibly be rendered in.
    for (const leak of [String(LAT), String(LNG), '-33.96', '25.60', '33.9608', '25.6022']) {
      expect(body).not.toContain(leak);
    }

    // And nothing that looks like a coordinate pair at all. The store id is a
    // uuid and the only other content is fixed English, so any decimal number
    // in here would be a coordinate.
    for (const line of payload.lines) {
      expect(line).not.toMatch(/-?\d+\.\d+/);
    }
  });

  test('it says the store id and where to look, and nothing else', async () => {
    const req = { storeId: 'store-1', storeUserId: 'u1', body: { lat: LAT, lng: LNG } };

    await StoreProfileController.updateLocation(req, res());

    const { lines } = alertService.raise.mock.calls[0][0];
    expect(lines).toEqual([
      'Store: store-1',
      'It moved its pickup pin. Check it on the review screen.',
    ]);
  });

  test('a refused pin raises nothing at all', async () => {
    const req = { storeId: 'store-1', storeUserId: 'u1', body: { lat: -26.2041, lng: 28.0473 } };

    await StoreProfileController.updateLocation(req, res());

    expect(alertService.raise).not.toHaveBeenCalled();
  });

  test('Flash\u2019s own shop is pin-locked, so nothing is raised there either', async () => {
    // The UPDATE's own `is_flash_owned = false` clause matches no row.
    db.query.mockResolvedValue({ rows: [] });
    const req = { storeId: 'flash-closet', storeUserId: 'u1', body: { lat: LAT, lng: LNG } };

    await StoreProfileController.updateLocation(req, res());

    expect(alertService.raise).not.toHaveBeenCalled();
  });

  test('an alert failure never fails the owner\u2019s save', async () => {
    alertService.raise.mockRejectedValue(new Error('smtp down'));
    const req = { storeId: 'store-1', storeUserId: 'u1', body: { lat: LAT, lng: LNG } };
    const response = res();

    await expect(StoreProfileController.updateLocation(req, response)).resolves.not.toThrow();
    expect(response.json).toHaveBeenCalled();
  });
});
