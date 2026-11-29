'use strict';
/**
 * tests/unit/adminReturnActions.test.js
 *
 * PR G2 (#108): the admin panel side of returns under the Terms, Part B.
 *   - "Decide after inspection": shown only for returns waiting for it; every
 *     attempt (successful or refused) is audited in admin_actions;
 *   - the evidence on a return's page: type, remedy, late-report flag and
 *     signed photo links, with everything escaped; nothing before v46.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/models/AdminAction', () => ({ log: jest.fn().mockResolvedValue() }));
jest.mock('../../src/services/s3Service', () => ({
  getSignedUrl: jest.fn(async (id) => `https://signed.example/${id}?sig=1`),
}));

const pool = require('../../src/config/database');
const AdminAction = require('../../src/models/AdminAction');
const Return = require('../../src/models/Return');
const returnsSchema = require('../../src/services/returnsSchema');
const { decideReturnAction, attachReturnEvidence } = require('../../src/adminReturnActions');

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const record = (status = 'approved') => ({
  id: () => 'ret-1',
  param: (k) => ({ status })[k],
  set: jest.fn(),
  toJSON: () => ({}),
});
const context = (status) => ({ record: record(status), currentAdmin: { id: 'admin-1' } });

describe('Decide after inspection', () => {
  const action = decideReturnAction(null);

  test('shown only while the return is waiting for the decision (status approved)', () => {
    expect(action.isAccessible({ record: record('approved') })).toBe(true);
    for (const s of ['requested', 'refunded', 'rejected', 'replacement_approved']) {
      expect(action.isAccessible({ record: record(s) })).toBe(false);
    }
  });

  test('opening the form changes nothing', async () => {
    const spy = jest.spyOn(Return, 'decideAfterInspection');
    await action.handler({ method: 'get' }, {}, context());
    expect(spy).not.toHaveBeenCalled();
  });

  test('an approval is recorded and audited with the outcome and the refund', async () => {
    jest.spyOn(Return, 'decideAfterInspection').mockResolvedValue({ status: 'refunded', refund: { id: 'pr-1' } });
    const out = await action.handler({ method: 'post', payload: { decision: 'approve', notes: ' Seam torn ' } }, {}, context());
    expect(Return.decideAfterInspection).toHaveBeenCalledWith('ret-1', { decision: 'approve', notes: 'Seam torn', adminId: 'admin-1' });
    expect(AdminAction.log).toHaveBeenCalledWith('admin-1', 'return_inspection_decision', 'return_requests', 'ret-1',
      { decision: 'approve', status: 'refunded', notes: 'Seam torn', refundId: 'pr-1', recovered: false });
    expect(out.notice).toEqual({ message: expect.stringMatching(/refund has been sent/), type: 'success' });
  });

  test('a refused decision is audited too, with the reason it failed', async () => {
    jest.spyOn(Return, 'decideAfterInspection').mockRejectedValue(new Error("The item hasn't been collected and brought back yet."));
    const out = await action.handler({ method: 'post', payload: { decision: 'approve' } }, {}, context());
    expect(AdminAction.log).toHaveBeenCalledWith('admin-1', 'return_inspection_decision_failed', 'return_requests', 'ret-1',
      expect.objectContaining({ error: "The item hasn't been collected and brought back yet." }));
    expect(out.notice.type).toBe('error');
  });
});

describe('the evidence on a return\'s page', () => {
  test('before v46: nothing is added', async () => {
    jest.spyOn(returnsSchema, 'hasReturnsPolicyColumns').mockResolvedValue(false);
    pool.query = jest.fn();
    const response = { record: { id: 'ret-1', params: {} } };
    await attachReturnEvidence(response);
    expect(response.record.params.return_evidence).toBeUndefined();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('a damaged item reported after 48 hours: reason, remedy, the late flag and signed photo links', async () => {
    jest.spyOn(returnsSchema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    pool.query = jest.fn().mockResolvedValue({ rows: [{
      return_type: 'damaged', resolution: 'replacement', conditions_confirmed: false, reported_after_48h: true,
      photo_keys: [{ publicId: 'returns/a', resourceType: 'image' }, { publicId: 'returns/b', resourceType: 'image' }],
    }] });
    const response = { record: { id: 'ret-1', params: {} } };
    await attachReturnEvidence(response);
    const html = response.record.params.return_evidence;
    expect(html).toMatch(/Damaged on arrival/);
    expect(html).toMatch(/replacement/);
    expect(html).toMatch(/more than 48 hours after delivery/);
    expect(html).toMatch(/https:\/\/signed\.example\/returns\/a\?sig=1/);
    expect(html).toMatch(/Photo 2/);
  });

  test('values are escaped (no HTML from the database reaches the page)', async () => {
    jest.spyOn(returnsSchema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    pool.query = jest.fn().mockResolvedValue({ rows: [{
      return_type: 'faulty', resolution: '<script>alert(1)</script>', reported_after_48h: false, photo_keys: [],
    }] });
    const response = { record: { id: 'ret-1', params: {} } };
    await attachReturnEvidence(response);
    expect(response.record.params.return_evidence).not.toMatch(/<script>/);
    expect(response.record.params.return_evidence).toMatch(/&lt;script&gt;/);
  });

  test('an old-flow return says so', async () => {
    jest.spyOn(returnsSchema, 'hasReturnsPolicyColumns').mockResolvedValue(true);
    pool.query = jest.fn().mockResolvedValue({ rows: [{ return_type: null }] });
    const response = { record: { id: 'ret-1', params: {} } };
    await attachReturnEvidence(response);
    expect(response.record.params.return_evidence).toMatch(/old flow/);
  });
});

describe('review of #109: a return stuck in refunding', () => {
  const action = decideReturnAction(null);

  test('the action is offered for it, and says what the check found', async () => {
    expect(action.isAccessible({ record: record('refunding') })).toBe(true);
    jest.spyOn(Return, 'decideAfterInspection').mockResolvedValue({ status: 'approved', recovered: true });
    const out = await action.handler({ method: 'post', payload: { decision: 'approve' } }, {}, context('refunding'));
    expect(out.notice.message).toMatch(/no refund went through/i);
    expect(AdminAction.log).toHaveBeenCalledWith('admin-1', 'return_inspection_decision', 'return_requests', 'ret-1',
      expect.objectContaining({ recovered: true }));
  });
});

describe('second review of #109: Reject in the admin panel', () => {
  const { rejectReturnAction, LEGACY_PANEL_REASON } = require('../../src/adminReturnActions');
  const action = rejectReturnAction(null);
  const rec = (status, returnType) => ({
    id: () => 'ret-1',
    param: (k) => ({ status, return_type: returnType })[k],
    set: jest.fn(),
    toJSON: () => ({}),
  });
  const ctx = (status, returnType) => ({ record: rec(status, returnType), currentAdmin: { id: 'admin-1' } });

  test('offered for pre-v46 returns while requested or approved; for Part B returns only before collection', () => {
    expect(action.isAccessible({ record: rec('requested', undefined) })).toBe(true);
    expect(action.isAccessible({ record: rec('approved', undefined) })).toBe(true);
    expect(action.isAccessible({ record: rec('requested', 'damaged') })).toBe(true);
    expect(action.isAccessible({ record: rec('approved', 'damaged') })).toBe(false);
    expect(action.isAccessible({ record: rec('refunded', undefined) })).toBe(false);
  });

  test('passes the typed reason, with the old panel default for pre-v46 returns only; audited', async () => {
    jest.spyOn(Return, 'rejectReturn').mockResolvedValue({ status: 'rejected', rejection_reason: 'Worn' });
    const out = await action.handler({ method: 'post', payload: { reason: ' Worn ' } }, {}, ctx('requested', 'damaged'));
    expect(Return.rejectReturn).toHaveBeenCalledWith('ret-1', 'admin-1', 'Worn', { defaultReason: LEGACY_PANEL_REASON });
    expect(AdminAction.log).toHaveBeenCalledWith('admin-1', 'return_reject', 'return_requests', 'ret-1', { rejectionReason: 'Worn' });
    expect(out.notice.type).toBe('success');
  });

  test('a refusal (e.g. a collected Part B return) is shown and audited, not thrown', async () => {
    jest.spyOn(Return, 'rejectReturn').mockRejectedValue(Object.assign(new Error("Reject it with 'Decide after inspection'"), { status: 409 }));
    const out = await action.handler({ method: 'post', payload: { reason: 'x' } }, {}, ctx('approved', undefined));
    expect(out.notice).toEqual({ message: expect.stringMatching(/Decide after inspection/), type: 'error' });
    expect(AdminAction.log).toHaveBeenCalledWith('admin-1', 'return_reject_failed', 'return_requests', 'ret-1', expect.objectContaining({ error: expect.any(String) }));
  });
});
