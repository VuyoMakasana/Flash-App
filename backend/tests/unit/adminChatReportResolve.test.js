'use strict';
/**
 * tests/unit/adminChatReportResolve.test.js
 *
 * FI-307: the admin panel's chat_reports "Resolve" could never save. It had
 * `component: false` and only a confirm, and for such an action the panel
 * sends a GET with no body, so the handler always answered "Choose reviewed,
 * actioned, or dismissed." Now:
 *   - it uses the FeedModeration form (one button per outcome, notes), with
 *     no confirm in front of it;
 *   - opening it (GET) changes nothing and shows no error;
 *   - a POST with an outcome resolves it, audited; a missing or wrong outcome
 *     and a report someone else already resolved are clear notices.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const { buildResources } = require('../../src/adminPanel');
const ChatReport = require('../../src/models/ChatReport');
const AdminAction = require('../../src/models/AdminAction');

const fakeDb = { table: (tableName) => ({ tableName, properties: [] }) };
const ADMIN = { id: '55555555-5555-4555-8555-555555555555', email: 'founder@example.test', role: 'admin' };
const resolveAction = (components) => buildResources(fakeDb, components)
  .find((r) => r.resource.tableName === 'chat_reports').options.actions.resolve;

function record(id, params) {
  const p = { ...params };
  return {
    id: () => id,
    param: (k) => p[k],
    set: jest.fn((k, v) => { p[k] = v; }),
    toJSON: () => ({ params: { ...p } }),
  };
}
const ctx = (rec) => ({ record: rec, currentAdmin: ADMIN });

beforeEach(() => {
  pool.query = jest.fn();
  jest.spyOn(ChatReport, 'resolve');
  jest.spyOn(AdminAction, 'log').mockResolvedValue(undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('chat_reports Resolve (FI-307)', () => {
  test('uses the outcome form, with no confirm in front of it', () => {
    const action = resolveAction({ FeedModeration: 'FeedModerationComponent' });
    expect(action.component).toBe('FeedModerationComponent');
    expect(action.guard).toBeUndefined();
  });

  test('without the registered form (tests only) it falls back to a confirm', () => {
    const action = resolveAction({});
    expect(action.component).toBe(false);
    expect(action.guard).toBe('Resolve this report?');
  });

  test('offered only on a pending report', () => {
    const action = resolveAction({ FeedModeration: 'X' });
    expect(action.isAccessible({ record: record('r', { status: 'pending' }) })).toBe(true);
    for (const s of ['reviewed', 'actioned', 'dismissed']) {
      expect(action.isAccessible({ record: record('r', { status: s }) })).toBe(false);
    }
  });

  test('opening it (GET, what the panel sends with no body) changes nothing and shows no error', async () => {
    const out = await resolveAction({ FeedModeration: 'X' }).handler({ method: 'get' }, {}, ctx(record('r1', { status: 'pending' })));
    expect(out.notice).toBeUndefined();
    expect(out.record.params.status).toBe('pending');
    expect(ChatReport.resolve).not.toHaveBeenCalled();
    expect(AdminAction.log).not.toHaveBeenCalled();
  });

  test.each([undefined, '', 'pending', 'closed'])('a POST with outcome %p is refused, nothing saved', async (status) => {
    const out = await resolveAction({ FeedModeration: 'X' }).handler({ method: 'post', payload: { status } }, {}, ctx(record('r1', { status: 'pending' })));
    expect(out.notice).toEqual({ message: 'Choose reviewed, actioned, or dismissed.', type: 'error' });
    expect(ChatReport.resolve).not.toHaveBeenCalled();
  });

  test('a POST with an outcome resolves it, with trimmed notes, and audits it', async () => {
    ChatReport.resolve.mockResolvedValue({ status: 'dismissed', admin_notes: 'Not abusive', reviewed_at: '2026-12-22T12:00:00Z' });
    const rec = record('r1', { status: 'pending' });
    const out = await resolveAction({ FeedModeration: 'X' }).handler(
      { method: 'post', payload: { status: 'dismissed', notes: '  Not abusive  ' } }, {}, ctx(rec),
    );
    expect(ChatReport.resolve).toHaveBeenCalledWith('r1', ADMIN.id, 'dismissed', 'Not abusive');
    expect(AdminAction.log).toHaveBeenCalledWith(ADMIN.id, 'chat_report_resolve', 'chat_reports', 'r1', { status: 'dismissed', notes: 'Not abusive' });
    expect(out.notice).toEqual({ message: 'Report resolved.', type: 'success' });
    expect(out.record.params).toMatchObject({ status: 'dismissed', admin_notes: 'Not abusive', reviewed_by: ADMIN.id });
  });

  test('empty notes are saved as none', async () => {
    ChatReport.resolve.mockResolvedValue({ status: 'reviewed', admin_notes: null, reviewed_at: '2026-12-22T12:00:00Z' });
    await resolveAction({ FeedModeration: 'X' }).handler({ method: 'post', payload: { status: 'reviewed', notes: '   ' } }, {}, ctx(record('r1', { status: 'pending' })));
    expect(ChatReport.resolve).toHaveBeenCalledWith('r1', ADMIN.id, 'reviewed', null);
  });

  test('a report someone else already resolved is a clear notice, not audited', async () => {
    ChatReport.resolve.mockResolvedValue(null);
    const out = await resolveAction({ FeedModeration: 'X' }).handler({ method: 'post', payload: { status: 'actioned' } }, {}, ctx(record('r1', { status: 'pending' })));
    expect(out.notice).toEqual({ message: 'Already resolved by someone else.', type: 'error' });
    expect(AdminAction.log).not.toHaveBeenCalled();
  });
});
