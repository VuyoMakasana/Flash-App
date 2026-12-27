'use strict';
/**
 * tests/unit/storeProfileController.test.js
 *
 * Partner stores Stage 0 PR 5 (FI-321) -- the shop's own profile endpoints.
 *
 * The pin is the thing that matters here. Since FI-094 (PR 2) an order's
 * pickup point is read from the serving store's own lat/lng, so this one
 * number decides the delivery fee, where the driver is sent, and which
 * drivers the order is offered to. Four properties are therefore asserted:
 *
 *   1. Flash's own shop cannot have its pin moved from the portal -- refused
 *      before anything is validated, AND re-checked inside the UPDATE, so the
 *      lock holds even if the flag changed between the two.
 *   2. A pin is only written if it is a real coordinate, accurate enough for
 *      a driver to find the door, and inside the service area -- reusing
 *      isValidCoordinate and isWithinNelsonMandelaBay, not new checks.
 *   3. Both coordinates together or neither: this endpoint never writes NULL,
 *      so the blanking FI-371 describes cannot happen through the portal.
 *   4. Every write audits, clears the storefront cache, and never logs the
 *      address or any personal data.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/s3Service', () => ({
  uploadPublicFile: jest.fn(), deletePublicFile: jest.fn(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
jest.mock('../../src/middleware/cache', () => ({
  clearCache: jest.fn(), cache: () => (req, res, next) => next(),
}));
jest.mock('../../src/utils/fileSignature', () => ({ detectRealMimeType: jest.fn() }));

const db = require('../../src/config/database');
const s3Service = require('../../src/services/s3Service');
const StoreAction = require('../../src/models/StoreAction');
const { clearCache } = require('../../src/middleware/cache');
const { detectRealMimeType } = require('../../src/utils/fileSignature');
const StoreProfileController = require('../../src/controllers/storeProfileController');
const { OUTSIDE_SERVICE_AREA_MESSAGE, FLASH_STORE_LOCATION } = require('../../src/utils/geoBoundary');

const MY_STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu';

// Inside Nelson Mandela Bay: Flash's own seeded store location.
const IN_AREA = { lat: FLASH_STORE_LOCATION.lat, lng: FLASH_STORE_LOCATION.lng };
// Johannesburg -- a valid coordinate, 900 km outside the service area.
const OUT_OF_AREA = { lat: -26.2041, lng: 28.0473 };

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}
const mockReq = (o = {}) => ({ storeId: MY_STORE, storeUserId: USER_ID, params: {}, query: {}, body: {}, ...o });

const storeRow = (over = {}) => ({
  id: MY_STORE, name: 'Thandi Boutique', address: '5 Govan Mbeki Ave, Central, 6001',
  lat: '-33.9608', lng: '25.6022', logo_url: null, banner_url: null,
  description: 'Dresses and denim.', is_flash_owned: false, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  clearCache.mockResolvedValue(undefined);
});

describe('getProfile', () => {
  test('returns the profile, plus the two flags the portal needs', async () => {
    db.query.mockResolvedValueOnce({ rows: [storeRow()] });
    const res = mockRes();
    await StoreProfileController.getProfile(mockReq(), res);

    const { profile } = res.json.mock.calls[0][0];
    expect(profile.name).toBe('Thandi Boutique');
    expect(profile.is_flash_owned).toBe(false);
    expect(profile.location_set).toBe(true);
    // Scoped to the caller's own store, always.
    expect(db.query.mock.calls[0][1]).toEqual([MY_STORE]);
  });

  test('a store with no pin reports location_set false', async () => {
    db.query.mockResolvedValueOnce({ rows: [storeRow({ lat: null, lng: null })] });
    const res = mockRes();
    await StoreProfileController.getProfile(mockReq(), res);
    expect(res.json.mock.calls[0][0].profile.location_set).toBe(false);
  });

  test('a missing store is 404, not a crash', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await StoreProfileController.getProfile(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('updateProfile (address and description)', () => {
  test('an absent key is left alone: sending only the address never blanks the description', async () => {
    db.query.mockResolvedValueOnce({ rows: [storeRow({ address: '7 Main Rd' })] });
    const res = mockRes();
    await StoreProfileController.updateProfile(mockReq({ body: { address: '7 Main Rd' } }), res);

    // COALESCE($3, description) with a NULL third parameter == unchanged.
    expect(db.query.mock.calls[0][1]).toEqual([MY_STORE, '7 Main Rd', null]);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('values are trimmed, and both can be sent together', async () => {
    db.query.mockResolvedValueOnce({ rows: [storeRow()] });
    await StoreProfileController.updateProfile(
      mockReq({ body: { address: '  7 Main Rd  ', description: '  Denim.  ' } }), mockRes(),
    );
    expect(db.query.mock.calls[0][1]).toEqual([MY_STORE, '7 Main Rd', 'Denim.']);
  });

  test('an empty value is refused in plain words, and nothing is written', async () => {
    const res = mockRes();
    await StoreProfileController.updateProfile(mockReq({ body: { address: '   ' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toBe('Please type your shop address.');
    expect(db.query).not.toHaveBeenCalled();
  });

  test('an over-long value is refused, and nothing is written', async () => {
    const res = mockRes();
    await StoreProfileController.updateProfile(
      mockReq({ body: { description: 'x'.repeat(501) } }), res,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toMatch(/500 characters or fewer/);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('an empty body is refused rather than written as a no-op', async () => {
    const res = mockRes();
    await StoreProfileController.updateProfile(mockReq({ body: {} }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('on success: the storefront cache is cleared and an audit row is written -- naming the fields, never their values', async () => {
    db.query.mockResolvedValueOnce({ rows: [storeRow()] });
    await StoreProfileController.updateProfile(
      mockReq({ body: { address: '7 Main Rd', description: 'Denim.' } }), mockRes(),
    );

    expect(clearCache).toHaveBeenCalledWith('cache:*/stores*');
    expect(StoreAction.log).toHaveBeenCalledWith(
      USER_ID, MY_STORE, 'store_profile_update', 'stores', MY_STORE,
      { fields: ['address', 'description'] },
    );
    const metadata = JSON.stringify(StoreAction.log.mock.calls[0][5]);
    expect(metadata).not.toMatch(/Main Rd|Denim/);
  });
});

describe("updateLocation -- Flash's own shop is locked", () => {
  test('refused with 403 STORE_PIN_LOCKED before anything is validated, and nothing is written', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ is_flash_owned: true }] });
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: IN_AREA }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0]).toEqual({
      error: "This is Flash's own shop. Its location can only be changed by Flash.",
      code: 'STORE_PIN_LOCKED',
    });
    // Exactly one query ran: the ownership read. No UPDATE.
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).not.toMatch(/UPDATE/i);
    expect(StoreAction.log).not.toHaveBeenCalled();
  });

  test('the same answer whatever it sent -- a rubbish pin is not a different error', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ is_flash_owned: true }] });
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: { lat: 'x', lng: null } }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('STORE_PIN_LOCKED');
  });

  test('the lock is re-checked in the UPDATE itself: zero rows is still 403, not 404', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ is_flash_owned: false }] }) // read says partner
      .mockResolvedValueOnce({ rows: [] });                          // ... but the write matched nothing
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: IN_AREA }), res);

    expect(db.query.mock.calls[1][0]).toMatch(/is_flash_owned = false/);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0].code).toBe('STORE_PIN_LOCKED');
  });
});

describe('updateLocation -- what a pin must be', () => {
  beforeEach(() => {
    db.query.mockResolvedValueOnce({ rows: [{ is_flash_owned: false }] });
  });

  test.each([
    ['no coordinates at all', {}],
    ['only a latitude', { lat: -33.96 }],
    ['only a longitude', { lng: 25.60 }],
    ['an explicit null', { lat: null, lng: null }],
    ['an empty string', { lat: '', lng: '' }],
    ['text', { lat: 'here', lng: 'there' }],
    ['out of bounds', { lat: -91, lng: 25.6 }],
  ])('%s is refused as BAD_PIN, and nothing is written', async (_label, body) => {
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('BAD_PIN');
    expect(db.query).toHaveBeenCalledTimes(1); // the ownership read only
  });

  test('a fix rougher than 100 m is refused with PIN_TOO_ROUGH', async () => {
    const res = mockRes();
    await StoreProfileController.updateLocation(
      mockReq({ body: { ...IN_AREA, accuracy_m: 1240 } }), res,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('PIN_TOO_ROUGH');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('a pin outside Nelson Mandela Bay is refused in the same words every other refusal uses', async () => {
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: OUT_OF_AREA }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toEqual({
      error: OUTSIDE_SERVICE_AREA_MESSAGE,
      code: 'OUTSIDE_SERVICE_AREA',
    });
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});

describe('updateLocation -- a good pin', () => {
  test('is written, audited, and clears the storefront cache', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ is_flash_owned: false }] })
      .mockResolvedValueOnce({ rows: [storeRow({ lat: String(IN_AREA.lat), lng: String(IN_AREA.lng) })] });
    const res = mockRes();
    await StoreProfileController.updateLocation(
      mockReq({ body: { ...IN_AREA, accuracy_m: 12 } }), res,
    );

    expect(res.status).not.toHaveBeenCalled();
    // Numbers, not the strings a JSON body can carry.
    expect(db.query.mock.calls[1][1]).toEqual([MY_STORE, IN_AREA.lat, IN_AREA.lng]);
    expect(clearCache).toHaveBeenCalledWith('cache:*/stores*');
    expect(StoreAction.log).toHaveBeenCalledWith(
      USER_ID, MY_STORE, 'store_location_set', 'stores', MY_STORE,
      { lat: IN_AREA.lat, lng: IN_AREA.lng },
    );
    expect(res.json.mock.calls[0][0].profile.location_set).toBe(true);
  });

  test('a fix with no accuracy at all is still accepted -- the other two checks still ran', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ is_flash_owned: false }] })
      .mockResolvedValueOnce({ rows: [storeRow()] });
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: IN_AREA }), res);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('coordinates sent as strings are accepted and stored as numbers', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ is_flash_owned: false }] })
      .mockResolvedValueOnce({ rows: [storeRow()] });
    await StoreProfileController.updateLocation(
      mockReq({ body: { lat: String(IN_AREA.lat), lng: String(IN_AREA.lng) } }), mockRes(),
    );
    expect(db.query.mock.calls[1][1]).toEqual([MY_STORE, IN_AREA.lat, IN_AREA.lng]);
  });

  test('a store that vanished between the read and the write is 404', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: IN_AREA }), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('a database failure is a 500 with no detail leaked, and no audit row', async () => {
    db.query.mockRejectedValueOnce(new Error('connection terminated'));
    const res = mockRes();
    await StoreProfileController.updateLocation(mockReq({ body: IN_AREA }), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'Failed to save your shop location' });
    expect(StoreAction.log).not.toHaveBeenCalled();
  });
});

describe('the logo and the cover photo', () => {
  const file = { buffer: Buffer.from('fake'), mimetype: 'image/jpeg', originalname: 'logo.jpg' };

  test('the logo writes logo_url and uploads to the logos folder', async () => {
    detectRealMimeType.mockReturnValue('image/jpeg');
    s3Service.uploadPublicFile.mockResolvedValue({ url: 'https://cdn/logo.jpg', publicId: 'pub-1' });
    db.query.mockResolvedValueOnce({ rows: [storeRow({ logo_url: 'https://cdn/logo.jpg' })] });
    const res = mockRes();

    await StoreProfileController.updateLogo(mockReq({ file }), res);

    expect(s3Service.uploadPublicFile).toHaveBeenCalledWith(file, 'flash-store-logos');
    expect(db.query.mock.calls[0][0]).toMatch(/SET logo_url = \$2/);
    expect(db.query.mock.calls[0][1]).toEqual([MY_STORE, 'https://cdn/logo.jpg']);
    expect(StoreAction.log).toHaveBeenCalledWith(
      USER_ID, MY_STORE, 'store_logo_update', 'stores', MY_STORE, {},
    );
    expect(clearCache).toHaveBeenCalledWith('cache:*/stores*');
  });

  test('the cover writes banner_url -- the column kept its v40 name', async () => {
    detectRealMimeType.mockReturnValue('image/png');
    s3Service.uploadPublicFile.mockResolvedValue({ url: 'https://cdn/cover.png', publicId: 'pub-2' });
    db.query.mockResolvedValueOnce({ rows: [storeRow({ banner_url: 'https://cdn/cover.png' })] });

    await StoreProfileController.updateCover(mockReq({ file }), mockRes());

    expect(s3Service.uploadPublicFile).toHaveBeenCalledWith(file, 'flash-store-covers');
    expect(db.query.mock.calls[0][0]).toMatch(/SET banner_url = \$2/);
    expect(StoreAction.log.mock.calls[0][2]).toBe('store_cover_update');
  });

  test("a file whose real bytes are not JPG or PNG is refused, and never reaches the uploader", async () => {
    detectRealMimeType.mockReturnValue('application/pdf');
    const res = mockRes();
    await StoreProfileController.updateLogo(mockReq({ file }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].code).toBe('BAD_PHOTO');
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  test('no file at all is refused in plain words', async () => {
    const res = mockRes();
    await StoreProfileController.updateLogo(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'Please choose a photo.', code: 'BAD_PHOTO' });
    expect(s3Service.uploadPublicFile).not.toHaveBeenCalled();
  });

  test('an upload that cannot be attached is deleted again, not left orphaned', async () => {
    detectRealMimeType.mockReturnValue('image/jpeg');
    s3Service.uploadPublicFile.mockResolvedValue({ url: 'https://cdn/logo.jpg', publicId: 'pub-3' });
    db.query.mockResolvedValueOnce({ rows: [] }); // store gone
    const res = mockRes();

    await StoreProfileController.updateLogo(mockReq({ file }), res);

    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('pub-3');
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('an upload followed by a failed write is deleted again too', async () => {
    detectRealMimeType.mockReturnValue('image/jpeg');
    s3Service.uploadPublicFile.mockResolvedValue({ url: 'https://cdn/logo.jpg', publicId: 'pub-4' });
    db.query.mockRejectedValueOnce(new Error('connection terminated'));
    const res = mockRes();

    await StoreProfileController.updateLogo(mockReq({ file }), res);

    expect(s3Service.deletePublicFile).toHaveBeenCalledWith('pub-4');
    expect(res.status).toHaveBeenCalledWith(500);
  });

  test('a failed clean-up does not turn into a second error for the owner', async () => {
    detectRealMimeType.mockReturnValue('image/jpeg');
    s3Service.uploadPublicFile.mockResolvedValue({ url: 'https://cdn/logo.jpg', publicId: 'pub-5' });
    db.query.mockRejectedValueOnce(new Error('connection terminated'));
    s3Service.deletePublicFile.mockRejectedValue(new Error('cloudinary down'));
    const res = mockRes();

    await StoreProfileController.updateLogo(mockReq({ file }), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'The photo could not be saved. Please try again.' });
  });
});
