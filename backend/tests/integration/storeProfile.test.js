'use strict';
/**
 * tests/integration/storeProfile.test.js
 *
 * Partner stores Stage 0 PR 5 (FI-321) against a REAL local Postgres, through
 * the real Express app over HTTP: real signed store tokens, the real auth
 * chain (authenticateStore -> requireOwnStore -> requireStorePasswordCurrent
 * -> requireStoreRole('owner')), the real routers, the real validation.
 *
 *   OWNER-ONLY   a store_manager and a sales_staff cannot read or change the
 *                shop profile at all, the same rule Settings already follows.
 *   THE PIN      a partner store's owner can set it; a pin that is not a real
 *                coordinate, is too rough for a driver, or is outside Nelson
 *                Mandela Bay is refused and the stored pin is UNCHANGED; the
 *                endpoint never writes NULL (FI-371 cannot happen here).
 *   FLASH'S OWN  Flash Closet's pin is refused with 403 STORE_PIN_LOCKED and
 *                its row is unchanged in the database -- while its address,
 *                description, logo and cover stay editable. (The founder's
 *                required test, 2026-12-27.)
 *   TENANCY      the store is taken from the token, never the body, so one
 *                shop can never move another shop's pin.
 *   FI-094       the pin an owner sets here is the pickup point the next
 *                order is stamped with -- end to end, through Order.create.
 *   AUDIT        every write leaves a store_actions row, and none of them
 *                carries the address or any personal data.
 *
 * Storage and email are mocked; no network call is made. Every row is tagged
 * and deleted in afterAll, and the partner_stores switch is put back off.
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * is not a local database).
 */
const crypto = require('crypto');
const {
  publishTestAgreement, satisfyStoreGates, cleanupStoreGates,
} = require('../helpers/storeGates');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/emailService', () => {
  const fns = {};
  return new Proxy({}, {
    get: (_t, key) => {
      if (!fns[key]) fns[key] = jest.fn().mockResolvedValue(null);
      return fns[key];
    },
  });
});
jest.mock('../../src/services/s3Service', () => ({
  uploadPublicFile: jest.fn(),
  deletePublicFile: jest.fn().mockResolvedValue(undefined),
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
  getSignedUrl: jest.fn(),
}));

// CI does not set this (only JWT_SECRET is in the workflow env), and the
// store tokens below are signed with it -- the same fallback
// feedPhase1.test.js uses, set before the app is required so the middleware
// verifies against the same value.
process.env.STORE_JWT_SECRET = process.env.STORE_JWT_SECRET || 'store-profile-test-store-secret-not-real';

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// Inside the service area: 5 Govan Mbeki Avenue, central Gqeberha.
const IN_AREA = { lat: -33.9608, lng: 25.6022 };
// A second point inside it, about 1 km away -- used to prove a pin can move.
const IN_AREA_2 = { lat: -33.9521, lng: 25.6103 };
// Johannesburg: a perfectly valid coordinate, 900 km outside the area.
const OUT_OF_AREA = { lat: -26.2041, lng: 28.0473 };

d('Stage 0 PR 5: the shop profile (FI-321)', () => {
  let pool;
  let app;
  let s3Service;
  let Order;
  let featureSwitches;
  const tag = `profile-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};
  const tokens = {};
  let uploads = 0;

  const row = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const asStore = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const getProfile = (who) => request(app).get('/api/store-profile').set(asStore(who));
  const patchProfile = (who, body) => request(app).patch('/api/store-profile').set(asStore(who)).send(body);
  const putLocation = (who, body) => request(app).put('/api/store-profile/location').set(asStore(who)).send(body);
  const storeRow = (id) => row('SELECT * FROM stores WHERE id = $1', [id]);
  const actions = (storeId, actionType) => pool.query(
    'SELECT * FROM store_actions WHERE store_id = $1 AND action_type = $2 ORDER BY created_at DESC',
    [storeId, actionType],
  ).then((r) => r.rows);

  // StoreAction.log is deliberately NOT awaited by the controller -- the same
  // fire-and-forget the inventory and Feed controllers use, so an audit write
  // never delays an owner's answer or fails their request. The row therefore
  // lands a moment AFTER the 200, which a bare read can lose under load (it
  // did, in the first full-suite run). Every audit assertion below waits for
  // it instead, which is what the production behaviour actually promises:
  // eventually, not synchronously.
  async function audited(storeId, actionType, atLeast = 1) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const rows = await actions(storeId, actionType);
      if (rows.length >= atLeast) return rows;
      await new Promise((r) => setTimeout(r, 50));
    }
    return actions(storeId, actionType);
  }

  // Real JPEG magic bytes (0xFF 0xD8 0xFF). fileSignature.js is deliberately
  // NOT mocked here: the magic-byte gate is part of what this endpoint
  // promises, so the bytes have to be real for the happy path to prove
  // anything -- and the refusal below sends real %PDF bytes.
  const jpegBytes = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('fake jpeg body')]);

  async function insertStore(name, { flashOwned = false, lat = null, lng = null } = {}) {
    return (await row(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng, description)
       VALUES ($1, 'approved', true, $2, $3, $4, 'Before.') RETURNING id`,
      [`${tag} ${name}`, flashOwned, lat, lng],
    )).id;
  }
  async function insertStoreUser(storeId, role, name) {
    const u = await row(
      `INSERT INTO store_users (store_id, name, email, password_hash, role)
       VALUES ($1, $2, $3, 'x', $4) RETURNING id`,
      [storeId, name, `${tag}-${name}@example.test`, role],
    );
    ids[`user_${name}`] = u.id;
    return jwt.sign(
      { id: u.id, storeId, role, jti: crypto.randomUUID() },
      process.env.STORE_JWT_SECRET,
      { expiresIn: '1h' },
    );
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    s3Service = require('../../src/services/s3Service');
    Order = require('../../src/models/Order');
    ({ featureSwitches } = require('../../src/services/featureSwitches'));
    ({ app } = require('../../src/server').createApp());

    s3Service.uploadPublicFile.mockImplementation(async () => {
      uploads += 1;
      return { url: `https://cdn.test/${tag}-${uploads}.jpg`, publicId: `${tag}-${uploads}` };
    });

    // A partner store with no pin at all, one already pinned, a second
    // partner store (the foreign one), and Flash's own shop.
    ids.partner = await insertStore('Partner');
    ids.pinned = await insertStore('Pinned', IN_AREA);
    ids.other = await insertStore('Other', IN_AREA);
    ids.flash = await insertStore('Flash Closet', { flashOwned: true, lat: -33.884221, lng: 25.5853185 });

    tokens.owner = await insertStoreUser(ids.partner, 'owner', 'owner');
    tokens.manager = await insertStoreUser(ids.partner, 'store_manager', 'manager');
    tokens.sales = await insertStoreUser(ids.partner, 'sales_staff', 'sales');
    tokens.pinnedOwner = await insertStoreUser(ids.pinned, 'owner', 'pinnedowner');
    tokens.otherOwner = await insertStoreUser(ids.other, 'owner', 'otherowner');
    tokens.flashOwner = await insertStoreUser(ids.flash, 'owner', 'flashowner');

    // For the FI-094 end-to-end test: a customer, and a product in the
    // partner store. Partner-store products are hidden from checkout while
    // `partner_stores` is off, so that test flips the switch itself.
    ids.admin = (await row(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-admin@example.test`],
    )).id;
    ids.customer = (await row(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-customer@example.test`],
    )).id;
    ids.product = (await row(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
       VALUES ($1, $2, 199.00, '["M"]', '{"M": 5}', $3, true) RETURNING id`,
      [`${tag} Tee`, tag, ids.partner],
    )).id;
  }, 120000); // a cold createApp() can be slow locally (FI-302)

  afterAll(async () => {
    if (!pool) return;
    const storeIds = [ids.partner, ids.pinned, ids.other, ids.flash].filter(Boolean);
    await pool.query('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE user_id = $1)', [ids.customer]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE user_id = $1', [ids.customer]).catch(() => {});
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM store_actions WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await cleanupStoreGates(pool, storeIds);
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM users WHERE id = $1', [ids.customer]).catch(() => {});
    // Put the switch back exactly as it was found, then forget the admin.
    await featureSwitches.setSwitch('partner_stores', false, ids.admin, `${tag} cleanup`).catch(() => {});
    await pool.query('UPDATE feature_switches SET updated_by = NULL WHERE updated_by = $1', [ids.admin]).catch(() => {});
    await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [ids.admin]).catch(() => {});
    await pool.query('DELETE FROM admins WHERE id = $1', [ids.admin]).catch(() => {});
    await pool.end();
  });

  describe('owner-only', () => {
    test('the owner can read the profile, with the two flags the portal needs', async () => {
      const res = await getProfile('owner');
      expect(res.status).toBe(200);
      expect(res.body.profile.name).toBe(`${tag} Partner`);
      expect(res.body.profile.is_flash_owned).toBe(false);
      expect(res.body.profile.location_set).toBe(false);
    });

    test.each(['manager', 'sales'])('a %s cannot read it', async (who) => {
      expect((await getProfile(who)).status).toBe(403);
    });

    test.each(['manager', 'sales'])('a %s cannot change the address or the pin', async (who) => {
      expect((await patchProfile(who, { address: 'hacked' })).status).toBe(403);
      expect((await putLocation(who, IN_AREA)).status).toBe(403);
      // And the shop is untouched.
      const store = await storeRow(ids.partner);
      expect(store.address).not.toBe('hacked');
      expect(store.lat).toBeNull();
    });

    test('no token at all is 401', async () => {
      expect((await request(app).get('/api/store-profile')).status).toBe(401);
    });
  });

  describe('the pin', () => {
    test('a partner store\'s owner can set it, and it lands in the row as sent', async () => {
      const res = await putLocation('owner', { ...IN_AREA, accuracy_m: 14 });
      expect(res.status).toBe(200);
      expect(res.body.profile.location_set).toBe(true);

      const store = await storeRow(ids.partner);
      expect(Number(store.lat)).toBeCloseTo(IN_AREA.lat, 6);
      expect(Number(store.lng)).toBeCloseTo(IN_AREA.lng, 6);
    });

    test('it can be moved again', async () => {
      expect((await putLocation('owner', IN_AREA_2)).status).toBe(200);
      const store = await storeRow(ids.partner);
      expect(Number(store.lat)).toBeCloseTo(IN_AREA_2.lat, 6);
    });

    test.each([
      ['nothing at all', {}, 'BAD_PIN'],
      ['only a latitude', { lat: IN_AREA.lat }, 'BAD_PIN'],
      ['explicit nulls', { lat: null, lng: null }, 'BAD_PIN'],
      ['text', { lat: 'here', lng: 'there' }, 'BAD_PIN'],
      ['an impossible latitude', { lat: -91, lng: 25.6 }, 'BAD_PIN'],
      ['a fix accurate to only 1.2 km', { ...IN_AREA, accuracy_m: 1240 }, 'PIN_TOO_ROUGH'],
      ['Johannesburg', OUT_OF_AREA, 'OUTSIDE_SERVICE_AREA'],
    ])('%s is refused (%#), and the stored pin is unchanged', async (_label, body, code) => {
      const before = await storeRow(ids.partner);
      const res = await putLocation('owner', body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);

      const after = await storeRow(ids.partner);
      expect(after.lat).toBe(before.lat);
      expect(after.lng).toBe(before.lng);
      // Never NULL, which is the whole point of both-or-neither (FI-371).
      expect(after.lat).not.toBeNull();
    });

    test('the refusal outside the area is the same sentence every other one uses', async () => {
      const res = await putLocation('owner', OUT_OF_AREA);
      expect(res.body.error).toBe(
        'Flash currently only delivers within Nelson Mandela Bay (Gqeberha). This location is outside our service area.',
      );
    });

    test('every accepted pin is audited with what it was set to, and nothing else', async () => {
      const rows = await audited(ids.partner, 'store_location_set', 2);
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const latest = rows[0];
      expect(latest.store_user_id).toBe(ids.user_owner);
      expect(Number(latest.metadata.lat)).toBeCloseTo(IN_AREA_2.lat, 6);
      // No address, no email, no name.
      expect(Object.keys(latest.metadata).sort()).toEqual(['lat', 'lng']);
    });
  });

  describe("Flash's own shop", () => {
    test('its pin is refused with 403 STORE_PIN_LOCKED, and the row is unchanged', async () => {
      const before = await storeRow(ids.flash);
      const res = await putLocation('flashOwner', IN_AREA);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: "This is Flash's own shop. Its location can only be changed by Flash.",
        code: 'STORE_PIN_LOCKED',
      });

      const after = await storeRow(ids.flash);
      expect(after.lat).toBe(before.lat);
      expect(after.lng).toBe(before.lng);
      expect(Number(after.lat)).toBeCloseTo(-33.884221, 6);
      expect(await actions(ids.flash, 'store_location_set')).toHaveLength(0);
    });

    test('the portal is told it is locked, so it can show the pin read-only', async () => {
      const res = await getProfile('flashOwner');
      expect(res.body.profile.is_flash_owned).toBe(true);
      expect(res.body.profile.location_set).toBe(true);
    });

    test('its address and description are still editable', async () => {
      const res = await patchProfile('flashOwner', {
        address: '12B Mkele Street, Kwazakhele, 6205',
        description: 'Flash stock, delivered same day.',
      });
      expect(res.status).toBe(200);
      const store = await storeRow(ids.flash);
      expect(store.description).toBe('Flash stock, delivered same day.');
    });

    test('its logo is still editable', async () => {
      const res = await request(app).patch('/api/store-profile/logo')
        .set(asStore('flashOwner'))
        .attach('image', jpegBytes(), 'logo.jpg');
      expect(res.status).toBe(200);
      expect((await storeRow(ids.flash)).logo_url).toMatch(/^https:\/\/cdn\.test\//);
    });
  });

  describe('one shop can never touch another', () => {
    test("the store is taken from the token: a body store_id is ignored", async () => {
      const before = await storeRow(ids.other);
      const res = await putLocation('pinnedOwner', { ...IN_AREA_2, store_id: ids.other, id: ids.other });
      expect(res.status).toBe(200);

      // The caller's own shop moved; the named one did not.
      expect(Number((await storeRow(ids.pinned)).lat)).toBeCloseTo(IN_AREA_2.lat, 6);
      const after = await storeRow(ids.other);
      expect(after.lat).toBe(before.lat);
    });
  });

  describe('the address and the description', () => {
    test('one field at a time never blanks the other', async () => {
      await patchProfile('owner', { address: '5 Govan Mbeki Ave, Central, 6001' });
      let store = await storeRow(ids.partner);
      expect(store.address).toBe('5 Govan Mbeki Ave, Central, 6001');
      expect(store.description).toBe('Before.');

      await patchProfile('owner', { description: 'Dresses and denim.' });
      store = await storeRow(ids.partner);
      expect(store.address).toBe('5 Govan Mbeki Ave, Central, 6001');
      expect(store.description).toBe('Dresses and denim.');
    });

    test('an empty address is refused in plain words, and nothing changes', async () => {
      const res = await patchProfile('owner', { address: '   ' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Please type your shop address.');
      expect((await storeRow(ids.partner)).address).toBe('5 Govan Mbeki Ave, Central, 6001');
    });

    test('an over-long description is refused, and nothing changes', async () => {
      const res = await patchProfile('owner', { description: 'x'.repeat(501) });
      expect(res.status).toBe(400);
      expect((await storeRow(ids.partner)).description).toBe('Dresses and denim.');
    });

    test('the audit row names the fields, never their values', async () => {
      const rows = await audited(ids.partner, 'store_profile_update', 2);
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const metadata = JSON.stringify(rows.map((r) => r.metadata));
      expect(metadata).not.toMatch(/Govan Mbeki|Dresses/);
    });

    test('the shop name is not editable here', async () => {
      await patchProfile('owner', { name: 'Renamed Shop', address: '5 Govan Mbeki Ave, Central, 6001' });
      expect((await storeRow(ids.partner)).name).toBe(`${tag} Partner`);
    });
  });

  describe('the logo and the cover photo', () => {
    test('a JPG becomes the logo', async () => {
      const res = await request(app).patch('/api/store-profile/logo')
        .set(asStore('owner'))
        .attach('image', jpegBytes(), 'logo.jpg');
      expect(res.status).toBe(200);
      expect(res.body.profile.logo_url).toMatch(/^https:\/\/cdn\.test\//);
      expect((await audited(ids.partner, 'store_logo_update')).length).toBeGreaterThanOrEqual(1);
    });

    test('a JPG becomes the cover, which is the banner_url column', async () => {
      const res = await request(app).patch('/api/store-profile/cover')
        .set(asStore('owner'))
        .attach('image', jpegBytes(), 'cover.jpg');
      expect(res.status).toBe(200);
      expect((await storeRow(ids.partner)).banner_url).toMatch(/^https:\/\/cdn\.test\//);
    });

    test('a file that is not a JPG or PNG is refused, and nothing is uploaded', async () => {
      const callsBefore = s3Service.uploadPublicFile.mock.calls.length;
      const res = await request(app).patch('/api/store-profile/logo')
        .set(asStore('owner'))
        .attach('image', Buffer.from('%PDF-1.4 not an image'), 'logo.pdf');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('BAD_PHOTO');
      expect(s3Service.uploadPublicFile.mock.calls.length).toBe(callsBefore);
    });

    test('no file at all is refused in plain words', async () => {
      const res = await request(app).patch('/api/store-profile/cover').set(asStore('owner'));
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Please choose a photo.');
    });
  });

  describe('FI-094: the pin an owner sets is where the driver is sent', () => {
    test("the next order's pickup point is the shop's new pin", async () => {
      // A partner store's products are only orderable once the switch is on
      // AND all five gates hold (Stage 0 PR 8); the pin rule itself is what
      // this test is about, so the gates are satisfied with real rows by the
      // shared helper rather than restated here.
      const agreement = publishTestAgreement();
      await satisfyStoreGates(pool, ids.partner, {
        adminId: ids.admin, ownerUserId: ids.user_owner, tag, category: tag,
      });
      await featureSwitches.setSwitch('partner_stores', true, ids.admin, `${tag} FI-094 proof`);
      try {
        expect((await putLocation('owner', IN_AREA)).status).toBe(200);
        const order = await Order.create({
          userId: ids.customer,
          items: [{ productId: ids.product, name: 'Tee', size: 'M', quantity: 1 }],
          delivery_mode: 'fleet',
          dropoff_lat: -33.95,
          dropoff_lng: 25.61,
          dropoff_address: '1 Customer Road',
        });
        expect(Number(order.pickup_lat)).toBeCloseTo(IN_AREA.lat, 6);
        expect(Number(order.pickup_lng)).toBeCloseTo(IN_AREA.lng, 6);
      } finally {
        await featureSwitches.setSwitch('partner_stores', false, ids.admin, `${tag} FI-094 proof done`);
        agreement.mockRestore();
      }
    });
  });
});
