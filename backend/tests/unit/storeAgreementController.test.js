'use strict';
/**
 * tests/unit/storeAgreementController.test.js
 *
 * Partner stores Stage 0 PR 8 -- the owner-only agreement endpoints and the
 * five-step checklist the portal renders.
 *
 * What is asserted, and why each one matters:
 *
 *   1. ACCEPT NEVER TAKES THE VERSION FROM THE REQUEST. A client cannot
 *      accept a version it was never shown, nor invent one -- the string
 *      written is always storeAgreement.CURRENT.version, whatever the body
 *      says. That is the whole point of recording a version rather than a
 *      boolean.
 *   2. THE TICK BOX IS LOAD-BEARING. Without `accepted: true` nothing is
 *      written at all.
 *   3. A DOUBLE TAP IS NOT AN ERROR. ON CONFLICT DO NOTHING against v54's
 *      UNIQUE (store_id, version), reported back as alreadyAccepted.
 *   4. ACCEPTING A DRAFT IS SAID PLAINLY TO COUNT FOR NOTHING
 *      (countsTowardsGoingLive), so the screen cannot imply the shop is now
 *      going live.
 *   5. THE CHECKLIST WORDING IS THE FOUNDER'S, and the products step carries
 *      the real count.
 *   6. Flash's own shop is reported EXEMPT, not "all five passed".
 *   7. (Stage 0 PR 11) THE STATE IS COMPUTED SERVER-SIDE from the gates AND
 *      the `partner_stores` switch, and is never `live` while that switch is
 *      off -- a shop that finished its side today is NOT visible to any
 *      customer until the switch is flipped, and the screen must not say it
 *      is. `live` itself keeps PR 8's meaning (the gates' answer) and is
 *      tested to still mean exactly that.
 *
 * The database is the jest pg mock, so the SQL text and parameters are what
 * is inspected. The real gate SQL is exercised against a live Postgres in
 * tests/integration/storeGates.test.js.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
// Stage 0 PR 11: the state depends on the switch, so the switch is controlled.
jest.mock('../../src/services/partnerStores', () => ({ partnerStoresLive: jest.fn().mockResolvedValue(false) }));

const db = require('../../src/config/database');
const StoreAction = require('../../src/models/StoreAction');
const StoreAgreementController = require('../../src/controllers/storeAgreementController');
const storeAgreement = require('../../src/services/storeAgreement');
const storeGates = require('../../src/services/storeGates');
const { partnerStoresLive } = require('../../src/services/partnerStores');

const STORE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const mockRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const mockReq = (over = {}) => ({ storeId: STORE_ID, storeUserId: USER_ID, body: {}, ...over });

// One row shaped exactly like gateStatusForStore's query returns it.
const gateRow = (over = {}) => ({
  id: STORE_ID,
  is_flash_owned: false,
  gate_location: true,
  gate_payout: true,
  gate_agreement: false,
  gate_products: false,
  gate_test_order: false,
  active_products: 1,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockResolvedValue({ rows: [] });
  partnerStoresLive.mockResolvedValue(false);
});

describe('GET /api/store-agreement', () => {
  test('returns the text, the version, and this store\u2019s acceptances', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ version: 'draft-0', accepted_at: new Date('2026-12-28T10:00:00Z') }],
    });
    const res = mockRes();
    await StoreAgreementController.getAgreement(mockReq(), res);

    expect(db.query.mock.calls[0][1]).toEqual([STORE_ID]);
    const body = res.json.mock.calls[0][0];
    expect(body.agreement.version).toBe(storeAgreement.CURRENT.version);
    expect(body.agreement.clauses.length).toBeGreaterThan(0);
    expect(body.acceptedCurrent).toBe(true);
    expect(body.acceptedVersions).toEqual([
      { version: 'draft-0', acceptedAt: new Date('2026-12-28T10:00:00Z') },
    ]);
  });

  test('a draft carries its placeholder banner, so the owner is told', async () => {
    const res = mockRes();
    await StoreAgreementController.getAgreement(mockReq(), res);
    const { agreement } = res.json.mock.calls[0][0];
    // CURRENT is draft-0 today; if it is ever published this flips and the
    // banner goes away -- both states are correct, so assert the pairing.
    if (agreement.isDraft) {
      expect(agreement.placeholderBanner).toEqual(expect.stringMatching(/placeholder|draft/i));
    } else {
      expect(agreement.placeholderBanner).toBeNull();
    }
  });

  test('a database failure answers 500 and never leaks the error text', async () => {
    db.query.mockRejectedValueOnce(new Error('relation "store_agreement_acceptances" does not exist'));
    const res = mockRes();
    await StoreAgreementController.getAgreement(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'Could not load the agreement' });
  });
});

describe('POST /api/store-agreement/accept', () => {
  test('refuses without the tick box, and writes nothing', async () => {
    const res = mockRes();
    await StoreAgreementController.accept(mockReq({ body: { accepted: 'yes' } }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.query).not.toHaveBeenCalled();
    expect(StoreAction.log).not.toHaveBeenCalled();
  });

  test('records the CURRENT version -- never the one in the body', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'row-1', accepted_at: 'then' }] });
    const res = mockRes();
    await StoreAgreementController.accept(
      mockReq({ body: { accepted: true, version: 'v99-i-made-this-up' } }),
      res,
    );

    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO store_agreement_acceptances/);
    expect(sql).toMatch(/ON CONFLICT \(store_id, version\) DO NOTHING/);
    expect(params).toEqual([STORE_ID, USER_ID, storeAgreement.CURRENT.version]);
    expect(params).not.toContain('v99-i-made-this-up');

    expect(res.json.mock.calls[0][0]).toMatchObject({
      accepted: true, version: storeAgreement.CURRENT.version, alreadyAccepted: false,
    });
    expect(StoreAction.log).toHaveBeenCalledWith(
      USER_ID, STORE_ID, 'agreement_accepted', 'store_agreement_acceptances', 'row-1',
      { version: storeAgreement.CURRENT.version },
    );
  });

  test('a second acceptance of the same version is reported, not failed', async () => {
    db.query.mockResolvedValueOnce({ rows: [] }); // ON CONFLICT DO NOTHING
    const res = mockRes();
    await StoreAgreementController.accept(mockReq({ body: { accepted: true } }), res);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0]).toMatchObject({ accepted: true, alreadyAccepted: true, acceptedAt: null });
  });

  test('accepting a DRAFT says plainly that it counts for nothing', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'row-2', accepted_at: 'then' }] });
    const res = mockRes();
    await StoreAgreementController.accept(mockReq({ body: { accepted: true } }), res);
    expect(res.json.mock.calls[0][0].countsTowardsGoingLive)
      .toBe(!storeAgreement.isDraft(storeAgreement.CURRENT));
  });

  test('a failed insert answers 500 rather than claiming the acceptance', async () => {
    db.query.mockRejectedValueOnce(new Error('deadlock detected'));
    const res = mockRes();
    await StoreAgreementController.accept(mockReq({ body: { accepted: true } }), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].error).toMatch(/Could not record your acceptance/);
  });
});

describe('GET /api/store-agreement/status -- the five-step checklist', () => {
  test('the five steps, in the founder\u2019s words, with the real product count', async () => {
    db.query.mockResolvedValueOnce({ rows: [gateRow()] });
    const res = mockRes();
    await StoreAgreementController.getStatus(mockReq(), res);

    const body = res.json.mock.calls[0][0];
    expect(body.steps.map((s) => s.key)).toEqual(storeGates.GATE_KEYS);
    expect(body.steps.map((s) => s.label)).toEqual([
      'Where to collect from',
      'Where you get paid',
      'The partner agreement',
      `At least ${storeGates.MIN_ACTIVE_PRODUCTS} items for sale`,
      'One test order with Flash',
    ]);
    expect(body.steps.map((s) => s.done)).toEqual([true, true, false, false, false]);
    // One item on sale, three needed: the hint counts rather than scolding.
    expect(body.steps[3].hint).toBe('you have 1, so 2 to go');
    expect(body.steps[4].hint).toBe("We'll do this with you and tick it off");
    expect(body.live).toBe(false);
    expect(body.exempt).toBe(false);
    expect(body.missing).toEqual([
      storeGates.GATE_LABELS.agreement,
      storeGates.GATE_LABELS.products,
      storeGates.GATE_LABELS.test_order,
    ]);
  });

  test('all five done: live, nothing missing, and no stale hint on products', async () => {
    db.query.mockResolvedValueOnce({
      rows: [gateRow({ gate_agreement: true, gate_products: true, gate_test_order: true, active_products: 7 })],
    });
    const res = mockRes();
    await StoreAgreementController.getStatus(mockReq(), res);
    const body = res.json.mock.calls[0][0];
    expect(body.live).toBe(true);
    expect(body.missing).toEqual([]);
    expect(body.steps[3].hint).toBeNull();
  });

  test('Flash\u2019s own shop is EXEMPT, not "all five passed"', async () => {
    db.query.mockResolvedValueOnce({
      rows: [gateRow({ is_flash_owned: true, gate_location: false, gate_payout: false, active_products: 0 })],
    });
    const res = mockRes();
    await StoreAgreementController.getStatus(mockReq(), res);
    const body = res.json.mock.calls[0][0];
    expect(body.exempt).toBe(true);
    expect(body.live).toBe(true);
    // The steps still report the truth: exempt is not a claim that they pass.
    expect(body.steps[0].done).toBe(false);
  });

  test('a store that has vanished answers 404', async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = mockRes();
    await StoreAgreementController.getStatus(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('a database failure answers 500, not a half-filled checklist', async () => {
    db.query.mockRejectedValueOnce(new Error('connection terminated'));
    const res = mockRes();
    await StoreAgreementController.getStatus(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].error).toMatch(/Could not load your shop status/);
  });
});

// ── Stage 0 PR 11: which of the five states the owner is told ──────────────
describe('GET /api/store-agreement/status -- the shop\u2019s state', () => {
  const stateFor = async (over, switchOn) => {
    db.query.mockResolvedValueOnce({ rows: [gateRow(over)] });
    partnerStoresLive.mockResolvedValue(switchOn);
    const res = mockRes();
    await StoreAgreementController.getStatus(mockReq(), res);
    return res.json.mock.calls[0][0];
  };

  const ALL_FIVE = { gate_agreement: true, gate_products: true, gate_test_order: true, active_products: 7 };

  test('five gates and the switch ON: live', async () => {
    const body = await stateFor(ALL_FIVE, true);
    expect(body.state).toBe('live');
    expect(body.partnerStoresOn).toBe(true);
  });

  test('five gates and the switch OFF: waiting for Flash, NEVER live', async () => {
    // The whole reason the state is computed on the server. No customer can
    // see a partner shop while the switch is off, whatever its gates say.
    const body = await stateFor(ALL_FIVE, false);
    expect(body.state).toBe('waiting_for_flash');
    expect(body.state).not.toBe('live');
    expect(body.partnerStoresOn).toBe(false);
    // ... and `live` still means what PR 8 made it mean: my side is finished.
    expect(body.live).toBe(true);
  });

  test('signed off once and now failing a gate: hidden', async () => {
    const body = await stateFor(
      { gate_agreement: true, gate_products: false, gate_test_order: true, active_products: 1 },
      true,
    );
    expect(body.state).toBe('hidden');
  });

  test('a shop still setting up: not yet', async () => {
    const body = await stateFor({}, true);
    expect(body.state).toBe('not_yet');
  });

  test('owner gates done, waiting on Flash\u2019s test order: still not yet', async () => {
    // From the owner's side there is nothing to do but wait, and the not_yet
    // wording says Flash does the last one -- so this is not a sixth state.
    const body = await stateFor(
      { gate_agreement: true, gate_products: true, gate_test_order: false, active_products: 4 },
      true,
    );
    expect(body.state).toBe('not_yet');
  });

  test('Flash\u2019s own shop is exempt, whatever the switch says', async () => {
    for (const on of [true, false]) {
      const body = await stateFor({ is_flash_owned: true, gate_location: false, gate_payout: false }, on);
      expect(body.state).toBe('exempt');
    }
  });

  test('hidden is the SAME condition storeReview buckets as lost_a_gate', async () => {
    // One definition, asserted rather than trusted: the owner's screen, the
    // founder's review screen and the gate-watch alert must agree about which
    // shops are hidden.
    const storeReview = require('../../src/services/storeReview');
    const row = gateRow({
      status: 'approved',
      gate_agreement: true,
      gate_products: false,
      gate_test_order: true,
    });
    expect(storeReview.bucketFor(row)).toBe(storeReview.BUCKETS.LOST_A_GATE);

    const body = await stateFor(
      { gate_agreement: true, gate_products: false, gate_test_order: true },
      true,
    );
    expect(body.state).toBe('hidden');
  });

  test('a switch that cannot be read never reports live, and still renders', async () => {
    db.query.mockResolvedValueOnce({ rows: [gateRow(ALL_FIVE)] });
    partnerStoresLive.mockRejectedValue(new Error('feature_switches is gone'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = mockRes();

    await StoreAgreementController.getStatus(mockReq(), res);

    const body = res.json.mock.calls[0][0];
    expect(body.state).toBe('waiting_for_flash');
    expect(body.partnerStoresOn).toBe(false);
    // The five steps are still there: a switch read must not cost them.
    expect(body.steps).toHaveLength(5);
    console.warn.mockRestore();
  });
});
