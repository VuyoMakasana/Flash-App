'use strict';
/**
 * tests/unit/returnsTermsPartB.test.js
 *
 * PR G2 (#108): returns per the live Terms, Part B.
 *   - the pure rules (returnPolicy.js): windows, remedies, photos, B3, fee,
 *     refund amounts (B4);
 *   - the v46 check (returnsSchema.js) and the deploy-order rule: before v46
 *     the pre-v46 flow runs unchanged and a new-style request is refused
 *     (never charged the old way); after v46 the new flow runs;
 *   - the request and the inspection decision in the Return model.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/s3Service', () => ({
  uploadFile: jest.fn(async () => ({ publicId: 'returns/p1', resourceType: 'image' })),
  deleteFile: jest.fn().mockResolvedValue(),
}));
jest.mock('../../src/models/AdminAction', () => ({ log: jest.fn().mockResolvedValue() }));
jest.mock('../../src/services/notificationService', () => ({ notifyUserReturnUpdate: jest.fn().mockResolvedValue() }));

const pool = require('../../src/config/database');
const policy = require('../../src/services/returnPolicy');
const schema = require('../../src/services/returnsSchema');
const Return = require('../../src/models/Return');
const ReturnController = require('../../src/controllers/returnController');
const RefundService = require('../../src/services/refundService');
const s3 = require('../../src/services/s3Service');

const ORDER = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

beforeEach(() => {
  jest.clearAllMocks();
  schema.resetReturnsSchemaCache();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// ─── the pure rules ────────────────────────────────────────────────────────
describe('Terms Part B rules', () => {
  const open = { changeOfMindOpen: true, claimOpen: true, reportedSoon: true };

  test('change of mind: open for 7 days after delivery, then closed', () => {
    expect(policy.eligibility('change_of_mind', open)).toEqual({ allowed: true });
    expect(policy.eligibility('change_of_mind', { ...open, changeOfMindOpen: false }))
      .toEqual({ allowed: false, reason: expect.stringMatching(/7 days/) });
  });

  test('faulty: open for 6 months, then closed', () => {
    expect(policy.eligibility('faulty', open).allowed).toBe(true);
    expect(policy.eligibility('faulty', { ...open, changeOfMindOpen: false }).allowed).toBe(true);
    expect(policy.eligibility('faulty', { ...open, claimOpen: false })).toEqual({ allowed: false, reason: expect.stringMatching(/6 months/) });
  });

  test('wrong or damaged (FI-155): no outer limit; after 6 months still accepted, flagged as reported late', () => {
    for (const t of ['wrong_item', 'damaged']) {
      expect(policy.eligibility(t, open).allowed).toBe(true);
      expect(policy.eligibility(t, { ...open, changeOfMindOpen: false, claimOpen: false, reportedSoon: false }))
        .toEqual({ allowed: true, reportedLate: true });
    }
  });

  test('wrong or damaged after 48 hours: still accepted, flagged as reported late; faulty is never flagged', () => {
    const late = { ...open, reportedSoon: false };
    expect(policy.eligibility('wrong_item', late)).toEqual({ allowed: true, reportedLate: true });
    expect(policy.eligibility('damaged', late)).toEqual({ allowed: true, reportedLate: true });
    expect(policy.eligibility('faulty', late)).toEqual({ allowed: true, reportedLate: false });
  });

  test('remedies: change of mind refund only; wrong/damaged refund or replacement; faulty repair, replacement or refund', () => {
    expect(policy.resolutionAllowed('change_of_mind', 'refund')).toBe(true);
    expect(policy.resolutionAllowed('change_of_mind', 'replacement')).toBe(false);
    expect(policy.resolutionAllowed('wrong_item', 'replacement')).toBe(true);
    expect(policy.resolutionAllowed('damaged', 'repair')).toBe(false);
    expect(policy.resolutionAllowed('faulty', 'repair')).toBe(true);
    expect(policy.resolutionAllowed('faulty', 'store_credit')).toBe(false);
  });

  test('photos: required for wrong, damaged and faulty; not for a change of mind', () => {
    expect(policy.PHOTOS_REQUIRED).toEqual({ change_of_mind: false, wrong_item: true, damaged: true, faulty: true });
    expect(policy.MAX_PHOTOS).toBe(5);
  });

  test('collection fee: the distance fee for a change of mind; nothing otherwise (Flash pays)', () => {
    expect(policy.collectionFeeFor('change_of_mind', 180)).toBe(180);
    for (const t of ['wrong_item', 'damaged', 'faulty']) expect(policy.collectionFeeFor(t, 180)).toBe(0);
  });

  test('B4 refund amounts', () => {
    // change of mind: items less the collection fee; the delivery fee is not refunded
    expect(policy.refundAmountFor({ type: 'change_of_mind', resolution: 'refund', itemsSubtotal: 400, deliveryFee: 90, collectionFee: 90 })).toBe(310);
    // wrong / damaged / faulty, refund: items plus the delivery fee
    expect(policy.refundAmountFor({ type: 'damaged', resolution: 'refund', itemsSubtotal: 400, deliveryFee: 90, collectionFee: 0 })).toBe(490);
    expect(policy.refundAmountFor({ type: 'faulty', resolution: 'refund', itemsSubtotal: 99.99, deliveryFee: 180, collectionFee: 0 })).toBe(279.99);
    // replacement or repair: no money
    expect(policy.refundAmountFor({ type: 'faulty', resolution: 'repair', itemsSubtotal: 400, deliveryFee: 90, collectionFee: 0 })).toBe(0);
    expect(policy.refundAmountFor({ type: 'wrong_item', resolution: 'replacement', itemsSubtotal: 400, deliveryFee: 90, collectionFee: 0 })).toBe(0);
  });

  test.each([
    ['Lace Bralette', true, null],
    ['Classic Briefs 3-pack', true, null],
    ['Gold Hoop Earrings', true, null],
    ['Boxer Shorts', true, null],
    ['Brave Hoodie', false, null],
    ['Boxer Graphic Tee', false, null],
    ['Tailored Chino', false, null],
    ['Bikini Top', false, /hygiene strip/],
    ['Eau de Parfum', false, /unopened/],
    ['Personalised Hoodie', false, /instructions/],
  ])('B3: %s', (name, excluded, note) => {
    const h = policy.hygieneFor({ product_name: name });
    expect(h.excluded).toBe(excluded);
    if (note) expect(h.note).toMatch(note); else expect(h.note).toBeNull();
  });

  test('B3 also reads the product category', () => {
    expect(policy.hygieneFor({ product_name: 'Comfort Set', category: 'Underwear' }).excluded).toBe(true);
  });
});

// ─── is v46 applied? ───────────────────────────────────────────────────────
describe('the v46 check', () => {
  test('all seven columns present: applied; cached for a minute', async () => {
    pool.query = jest.fn().mockResolvedValue({ rows: [{ n: 7 }] });
    expect(await schema.hasReturnsPolicyColumns({ now: 1000 })).toBe(true);
    expect(await schema.hasReturnsPolicyColumns({ now: 1000 + 30000 })).toBe(true);
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toMatch(/pg_attribute/);
    expect(pool.query.mock.calls[0][0]).not.toMatch(/information_schema/);
  });

  test('re-checked after a minute (so step E or a rollback is picked up with no restart)', async () => {
    pool.query = jest.fn().mockResolvedValueOnce({ rows: [{ n: 0 }] }).mockResolvedValueOnce({ rows: [{ n: 7 }] });
    expect(await schema.hasReturnsPolicyColumns({ now: 0 })).toBe(false);
    expect(await schema.hasReturnsPolicyColumns({ now: schema.CACHE_MS + 1 })).toBe(true);
  });

  test('a partial set is not applied; a failing check falls back to the old flow and is retried', async () => {
    pool.query = jest.fn().mockResolvedValueOnce({ rows: [{ n: 3 }] });
    expect(await schema.hasReturnsPolicyColumns({ now: 0 })).toBe(false);
    schema.resetReturnsSchemaCache();
    pool.query = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce({ rows: [{ n: 7 }] });
    expect(await schema.hasReturnsPolicyColumns({ now: 0 })).toBe(false);
    expect(await schema.hasReturnsPolicyColumns({ now: 1 })).toBe(true);
  });
});

// ─── deploy order: before and after v46 ────────────────────────────────────
function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}
const req = (body, files = []) => ({ params: { orderId: ORDER }, userId: USER, body, files, app: { get: () => null } });

describe('before v46 is applied', () => {
  beforeEach(() => jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(false));

  test('a request without return_type runs the pre-v46 flow, unchanged', async () => {
    const legacy = jest.spyOn(Return, 'requestReturn').mockResolvedValue({ id: 'r-1' });
    const v46 = jest.spyOn(Return, 'requestReturnV46');
    const r = res();
    await ReturnController.requestReturn(req({ items: [{ order_item_id: 'oi-1', quantity_returned: 1 }], reason: 'x' }), r);
    expect(legacy).toHaveBeenCalledWith(ORDER, USER, [{ order_item_id: 'oi-1', quantity_returned: 1 }], 'x', null);
    expect(v46).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(201);
  });

  test('a new-style request is refused with a clear message, and nothing is uploaded or written', async () => {
    const legacy = jest.spyOn(Return, 'requestReturn');
    const v46 = jest.spyOn(Return, 'requestReturnV46');
    const r = res();
    await ReturnController.requestReturn(req({ return_type: 'damaged', resolution: 'refund' }, [{ buffer: JPG }]), r);
    expect(r.status).toHaveBeenCalledWith(503);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'RETURNS_UPGRADING' }));
    expect(legacy).not.toHaveBeenCalled();
    expect(v46).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  test('the inspection decision is refused until v46 is applied', async () => {
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/v46/) });
  });
});

describe('after v46 is applied', () => {
  beforeEach(() => jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true));

  test('a request without return_type is refused (the app always sends one)', async () => {
    const legacy = jest.spyOn(Return, 'requestReturn');
    const r = res();
    await ReturnController.requestReturn(req({ items: [] }), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'RETURN_TYPE_REQUIRED' }));
    expect(legacy).not.toHaveBeenCalled();
  });

  test('photos: ownership is checked before uploading; items arrive as a JSON string in multipart', async () => {
    const order = jest.spyOn(Return, 'loadOrderForReturn').mockResolvedValue({});
    const v46 = jest.spyOn(Return, 'requestReturnV46').mockResolvedValue({ id: 'r-2' });
    const r = res();
    await ReturnController.requestReturn(req({
      return_type: 'damaged', resolution: 'refund', items: JSON.stringify([{ order_item_id: 'oi-1', quantity_returned: 1 }]),
    }, [{ buffer: JPG }]), r);
    expect(order.mock.invocationCallOrder[0]).toBeLessThan(s3.uploadFile.mock.invocationCallOrder[0]);
    expect(v46).toHaveBeenCalledWith(ORDER, USER, expect.objectContaining({
      items: [{ order_item_id: 'oi-1', quantity_returned: 1 }],
    }), [{ publicId: 'returns/p1', resourceType: 'image' }], null);
    expect(r.status).toHaveBeenCalledWith(201);
  });

  test('a photo whose bytes are not a real JPG or PNG is refused before anything happens', async () => {
    const order = jest.spyOn(Return, 'loadOrderForReturn');
    const r = res();
    await ReturnController.requestReturn(req({ return_type: 'damaged' }, [{ buffer: Buffer.from('<?php echo 1; ?>') }]), r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(order).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  test('not the customer\'s order: refused before any upload', async () => {
    jest.spyOn(Return, 'loadOrderForReturn').mockRejectedValue(Object.assign(new Error('Not your order'), { status: 403 }));
    const r = res();
    await ReturnController.requestReturn(req({ return_type: 'damaged' }, [{ buffer: JPG }]), r);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  test('if the request is refused after uploading, the uploaded photos are deleted', async () => {
    jest.spyOn(Return, 'loadOrderForReturn').mockResolvedValue({});
    jest.spyOn(Return, 'requestReturnV46').mockRejectedValue(Object.assign(new Error('Return already requested'), { status: 409 }));
    const r = res();
    await ReturnController.requestReturn(req({ return_type: 'damaged', items: '[]' }, [{ buffer: JPG }]), r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(s3.deleteFile).toHaveBeenCalledWith('returns/p1', 'image');
  });
});

// ─── the request in the model ──────────────────────────────────────────────
// A fake transaction client: the order (with the Postgres-computed windows)
// and its items. 400 of items, R90 delivery fee, inside the 5 km radius.
function setupRequest({ windows = {}, items, existing = false } = {}) {
  const calls = [];
  const order = {
    id: ORDER, user_id: USER, status: 'completed', delivered_at: new Date(), delivery_fee: '90.00',
    pickup_lat: -33.88, pickup_lng: 25.58, dropoff_lat: -33.89, dropoff_lng: 25.59,
    change_of_mind_open: true, claim_open: true, reported_soon: true, ...windows,
  };
  const rows = items || [
    { id: 'oi-1', quantity: 2, unit_price: '150.00', product_name: 'Classic Tee', category: 'Men' },
    { id: 'oi-2', quantity: 1, unit_price: '100.00', product_name: 'Lace Bralette', category: 'Women' },
  ];
  const client = {
    query: jest.fn(async (sql, params) => {
      const s = String(sql); calls.push([s, params]);
      if (/FROM orders o WHERE o.id/.test(s)) return { rows: [order] };
      if (/FROM order_items oi/.test(s)) return { rows };
      if (/INSERT INTO return_requests/.test(s)) return { rows: existing ? [] : [{ id: 'ret-1', order_id: ORDER }] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect = jest.fn().mockResolvedValue(client);
  return calls;
}
const insertParams = (calls) => calls.find(([s]) => /INSERT INTO return_requests/.test(s))[1];

describe('Return.requestReturnV46', () => {
  test('change of mind: fee = the delivery-fee calculation, refund = items less the fee, delivery fee kept', async () => {
    const calls = setupRequest();
    await Return.requestReturnV46(ORDER, USER, {
      return_type: 'change_of_mind', conditions_confirmed: 'true', items: [{ order_item_id: 'oi-1', quantity_returned: 2 }],
    });
    // order_id, user_id, reason, fee_amount, refund_amount, return_type, resolution, photo_keys, conditions_confirmed
    expect(insertParams(calls)).toEqual([ORDER, USER, null, 90, 210, 'change_of_mind', 'refund', '[]', true]);
  });

  test('change of mind: refused after 7 days', async () => {
    setupRequest({ windows: { change_of_mind_open: false } });
    await expect(Return.requestReturnV46(ORDER, USER, { return_type: 'change_of_mind', conditions_confirmed: true, items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/7 days/) });
  });

  test('change of mind: the B2 conditions must be confirmed', async () => {
    setupRequest();
    await expect(Return.requestReturnV46(ORDER, USER, { return_type: 'change_of_mind', items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }))
      .rejects.toThrow(/unworn/);
  });

  test('change of mind: a B3 item (underwear) is refused; the same item reported damaged is accepted', async () => {
    setupRequest();
    await expect(Return.requestReturnV46(ORDER, USER, { return_type: 'change_of_mind', conditions_confirmed: true, items: [{ order_item_id: 'oi-2', quantity_returned: 1 }] }))
      .rejects.toThrow(/can't be returned for a change of mind/);
    const calls = setupRequest();
    await Return.requestReturnV46(ORDER, USER, { return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: 'oi-2', quantity_returned: 1 }] }, [{ publicId: 'p', resourceType: 'image' }]);
    expect(insertParams(calls)[5]).toBe('damaged');
  });

  test('change of mind: items must be worth more than the collection fee', async () => {
    setupRequest({ items: [{ id: 'oi-9', quantity: 1, unit_price: '80.00', product_name: 'Socks', category: 'Men' }] });
    await expect(Return.requestReturnV46(ORDER, USER, { return_type: 'change_of_mind', conditions_confirmed: true, items: [{ order_item_id: 'oi-9', quantity_returned: 1 }] }))
      .rejects.toThrow(/more than the R90\.00 collection fee/);
  });

  test('damaged, refund: no fee, refund = items + the delivery fee, photos stored', async () => {
    const calls = setupRequest();
    const photos = [{ publicId: 'returns/a', resourceType: 'image' }];
    await Return.requestReturnV46(ORDER, USER, { return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }, photos);
    const p = insertParams(calls);
    expect(p.slice(3, 9)).toEqual([0, 240, 'damaged', 'refund', JSON.stringify(photos), false]);
  });

  test('faulty, repair: accepted up to 6 months, no money', async () => {
    const calls = setupRequest({ windows: { change_of_mind_open: false, reported_soon: false } });
    const r = await Return.requestReturnV46(ORDER, USER, { return_type: 'faulty', resolution: 'repair', items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }, [{ publicId: 'p', resourceType: 'image' }]);
    expect(insertParams(calls).slice(3, 7)).toEqual([0, 0, 'faulty', 'repair']);
    expect(r.reportedLate).toBe(false);
  });

  test('faulty: refused after 6 months', async () => {
    setupRequest({ windows: { change_of_mind_open: false, claim_open: false } });
    await expect(Return.requestReturnV46(ORDER, USER, { return_type: 'faulty', resolution: 'refund', items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }, [{ publicId: 'p', resourceType: 'image' }]))
      .rejects.toThrow(/6 months/);
  });

  test('wrong item after 48 hours: accepted and flagged as reported late', async () => {
    setupRequest({ windows: { reported_soon: false } });
    const r = await Return.requestReturnV46(ORDER, USER, { return_type: 'wrong_item', resolution: 'replacement', items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }, [{ publicId: 'p', resourceType: 'image' }]);
    expect(r.reportedLate).toBe(true);
  });

  test.each([
    ['no photo for a damaged item', { return_type: 'damaged', resolution: 'refund' }, [], /photo/],
    ['too many photos', { return_type: 'damaged', resolution: 'refund' }, Array(6).fill({ publicId: 'p' }), /at most 5/],
    ['a repair for a wrong item', { return_type: 'wrong_item', resolution: 'repair' }, [{ publicId: 'p' }], /refund, replacement/],
    ['an unknown reason', { return_type: 'meh' }, [], /Choose why/],
  ])('%s: refused before the database is touched', async (_l, input, photos, msg) => {
    pool.connect = jest.fn();
    await expect(Return.requestReturnV46(ORDER, USER, { ...input, items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }, photos)).rejects.toThrow(msg);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('a second return on the same order: 409 (one return per order)', async () => {
    setupRequest({ existing: true });
    await expect(Return.requestReturnV46(ORDER, USER, { return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: 'oi-1', quantity_returned: 1 }] }, [{ publicId: 'p' }]))
      .rejects.toMatchObject({ status: 409 });
  });
});

// ─── the decision after inspection ─────────────────────────────────────────
function setupDecision(ret) {
  const calls = [];
  const client = {
    query: jest.fn(async (sql, params) => {
      const s = String(sql); calls.push([s, params]);
      if (/FROM return_requests rr/.test(s)) return { rows: ret ? [{ ...ret }] : [] };
      if (/UPDATE return_requests/.test(s)) return { rows: [{ ...ret, status: params[1], rejection_reason: params[1] === 'rejected' ? params[2] : null }] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect = jest.fn().mockResolvedValue(client);
  pool.query = jest.fn(async (sql, params) => ({ rows: [{ ...ret, status: /status = 'refunded'/.test(String(sql)) ? 'refunded' : params?.[1] }] }));
  return calls;
}
const base = {
  id: 'ret-1', order_id: ORDER, user_id: USER, status: 'approved', return_order_status: 'completed',
  return_type: 'damaged', resolution: 'refund', refund_amount: '240.00', fee_amount: '0.00', order_delivery_fee: '90.00',
};

describe('Return.decideAfterInspection', () => {
  beforeEach(() => jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true));

  test('approve a refund: claimed under a lock, refunded through RefundService.adminRefund for the B4 amount', async () => {
    const calls = setupDecision(base);
    const spy = jest.spyOn(RefundService, 'adminRefund').mockResolvedValue({ id: 'pr-1', amount: '240.00' });
    const r = await Return.decideAfterInspection('ret-1', { decision: 'approve', notes: 'Torn seam confirmed', adminId: 'admin-1' });
    expect(calls.find(([s]) => /FROM return_requests rr/.test(s))[0]).toMatch(/FOR UPDATE OF rr/);
    expect(calls.find(([s]) => /UPDATE return_requests/.test(s))[1][1]).toBe('refunding');
    expect(spy).toHaveBeenCalledWith(ORDER, {
      parts: { goods: '150.00', delivery: '90.00', goodwill: '0.00' }, returnedGoods: 150, // FI-412
      reason: 'Return (damaged) approved after inspection: Torn seam confirmed', adminId: 'admin-1',
    });
    expect(r.status).toBe('refunded');
  });

  test('FI-412: a change of mind says all the goods came back, the collection fee included', async () => {
    setupDecision({ ...base, return_type: 'change_of_mind', refund_amount: '210.00', fee_amount: '90.00' });
    const spy = jest.spyOn(RefundService, 'adminRefund').mockResolvedValue({ id: 'pr-1' });
    await Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' });
    expect(spy.mock.calls[0][1]).toMatchObject({ parts: { goods: '210.00', delivery: '0.00', goodwill: '0.00' }, returnedGoods: 300 });
  });

  test.each([
    ['replacement', 'replacement_approved'],
    ['repair', 'repair_approved'],
  ])('approve a %s: no money moves', async (resolution, status) => {
    setupDecision({ ...base, return_type: 'faulty', resolution, refund_amount: '0.00' });
    const spy = jest.spyOn(RefundService, 'adminRefund');
    const r = await Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' });
    expect(r.status).toBe(status);
    expect(spy).not.toHaveBeenCalled();
  });

  test('reject: needs a reason (the customer is told), no money moves', async () => {
    await expect(Return.decideAfterInspection('ret-1', { decision: 'reject', notes: ' ', adminId: 'a' })).rejects.toThrow(/why/);
    setupDecision({ ...base, return_type: 'change_of_mind' });
    const spy = jest.spyOn(RefundService, 'adminRefund');
    const r = await Return.decideAfterInspection('ret-1', { decision: 'reject', notes: 'Worn, tags removed', adminId: 'a' });
    expect(r.status).toBe('rejected');
    expect(spy).not.toHaveBeenCalled();
  });

  test.each([
    ['not collected yet', { return_order_status: 'in_transit' }, /collected/],
    ['still waiting for collection approval', { status: 'requested', return_order_status: null }, /isn't waiting/],
    ['already decided', { status: 'refunded' }, /isn't waiting/],
    ['an old-flow return', { return_type: null }, /old flow/],
  ])('%s: refused, nothing changes', async (_l, change, msg) => {
    const calls = setupDecision({ ...base, ...change });
    const spy = jest.spyOn(RefundService, 'adminRefund');
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' })).rejects.toThrow(msg);
    expect(calls.some(([s]) => /UPDATE return_requests/.test(s))).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  test('the refund fails: the claim is released back to approved, so it can be decided again', async () => {
    setupDecision(base);
    jest.spyOn(RefundService, 'adminRefund').mockRejectedValue(new Error('Paystack down'));
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' })).rejects.toThrow('Paystack down');
    const release = pool.query.mock.calls.find(([s]) => /status = 'refunding'/.test(String(s)));
    expect(release[1]).toEqual(['ret-1', 'approved']);
  });

  test('Paystack accepted the refund but saving failed: the return counts as refunded (never refunded again)', async () => {
    setupDecision(base);
    jest.spyOn(RefundService, 'adminRefund').mockRejectedValue(Object.assign(new Error('accepted, not saved'), { code: 'REFUND_ACCEPTED_NOT_SAVED' }));
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' })).rejects.toThrow('accepted');
    const release = pool.query.mock.calls.find(([s]) => /status = 'refunding'/.test(String(s)));
    expect(release[1]).toEqual(['ret-1', 'refunded']);
  });

  test('the old finalize-refund path refuses a Terms Part B return', async () => {
    pool.query = jest.fn().mockResolvedValue({ rows: [{ ...base, return_order_status: 'completed' }] });
    const spy = jest.spyOn(RefundService, 'refundOrderPayment');
    await expect(Return.finalizeRefund('ret-1', 'a')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Decide after inspection/) });
    expect(spy).not.toHaveBeenCalled();
  });
});

// ─── review of #109 ───────────────────────────────────────────────────────
describe('review of #109', () => {
  const notifications = require('../../src/services/notificationService');
  const flush = () => new Promise((r) => setImmediate(r));

  test('the v46 check can fail closed for writers: { throwOnError } rethrows and caches nothing', async () => {
    pool.query = jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce({ rows: [{ n: 7 }] });
    await expect(schema.hasReturnsPolicyColumns({ now: 0, throwOnError: true })).rejects.toThrow('db down');
    expect(await schema.hasReturnsPolicyColumns({ now: 1, throwOnError: true })).toBe(true);
  });

  test('a request while the v46 check fails: 503, neither flow runs, nothing uploaded', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockRejectedValue(new Error('db down'));
    const legacy = jest.spyOn(Return, 'requestReturn');
    const v46 = jest.spyOn(Return, 'requestReturnV46');
    for (const body of [{ items: [] }, { return_type: 'damaged' }]) {
      const r = res();
      await ReturnController.requestReturn(req(body, [{ buffer: JPG }]), r);
      expect(r.status).toHaveBeenCalledWith(503);
      expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'RETURNS_UNAVAILABLE' }));
    }
    expect(legacy).not.toHaveBeenCalled();
    expect(v46).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  test('a photo that cannot be deleted after a failed request is logged with its storage id', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    jest.spyOn(Return, 'loadOrderForReturn').mockResolvedValue({});
    jest.spyOn(Return, 'requestReturnV46').mockRejectedValue(Object.assign(new Error('Return already requested'), { status: 409 }));
    s3.deleteFile.mockRejectedValueOnce(new Error('cloudinary down'));
    const r = res();
    await ReturnController.requestReturn(req({ return_type: 'damaged', resolution: 'refund', items: '[]' }, [{ buffer: JPG }]), r);
    await flush();
    expect(r.status).toHaveBeenCalledWith(409);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('returns/p1'), 'cloudinary down');
  });

  test.each(['1.5', '2abc', '', -1, 0, 1.5])('quantity %p is refused, never rounded', async (q) => {
    setupRequest();
    await expect(Return.requestReturnV46(ORDER, USER, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: 'oi-1', quantity_returned: q }],
    }, [{ publicId: 'p', resourceType: 'image' }])).rejects.toThrow(/positive whole number/);
  });

  test.each([2, '2', ' 2 '])('quantity %p is accepted as 2', async (q) => {
    const calls = setupRequest();
    await Return.requestReturnV46(ORDER, USER, {
      return_type: 'damaged', resolution: 'refund', items: [{ order_item_id: 'oi-1', quantity_returned: q }],
    }, [{ publicId: 'p', resourceType: 'image' }]);
    const item = calls.find(([s]) => /INSERT INTO return_request_items/.test(s))[1];
    expect(item[2]).toBe(2);
  });

  test('Paystack accepted the refund but saving failed: the customer is still told', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    setupDecision(base);
    jest.spyOn(RefundService, 'adminRefund').mockRejectedValue(Object.assign(new Error('accepted, not saved'), { code: 'REFUND_ACCEPTED_NOT_SAVED' }));
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' })).rejects.toThrow('accepted');
    await flush();
    expect(notifications.notifyUserReturnUpdate).toHaveBeenCalledWith(USER, ORDER, 'refunded', expect.any(String));
  });

  test('a push that never answers does not hold up the decision', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    setupDecision({ ...base, return_type: 'change_of_mind' });
    notifications.notifyUserReturnUpdate.mockImplementationOnce(() => new Promise(() => {}));
    const r = await Return.decideAfterInspection('ret-1', { decision: 'reject', notes: 'Worn', adminId: 'a' });
    expect(r.status).toBe('rejected');
  });

  // A return left in 'refunding' (the outcome was never recorded).
  function setupStuck({ stale = true, refund = null } = {}) {
    const ret = { ...base, status: 'refunding', inspected_at: new Date(0) };
    const calls = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        const s = String(sql); calls.push([s, params]);
        if (/FROM return_requests rr/.test(s)) return { rows: [{ ...ret }] };
        if (/AS stale/.test(s)) return { rows: [{ stale }] };
        if (/FROM payment_refunds/.test(s)) return { rows: refund ? [refund] : [] };
        if (/UPDATE return_requests/.test(s)) return { rows: [{ ...ret, status: params[1] }] };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    pool.connect = jest.fn().mockResolvedValue(client);
    return calls;
  }

  test.each([
    ['processing with the Paystack refund id', { status: 'processing', refund_reference: 'rf_1' }, 'refunded'],
    ['processing, accepted by Paystack (marker)', { status: 'processing', refund_reference: null, accepted_by_paystack: true }, 'refunded'],
    ['completed', { status: 'completed', refund_reference: 'rf_1' }, 'refunded'],
    ['failed', { status: 'failed', refund_reference: null }, 'approved'],
    ['none', null, 'approved'],
  ])('stuck in refunding, refund %s: settled to %p, never a second refund', async (_l, refundRow, next) => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    const calls = setupStuck({ refund: refundRow ? { id: 'pr-1', ...refundRow } : null });
    const spy = jest.spyOn(RefundService, 'adminRefund');
    const r = await Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' });
    expect(spy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ status: next, recovered: true });
    const look = calls.find(([s]) => /FROM payment_refunds/.test(s));
    expect(look[0]).toMatch(/approved after inspection/);
    expect(look[1]).toEqual([ORDER, new Date(0)]);
  });

  test('stuck in refunding, refund saved but never sent to Paystack: left as is (the sweep fails it), no second refund', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    const calls = setupStuck({ refund: { id: 'pr-1', status: 'processing', refund_reference: null, accepted_by_paystack: null } });
    const spy = jest.spyOn(RefundService, 'adminRefund');
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/hasn't reached Paystack/) });
    expect(calls.some(([s]) => /UPDATE return_requests/.test(s))).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  test('stuck in refunding for under two minutes: left alone (a decision may still be running)', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    const calls = setupStuck({ stale: false });
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/still being sent/) });
    expect(calls.some(([s]) => /UPDATE return_requests/.test(s))).toBe(false);
  });
});

// ─── second review of #109: reject, recovery race ─────────────────────────
describe('second review of #109: Return.rejectReturn', () => {
  const notifications = require('../../src/services/notificationService');
  const flush = () => new Promise((r) => setImmediate(r));

  function setupReject(ret) {
    const calls = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        const s = String(sql); calls.push([s, params]);
        if (/FROM return_requests WHERE id = \$1 FOR UPDATE/.test(s)) return { rows: [{ ...ret }] };
        if (/UPDATE return_requests/.test(s)) return { rows: [{ ...ret, status: 'rejected', rejection_reason: params[2] }] };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    pool.connect = jest.fn().mockResolvedValue(client);
    return calls;
  }
  const updateOf = (calls) => calls.find(([s]) => /UPDATE return_requests/.test(s));
  const legacy = { id: 'ret-1', order_id: ORDER, user_id: USER, return_type: null };
  const partB = { ...legacy, return_type: 'damaged', resolution: 'refund' };

  test.each(['requested', 'approved'])('a pre-v46 return (%s): unchanged, no reason needed, the panel default applies, no push', async (status) => {
    const calls = setupReject({ ...legacy, status });
    const r = await Return.rejectReturn('ret-1', 'admin-1', '', { defaultReason: 'Rejected via admin panel' });
    expect(r.status).toBe('rejected');
    expect(updateOf(calls)[1]).toEqual(['ret-1', 'admin-1', 'Rejected via admin panel']);
    await flush();
    expect(notifications.notifyUserReturnUpdate).not.toHaveBeenCalled();
  });

  test('a pre-v46 return through the API with no reason: saved with none, as before', async () => {
    const calls = setupReject({ ...legacy, status: 'approved' });
    await Return.rejectReturn('ret-1', 'admin-1', undefined);
    expect(updateOf(calls)[1]).toEqual(['ret-1', 'admin-1', null]);
  });

  test('a Part B return before collection: the reason is required (the panel default never stands in)', async () => {
    for (const reason of ['', '   ', undefined]) {
      const calls = setupReject({ ...partB, status: 'requested' });
      await expect(Return.rejectReturn('ret-1', 'admin-1', reason, { defaultReason: 'Rejected via admin panel' }))
        .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/why/) });
      expect(updateOf(calls)).toBeUndefined();
    }
  });

  test('a Part B return before collection, with a reason: rejected, and the customer is told why', async () => {
    const calls = setupReject({ ...partB, status: 'requested' });
    const r = await Return.rejectReturn('ret-1', 'admin-1', '  Outside the 7-day window  ');
    expect(r.status).toBe('rejected');
    expect(updateOf(calls)[1]).toEqual(['ret-1', 'admin-1', 'Outside the 7-day window']);
    await flush();
    expect(notifications.notifyUserReturnUpdate).toHaveBeenCalledWith(
      USER, ORDER, 'rejected', "Your return request wasn't approved: Outside the 7-day window",
    );
  });

  test('a Part B return sent for collection (approved): 409, use "Decide after inspection"; nothing changes', async () => {
    const calls = setupReject({ ...partB, status: 'approved' });
    await expect(Return.rejectReturn('ret-1', 'admin-1', 'Changed my mind'))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Decide after inspection/) });
    expect(updateOf(calls)).toBeUndefined();
    await flush();
    expect(notifications.notifyUserReturnUpdate).not.toHaveBeenCalled();
  });

  test('the API maps the Part B refusals: 409 when approved, 400 without a reason', async () => {
    setupReject({ ...partB, status: 'approved' });
    let r = res();
    await ReturnController.rejectReturn({ params: { returnId: 'ret-1' }, body: { rejectionReason: 'x' }, userId: 'admin-1' }, r);
    expect(r.status).toHaveBeenCalledWith(409);
    setupReject({ ...partB, status: 'requested' });
    r = res();
    await ReturnController.rejectReturn({ params: { returnId: 'ret-1' }, body: {}, userId: 'admin-1' }, r);
    expect(r.status).toHaveBeenCalledWith(400);
  });
});

describe('second review of #109: the recovery race', () => {
  beforeEach(() => jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true));

  test('recovery while the order is locked (a refund may still be committing): left as is, never read as "no refund"', async () => {
    const ret = { ...base, status: 'refunding', inspected_at: new Date(0) };
    const calls = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        const s = String(sql); calls.push([s, params]);
        if (/FROM return_requests rr/.test(s)) return { rows: [{ ...ret }] };
        if (/AS stale/.test(s)) return { rows: [{ stale: true }] };
        if (/FOR UPDATE NOWAIT/.test(s)) throw Object.assign(new Error('could not obtain lock'), { code: '55P03' });
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    pool.connect = jest.fn().mockResolvedValue(client);
    await expect(Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/still being sent/) });
    expect(calls.some(([s]) => /FROM payment_refunds/.test(s))).toBe(false);
    expect(calls.some(([s]) => /UPDATE return_requests/.test(s))).toBe(false);
  });

  test('the final "refunded" write never overwrites a decision saved meanwhile; it is logged as CRITICAL', async () => {
    setupDecision(base);
    pool.query = jest.fn(async (sql) => {
      const s = String(sql);
      if (/SET status = 'refunded'/.test(s)) return { rows: [] };
      if (/SELECT \* FROM return_requests/.test(s)) return { rows: [{ ...base, status: 'rejected' }] };
      return { rows: [] };
    });
    jest.spyOn(RefundService, 'adminRefund').mockResolvedValue({ id: 'pr-9' });
    const r = await Return.decideAfterInspection('ret-1', { decision: 'approve', adminId: 'a' });
    expect(r).toMatchObject({ status: 'rejected', superseded: true });
    expect(pool.query.mock.calls.find(([s]) => /SET status = 'refunded'/.test(String(s)))[0])
      .toMatch(/status IN \('refunding', 'approved'\)/);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/CRITICAL: refund pr-9 .* is now 'rejected'/));
  });
});

describe('second review of #109: wrong / damaged have no deadline in the quote (FI-155)', () => {
  test('only change of mind and faulty carry a deadline', async () => {
    jest.spyOn(schema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    const order = {
      id: ORDER, user_id: USER, status: 'completed', delivered_at: new Date(), delivery_fee: '90.00',
      change_of_mind_open: false, claim_open: false, reported_soon: false,
      change_of_mind_deadline: new Date(1), claim_deadline: new Date(2),
    };
    pool.query = jest.fn(async (sql) => {
      const s = String(sql);
      if (/FROM orders o WHERE o.id/.test(s)) return { rows: [order] };
      return { rows: [] };
    });
    const q = await Return.getReturnOptions(ORDER, USER);
    expect(q.types.change_of_mind).toMatchObject({ allowed: false, deadline: new Date(1) });
    expect(q.types.faulty).toMatchObject({ allowed: false, deadline: new Date(2) });
    for (const t of ['wrong_item', 'damaged']) expect(q.types[t]).toMatchObject({ allowed: true, reportedLate: true, deadline: null });
  });
});

describe('third review of #109: an item listed twice', () => {
  test('is refused with a 400 before anything is written (never counted twice)', async () => {
    const calls = setupRequest();
    await expect(Return.requestReturnV46(ORDER, USER, {
      return_type: 'damaged', resolution: 'refund',
      items: [{ order_item_id: 'oi-1', quantity_returned: 1 }, { order_item_id: 'oi-1', quantity_returned: 1 }],
    }, [{ publicId: 'p', resourceType: 'image' }])).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/listed once/) });
    expect(calls.some(([s]) => /INSERT INTO return_requests/.test(s))).toBe(false);
  });
});
