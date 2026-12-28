'use strict';
/**
 * tests/integration/storeTestWindow.test.js
 *
 * Partner stores Stage 0 PR 8, gate 5, against a REAL local Postgres.
 *
 * THE SECOND DEADLOCK: gate 5 is "a real test order went through and the money
 * reached the store's bank", but a store at gates 1-4 is invisible and
 * unorderable -- so the test order could never be placed. The way out is a
 * named, 60-minute, one-(store, user) TEST WINDOW recorded in admin_actions
 * (founder-approved, 2026-12-28). This file proves it, end to end, at the data
 * layer:
 *
 *   - opening is refused unless gates 1-4 already hold, on Flash's own shop,
 *     for an unknown email, and for a SECOND window on the same store (it is
 *     refused, not silently replaced);
 *   - while it is open, ONE named account sees and can order from the store;
 *     an anonymous reader and a DIFFERENT signed-in customer see nothing and
 *     cannot check out;
 *   - the window grants nothing once it is closed, and nothing once it has
 *     EXPIRED -- expiry is judged in SQL against now(), never by the cached
 *     "any window open" boolean, which may only short-circuit;
 *   - "Test order verified" VERIFIES the order against five named checks and
 *     refuses to record anything if any of them fails -- an order from the
 *     wrong account, an unpaid order, or a split whose observed subaccount
 *     cents do not equal the expected store share;
 *   - when it passes, the mark carries the order id, the payment id, the
 *     checks and the cents, the window is closed, and the store becomes
 *     visible to EVERYONE.
 *
 * The HTTP cache side of the same mechanism (the shared-cache poisoning the
 * window could otherwise cause) is proven in tests/unit/
 * storeTestWindowCache.test.js, which drives the real cache(60) middleware.
 *
 * Every row is tagged and removed in afterAll; the switch is put back as
 * production has it. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const PUBLISHED = 'test-v1';
const NOWHERE = '00000000-0000-4000-8000-000000000000';

d('partner stores: the store test window (real database)', () => {
  let pool;
  let Inventory;
  let Store;
  let Feed;
  let Order;
  let featureSwitches;
  let storeAgreement;
  let storeGates;
  let testWindow;

  const tag = `twin-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { stores: {}, owners: {}, products: { ready: [], second: [] }, posts: {} };
  let adminId;
  let testerId;
  let otherId;
  const orderIds = [];

  const setPartnerStores = (enabled) =>
    featureSwitches.setSwitch('partner_stores', enabled, adminId, `${tag} test`);

  const sees = async (viewerId, storeKey = 'ready') => ({
    catalog: (await Inventory.getProducts(tag, 1, 50, { viewerId })).map((p) => p.product_name),
    page: Boolean(await Store.findPublicById(ids.stores[storeKey], { viewerId })),
    feed: viewerId
      ? (await Feed.getFeed(viewerId, 1, 50)).posts.map((p) => p.caption)
      : [],
  });

  const buy = (userId) => Order.create({
    userId,
    items: [{ productId: ids.products.ready[0], name: 'Tee', size: 'M', quantity: 1 }],
    delivery_mode: 'fleet',
    dropoff_lat: -33.95,
    dropoff_lng: 25.61,
    dropoff_address: '1 Customer Road',
  });

  /** A paid card payment whose metadata carries PR 7's split, as observed. */
  const payFor = async (orderId, { storeShareC = 12000, observedC = 12000, mismatch = 'false' } = {}) => {
    await pool.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [orderId]);
    const r = await pool.query(
      `INSERT INTO payments (order_id, user_id, amount, status, method, provider, provider_transaction_id, metadata)
       VALUES ($1, $2, 240.00, 'paid', 'card', 'paystack', $3, $4::jsonb) RETURNING id`,
      [orderId, testerId, `${tag}-${crypto.randomBytes(3).toString('hex')}`, JSON.stringify({
        split: { store_id: ids.stores.ready, subaccount_code: `ACCT_${tag.slice(0, 12)}`, store_share_c: storeShareC },
        observed: { subaccount_c: observedC, bearer: 'subaccount' },
        split_mismatch: mismatch,
      })],
    );
    return r.rows[0].id;
  };

  const windowRows = (actionType) => pool.query(
    'SELECT id, target_id, metadata FROM admin_actions WHERE admin_id = $1 AND action_type = $2 ORDER BY created_at',
    [adminId, actionType],
  );

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Inventory = require('../../src/models/Inventory');
    Store = require('../../src/models/Store');
    Feed = require('../../src/models/Feed');
    Order = require('../../src/models/Order');
    ({ featureSwitches } = require('../../src/services/featureSwitches'));
    storeAgreement = require('../../src/services/storeAgreement');
    storeGates = require('../../src/services/storeGates');
    testWindow = require('../../src/services/storeTestWindow');

    // The published agreement -- exactly what the two-line publish in
    // storeAgreement.js will do. Without it NO window can open at all, which
    // is itself asserted at the end of this file.
    jest.spyOn(storeAgreement, 'acceptableVersions').mockReturnValue([PUBLISHED]);

    const admin = await pool.query(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-admin@flash.invalid`],
    );
    adminId = admin.rows[0].id;

    // ready  -- gates 1-4 pass, gate 5 does not: the store under test.
    // second -- the same, used for the expiry case.
    // thin   -- gates 1-3 only (one product), so opening is refused.
    // flash  -- Flash's own shop.
    const shops = {
      ready: { flashOwned: false, products: 3 },
      second: { flashOwned: false, products: 3 },
      thin: { flashOwned: false, products: 1 },
      flash: { flashOwned: true, products: 1 },
    };
    for (const [key, shop] of Object.entries(shops)) {
      const s = await pool.query(
        `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng)
         VALUES ($1, '7 Main Road, Gqeberha', 'approved', true, $2, -33.9480, 25.6050)
         RETURNING id`,
        [`${tag}-${key}`, shop.flashOwned],
      );
      ids.stores[key] = s.rows[0].id;

      const owner = await pool.query(
        `INSERT INTO store_users (store_id, name, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, 'x', 'owner', true) RETURNING id`,
        [ids.stores[key], `${tag}-${key}-owner`, `${tag}-${key}-owner@flash.invalid`],
      );
      ids.owners[key] = owner.rows[0].id;

      if (!shop.flashOwned) {
        await pool.query(
          `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, bank_name,
                                          account_last4, account_name, is_active, created_by)
           VALUES ($1, $2, '058', 'Standard Bank', '4321', 'Test Shop', true, $3)`,
          [ids.stores[key], `ACCT_${key}_${tag.slice(0, 10)}`, ids.owners[key]],
        );
        await pool.query(
          `INSERT INTO store_agreement_acceptances (store_id, accepted_by, version) VALUES ($1, $2, $3)`,
          [ids.stores[key], ids.owners[key], PUBLISHED],
        );
      }

      for (let n = 1; n <= shop.products; n += 1) {
        const p = await pool.query(
          `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
           VALUES ($1, $2, 150.00, '["M"]', '{"M": 9}', $3, true) RETURNING id`,
          [`${tag}-${key}-${n}`, tag, ids.stores[key]],
        );
        if (ids.products[key]) ids.products[key].push(p.rows[0].id);
      }

      const post = await pool.query(
        `INSERT INTO feed_posts (store_id, image_url, caption, is_active, removed_by_admin)
         VALUES ($1, 'https://example.invalid/x.jpg', $2, true, false) RETURNING id`,
        [ids.stores[key], `${tag}-${key}-post`],
      );
      ids.posts[key] = post.rows[0].id;
    }

    const tester = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [`${tag}-tester`, `${tag}-tester@flash.invalid`],
    );
    testerId = tester.rows[0].id;
    const other = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [`${tag}-other`, `${tag}-other@flash.invalid`],
    );
    otherId = other.rows[0].id;

    await setPartnerStores(true);
  });

  afterAll(async () => {
    if (!pool) return;
    jest.restoreAllMocks();
    const storeIds = Object.values(ids.stores);
    if (orderIds.length) {
      await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [orderIds]);
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1::uuid[])', [orderIds]);
      await pool.query('DELETE FROM order_status_history WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
    }
    await pool.query('DELETE FROM feed_posts WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM store_agreement_acceptances WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM store_subaccounts WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[testerId, otherId]]);
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [storeIds]);
    await pool.query(
      "UPDATE feature_switches SET enabled = false, updated_by = NULL WHERE key = 'partner_stores'",
    );
    await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [adminId]);
    await pool.query('DELETE FROM admins WHERE id = $1', [adminId]);
    storeGates.resetTestWindowCache();
    await pool.end();
  });

  // ── Opening ──────────────────────────────────────────────────────────────
  describe('opening a window', () => {
    const open = (storeKey, email) => testWindow.openWindow({
      storeId: ids.stores[storeKey], adminId, customerEmail: email,
    });

    test('a store that does not exist', async () => {
      await expect(testWindow.openWindow({ storeId: NOWHERE, adminId, customerEmail: 'x@y.invalid' }))
        .rejects.toMatchObject({ code: 'no_store' });
    });

    test("Flash's own shop needs no test order", async () => {
      await expect(open('flash', `${tag}-tester@flash.invalid`))
        .rejects.toMatchObject({ code: 'flash_owned' });
    });

    test('a store that still fails a gate is refused, and told which', async () => {
      await expect(open('thin', `${tag}-tester@flash.invalid`)).rejects.toMatchObject({
        code: 'gates_unmet',
        message: expect.stringContaining(storeGates.GATE_LABELS.products),
      });
    });

    test('no email, and an email no customer has', async () => {
      await expect(open('ready', '')).rejects.toMatchObject({ code: 'no_email' });
      await expect(open('ready', 'nobody@flash.invalid')).rejects.toMatchObject({ code: 'no_user' });
    });

    test('a store at gates 1-4 opens for 60 minutes, storing the id and never the email', async () => {
      const result = await open('ready', `${tag}-TESTER@flash.invalid`);
      expect(result.userId).toBe(testerId);
      const minutes = (new Date(result.expiresAt) - new Date(result.openedAt)) / 60000;
      expect(minutes).toBeGreaterThan(55);
      expect(minutes).toBeLessThanOrEqual(61);

      const rows = await windowRows(storeGates.ACTION_WINDOW_OPENED);
      const row = rows.rows.find((r) => r.target_id === ids.stores.ready);
      expect(row.metadata.user_id).toBe(testerId);
      expect(row.metadata.minutes).toBe(storeGates.TEST_WINDOW_MINUTES);
      // POPIA: an audit row must not carry a customer's email address.
      expect(JSON.stringify(row.metadata)).not.toMatch(/@/);
    });

    test('a SECOND window on the same store is refused, not swapped', async () => {
      await expect(open('ready', `${tag}-other@flash.invalid`))
        .rejects.toMatchObject({ code: 'already_open' });
      const open1 = await testWindow.openWindowFor(ids.stores.ready);
      expect(open1.metadata.user_id).toBe(testerId);
    });

    test('the cached "any window open" boolean notices immediately', async () => {
      expect(await storeGates.anyTestWindowOpen({ fresh: true })).toBe(true);
    });
  });

  // ── What it grants, and to whom ──────────────────────────────────────────
  describe('while the window is open', () => {
    test('the named account sees the store; nobody else does', async () => {
      const tester = await sees(testerId);
      expect(tester.catalog).toContain(`${tag}-ready-1`);
      expect(tester.page).toBe(true);
      expect(tester.feed).toContain(`${tag}-ready-post`);

      const other = await sees(otherId);
      expect(other.catalog).not.toContain(`${tag}-ready-1`);
      expect(other.page).toBe(false);
      expect(other.feed).not.toContain(`${tag}-ready-post`);

      const anonymous = await sees(null);
      expect(anonymous.catalog).not.toContain(`${tag}-ready-1`);
      expect(anonymous.page).toBe(false);
    });

    test('it grants nothing on any OTHER store', async () => {
      const tester = await sees(testerId, 'second');
      expect(tester.catalog).not.toContain(`${tag}-second-1`);
      expect(tester.page).toBe(false);
    });

    test('the named account can check out; a different customer cannot', async () => {
      await expect(buy(otherId)).rejects.toThrow(/no longer available|not available/i);
      const order = await buy(testerId);
      orderIds.push(order.id);
      expect(order.store_id).toBe(ids.stores.ready);
      expect(order.user_id).toBe(testerId);
    });
  });

  // ── Verifying the order ──────────────────────────────────────────────────
  describe('"Test order verified" verifies the order', () => {
    test('an unpaid order fails the paid and split checks', async () => {
      const verdict = await testWindow.checkTestOrder({
        storeId: ids.stores.ready, orderNumber: orderIds[0],
      });
      expect(verdict.ok).toBe(false);
      expect(verdict.checks).toMatchObject({
        store_matches: true, user_matches: true, placed_in_window: true,
        paid: false, split_applied: false,
      });
      expect(verdict.failed).toEqual(['paid', 'split_applied']);
    });

    test('an order number nobody has is refused, and nothing is written', async () => {
      await expect(testWindow.verifyTestOrder({
        storeId: ids.stores.ready, adminId, orderNumber: `${tag}-not-an-order`,
      })).rejects.toMatchObject({ code: 'no_order' });
      const marks = await windowRows(storeGates.ACTION_TEST_ORDER_VERIFIED);
      expect(marks.rows).toHaveLength(0);
    });

    test('a split whose observed cents do not match the expected share is refused', async () => {
      const paymentId = await payFor(orderIds[0], { storeShareC: 12000, observedC: 11500 });
      const verdict = await testWindow.checkTestOrder({
        storeId: ids.stores.ready, orderNumber: orderIds[0],
      });
      expect(verdict.checks.paid).toBe(true);
      expect(verdict.checks.split_applied).toBe(false);

      await expect(testWindow.verifyTestOrder({
        storeId: ids.stores.ready, adminId, orderNumber: orderIds[0],
      })).rejects.toMatchObject({
        code: 'checks_failed', message: expect.stringContaining('split_applied'),
      });
      const marks = await windowRows(storeGates.ACTION_TEST_ORDER_VERIFIED);
      expect(marks.rows).toHaveLength(0);
      // The store is still not live.
      const status = await storeGates.gateStatusForStore(ids.stores.ready);
      expect(status.missing).toEqual(['test_order']);
      await pool.query('DELETE FROM payments WHERE id = $1', [paymentId]);
    });

    test('an order from the WRONG account fails user_matches', async () => {
      // Placed by the other customer against the same store, straight into the
      // table: checkout would (correctly) not let them.
      const r = await pool.query(
        `INSERT INTO orders (order_number, user_id, store_id, status, payment_status, subtotal,
                             delivery_fee, total, pickup_address, dropoff_address, delivery_mode)
         VALUES ($1, $2, $3, 'paid', 'paid', 150.00, 90.00, 240.00, 'Store', 'Home', 'fleet')
         RETURNING id`,
        [`${tag}-wrong-user`, otherId, ids.stores.ready],
      );
      orderIds.push(r.rows[0].id);
      const verdict = await testWindow.checkTestOrder({
        storeId: ids.stores.ready, orderNumber: `${tag}-wrong-user`,
      });
      expect(verdict.checks.user_matches).toBe(false);
      expect(verdict.ok).toBe(false);
    });

    test('a real, paid, correctly split order passes all five and is recorded', async () => {
      const paymentId = await payFor(orderIds[0], { storeShareC: 12000, observedC: 12000 });
      const verdict = await testWindow.verifyTestOrder({
        storeId: ids.stores.ready, adminId, orderNumber: orderIds[0],
      });
      expect(verdict.ok).toBe(true);
      expect(verdict.checks).toEqual({
        store_matches: true, user_matches: true, placed_in_window: true,
        paid: true, split_applied: true,
      });

      const marks = await windowRows(storeGates.ACTION_TEST_ORDER_VERIFIED);
      expect(marks.rows).toHaveLength(1);
      expect(marks.rows[0].target_id).toBe(ids.stores.ready);
      expect(marks.rows[0].metadata).toMatchObject({
        order_id: orderIds[0],
        payment_id: paymentId,
        store_share_c: 12000,
        observed_subaccount_c: 12000,
        checks: {
          store_matches: true, user_matches: true, placed_in_window: true,
          paid: true, split_applied: true,
        },
      });
      // Ids and cents only -- no personal data in the audit row.
      expect(JSON.stringify(marks.rows[0].metadata)).not.toMatch(/@/);
    });

    test('the window is closed by the verification, and the store is live for everyone', async () => {
      expect(await testWindow.openWindowFor(ids.stores.ready)).toBeNull();
      const closed = await windowRows(storeGates.ACTION_WINDOW_CLOSED);
      expect(closed.rows.some((r) => r.target_id === ids.stores.ready)).toBe(true);

      const status = await storeGates.gateStatusForStore(ids.stores.ready);
      expect(status.missing).toEqual([]);
      expect(status.sellable).toBe(true);

      for (const viewer of [testerId, otherId, null]) {
        const seen = await sees(viewer);
        expect(seen.catalog).toContain(`${tag}-ready-1`);
        expect(seen.page).toBe(true);
      }
    });

    test('opening another window on a verified store is refused', async () => {
      await expect(testWindow.openWindow({
        storeId: ids.stores.ready, adminId, customerEmail: `${tag}-tester@flash.invalid`,
      })).rejects.toMatchObject({ code: 'already_verified' });
    });
  });

  // ── Closing and expiry ───────────────────────────────────────────────────
  describe('closing and expiry', () => {
    test('closing a window hides the store from its account again, at once', async () => {
      const opened = await testWindow.openWindow({
        storeId: ids.stores.second, adminId, customerEmail: `${tag}-tester@flash.invalid`,
      });
      expect((await sees(testerId, 'second')).catalog).toContain(`${tag}-second-1`);

      const result = await testWindow.closeWindow({ storeId: ids.stores.second, adminId });
      expect(result).toEqual({ closed: true, windowId: opened.windowId });
      const after = await sees(testerId, 'second');
      expect(after.catalog).not.toContain(`${tag}-second-1`);
      expect(after.page).toBe(false);
    });

    test('closing again is not an error', async () => {
      expect(await testWindow.closeWindow({ storeId: ids.stores.second, adminId }))
        .toEqual({ closed: false });
    });

    test('an EXPIRED window grants nothing, however stale the cached boolean is', async () => {
      const opened = await testWindow.openWindow({
        storeId: ids.stores.second, adminId, customerEmail: `${tag}-tester@flash.invalid`,
      });
      expect((await sees(testerId, 'second')).page).toBe(true);

      // Expiry is judged in SQL against now(), so pushing expires_at into the
      // past is exactly what the clock passing does.
      await pool.query(
        `UPDATE admin_actions
            SET metadata = jsonb_set(metadata, '{expires_at}', to_jsonb((now() - interval '1 minute')::text))
          WHERE id = $1`,
        [opened.windowId],
      );

      const seen = await sees(testerId, 'second');
      expect(seen.catalog).not.toContain(`${tag}-second-1`);
      expect(seen.page).toBe(false);
      expect(await testWindow.openWindowFor(ids.stores.second)).toBeNull();
      expect(await storeGates.anyTestWindowOpen({ fresh: true })).toBe(false);

      // And a new one can be opened, because the old one is gone.
      const again = await testWindow.openWindow({
        storeId: ids.stores.second, adminId, customerEmail: `${tag}-tester@flash.invalid`,
      });
      expect(again.windowId).not.toBe(opened.windowId);
      await testWindow.closeWindow({ storeId: ids.stores.second, adminId });
    });
  });

  // ── The draft rule, which gates all of the above on production ───────────
  test('with the REAL draft agreement, no window can be opened at all (FI-326)', async () => {
    jest.spyOn(storeAgreement, 'acceptableVersions').mockRestore();
    try {
      await expect(testWindow.openWindow({
        storeId: ids.stores.second, adminId, customerEmail: `${tag}-tester@flash.invalid`,
      })).rejects.toMatchObject({
        code: 'gates_unmet',
        message: expect.stringContaining(storeGates.GATE_LABELS.agreement),
      });
    } finally {
      jest.spyOn(storeAgreement, 'acceptableVersions').mockReturnValue([PUBLISHED]);
    }
  });
});
