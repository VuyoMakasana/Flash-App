'use strict';
/**
 * tests/integration/returnsPolicy.test.js
 *
 * PR G2 (#108): returns per the Terms, Part B, against a REAL local Postgres.
 * Proves the backend works BEFORE and AFTER v46, on the same database:
 *
 *   1. v46 is rolled back (the founder's rollback file, exactly as written):
 *      the runtime check says "not applied", the pre-v46 flow works
 *      unchanged, a new-style request is refused with 503 RETURNS_UPGRADING
 *      (nothing uploaded, nothing written), and "Decide after inspection" is
 *      refused.
 *   2. v46 is applied again through applyMigrationFile (the same bytes and
 *      sha as production's step D): the pre-v46 return is untouched (new
 *      columns at their defaults); the options quote, the request, the
 *      database CHECK, the admin approval and the decision after inspection
 *      all work, and a refund goes through RefundService.adminRefund
 *      (payment_refunds row, capped at what was paid).
 *
 * Paystack, push and email are mocked; no network call is made. Every row
 * is tagged and deleted in afterAll, and afterAll re-applies v46 if a failure
 * left it rolled back, so later test files see the fully migrated schema.
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * isn't a local database).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

jest.mock('../../src/services/emailService', () => ({ sendPaymentAlertEmail: jest.fn().mockResolvedValue() }));
jest.mock('../../src/services/notificationService', () => ({
  notifyUserReturnUpdate: jest.fn().mockResolvedValue(),
  notifyUser: jest.fn().mockResolvedValue(),
}));
jest.mock('../../src/services/s3Service', () => ({
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
  getSignedUrl: jest.fn(),
}));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const ROLLBACK = path.join(__dirname, '..', '..', 'src', 'db', 'migrations', 'rollback', 'v46_returns_policy.rollback.sql');
const V46 = 'v46_returns_policy.sql';
// Migrations after v46. v46's rollback refuses while any of them is recorded
// (by design), so they are stepped back first, newest first, and re-applied
// after v46 in order. A new migration adds one line here.
const LATER = [
  { version: 'v47', file: 'v47_product_photos.sql' },
  { version: 'v48', file: 'v48_driver_password_reset_tokens.sql' },
  { version: 'v49', file: 'v49_product_coming_soon.sql' },
  { version: 'v50', file: 'v50_feed_store_posts.sql' },
  { version: 'v51', file: 'v51_alert_email_budget.sql' },
  { version: 'v52', file: 'v52_wallet_test_data_correction.sql' },
  { version: 'v53', file: 'v53_daily_job_runs.sql' },
  { version: 'v54', file: 'v54_partner_stores.sql' },
];
const rollbackFile = (file) => path.join(__dirname, '..', '..', 'src', 'db', 'migrations', 'rollback', file.replace(/\.sql$/, '.rollback.sql'));
// Store and a customer about 1 km apart: the collection fee is R90 (5 km rule).
const STORE = { lat: -26.1076, lng: 28.0567 };
const NEAR = { lat: -26.1150, lng: 28.0620 };

d('PR G2: returns before and after v46 (real database)', () => {
  let pool;
  let Return;
  let ReturnController;
  let returnsSchema;
  let paystackService;
  let s3Service;
  let applyMigrationFile;
  const tag = `ret-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const adminId = crypto.randomUUID();
  let userId;
  const orderIds = [];
  let n = 0;

  const columnCount = async () => (await pool.query(
    `SELECT count(*)::int AS n FROM pg_attribute
     WHERE attrelid = 'public.return_requests'::regclass AND NOT attisdropped
       AND attname IN ('return_type','resolution','photo_keys','conditions_confirmed','inspection_notes','inspected_at','inspected_by')`,
  )).rows[0].n;

  async function rollbackV46() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const later of [...LATER].reverse()) {
        const recorded = await client.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]);
        if (recorded.rows.length) await client.query(fs.readFileSync(rollbackFile(later.file), 'utf8'));
      }
      await client.query(fs.readFileSync(ROLLBACK, 'utf8'));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  async function applyV46() {
    const client = await pool.connect();
    try {
      await applyMigrationFile(client, V46);
      for (const later of LATER) await applyMigrationFile(client, later.file);
    } finally {
      client.release();
    }
  }

  // A paid card order delivered `deliveredAgo` ago, with two R150 items
  // (subtotal R300, delivery R90, total R390). Returns { id, items: [id, id] }.
  async function deliveredOrder({ deliveredAgo = '1 day', category = 'Dresses', name = 'Linen dress' } = {}) {
    n += 1;
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, total, status, payment_status, payment_method,
                           delivered_at, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, pickup_address, dropoff_address)
       VALUES ($1, $2, $3, 300.00, 90.00, 390.00, 'delivered', 'paid', 'card',
               NOW() - $4::interval, $5, $6, $7, $8, 'Store', 'Home')`,
      [id, userId, `${tag}-${n}`, deliveredAgo, STORE.lat, STORE.lng, NEAR.lat, NEAR.lng],
    );
    await pool.query(
      `INSERT INTO payments (order_id, user_id, amount, method, provider, provider_transaction_id, status, type)
       VALUES ($1, $2, 390.00, 'card', 'paystack', $3, 'paid', 'store')`,
      [id, userId, String(3000000 + Math.floor(Math.random() * 6999999))],
    );
    // Inactive, so it never shows in the shop; it gives the item its category.
    const inv = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, is_active)
       VALUES ($1, $2, 150.00, false) RETURNING id`,
      [`${tag} ${name}`, category],
    );
    const productId = String(inv.rows[0].id);
    const items = [];
    for (let i = 0; i < 2; i += 1) {
      const r = await pool.query(
        `INSERT INTO order_items (order_id, product_id, product_name, size, quantity, unit_price, total_price)
         VALUES ($1, $2, $3, 'M', 1, 150.00, 150.00) RETURNING id`,
        [id, productId, `${name} ${i + 1}`],
      );
      items.push(r.rows[0].id);
    }
    orderIds.push(id);
    return { id, items };
  }

  const res = () => {
    const r = { statusCode: 200, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  };
  const req = (orderId, body, files = []) => ({
    params: { orderId }, body, files, userId, app: { get: () => null },
  });

  // The admin's "Approve collection", then the driver brings the item back.
  async function collected(returnId) {
    const approved = await Return.approveReturn(returnId, adminId);
    await pool.query("UPDATE orders SET status = 'completed' WHERE id = $1", [approved.returnOrder.id]);
    return approved;
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Return = require('../../src/models/Return');
    ReturnController = require('../../src/controllers/returnController');
    returnsSchema = require('../../src/services/returnsSchema');
    paystackService = require('../../src/services/paystackService');
    s3Service = require('../../src/services/s3Service');
    ({ applyMigrationFile } = require('../../src/db/migrationFile'));
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    userId = u.rows[0].id;
  });

  beforeEach(() => {
    returnsSchema.resetReturnsSchemaCache();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    let k = 0;
    jest.spyOn(paystackService, 'refundTransaction').mockImplementation(async () => {
      k += 1;
      return { status: true, data: { id: `rf_${tag}_${k}_${crypto.randomBytes(3).toString('hex')}` } };
    });
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    // Never leave the shared test database without v46.
    if ((await columnCount().catch(() => 7)) !== 7) await applyV46().catch(() => {});
    // ...and any later migration a failure left stepped back (v47 needs v46).
    for (const later of LATER) {
      const recorded = await pool.query('SELECT 1 FROM public.schema_migrations_ledger WHERE version = $1', [later.version]).catch(() => ({ rows: [1] }));
      if (!recorded.rows.length) {
        const client = await pool.connect();
        try { await applyMigrationFile(client, later.file); } catch (_) { /* reported by the failing test */ } finally { client.release(); }
      }
    }
    returnsSchema.resetReturnsSchemaCache();
    const returnOrders = (await pool.query(
      'SELECT id FROM orders WHERE parent_order_id = ANY($1::uuid[])', [orderIds],
    ).catch(() => ({ rows: [] }))).rows.map((r) => r.id);
    for (const sql of [
      'DELETE FROM return_request_items WHERE return_id IN (SELECT id FROM return_requests WHERE order_id = ANY($1::uuid[]))',
      'DELETE FROM return_requests WHERE order_id = ANY($1::uuid[])',
      'DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])',
      'DELETE FROM payments WHERE order_id = ANY($1::uuid[])',
      'DELETE FROM order_items WHERE order_id = ANY($1::uuid[])',
    ]) {
      await pool.query(sql, [orderIds]).catch(() => {});
    }
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [returnOrders]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderIds]).catch(() => {});
    await pool.query('DELETE FROM flash_inventory WHERE product_name LIKE $1', [`${tag}%`]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
  });

  let oldReturnId;

  test('before v46: the rollback removes the columns, and the backend sees it', async () => {
    expect(await columnCount()).toBe(7);
    await rollbackV46();
    expect(await columnCount()).toBe(0);
    expect(await returnsSchema.hasReturnsPolicyColumns()).toBe(false);
  });

  test('before v46: the pre-v46 flow works unchanged (R100 flat fee, 48 hours after delivery)', async () => {
    const o = await deliveredOrder({ deliveredAgo: '3 days' });
    const r = res();
    await ReturnController.requestReturn(req(o.id, {
      items: [{ order_item_id: o.items[0], quantity_returned: 1 }, { order_item_id: o.items[1], quantity_returned: 1 }],
      reason: 'Too big',
    }), r);
    expect(r.statusCode).toBe(201);
    expect(Number(r.body.returnRequest.fee_amount)).toBe(100);
    expect(Number(r.body.returnRequest.refund_amount)).toBe(200);
    expect(r.body.returnRequest.return_type).toBeUndefined();
    oldReturnId = r.body.returnRequest.id;
  });

  test('before v46: a new-style request gets 503 RETURNS_UPGRADING; nothing uploaded or written', async () => {
    const o = await deliveredOrder();
    const r = res();
    await ReturnController.requestReturn(req(o.id, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mimetype: 'image/jpeg', originalname: 'a.jpg' }]), r);
    expect(r.statusCode).toBe(503);
    expect(r.body.code).toBe('RETURNS_UPGRADING');
    expect(s3Service.uploadFile).not.toHaveBeenCalled();
    expect((await pool.query('SELECT count(*)::int AS n FROM return_requests WHERE order_id = $1', [o.id])).rows[0].n).toBe(0);
  });

  test('before v46: the options quote says not available, and a decision is refused', async () => {
    const o = await deliveredOrder();
    const quote = await Return.getReturnOptions(o.id, userId);
    expect(quote.available).toBe(false);
    await expect(Return.decideAfterInspection(oldReturnId, { decision: 'approve', adminId }))
      .rejects.toMatchObject({ status: 409 });
  });

  test('after v46: applied again with the same bytes; the pre-v46 return is untouched', async () => {
    const before = (await pool.query('SELECT * FROM return_requests WHERE id = $1', [oldReturnId])).rows[0];
    await applyV46();
    returnsSchema.resetReturnsSchemaCache();
    expect(await columnCount()).toBe(7);
    expect(await returnsSchema.hasReturnsPolicyColumns()).toBe(true);
    const after = (await pool.query('SELECT * FROM return_requests WHERE id = $1', [oldReturnId])).rows[0];
    for (const k of Object.keys(before)) expect(after[k]).toEqual(before[k]);
    expect(after).toMatchObject({
      return_type: null, resolution: null, photo_keys: [], conditions_confirmed: false,
      inspection_notes: null, inspected_at: null, inspected_by: null,
    });
    const ledger = await pool.query("SELECT sha256 FROM schema_migrations_ledger WHERE version = 'v46'");
    expect(ledger.rows[0].sha256).toBe(require('../../src/db/migrationFile').readChecksums()[V46]);
  });

  test('after v46: a request without return_type gets 400 RETURN_TYPE_REQUIRED', async () => {
    const o = await deliveredOrder();
    const r = res();
    await ReturnController.requestReturn(req(o.id, { items: [{ order_item_id: o.items[0], quantity_returned: 1 }] }), r);
    expect(r.statusCode).toBe(400);
    expect(r.body.code).toBe('RETURN_TYPE_REQUIRED');
  });

  test('after v46: the quote shows the R90 collection fee and the windows before the customer confirms', async () => {
    const o = await deliveredOrder({ deliveredAgo: '2 days' });
    const quote = await Return.getReturnOptions(o.id, userId);
    expect(quote.available).toBe(true);
    expect(quote.alreadyRequested).toBeNull();
    expect(quote.deliveryFee).toBe(90);
    expect(quote.types.change_of_mind).toMatchObject({ allowed: true, collectionFee: 90, deliveryFeeRefunded: false, resolutions: ['refund'] });
    expect(quote.types.damaged).toMatchObject({ allowed: true, collectionFee: 0, deliveryFeeRefunded: true, photosRequired: true });
    expect(quote.items).toHaveLength(2);
    expect(quote.items[0]).toMatchObject({ unit_price: 150, changeOfMindExcluded: false });
  });

  test('after v46: change of mind past 7 days is refused; faulty is still open', async () => {
    const o = await deliveredOrder({ deliveredAgo: '8 days' });
    const quote = await Return.getReturnOptions(o.id, userId);
    expect(quote.types.change_of_mind.allowed).toBe(false);
    expect(quote.types.faulty.allowed).toBe(true);
    await expect(Return.requestReturnV46(o.id, userId, {
      return_type: 'change_of_mind', conditions_confirmed: true, items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    })).rejects.toMatchObject({ status: 400 });
  });

  test('after v46: B3 hygiene exclusion blocks change of mind only (category from flash_inventory)', async () => {
    const o = await deliveredOrder({ category: 'Lingerie', name: 'Lace set' });
    const quote = await Return.getReturnOptions(o.id, userId);
    expect(quote.items[0].changeOfMindExcluded).toBe(true);
    await expect(Return.requestReturnV46(o.id, userId, {
      return_type: 'change_of_mind', conditions_confirmed: true, items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/hygiene/) });
    const ok = await Return.requestReturnV46(o.id, userId, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/p1`, resourceType: 'image' }]);
    expect(ok.return_type).toBe('damaged');
  });

  test('after v46: change of mind -> collected -> approved after inspection: R210 refunded through adminRefund', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'change_of_mind', conditions_confirmed: 'true', reason: 'Not my style',
      items: [{ order_item_id: o.items[0], quantity_returned: 1 }, { order_item_id: o.items[1], quantity_returned: 1 }],
    });
    expect(ret).toMatchObject({ return_type: 'change_of_mind', resolution: 'refund', conditions_confirmed: true });
    expect(Number(ret.fee_amount)).toBe(90);
    expect(Number(ret.refund_amount)).toBe(210);

    // Second request for the same order: one return per order.
    await expect(Return.requestReturnV46(o.id, userId, {
      return_type: 'faulty', resolution: 'repair', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/x`, resourceType: 'image' }])).rejects.toMatchObject({ status: 409 });

    // Not yet collected: refused.
    await Return.approveReturn(ret.id, adminId);
    await expect(Return.decideAfterInspection(ret.id, { decision: 'approve', adminId }))
      .rejects.toMatchObject({ status: 409 });
    await pool.query(
      "UPDATE orders SET status = 'completed' WHERE id = (SELECT return_order_id FROM return_requests WHERE id = $1)", [ret.id],
    );

    // The pre-v46 finalize path is refused for a Part B return.
    await expect(Return.finalizeRefund(ret.id, adminId)).rejects.toMatchObject({ status: 409 });

    const out = await Return.decideAfterInspection(ret.id, { decision: 'approve', notes: 'Tags on, unworn', adminId });
    expect(out.status).toBe('refunded');
    const refunds = (await pool.query('SELECT amount, status, reason FROM payment_refunds WHERE order_id = $1', [o.id])).rows;
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(210);
    expect(refunds[0].reason).toMatch(/Return \(change_of_mind\) approved after inspection/);
    const row = (await pool.query('SELECT status, inspection_notes, inspected_by FROM return_requests WHERE id = $1', [ret.id])).rows[0];
    expect(row).toEqual({ status: 'refunded', inspection_notes: 'Tags on, unworn', inspected_by: adminId });

    // Decided once only.
    await expect(Return.decideAfterInspection(ret.id, { decision: 'approve', adminId }))
      .rejects.toMatchObject({ status: 409 });
  });

  test('after v46: damaged, asking for a refund: items plus the delivery fee (R240), no collection fee', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/d1`, resourceType: 'image' }]);
    expect(Number(ret.fee_amount)).toBe(0);
    expect(Number(ret.refund_amount)).toBe(240);
    expect(ret.photo_keys).toEqual([{ publicId: `${tag}/d1`, resourceType: 'image' }]);
    await collected(ret.id);
    const out = await Return.decideAfterInspection(ret.id, { decision: 'approve', adminId });
    expect(out.status).toBe('refunded');
    const refunds = (await pool.query('SELECT amount FROM payment_refunds WHERE order_id = $1', [o.id])).rows;
    expect(refunds.map((x) => Number(x.amount))).toEqual([240]);
  });

  test('after v46: wrong item, asking for a replacement: approved with no money moved', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'wrong_item', resolution: 'replacement', items: [{ order_item_id: o.items[1], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/w1`, resourceType: 'image' }]);
    await collected(ret.id);
    const out = await Return.decideAfterInspection(ret.id, { decision: 'approve', adminId });
    expect(out.status).toBe('replacement_approved');
    expect((await pool.query('SELECT count(*)::int AS n FROM payment_refunds WHERE order_id = $1', [o.id])).rows[0].n).toBe(0);
  });

  test('after v46: faulty, rejected after inspection: the reason is recorded, no money moved', async () => {
    const o = await deliveredOrder({ deliveredAgo: '40 days' });
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'faulty', resolution: 'repair', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/f1`, resourceType: 'image' }]);
    await collected(ret.id);
    await expect(Return.decideAfterInspection(ret.id, { decision: 'reject', adminId })).rejects.toMatchObject({ status: 400 });
    const out = await Return.decideAfterInspection(ret.id, { decision: 'reject', notes: 'Wear and tear, not a fault', adminId });
    expect(out.status).toBe('rejected');
    const row = (await pool.query('SELECT status, rejection_reason, rejected_by FROM return_requests WHERE id = $1', [ret.id])).rows[0];
    expect(row).toEqual({ status: 'rejected', rejection_reason: 'Wear and tear, not a fault', rejected_by: adminId });
    expect((await pool.query('SELECT count(*)::int AS n FROM payment_refunds WHERE order_id = $1', [o.id])).rows[0].n).toBe(0);
  });

  test('after v46: the database CHECK refuses combinations the Terms do not allow', async () => {
    const o = await deliveredOrder();
    const bad = [
      ['change_of_mind', 'replacement', '[]'],
      ['damaged', 'repair', '[]'],
      ['other', null, '[]'],
      ['faulty', 'repair', '{}'],
      [null, 'repair', '[]'], // review of #109: no NULL CHECK result for an untyped row
      [null, 'refund', '[]'],
    ];
    for (const [type, resolution, photos] of bad) {
      await expect(pool.query(
        `INSERT INTO return_requests (order_id, user_id, fee_amount, refund_amount, return_type, resolution, photo_keys)
         VALUES ($1, $2, 0, 0, $3, $4, $5::jsonb)`,
        [o.id, userId, type, resolution, photos],
      )).rejects.toMatchObject({ code: '23514' });
    }
  });

  test('after v46: a decision interrupted after the refund was sent is settled from that refund, never refunded twice', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/s1`, resourceType: 'image' }]);
    await collected(ret.id);
    await Return.decideAfterInspection(ret.id, { decision: 'approve', adminId });
    // As if the server stopped before recording the outcome, three minutes ago.
    await pool.query(
      "UPDATE return_requests SET status = 'refunding', inspected_at = NOW() - INTERVAL '3 minutes' WHERE id = $1", [ret.id],
    );
    await pool.query(
      "UPDATE payment_refunds SET created_at = NOW() - INTERVAL '2 minutes' WHERE order_id = $1", [o.id],
    );
    const out = await Return.decideAfterInspection(ret.id, { decision: 'approve', adminId });
    expect(out).toMatchObject({ status: 'refunded', recovered: true });
    expect((await pool.query('SELECT count(*)::int AS n FROM payment_refunds WHERE order_id = $1', [o.id])).rows[0].n).toBe(1);
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
  });

  test('after v46: interrupted before any refund was made: back to approved, to decide again', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'wrong_item', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/s2`, resourceType: 'image' }]);
    await collected(ret.id);
    await pool.query(
      "UPDATE return_requests SET status = 'refunding', inspected_at = NOW() - INTERVAL '3 minutes' WHERE id = $1", [ret.id],
    );
    const out = await Return.decideAfterInspection(ret.id, { decision: 'approve', adminId });
    expect(out).toMatchObject({ status: 'approved', recovered: true });
    expect(paystackService.refundTransaction).not.toHaveBeenCalled();
    const again = await Return.decideAfterInspection(ret.id, { decision: 'approve', adminId });
    expect(again.status).toBe('refunded');
    expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
  });

  test('after v46 (second review): a Part B return is rejected only before collection, with a reason', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/r1`, resourceType: 'image' }]);
    await expect(Return.rejectReturn(ret.id, adminId, '', { defaultReason: 'Rejected via admin panel' }))
      .rejects.toMatchObject({ status: 400 });
    const r = await Return.rejectReturn(ret.id, adminId, 'Photos show wear, not damage');
    expect(r).toMatchObject({ status: 'rejected', rejection_reason: 'Photos show wear, not damage', rejected_by: adminId });

    const o2 = await deliveredOrder();
    const ret2 = await Return.requestReturnV46(o2.id, userId, {
      return_type: 'wrong_item', resolution: 'replacement', items: [{ order_item_id: o2.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/r2`, resourceType: 'image' }]);
    await Return.approveReturn(ret2.id, adminId);
    await expect(Return.rejectReturn(ret2.id, adminId, 'too late'))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Decide after inspection/) });
    expect((await pool.query('SELECT status FROM return_requests WHERE id = $1', [ret2.id])).rows[0].status).toBe('approved');
  });

  test('after v46 (FI-155): damaged reported 7 months after delivery is accepted and flagged; faulty is refused', async () => {
    const o = await deliveredOrder({ deliveredAgo: '7 months' });
    const quote = await Return.getReturnOptions(o.id, userId);
    expect(quote.types.damaged).toMatchObject({ allowed: true, reportedLate: true, deadline: null });
    expect(quote.types.faulty.allowed).toBe(false);
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/late`, resourceType: 'image' }]);
    expect(ret.reportedLate).toBe(true);
  });

  test('after v46 (second review): recovery while another session holds the order lock leaves the return alone', async () => {
    const o = await deliveredOrder();
    const ret = await Return.requestReturnV46(o.id, userId, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: o.items[0], quantity_returned: 1 }],
    }, [{ publicId: `${tag}/lk`, resourceType: 'image' }]);
    await collected(ret.id);
    await pool.query(
      "UPDATE return_requests SET status = 'refunding', inspected_at = NOW() - INTERVAL '3 minutes' WHERE id = $1", [ret.id],
    );
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [o.id]);
      await expect(Return.decideAfterInspection(ret.id, { decision: 'approve', adminId }))
        .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/still being sent/) });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await pool.query('SELECT status FROM return_requests WHERE id = $1', [ret.id])).rows[0].status).toBe('refunding');
    expect(paystackService.refundTransaction).not.toHaveBeenCalled();
  });

  test('after v46: the pre-v46 return can still be finalized the old way', async () => {
    await collected(oldReturnId);
    const out = await Return.finalizeRefund(oldReturnId, adminId);
    expect(out.status).toBe('refunded');
  });
});
