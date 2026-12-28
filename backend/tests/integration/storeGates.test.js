'use strict';
/**
 * tests/integration/storeGates.test.js
 *
 * Partner stores Stage 0 PR 8, against a REAL local Postgres. The thing under
 * test is a SQL clause evaluated on every customer read, so a mocked client
 * would prove nothing at all.
 *
 * THE FIVE GATES decide CUSTOMER VISIBILITY, not approval (founder decision 1,
 * 2026-12-28, option A -- see services/storeGates.js for the deadlock that
 * forced it). This file proves, in order:
 *
 *   1. While the current agreement is a DRAFT, NO partner store can be
 *      sellable, however much else it has done -- not even with an acceptance
 *      row for the draft itself. That is the production state today (FI-326)
 *      and it is deliberate.
 *   2. With a published agreement, a store at gates 1-4 is STILL invisible
 *      everywhere -- catalog, store directory, store page, Feed -- and
 *      checkout refuses it. Gate 5 is the admin's own go-live mark.
 *   3. With all five, it appears in all four reads and can be ordered from.
 *   4. FLASH CLOSET IS EXEMPT: no pin, no subaccount, no agreement and one
 *      product, and it is visible throughout.
 *   5. LOSING A GATE HIDES IT AGAIN, automatically, with no admin action --
 *      and the hourly watch job says so, once.
 *   6. ORDERS ALREADY PLACED CARRY ON NORMALLY (founder decision 2): the
 *      customer's tracking read, their order list, the driver pool, driver
 *      assignment, every status through to completed, and cancellation (the
 *      refund trigger) all work while the store is hidden. Only NEW orders
 *      and visibility are affected.
 *
 * THE AGREEMENT SPY. `storeAgreement.CURRENT` is the real draft-0 and this
 * file does not edit it -- test 1 depends on it being a draft. Tests 2 onward
 * stub `acceptableVersions` to return one published version, which is exactly
 * what the two-line publish in storeAgreement.js will do for real. Nothing
 * else about the gate is stubbed.
 *
 * Every row is tagged and removed in afterAll, and the feature switch is put
 * back as production has it. Skipped without DATABASE_URL (tests/setup/
 * testEnv.js refuses anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const PUBLISHED = 'test-v1';

d('partner stores: the five gates decide customer visibility (real database)', () => {
  let pool;
  let Inventory;
  let Store;
  let Order;
  let Feed;
  let Driver;
  let featureSwitches;
  let storeAgreement;
  let storeGates;
  let stateMachine;
  let alertService;
  let gateWatch;

  const tag = `gates-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { stores: {}, products: { partner: [], flash: [] }, posts: {} };
  let adminId;
  let shopperId;
  let driverId;
  let subaccountId;
  let ownerUserId;
  const orderIds = [];

  // io is a stub: nothing is emitted anywhere.
  const io = { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }) };

  const setPartnerStores = (enabled) =>
    featureSwitches.setSwitch('partner_stores', enabled, adminId, `${tag} test`);

  /** The four customer reads, as one snapshot. */
  const customerSees = async (viewerId = shopperId) => ({
    catalog: (await Inventory.getProducts(tag, 1, 50, { viewerId })).map((p) => p.product_name),
    directory: (await Store.listActive(1, 100, { viewerId })).map((s) => s.name),
    partnerPage: Boolean(await Store.findPublicById(ids.stores.partner, { viewerId })),
    flashPage: Boolean(await Store.findPublicById(ids.stores.flash, { viewerId })),
    feed: (await Feed.getFeed(viewerId, 1, 50)).posts.map((p) => p.caption),
  });

  const buyFromPartner = (userId = shopperId) => Order.create({
    userId,
    items: [{ productId: ids.products.partner[0], name: 'Tee', size: 'M', quantity: 1 }],
    delivery_mode: 'fleet',
    dropoff_lat: -33.95,
    dropoff_lng: 25.61,
    dropoff_address: '1 Customer Road',
  });

  const markTestOrderVerified = () => pool.query(
    `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
     VALUES ($1, $2, 'stores', $3, '{"checks":{}}'::jsonb)`,
    [adminId, storeGates.ACTION_TEST_ORDER_VERIFIED, ids.stores.partner],
  );

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Inventory = require('../../src/models/Inventory');
    Store = require('../../src/models/Store');
    Order = require('../../src/models/Order');
    Feed = require('../../src/models/Feed');
    Driver = require('../../src/models/Driver');
    ({ featureSwitches } = require('../../src/services/featureSwitches'));
    storeAgreement = require('../../src/services/storeAgreement');
    storeGates = require('../../src/services/storeGates');
    stateMachine = require('../../src/services/orderStateMachineService');
    alertService = require('../../src/services/alertService');
    gateWatch = require('../../src/jobs/storeGateWatchJob');

    const admin = await pool.query(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-admin@flash.invalid`],
    );
    adminId = admin.rows[0].id;

    // The partner store: a real pin (gate 1), and three items for sale
    // (gate 4). No subaccount and no acceptance yet.
    const partner = await pool.query(
      `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, '7 Main Road, Gqeberha', 'approved', true, false, -33.9480, 25.6050)
       RETURNING id`,
      [`${tag}-partner`],
    );
    ids.stores.partner = partner.rows[0].id;

    // Flash's own shop, deliberately failing EVERY owner gate: no pin, no
    // subaccount, no acceptance, one product. It must stay visible anyway.
    const flash = await pool.query(
      `INSERT INTO stores (name, address, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, '1 Flash Street, Gqeberha', 'approved', true, true, NULL, NULL)
       RETURNING id`,
      [`${tag}-flash`],
    );
    ids.stores.flash = flash.rows[0].id;

    // The shop's owner: `store_agreement_acceptances.accepted_by` is NOT NULL
    // and references store_users, exactly as the portal's own accept does.
    const owner = await pool.query(
      `INSERT INTO store_users (store_id, name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'x', 'owner', true) RETURNING id`,
      [ids.stores.partner, `${tag}-owner`, `${tag}-owner@flash.invalid`],
    );
    ownerUserId = owner.rows[0].id;

    for (let n = 1; n <= 3; n += 1) {
      const p = await pool.query(
        `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
         VALUES ($1, $2, 150.00, '["M"]', '{"M": 9}', $3, true) RETURNING id`,
        [`${tag}-partner-${n}`, tag, ids.stores.partner],
      );
      ids.products.partner.push(p.rows[0].id);
    }
    const fp = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
       VALUES ($1, $2, 150.00, '["M"]', '{"M": 9}', $3, true) RETURNING id`,
      [`${tag}-flash-1`, tag, ids.stores.flash],
    );
    ids.products.flash.push(fp.rows[0].id);

    for (const [key, storeId] of [['partner', ids.stores.partner], ['flash', ids.stores.flash]]) {
      const post = await pool.query(
        `INSERT INTO feed_posts (store_id, image_url, caption, is_active, removed_by_admin)
         VALUES ($1, 'https://example.invalid/x.jpg', $2, true, false) RETURNING id`,
        [storeId, `${tag}-${key}-post`],
      );
      ids.posts[key] = post.rows[0].id;
    }

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@flash.invalid`],
    );
    shopperId = u.rows[0].id;

    const dr = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status, is_online)
       VALUES ($1, $2, 'x', 'approved', true) RETURNING id`,
      [`${tag}-driver`, `${tag}-driver@flash.invalid`],
    );
    driverId = dr.rows[0].id;

    // Every test in this file is about the partner side, which only exists
    // with the switch on.
    await setPartnerStores(true);
  });

  afterAll(async () => {
    if (!pool) return;
    jest.restoreAllMocks();
    const storeIds = [ids.stores.partner, ids.stores.flash].filter(Boolean);
    if (orderIds.length) {
      await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [orderIds]);
      await pool.query('DELETE FROM order_items WHERE order_id = ANY($1::uuid[])', [orderIds]);
      await pool.query('DELETE FROM order_status_history WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
      await pool.query('DELETE FROM driver_wallet_ledger WHERE order_id = ANY($1::uuid[])', [orderIds]).catch(() => {});
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]);
    }
    await pool.query('DELETE FROM feed_post_products WHERE post_id = ANY($1::uuid[])', [Object.values(ids.posts)]);
    await pool.query('DELETE FROM feed_posts WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM store_agreement_acceptances WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM store_subaccounts WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [storeIds]);
    await pool.query('DELETE FROM driver_wallets WHERE driver_id = $1', [driverId]).catch(() => {});
    await pool.query('DELETE FROM drivers WHERE id = $1', [driverId]);
    await pool.query('DELETE FROM users WHERE id = $1', [shopperId]);
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [storeIds]);
    // Leave the switch exactly as production has it, and with no updated_by
    // pointing at an admin row about to be deleted.
    await pool.query(
      "UPDATE feature_switches SET enabled = false, updated_by = NULL WHERE key = 'partner_stores'",
    );
    await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [adminId]);
    await pool.query('DELETE FROM admins WHERE id = $1', [adminId]);
    await pool.end();
  });

  // ── 1. The draft rule, with the REAL draft-0 ──────────────────────────────
  describe('while the agreement is a DRAFT (production today, FI-326)', () => {
    test('a store that has done everything else is still not sellable', async () => {
      const sub = await pool.query(
        `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, bank_name,
                                        account_last4, account_name, is_active, created_by)
         VALUES ($1, $2, '058', 'Standard Bank', '4321', 'Test Shop', true, $3) RETURNING id`,
        [ids.stores.partner, `ACCT_${tag.slice(0, 12)}`, ownerUserId],
      );
      subaccountId = sub.rows[0].id;
      await markTestOrderVerified();
      // The owner has even ticked the draft.
      await pool.query(
        `INSERT INTO store_agreement_acceptances (store_id, accepted_by, version) VALUES ($1, $2, $3)`,
        [ids.stores.partner, ownerUserId, storeAgreement.CURRENT.version],
      );

      const status = await storeGates.gateStatusForStore(ids.stores.partner);
      expect(status.gates).toEqual({
        location: true, payout: true, agreement: false, products: true, test_order: true,
      });
      expect(status.missing).toEqual(['agreement']);
      expect(status.sellable).toBe(false);
      expect(status.agreement.isDraft).toBe(true);
    });

    test('so customers cannot see it, and checkout refuses it', async () => {
      const seen = await customerSees();
      expect(seen.catalog).not.toContain(`${tag}-partner-1`);
      expect(seen.directory).not.toContain(`${tag}-partner`);
      expect(seen.partnerPage).toBe(false);
      expect(seen.feed).not.toContain(`${tag}-partner-post`);
      await expect(buyFromPartner()).rejects.toThrow(/no longer available|not available/i);
    });
  });

  // ── 2-6. With a published agreement ──────────────────────────────────────
  describe('with a published agreement', () => {
    beforeAll(async () => {
      // Exactly what the two-line publish in storeAgreement.js will do.
      jest.spyOn(storeAgreement, 'acceptableVersions').mockReturnValue([PUBLISHED]);
      await pool.query(
        `INSERT INTO store_agreement_acceptances (store_id, accepted_by, version) VALUES ($1, $2, $3)
         ON CONFLICT (store_id, version) DO NOTHING`,
        [ids.stores.partner, ownerUserId, PUBLISHED],
      );
      // Back to "gates 1-4 only" so the progression starts where a real shop
      // starts: everything done except Flash's sign-off.
      await pool.query(
        'DELETE FROM admin_actions WHERE action_type = $1 AND target_id = $2',
        [storeGates.ACTION_TEST_ORDER_VERIFIED, ids.stores.partner],
      );
    });

    test('gates 1-4 pass, gate 5 does not, so it is still invisible everywhere', async () => {
      const status = await storeGates.gateStatusForStore(ids.stores.partner);
      expect(status.missing).toEqual(['test_order']);
      expect(status.sellable).toBe(false);
      expect(status.activeProducts).toBe(3);

      const seen = await customerSees();
      expect(seen.catalog).not.toContain(`${tag}-partner-1`);
      expect(seen.directory).not.toContain(`${tag}-partner`);
      expect(seen.partnerPage).toBe(false);
      expect(seen.feed).not.toContain(`${tag}-partner-post`);
      await expect(buyFromPartner()).rejects.toThrow(/no longer available|not available/i);
    });

    test('too few items on sale fails gate 4, with the count reported', async () => {
      await pool.query('UPDATE flash_inventory SET is_active = false WHERE id = $1', [ids.products.partner[2]]);
      const status = await storeGates.gateStatusForStore(ids.stores.partner);
      expect(status.activeProducts).toBe(2);
      expect(status.productsNeeded).toBe(1);
      expect(status.missing).toEqual(expect.arrayContaining(['products']));
      await pool.query('UPDATE flash_inventory SET is_active = true WHERE id = $1', [ids.products.partner[2]]);
    });

    test('a coming-soon item does not count towards gate 4', async () => {
      await pool.query('UPDATE flash_inventory SET coming_soon = true WHERE id = $1', [ids.products.partner[1]]);
      const status = await storeGates.gateStatusForStore(ids.stores.partner);
      expect(status.activeProducts).toBe(2);
      await pool.query('UPDATE flash_inventory SET coming_soon = false WHERE id = $1', [ids.products.partner[1]]);
    });

    test('Flash Closet is EXEMPT from all five, and visible throughout', async () => {
      const status = await storeGates.gateStatusForStore(ids.stores.flash);
      expect(status.exempt).toBe(true);
      expect(status.sellable).toBe(true);
      // Reported honestly: exemption is not a claim that the gates pass.
      expect(status.gates.location).toBe(false);
      expect(status.gates.payout).toBe(false);
      expect(status.missing.length).toBeGreaterThan(0);

      const seen = await customerSees();
      expect(seen.catalog).toContain(`${tag}-flash-1`);
      expect(seen.directory).toContain(`${tag}-flash`);
      expect(seen.flashPage).toBe(true);
      expect(seen.feed).toContain(`${tag}-flash-post`);
    });

    test('gate 5: the admin mark makes it live in all four reads, and orderable', async () => {
      await markTestOrderVerified();
      const status = await storeGates.gateStatusForStore(ids.stores.partner);
      expect(status.missing).toEqual([]);
      expect(status.sellable).toBe(true);

      const seen = await customerSees();
      expect(seen.catalog).toContain(`${tag}-partner-1`);
      expect(seen.directory).toContain(`${tag}-partner`);
      expect(seen.partnerPage).toBe(true);
      expect(seen.feed).toContain(`${tag}-partner-post`);

      const order = await buyFromPartner();
      orderIds.push(order.id);
      expect(order.store_id).toBe(ids.stores.partner);
      // A second one, kept at 'paid', for the cancellation/refund leg below.
      const second = await buyFromPartner();
      orderIds.push(second.id);
    });

    // ── 5. Losing a gate ───────────────────────────────────────────────────
    describe('when a live shop loses a gate', () => {
      beforeAll(async () => {
        // The realistic case: its bank account is deactivated.
        await pool.query('UPDATE store_subaccounts SET is_active = false WHERE id = $1', [subaccountId]);
      });

      test('it is hidden from every customer read, with no admin action', async () => {
        const status = await storeGates.gateStatusForStore(ids.stores.partner);
        expect(status.missing).toEqual(['payout']);
        expect(status.sellable).toBe(false);

        const seen = await customerSees();
        expect(seen.catalog).not.toContain(`${tag}-partner-1`);
        expect(seen.directory).not.toContain(`${tag}-partner`);
        expect(seen.partnerPage).toBe(false);
        expect(seen.feed).not.toContain(`${tag}-partner-post`);
        // Flash's own shop is untouched by any of this.
        expect(seen.catalog).toContain(`${tag}-flash-1`);
      });

      test('NEW orders are refused, and no stock is taken', async () => {
        const before = await pool.query('SELECT stock_by_size FROM flash_inventory WHERE id = $1', [ids.products.partner[0]]);
        await expect(buyFromPartner()).rejects.toThrow(/no longer available|not available/i);
        const after = await pool.query('SELECT stock_by_size FROM flash_inventory WHERE id = $1', [ids.products.partner[0]]);
        expect(after.rows[0].stock_by_size).toEqual(before.rows[0].stock_by_size);
      });

      test('the watch job reports it once, with no personal data', async () => {
        gateWatch.resetAnnounced();
        const raise = jest.spyOn(alertService, 'raise').mockResolvedValue({ ok: true });
        try {
          const first = await gateWatch.checkStoreGates();
          expect(first.alerted).toEqual(
            expect.arrayContaining([{ storeId: ids.stores.partner, missing: ['payout'] }]),
          );
          const alert = raise.mock.calls.find((c) => c[0].lines[0].includes(ids.stores.partner))[0];
          expect(alert.event).toBe('store_gate_lost');
          expect(JSON.stringify(alert)).not.toMatch(/@|flash\.invalid|Main Road/);

          // Same store, same gates, same day: said once.
          const again = await gateWatch.checkStoreGates();
          expect(again.alerted.map((a) => a.storeId)).not.toContain(ids.stores.partner);
        } finally {
          raise.mockRestore();
        }
      });

      // ── 6. The founder's condition: existing orders are untouched ────────
      describe('orders already placed carry on normally', () => {
        test('the customer can still track it, and it is still in their list', async () => {
          const tracked = await Order.getByIdWithDetails(orderIds[0], shopperId);
          expect(tracked).toBeTruthy();
          expect(tracked.id).toBe(orderIds[0]);
          // The pickup point the driver is sent to is still there.
          expect(Number(tracked.pickup_lat)).toBeCloseTo(-33.9480, 4);
          expect(tracked.pickup_address).toContain(`${tag}-partner`);

          const list = await Order.getUserOrders(shopperId, 1, 50);
          const rows = Array.isArray(list) ? list : list.orders;
          expect(rows.map((o) => o.id)).toContain(orderIds[0]);
        });

        test('it moves through every status to completed, with a real driver', async () => {
          const steps = ['payment_pending', 'paid', 'pending_store_acceptance', 'preparing', 'waiting_for_driver'];
          for (const next of steps) {
            const updated = await stateMachine.updateOrderStatus(orderIds[0], next, { io, actorRole: 'system' });
            expect(updated.status).toBe(next);
          }

          // The driver pool has no store filter, and must not gain one.
          const available = await Driver.getAvailableOrders(driverId);
          expect(available.map((o) => o.id)).toContain(orderIds[0]);

          const assigned = await stateMachine.assignDriver(orderIds[0], driverId, { io });
          expect(assigned.order ? assigned.order.status : assigned.status).toBe('driver_assigned');

          for (const next of ['driver_arrived_store', 'picked_up', 'in_transit', 'delivered', 'completed']) {
            const updated = await stateMachine.updateOrderStatus(orderIds[0], next, {
              io, actorRole: 'driver', actorId: driverId,
            });
            expect(updated.status).toBe(next);
          }

          const final = await pool.query('SELECT status FROM orders WHERE id = $1', [orderIds[0]]);
          expect(final.rows[0].status).toBe('completed');
        });

        test('cancellation -- the refund trigger -- still works, and the payment is still readable', async () => {
          await stateMachine.updateOrderStatus(orderIds[1], 'payment_pending', { io, actorRole: 'system' });
          await stateMachine.updateOrderStatus(orderIds[1], 'paid', { io, actorRole: 'system' });
          await pool.query(
            `INSERT INTO payments (order_id, user_id, amount, status, method, provider, provider_transaction_id)
             VALUES ($1, $2, 240.00, 'paid', 'card', 'paystack', $3)`,
            [orderIds[1], shopperId, `${tag}-ref`],
          );

          const cancelled = await stateMachine.updateOrderStatus(orderIds[1], 'cancelled', {
            io, actorRole: 'system',
          });
          expect(cancelled.status).toBe('cancelled');

          // Every refund path starts from this join; none of them filters on
          // store visibility, and the hidden store does not break it.
          const payable = await pool.query(
            `SELECT p.id, p.status FROM orders o
               JOIN payments p ON p.order_id = o.id AND p.status = 'paid'
              WHERE o.id = $1`,
            [orderIds[1]],
          );
          expect(payable.rows).toHaveLength(1);
          const paymentStatus = await Order.getPaymentStatus(orderIds[1], shopperId);
          expect(paymentStatus).toBeTruthy();
        });
      });

      test('fixing the gate makes it visible again, with no admin action', async () => {
        await pool.query('UPDATE store_subaccounts SET is_active = true WHERE id = $1', [subaccountId]);
        const status = await storeGates.gateStatusForStore(ids.stores.partner);
        expect(status.missing).toEqual([]);
        expect(status.sellable).toBe(true);
        const seen = await customerSees();
        expect(seen.catalog).toContain(`${tag}-partner-1`);
        expect(seen.partnerPage).toBe(true);
      });
    });
  });

  // ── The switch still rules everything ────────────────────────────────────
  // Declared at the top level deliberately: whatever gate state the run has
  // reached, the switch overrules all five.
  test('with partner_stores OFF the partner store is hidden, Flash\u2019s own is not', async () => {
    await setPartnerStores(false);
    try {
      const seen = await customerSees();
      expect(seen.catalog).not.toContain(`${tag}-partner-1`);
      expect(seen.catalog).toContain(`${tag}-flash-1`);
      expect(seen.partnerPage).toBe(false);
      expect(seen.flashPage).toBe(true);
    } finally {
      await setPartnerStores(true);
    }
  });
});
