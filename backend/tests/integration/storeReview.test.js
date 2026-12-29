'use strict';

/**
 * The store review screen, against the real database -- Stage 0 PR 9.
 *
 * Two things only an integration test can prove:
 *
 *   1. THE BUCKETS ARE RIGHT ON REAL ROWS. bucketFor() is unit-tested
 *      exhaustively, but it is fed by one set-based query whose five gate
 *      columns are built from storeGates' own SQL fragments. If that query
 *      asked a gate slightly differently from the customer filter, every unit
 *      test would still pass and the screen would quietly lie.
 *
 *   2. THE PAYLOAD LEAKS NOTHING. The things this screen must never render
 *      are all one SELECT * away: the subaccount code (whoever holds it can
 *      build a split), any account number, provider_response, tokens,
 *      password hashes. Asserted against the real serialised payload, with
 *      real rows present, in the same spirit as storePayoutNoLeak.
 *
 *   3. THE DEFAULT RUNNER ACTUALLY WORKS (added in Stage 0 PR 10, FI-400).
 *      Every test below passes `runner: pool` explicitly, and so all 32 of
 *      them passed while the screen itself was down: storeReview.js imported
 *      the pool as `const { pool } = require('../config/database')`, but that
 *      module does `module.exports = pool`, so the default runner was
 *      `undefined` and both production callers -- adminPanel.js's storeReview
 *      page handler, which passes no runner -- threw. One test here therefore
 *      calls listForReview() with NO runner at all.
 */

const { Pool } = require('pg');
const storeReview = require('../../src/services/storeReview');
const storeGates = require('../../src/services/storeGates');
const {
  TEST_AGREEMENT_VERSION, publishTestAgreement, satisfyStoreGates, cleanupStoreGates,
} = require('../helpers/storeGates');

const TAG = `review-${Date.now().toString(36)}`;
const CATEGORY = `${TAG}-cat`;

let pool;
let ids = {};
let agreementSpy;

// A real subaccount code, so the leak test has something to fail on.
const SECRET_CODE = `ACCT_${TAG}_secret`;
const SECRET_ACCOUNT_NAME = 'A Real Account Holder';

beforeAll(async () => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  agreementSpy = publishTestAgreement();

  const admin = await pool.query(
    `INSERT INTO admins (name, email, password_hash, role)
     VALUES ($1, $2, 'x', 'super_admin') RETURNING id`,
    [`${TAG} admin`, `${TAG}-admin@flash.invalid`],
  );
  ids.admin = admin.rows[0].id;

  // Five shops, one per state the screen has to tell apart.
  const mk = async (name, status, flashOwned = false) => {
    const r = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, owner_name, owner_email, owner_phone, address)
       VALUES ($1, $2, $3, $4, $5, $6, '0800000000', '1 Test Road')
       RETURNING id`,
      [`${TAG} ${name}`, status, status === 'approved', flashOwned,
        `${name} Owner`, `${TAG}-${name}@flash.invalid`],
    );
    return r.rows[0].id;
  };

  ids.applied = await mk('applied', 'pending');
  ids.ready = await mk('ready', 'approved');
  ids.live = await mk('live', 'approved');
  ids.lost = await mk('lost', 'approved');
  ids.flash = await mk('flash', 'approved', true);

  // "live" and "lost" have all five gates; "ready" has the four owner gates
  // only, which is exactly what makes it Flash's turn.
  for (const key of ['live', 'lost']) {
    await satisfyStoreGates(pool, ids[key], { adminId: ids.admin, tag: `${TAG}-${key}`, category: CATEGORY });
  }
  await satisfyStoreGates(pool, ids.ready, {
    adminId: ids.admin, tag: `${TAG}-ready`, category: CATEGORY,
  });
  // ... then take gate 5 back off "ready": it is waiting for the test order.
  await pool.query(
    `DELETE FROM admin_actions
      WHERE action_type = $1 AND target_table = 'stores' AND target_id = $2`,
    [storeGates.ACTION_TEST_ORDER_VERIFIED, ids.ready],
  );

  // "lost" then loses one of the owner gates, the way a real shop would: it
  // deactivates its products.
  await pool.query(
    `UPDATE flash_inventory SET is_active = false WHERE store_id = $1`,
    [ids.lost],
  );

  // Give "live" a subaccount whose code and holder name must never surface.
  await pool.query(
    `UPDATE store_subaccounts
        SET subaccount_code = $2, account_name = $3, bank_name = 'Test Bank', account_last4 = '4321'
      WHERE store_id = $1 AND is_active`,
    [ids.live, SECRET_CODE, SECRET_ACCOUNT_NAME],
  );
}, 60000);

afterAll(async () => {
  if (agreementSpy) agreementSpy.mockRestore();
  const all = Object.values(ids).filter((v) => v && v !== ids.admin);
  await cleanupStoreGates(pool, all);
  await pool.query('DELETE FROM flash_inventory WHERE category = $1', [CATEGORY]);
  await pool.query('DELETE FROM store_actions WHERE store_id = ANY($1::uuid[])', [all]);
  await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [all]);
  await pool.query('DELETE FROM admins WHERE id = $1', [ids.admin]);
  await pool.end();
  // requiring storeReview opens the app's own pool; close it too, so this
  // file leaves no handle behind now that a test uses the default runner.
  await require('../../src/config/database').end().catch(() => {});
}, 60000);

const find = (stores, id) => stores.find((s) => s.id === id);

describe('the default runner (FI-400)', () => {
  test('listForReview() works with no runner, the way the admin page calls it', async () => {
    // No options object at all -- exactly adminPanel.js's `await
    // storeReview.listForReview()`. Before the fix this threw
    // "Cannot read properties of undefined (reading 'query')".
    const { stores, attention } = await storeReview.listForReview();

    expect(Array.isArray(stores)).toBe(true);
    // The fixtures this file created are really in there, so this is a real
    // read and not an empty answer that happens not to throw.
    expect(find(stores, ids.live)).toBeDefined();
    expect(attention[storeReview.BUCKETS.NEW_APPLICATION]).toContain(ids.applied);
  });

  test('detailForStore() works with no runner either', async () => {
    const detail = await storeReview.detailForStore(ids.live);

    expect(detail).not.toBeNull();
    expect(detail.store.id).toBe(ids.live);
  });
});

describe('the attention list, on real rows', () => {
  test('a pending application shows as a new application', async () => {
    const { stores } = await storeReview.listForReview({ runner: pool });
    expect(find(stores, ids.applied).bucket).toBe(storeReview.BUCKETS.NEW_APPLICATION);
  });

  test('four owner gates and no test order: ready for a test order', async () => {
    const { stores } = await storeReview.listForReview({ runner: pool });
    const ready = find(stores, ids.ready);

    expect(ready.gates).toEqual({
      location: true, payout: true, agreement: true, products: true, test_order: false,
    });
    expect(ready.bucket).toBe(storeReview.BUCKETS.READY_FOR_TEST_ORDER);
    expect(ready.sellable).toBe(false);
  });

  test('all five gates: visible to customers, and in no bucket', async () => {
    const { stores } = await storeReview.listForReview({ runner: pool });
    const live = find(stores, ids.live);

    expect(live.missing).toEqual([]);
    expect(live.sellable).toBe(true);
    expect(live.bucket).toBeNull();
  });

  test('signed off, then its products went: LOST A GATE', async () => {
    const { stores } = await storeReview.listForReview({ runner: pool });
    const lost = find(stores, ids.lost);

    expect(lost.gates.test_order).toBe(true);
    expect(lost.gates.products).toBe(false);
    expect(lost.missing).toEqual(['products']);
    expect(lost.bucket).toBe(storeReview.BUCKETS.LOST_A_GATE);
    expect(lost.active_products).toBe(0);
  });

  test('Flash\u2019s own shop is reported as EXEMPT, never as five of five', async () => {
    const { stores } = await storeReview.listForReview({ runner: pool });
    const flash = find(stores, ids.flash);

    expect(flash.exempt).toBe(true);
    expect(flash.sellable).toBe(true);
    expect(flash.bucket).toBeNull();
    // It has no pin, no bank and no products in this test, and that is fine.
    expect(flash.missing.length).toBeGreaterThan(0);
  });

  test('the attention map lists the same shops the rows do', async () => {
    const { stores, attention } = await storeReview.listForReview({ runner: pool });

    expect(attention[storeReview.BUCKETS.NEW_APPLICATION]).toContain(ids.applied);
    expect(attention[storeReview.BUCKETS.READY_FOR_TEST_ORDER]).toContain(ids.ready);
    expect(attention[storeReview.BUCKETS.LOST_A_GATE]).toContain(ids.lost);
    expect(attention[storeReview.BUCKETS.LOST_A_GATE]).not.toContain(ids.live);

    for (const [bucket, listed] of Object.entries(attention)) {
      for (const id of listed) {
        expect(find(stores, id).bucket).toBe(bucket);
      }
    }
  });

  // The agreement rule, proven here rather than assumed: with the real
  // (draft) version in force, NO acceptance counts and every partner shop
  // loses that gate.
  test('with the real draft version in force, the agreement gate fails for everyone', async () => {
    agreementSpy.mockRestore();
    try {
      const { stores } = await storeReview.listForReview({ runner: pool });
      expect(find(stores, ids.live).gates.agreement).toBe(false);
      expect(find(stores, ids.live).sellable).toBe(false);
      // And that is a lost gate, because gate 5 is still signed off.
      expect(find(stores, ids.live).bucket).toBe(storeReview.BUCKETS.LOST_A_GATE);
    } finally {
      agreementSpy = publishTestAgreement();
    }
  });
});

describe('one shop in full', () => {
  test('the facts the founder needs are all there', async () => {
    const detail = await storeReview.detailForStore(ids.live, { runner: pool });

    expect(detail.store.name).toContain(TAG);
    expect(detail.store.owner_email).toBe(`${TAG}-live@flash.invalid`);
    expect(detail.location.lat).not.toBeNull();
    expect(detail.location.maps_url).toMatch(/^https:\/\/www\.google\.com\/maps\?q=-?\d/);
    expect(detail.bank.bank_name).toBe('Test Bank');
    expect(detail.bank.account_last4).toBe('4321');
    expect(detail.agreement.version).toBe(TEST_AGREEMENT_VERSION);
    expect(detail.agreement.accepted_at).toBeTruthy();
    expect(detail.gates.gates.test_order).toBe(true);
    expect(detail.test_order).not.toBeNull();
    expect(detail.test_order.verified_at).toBeTruthy();
  });

  test('a shop with no pin says so, rather than offering a broken map link', async () => {
    const detail = await storeReview.detailForStore(ids.flash, { runner: pool });
    expect(detail.location.lat).toBeNull();
    expect(detail.location.maps_url).toBeNull();
    expect(detail.bank).toBeNull();
    expect(detail.agreement.version).toBeNull();
  });

  test('a store that does not exist is null, not a crash', async () => {
    const detail = await storeReview.detailForStore(
      '00000000-0000-4000-8000-000000000000', { runner: pool },
    );
    expect(detail).toBeNull();
  });

  test('the events list shows what the shop and Flash each did', async () => {
    // One of each: the shop set its pin, Flash signed it off.
    const owner = await pool.query(
      `SELECT id FROM store_users WHERE store_id = $1 LIMIT 1`, [ids.live],
    );
    await pool.query(
      `INSERT INTO store_actions (store_user_id, store_id, action_type, target_table, target_id, metadata)
       VALUES ($1, $2, 'store_location_set', 'stores', $2, '{"lat":-33.9,"lng":25.6}'::jsonb)`,
      [owner.rows[0].id, ids.live],
    );

    const detail = await storeReview.detailForStore(ids.live, { runner: pool });
    const types = detail.events.map((e) => e.action_type);

    expect(types).toContain('store_location_set');
    expect(types).toContain(storeGates.ACTION_TEST_ORDER_VERIFIED);
    expect(detail.events.find((e) => e.action_type === 'store_location_set').actor).toBe('store');
    expect(detail.events.find((e) => e.action_type === storeGates.ACTION_TEST_ORDER_VERIFIED).actor)
      .toBe('flash');
  });
});

describe('THE PAYLOAD LEAKS NOTHING', () => {
  test('the subaccount code is nowhere in the detail payload', async () => {
    const detail = await storeReview.detailForStore(ids.live, { runner: pool });
    const serialised = JSON.stringify(detail);

    // The one value that would let whoever read it build a split.
    expect(serialised).not.toContain(SECRET_CODE);
    expect(serialised).not.toContain('subaccount_code');
    // The holder's name IS shown -- it is one of the three fields the founder
    // asked for -- so assert it is there, to be sure the test is looking at a
    // shop that actually has bank details.
    expect(detail.bank.account_name).toBe(SECRET_ACCOUNT_NAME);
  });

  test('no token, password, or provider payload key appears anywhere', async () => {
    const detail = await storeReview.detailForStore(ids.live, { runner: pool });
    const serialised = JSON.stringify(detail).toLowerCase();

    for (const forbidden of ['password', 'password_hash', 'token', 'provider_response',
      'account_number', 'subaccount_code', 'secret', 'authorization_code']) {
      expect(serialised).not.toContain(forbidden);
    }
  });

  test('the list payload carries no bank details at all', async () => {
    const { stores } = await storeReview.listForReview({ runner: pool });
    const serialised = JSON.stringify(stores).toLowerCase();

    expect(serialised).not.toContain(SECRET_CODE.toLowerCase());
    expect(serialised).not.toContain('account_last4');
    expect(serialised).not.toContain('bank');
  });
});
