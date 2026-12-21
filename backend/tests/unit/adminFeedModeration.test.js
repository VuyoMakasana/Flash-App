'use strict';
/**
 * tests/unit/adminFeedModeration.test.js
 *
 * Feed phase 1, PR 3: the admin panel's Feed moderation.
 *   - feed_reports, feed_posts and feed_comments are registered, newest first,
 *     with no generic new, edit or delete;
 *   - each action is offered only when it can apply (a post not yet removed,
 *     a comment not yet removed, a pending report);
 *   - opening an action changes nothing; a missing reason or outcome is
 *     refused before the database is touched;
 *   - each outcome of the service becomes a clear notice.
 * The database work itself is tested on a real database in
 * tests/integration/feedModeration.test.js.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const { buildResources } = require('../../src/adminPanel');
const feedModeration = require('../../src/services/feedModeration');

const fakeDb = { table: (tableName) => ({ tableName, properties: [] }) };
const resources = buildResources(fakeDb);
const entry = (table) => resources.find((r) => r.resource.tableName === table);
const ADMIN = { id: '55555555-5555-4555-8555-555555555555', email: 'founder@example.test', role: 'admin' };

function record(id, params) {
  const p = { ...params };
  return {
    id: () => id,
    param: (k) => p[k],
    set: jest.fn((k, v) => { p[k] = v; }),
    toJSON: () => ({ params: { ...p } }),
  };
}
const post = (payload) => ({ method: 'post', payload });
const ctx = (rec) => ({ record: rec, currentAdmin: ADMIN });

beforeEach(() => {
  pool.query = jest.fn();
  pool.connect = jest.fn();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the three Feed resources', () => {
  test.each(['feed_reports', 'feed_posts', 'feed_comments'])('%s: registered, newest first, read-only', (table) => {
    const e = entry(table);
    expect(e).toBeDefined();
    expect(e.options.sort).toEqual({ sortBy: 'created_at', direction: 'desc' });
    expect(e.options.navigation.name).toBe('Feed moderation');
    for (const a of ['new', 'edit', 'delete', 'bulkDelete']) expect(e.options.actions[a]).toEqual({ isAccessible: false });
  });

  test('each action is offered only when it can apply', () => {
    const { removePost } = entry('feed_posts').options.actions;
    expect(removePost.isAccessible({ record: record('p', { removed_by_admin: false }) })).toBe(true);
    expect(removePost.isAccessible({ record: record('p', { removed_by_admin: true }) })).toBe(false);
    expect(removePost.isAccessible({ record: record('p', { removed_by_admin: 'true' }) })).toBe(false);

    const { removeComment } = entry('feed_comments').options.actions;
    expect(removeComment.isAccessible({ record: record('c', { deleted_at: null }) })).toBe(true);
    expect(removeComment.isAccessible({ record: record('c', { deleted_at: '2026-12-21T10:00:00Z' }) })).toBe(false);

    const { resolve, removeAndResolve } = entry('feed_reports').options.actions;
    for (const a of [resolve, removeAndResolve]) {
      expect(a.isAccessible({ record: record('r', { status: 'pending' }) })).toBe(true);
      for (const s of ['reviewed', 'actioned', 'dismissed']) {
        expect(a.isAccessible({ record: record('r', { status: s }) })).toBe(false);
      }
    }
  });
});

describe('the actions', () => {
  test('opening an action (GET) changes nothing', async () => {
    const spy = jest.spyOn(feedModeration, 'removePost');
    const out = await entry('feed_posts').options.actions.removePost.handler({ method: 'get' }, {}, ctx(record('p1', { caption: 'x' })));
    expect(out.record.params.caption).toBe('x');
    expect(spy).not.toHaveBeenCalled();
  });

  test.each([
    ['feed_posts', 'removePost', { reason: '   ' }],
    ['feed_comments', 'removeComment', {}],
    ['feed_reports', 'removeAndResolve', { reason: '' }],
  ])('%s %s: a missing reason is refused, nothing is touched', async (table, action, payload) => {
    const out = await entry(table).options.actions[action].handler(post(payload), {}, ctx(record('x', {})));
    expect(out.notice).toEqual({ message: 'Type a reason. It is kept in the audit log.', type: 'error' });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('a reason over 500 characters is refused', async () => {
    const out = await entry('feed_posts').options.actions.removePost.handler(post({ reason: 'x'.repeat(501) }), {}, ctx(record('p', {})));
    expect(out.notice.type).toBe('error');
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('resolve needs one of the three outcomes', async () => {
    for (const status of [undefined, 'pending', 'closed', '']) {
      const out = await entry('feed_reports').options.actions.resolve.handler(post({ status }), {}, ctx(record('r', { status: 'pending' })));
      expect(out.notice).toEqual({ message: 'Choose reviewed, actioned or dismissed.', type: 'error' });
    }
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('remove post: calls the service with the reason and marks the record', async () => {
    jest.spyOn(feedModeration, 'removePost').mockResolvedValue({ outcome: 'removed' });
    const rec = record('p1', { removed_by_admin: false });
    const out = await entry('feed_posts').options.actions.removePost.handler(post({ reason: 'Spam' }), {}, ctx(rec));
    expect(feedModeration.removePost).toHaveBeenCalledWith('p1', ADMIN.id, 'Spam');
    expect(rec.set).toHaveBeenCalledWith('removed_by_admin', true);
    expect(out.notice.type).toBe('success');
  });

  test.each([
    ['feed_posts', 'removePost', 'removePost', 'already', 'This post was already removed.'],
    ['feed_posts', 'removePost', 'removePost', 'not_found', 'This post no longer exists.'],
    ['feed_comments', 'removeComment', 'removeComment', 'already', 'This comment was already removed or deleted.'],
    ['feed_reports', 'resolve', 'resolveReport', 'not_pending', 'This report was already resolved, perhaps by someone else.'],
    ['feed_reports', 'removeAndResolve', 'removeAndResolve', 'not_pending', 'This report was already resolved, perhaps by someone else.'],
    ['feed_reports', 'removeAndResolve', 'removeAndResolve', 'not_found', 'What this report is about no longer exists.'],
  ])('%s %s: the outcome %s becomes an error notice', async (table, action, method, outcome, message) => {
    jest.spyOn(feedModeration, method).mockResolvedValue({ outcome });
    const rec = record('x', { status: 'pending' });
    const out = await entry(table).options.actions[action].handler(post({ reason: 'r', status: 'reviewed' }), {}, ctx(rec));
    expect(out.notice).toEqual({ message, type: 'error' });
    expect(rec.set).not.toHaveBeenCalled();
  });

  test('remove and resolve says what was removed', async () => {
    jest.spyOn(feedModeration, 'removeAndResolve').mockResolvedValue({
      outcome: 'resolved', report: { status: 'actioned' }, target: 'comment', alreadyRemoved: false,
    });
    const rec = record('r1', { status: 'pending' });
    const out = await entry('feed_reports').options.actions.removeAndResolve.handler(post({ reason: 'Abuse' }), {}, ctx(rec));
    expect(feedModeration.removeAndResolve).toHaveBeenCalledWith('r1', ADMIN.id, 'Abuse');
    expect(out.notice).toEqual({ message: 'The comment is removed and the report is resolved as actioned.', type: 'success' });
    expect(rec.set).toHaveBeenCalledWith('status', 'actioned');
  });

  test('an unexpected error is a calm notice, not a crash', async () => {
    jest.spyOn(feedModeration, 'resolveReport').mockRejectedValue(new Error('connection reset'));
    const out = await entry('feed_reports').options.actions.resolve.handler(post({ status: 'dismissed' }), {}, ctx(record('r', { status: 'pending' })));
    expect(out.notice).toEqual({ message: 'Could not resolve. Nothing was changed. Please try again.', type: 'error' });
  });
});
