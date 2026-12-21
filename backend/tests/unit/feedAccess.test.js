'use strict';
/**
 * tests/unit/feedAccess.test.js
 *
 * Feed phase 1 (PR 2): who sees the customer Feed.
 *   - FEATURE_FEED=off: nobody, the preview list included.
 *   - the `feed` switch on: every customer.
 *   - the switch off, missing, or failing (fails CLOSED): only the
 *     FEED_PREVIEW_USER_IDS list (decision 3).
 */

jest.mock('../../src/config/database');

const { canUseFeed, feedIsLive, previewUserIds } = require('../../src/services/feedAccess');
const { requireFeedAccess } = require('../../src/middleware/requireFeedAccess');

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// A stand-in for featureSwitches: the switch value, and whether
// FEATURE_FEED=off is set.
function switches({ on = false, envOff = false, fails = false } = {}) {
  return {
    isEnabled: jest.fn(async () => {
      if (fails) throw new Error('database down');
      return !envOff && on;
    }),
    envOverrideOff: jest.fn(() => envOff),
  };
}

let warn;
beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => warn.mockRestore());

describe('previewUserIds', () => {
  test('reads account ids separated by commas, ignoring spaces, case and blanks', () => {
    const ids = previewUserIds(` ${A.toUpperCase()} ,, ${B} `);
    expect([...ids].sort()).toEqual([A, B]);
  });

  test('ignores values that are not account ids, and logs only how many', () => {
    const ids = previewUserIds(`${A},someone@example.com,12345`);
    expect([...ids]).toEqual([A]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/ignored 2 value/);
    expect(warn.mock.calls[0][0]).not.toMatch(/example\.com|12345/);
  });

  test('missing or empty is an empty list', () => {
    expect(previewUserIds(undefined).size).toBe(0);
    expect(previewUserIds('').size).toBe(0);
  });
});

describe('canUseFeed', () => {
  const env = { FEED_PREVIEW_USER_IDS: A };

  test('switch on: every customer', async () => {
    expect(await canUseFeed(B, { switches: switches({ on: true }), env })).toBe(true);
  });

  test('switch off: only the preview list', async () => {
    const sw = switches({ on: false });
    expect(await canUseFeed(A, { switches: sw, env })).toBe(true);
    expect(await canUseFeed(A.toUpperCase(), { switches: sw, env })).toBe(true);
    expect(await canUseFeed(B, { switches: sw, env })).toBe(false);
    expect(await canUseFeed(undefined, { switches: sw, env })).toBe(false);
  });

  test('the check failing counts as off (fails CLOSED), preview list still works', async () => {
    const sw = switches({ fails: true });
    expect(await canUseFeed(B, { switches: sw, env })).toBe(false);
    expect(await canUseFeed(A, { switches: sw, env })).toBe(true);
  });

  test('FEATURE_FEED=off: nobody, the preview list included', async () => {
    const sw = switches({ on: true, envOff: true });
    expect(await canUseFeed(A, { switches: sw, env })).toBe(false);
    expect(await canUseFeed(B, { switches: sw, env })).toBe(false);
  });
});

describe('feedIsLive', () => {
  test('is the switch only (the preview list does not make it live)', async () => {
    expect(await feedIsLive(switches({ on: true }))).toBe(true);
    expect(await feedIsLive(switches({ on: false }))).toBe(false);
    expect(await feedIsLive(switches({ fails: true }))).toBe(false);
  });
});

describe('requireFeedAccess', () => {
  function res() {
    const r = {};
    r.set = jest.fn(() => r);
    r.status = jest.fn(() => r);
    r.json = jest.fn(() => r);
    return r;
  }

  test('lets a customer who can use the Feed through', async () => {
    const guard = requireFeedAccess({ switches: switches({ on: true }), env: {} });
    const next = jest.fn();
    await guard({ userId: B }, res(), next);
    expect(next).toHaveBeenCalled();
  });

  test('refuses the others with the standard 503 FEATURE_OFF', async () => {
    const guard = requireFeedAccess({ switches: switches({ on: false }), env: {} });
    const next = jest.fn();
    const r = res();
    await guard({ userId: B }, r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.set).toHaveBeenCalledWith('Retry-After', '300');
    expect(r.status).toHaveBeenCalledWith(503);
    expect(r.json).toHaveBeenCalledWith({
      error: "This feature isn't available yet.", code: 'FEATURE_OFF', feature: 'feed',
    });
  });

  test('says which switch it carries', () => {
    expect(requireFeedAccess().featureKey).toBe('feed');
  });
});
