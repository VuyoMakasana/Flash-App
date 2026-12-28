'use strict';
/**
 * tests/integration/partnerStoreVisibility.test.js
 *
 * Partner stores Stage 0 PR 4 (FI-312, FI-372), against a REAL local Postgres:
 * the thing under test is a SQL filter and a SQL guard, so a mock would prove
 * nothing. Requires migration v54 (stores.is_flash_owned, the partner_stores
 * switch row).
 *
 * Two stores, identical in every other respect -- both approved, active, with
 * coordinates, each with one product and one Feed post. One is Flash's own
 * stock (is_flash_owned), the other is a partner store. What is proven:
 *
 *   switch OFF (today, and the fail-closed default)
 *     - the catalog, the public store directory, the store detail page, the
 *       customer Feed and its tagged product cards all leave the partner
 *       store out, and all still show Flash's own;
 *     - checkout refuses the partner product with the ordinary
 *       "no longer available" message, and takes none of its stock;
 *     - the store portal still lists the partner store's OWN products, and
 *       the admin still sees the row (neither read is touched by this PR).
 *
 *   switch ON
 *     - every one of those reads shows the partner store, and Flash's own is
 *       unchanged -- i.e. the filter is the only difference.
 *
 *   cash, in BOTH states (the card-only guard is deliberately unconditional)
 *     - POST cash-on-delivery for a partner order answers 409 STORE_CARD_ONLY
 *       with the approved message, and writes NOTHING;
 *     - the model's own guard throws CardOnlyError if it is reached directly;
 *     - a Flash Closet order still goes to cash exactly as today.
 *
 * Every row is tagged and removed in afterAll. Skipped without DATABASE_URL
 * (tests/setup/testEnv.js refuses anything that is not a local database).
 */
const crypto = require('crypto');
const {
  publishTestAgreement, satisfyStoreGates, cleanupStoreGates,
} = require('../helpers/storeGates');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('partner stores: hidden while the switch is off, card-only always (real database)', () => {
  let pool;
  let Inventory;
  let Store;
  let Order;
  let Feed;
  let Payment;
  let PaymentController;
  let featureSwitches;
  let CARD_ONLY_MESSAGE;
  let CARD_ONLY_CODE;
  let CardOnlyError;
  let adminId;

  const tag = `pstore-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { stores: {}, products: {}, posts: {} };
  let userId;
  const orderIds = [];

  // The switch is flipped through the REAL admin mechanism --
  // featureSwitches.setSwitch, which is exactly what the admin panel's
  // "Switch on" / "Switch off" actions call. That is deliberate twice over:
  // it is the code path a founder actually uses, and calling it with
  // 'partner_stores' is what used to throw `Unknown feature switch`
  // (FI-372), so every one of these tests also exercises the fix. It writes
  // the admin_actions audit row and drops the 15 s cache on this process, so
  // the next read sees the new value with no waiting and no module juggling.
  const withSwitch = async (enabled, work) => {
    await featureSwitches.setSwitch('partner_stores', enabled, adminId, `${tag} test`);
    return work();
  };

  const makeOrder = (productId) => Order.create({
    userId,
    items: [{ productId, quantity: 1, size: 'M' }],
    delivery_mode: 'fleet',
    dropoff_lat: -33.95,
    dropoff_lng: 25.61,
  });

  // A minimal res: records what the controller answered.
  const fakeRes = () => {
    const out = { statusCode: 200, body: null };
    out.status = (code) => { out.statusCode = code; return out; };
    out.json = (body) => { out.body = body; return out; };
    return out;
  };
  const callCashOnDelivery = async (orderId, asUserId = userId) => {
    const res = fakeRes();
    await PaymentController.cashOnDelivery(
      { body: { orderId }, userId: asUserId, app: { get: () => null } },
      res,
    );
    return res;
  };

  const stockOf = async (productId) => {
    const r = await pool.query('SELECT stock_by_size FROM flash_inventory WHERE id = $1', [productId]);
    const raw = r.rows[0].stock_by_size;
    return (typeof raw === 'string' ? JSON.parse(raw) : raw).M;
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Inventory = require('../../src/models/Inventory');
    Store = require('../../src/models/Store');
    Order = require('../../src/models/Order');
    Feed = require('../../src/models/Feed');
    Payment = require('../../src/models/Payment');
    PaymentController = require('../../src/controllers/paymentController');
    ({ featureSwitches } = require('../../src/services/featureSwitches'));
    ({ CARD_ONLY_MESSAGE, CARD_ONLY_CODE, CardOnlyError } = require('../../src/services/partnerStores'));

    const admin = await pool.query(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-admin@flash.invalid`],
    );
    adminId = admin.rows[0].id;

    for (const [key, flashOwned] of [['flash', true], ['partner', false]]) {
      const s = await pool.query(
        `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng)
         VALUES ($1, '7 Main Road, Gqeberha', 'approved', true, $2, -33.884221, 25.5853185)
         RETURNING id`,
        [`${tag}-${key}`, flashOwned],
      );
      ids.stores[key] = s.rows[0].id;

      const p = await pool.query(
        `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
         VALUES ($1, $2, 50.00, '["M"]', '{"M": 5}', $3, true) RETURNING id`,
        [`${tag}-${key}-tee`, tag, ids.stores[key]],
      );
      ids.products[key] = p.rows[0].id;

      const post = await pool.query(
        `INSERT INTO feed_posts (store_id, image_url, caption, is_active, removed_by_admin)
         VALUES ($1, 'https://example.invalid/x.jpg', $2, true, false) RETURNING id`,
        [ids.stores[key], `${tag}-${key}-post`],
      );
      ids.posts[key] = post.rows[0].id;
      await pool.query(
        `INSERT INTO feed_post_products (post_id, product_id, store_id, tap_x, tap_y)
         VALUES ($1, $2, $3, 0.5, 0.5)`,
        [ids.posts[key], String(ids.products[key]), String(ids.stores[key])],
      );
    }

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@flash.invalid`],
    );
    userId = u.rows[0].id;

    // STAGE 0 PR 8: the switch is no longer the only question. A partner store
    // must also pass all five gates before a customer may see it, so the
    // partner store here is given them -- with real rows -- and this file goes
    // on testing what it was written to test: that the SWITCH is what hides it.
    // The gates have their own file: tests/integration/storeGates.test.js.
    publishTestAgreement();
    await satisfyStoreGates(pool, ids.stores.partner, { adminId, tag, category: tag });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    const storeIds = Object.values(ids.stores);
    await cleanupStoreGates(pool, storeIds);
    if (orderIds.length) {
      await pool.query('DELETE FROM payments WHERE order_id = ANY($1)', [orderIds]);
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1)', [orderIds]);
      await pool.query('DELETE FROM order_status_history WHERE order_id = ANY($1)', [orderIds]).catch(() => {});
      await pool.query('DELETE FROM orders WHERE id = ANY($1)', [orderIds]);
    }
    await pool.query('DELETE FROM feed_post_products WHERE post_id = ANY($1)', [Object.values(ids.posts)]);
    await pool.query('DELETE FROM feed_posts WHERE store_id = ANY($1)', [storeIds]);
    await pool.query('DELETE FROM flash_inventory WHERE store_id = ANY($1)', [storeIds]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.query('DELETE FROM stores WHERE id = ANY($1)', [storeIds]);
    // Leave the switch exactly as production has it: off, and with no
    // updated_by pointing at an admin row this test is about to delete.
    await pool.query(
      "UPDATE feature_switches SET enabled = false, updated_by = NULL WHERE key = 'partner_stores'",
    );
    await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [adminId]);
    await pool.query('DELETE FROM admins WHERE id = $1', [adminId]);
    await pool.end();
  });

  // ── FI-372: the panel can now actually flip the row v54 seeded ──────────
  describe('the admin panel can flip partner_stores (FI-372)', () => {
    test('setSwitch works for the key, and writes its audit row', async () => {
      const result = await featureSwitches.setSwitch('partner_stores', true, adminId, `${tag} FI-372`);
      expect(result).toMatchObject({ changed: true, key: 'partner_stores', enabled: true });
      const audit = await pool.query(
        `SELECT metadata FROM admin_actions
          WHERE admin_id = $1 AND action_type = 'feature_switch_changed'
          ORDER BY created_at DESC LIMIT 1`,
        [adminId],
      );
      expect(audit.rows[0].metadata).toMatchObject({
        key: 'partner_stores', old_value: false, new_value: true,
      });
      await featureSwitches.setSwitch('partner_stores', false, adminId, `${tag} FI-372 back`);
      const row = await pool.query("SELECT enabled FROM feature_switches WHERE key = 'partner_stores'");
      expect(row.rows[0].enabled).toBe(false);
    });

    test('the switch is in the public feature status, and fails closed', async () => {
      const status = await featureSwitches.getStatus();
      expect(status.partner_stores).toEqual({ enabled: false, message: expect.any(String) });
    });
  });

  // ── The catalog, the storefront and the Feed ────────────────────────────
  describe('while partner_stores is OFF (today, and the fail-closed default)', () => {
    test('the catalog shows Flash\'s own product and not the partner store\'s', async () => {
      const names = await withSwitch(false, async () => {
        const rows = await Inventory.getProducts(tag, 1, 50);
        return rows.map((r) => r.product_name);
      });
      expect(names).toContain(`${tag}-flash-tee`);
      expect(names).not.toContain(`${tag}-partner-tee`);
    });

    test('the single-product read 404s the partner product and returns Flash\'s own', async () => {
      const [flash, partner] = await withSwitch(false, async () => [
        await Inventory.getProduct(ids.products.flash),
        await Inventory.getProduct(ids.products.partner),
      ]);
      expect(flash).toBeTruthy();
      expect(partner).toBeUndefined();
    });

    test('the public store directory and detail page leave the partner store out', async () => {
      const { listed, detail, flashDetail } = await withSwitch(false, async () => ({
        listed: (await Store.listActive(1, 100)).map((s) => s.name),
        detail: await Store.findPublicById(ids.stores.partner),
        flashDetail: await Store.findPublicById(ids.stores.flash),
      }));
      expect(listed).toContain(`${tag}-flash`);
      expect(listed).not.toContain(`${tag}-partner`);
      expect(detail).toBeNull();
      expect(flashDetail).toBeTruthy();
    });

    test('the customer Feed leaves the partner store\'s post out, with its product card', async () => {
      const posts = await withSwitch(false, async () => (await Feed.getFeed(userId, 1, 100)).posts);
      const captions = posts.map((p) => p.caption);
      expect(captions).toContain(`${tag}-flash-post`);
      expect(captions).not.toContain(`${tag}-partner-post`);
      // The product card rides on the post, so it is gone with it.
      const allProductIds = posts.flatMap((p) => (p.products || []).map((x) => x.id));
      expect(allProductIds).not.toContain(ids.products.partner);
    });

    test('a partner post cannot be liked, commented on, reported or its author blocked', async () => {
      await withSwitch(false, async () => {
        expect(await Feed.toggleLike(ids.posts.partner, userId)).toBeNull();
        expect(await Feed.addComment(ids.posts.partner, userId, 'hi')).toBeNull();
        expect(await Feed.reportPost(ids.posts.partner, userId, 'spam', null)).toBe('not_found');
        // Flash's own post still works, which is what makes this a filter and
        // not an outage.
        const liked = await Feed.toggleLike(ids.posts.flash, userId);
        expect(liked).not.toBeNull();
        await Feed.toggleLike(ids.posts.flash, userId); // undo
      });
    });

    test('checkout refuses the partner product and takes none of its stock', async () => {
      const before = await stockOf(ids.products.partner);
      await withSwitch(false, async () => {
        await expect(makeOrder(ids.products.partner)).rejects.toThrow(/no longer available/i);
      });
      expect(await stockOf(ids.products.partner)).toBe(before);
    });

    test('checkout of Flash\'s own product is completely unaffected', async () => {
      const before = await stockOf(ids.products.flash);
      const order = await withSwitch(false, () => makeOrder(ids.products.flash));
      orderIds.push(order.id);
      expect(order.store_id).toBe(ids.stores.flash);
      expect(await stockOf(ids.products.flash)).toBe(before - 1);
    });

    // The founder's condition 3: the portal and the admin are untouched.
    test('the store portal still lists the partner store\'s OWN products', async () => {
      // The portal owns its own store-scoped query and never goes through
      // Inventory/Store (see storeInventoryController.js's own comment), so
      // this asserts the query it actually runs, with the switch off.
      const r = await pool.query(
        `SELECT product_name FROM flash_inventory WHERE store_id = $1 ORDER BY created_at DESC`,
        [ids.stores.partner],
      );
      // arrayContaining, not an exact list: the PR 8 gate helper adds filler
      // products to this store to satisfy gate 4 (three items for sale). What
      // this test is about is that the portal's own query is NOT filtered.
      expect(r.rows.map((x) => x.product_name)).toEqual(
        expect.arrayContaining([`${tag}-partner-tee`]),
      );
    });

    test('an admin still sees the partner store row and its product', async () => {
      const s = await pool.query('SELECT name, is_flash_owned FROM stores WHERE id = $1', [ids.stores.partner]);
      expect(s.rows[0]).toEqual({ name: `${tag}-partner`, is_flash_owned: false });
      const p = await pool.query('SELECT id FROM flash_inventory WHERE id = $1', [ids.products.partner]);
      expect(p.rowCount).toBe(1);
    });
  });

  describe('while partner_stores is ON', () => {
    test('the catalog, the storefront and the Feed all show the partner store', async () => {
      const seen = await withSwitch(true, async () => ({
        products: (await Inventory.getProducts(tag, 1, 50)).map((r) => r.product_name),
        product: await Inventory.getProduct(ids.products.partner),
        stores: (await Store.listActive(1, 100)).map((s) => s.name),
        detail: await Store.findPublicById(ids.stores.partner),
        captions: (await Feed.getFeed(userId, 1, 100)).posts.map((p) => p.caption),
      }));
      expect(seen.products).toEqual(expect.arrayContaining([`${tag}-partner-tee`, `${tag}-flash-tee`]));
      expect(seen.product).toBeTruthy();
      expect(seen.stores).toEqual(expect.arrayContaining([`${tag}-partner`, `${tag}-flash`]));
      expect(seen.detail).toBeTruthy();
      expect(seen.captions).toEqual(expect.arrayContaining([`${tag}-partner-post`, `${tag}-flash-post`]));
    });

    test('the partner product can be ordered, and the order is attributed to its store', async () => {
      const order = await withSwitch(true, () => makeOrder(ids.products.partner));
      orderIds.push(order.id);
      expect(order.store_id).toBe(ids.stores.partner);
    });
  });

  // ── Cash: card-only, in BOTH switch states ──────────────────────────────
  describe('cash on a partner-store order is refused (FI-312)', () => {
    let partnerOrderId;
    let flashOrderId;

    beforeAll(async () => {
      const partnerOrder = await withSwitch(true, () => makeOrder(ids.products.partner));
      partnerOrderId = partnerOrder.id;
      orderIds.push(partnerOrderId);
      const flashOrder = await withSwitch(false, () => makeOrder(ids.products.flash));
      flashOrderId = flashOrder.id;
      orderIds.push(flashOrderId);
    });

    const paymentStateOf = async (orderId) => {
      const r = await pool.query(
        `SELECT payment_method, payment_status, is_cash_delivery, cash_to_collect, status,
                (SELECT count(*)::int FROM payments WHERE order_id = $1) AS payment_rows
           FROM orders WHERE id = $1`,
        [orderId],
      );
      return r.rows[0];
    };

    test.each([[false], [true]])(
      'the route answers 409 STORE_CARD_ONLY and writes nothing (partner_stores on: %s)',
      async (switchOn) => {
        const before = await paymentStateOf(partnerOrderId);
        const res = await withSwitch(switchOn, () => callCashOnDelivery(partnerOrderId));
        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({ error: CARD_ONLY_MESSAGE, code: CARD_ONLY_CODE });
        expect(res.body.error).toContain('card payments only');
        // Nothing at all changed: no cash columns, no payments row, same state.
        expect(await paymentStateOf(partnerOrderId)).toEqual(before);
        expect(before.is_cash_delivery).not.toBe(true);
        expect(before.payment_rows).toBe(0);
      },
    );

    test('the model\'s own guard throws CardOnlyError when reached directly', async () => {
      await withSwitch(false, async () => {
        await expect(Payment.cashOnDelivery(partnerOrderId, userId, null))
          .rejects.toBeInstanceOf(CardOnlyError);
      });
      const after = await paymentStateOf(partnerOrderId);
      expect(after.is_cash_delivery).not.toBe(true);
      expect(after.payment_rows).toBe(0);
    });

    test('another customer\'s order reveals nothing (the check is scoped to the caller)', async () => {
      const other = await pool.query(
        `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
        [`${tag}-other`, `${tag}-other@flash.invalid`],
      );
      try {
        const res = await withSwitch(false, () => callCashOnDelivery(partnerOrderId, other.rows[0].id));
        // Not a 409 naming the shop: the ownership check refuses it instead,
        // exactly as it does today for any order that is not yours.
        expect(res.statusCode).not.toBe(409);
        expect(await paymentStateOf(partnerOrderId)).toMatchObject({ payment_rows: 0 });
      } finally {
        await pool.query('DELETE FROM users WHERE id = $1', [other.rows[0].id]);
      }
    });

    test('a Flash Closet order still goes to cash exactly as today', async () => {
      const res = await withSwitch(false, () => callCashOnDelivery(flashOrderId));
      expect(res.statusCode).toBe(200);
      const after = await paymentStateOf(flashOrderId);
      expect(after.payment_method).toBe('cash');
      expect(after.payment_status).toBe('pending_cash');
      expect(after.is_cash_delivery).toBe(true);
      expect(after.payment_rows).toBe(1);
    });
  });
});
