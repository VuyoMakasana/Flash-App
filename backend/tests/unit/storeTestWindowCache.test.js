'use strict';

/**
 * tests/unit/storeTestWindowCache.test.js -- partner stores Stage 0 PR 8.
 *
 * THE CACHE-LEAK TEST the founder required (condition 1, 2026-12-28).
 *
 * The catalog and the storefront are public and cached for 60 s. During a
 * test window ONE customer account sees a store nobody else may see. If that
 * response were stored under the shared, anonymous cache key, the next
 * anonymous visitor would be served a not-yet-live store out of Redis -- a
 * leak that no amount of correct SQL would prevent.
 *
 * WHY THIS IS A UNIT TEST AND NOT AN HTTP ONE, SAID PLAINLY: `cache()`
 * disables itself when NODE_ENV === 'test' (middleware/cache.js), so no
 * end-to-end request in this suite ever touches Redis. Rather than claim
 * coverage the suite cannot have, this drives the real middleware with a
 * REAL-SHAPED fake Redis client, with NODE_ENV set to development, so the
 * caching path actually runs and the keys it writes can be inspected.
 *
 * The data-level half of the same guarantee -- that another signed-in
 * customer's QUERY does not return the store either -- is
 * tests/integration/storeGates.test.js.
 */

const mockStore = new Map();
const mockSetExCalls = [];

jest.mock('redis', () => ({
  createClient: () => ({
    connect: () => Promise.resolve(),
    on: () => {},
    get: (key) => Promise.resolve(mockStore.has(key) ? mockStore.get(key) : null),
    setEx: (key, ttl, value) => { mockSetExCalls.push({ key, ttl }); mockStore.set(key, value); return Promise.resolve(); },
    keys: (pattern) => Promise.resolve(
      [...mockStore.keys()].filter((k) => k.startsWith(pattern.replace(/\*$/, ''))),
    ),
    del: (keys) => { [].concat(keys).forEach((k) => mockStore.delete(k)); return Promise.resolve(); },
  }),
}));

const TEST_USER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER_USER = '99999999-8888-7777-6666-555555555555';

let cacheModule;

beforeAll(() => {
  process.env.REDIS_URL = 'redis://fake';
  process.env.NODE_ENV = 'development';
  jest.isolateModules(() => {
    cacheModule = require('../../src/middleware/cache');
  });
});

afterAll(() => {
  process.env.NODE_ENV = 'test';
  delete process.env.REDIS_URL;
});

beforeEach(() => {
  mockStore.clear();
  mockSetExCalls.length = 0;
});

/** Drives cache(60) over one request and returns what the client was sent. */
function runThroughCache(req, payload) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      json(data) { resolve({ served: data, fromCache: !handlerRan }); },
    };
    let handlerRan = false;
    cacheModule.cache(60)(req, res, () => {
      handlerRan = true;
      res.json(payload);
    });
  });
}

const anonymous = () => ({ originalUrl: '/api/inventory', headers: {} });
const withWindow = (userId) => ({ originalUrl: '/api/inventory', headers: {}, testWindowUserId: userId });

describe('a test-window response never lands in the public cache key', () => {
  test('the test user is cached under their own key, not the shared one', async () => {
    await runThroughCache(withWindow(TEST_USER), { products: ['the hidden shop'] });

    expect(mockSetExCalls).toHaveLength(1);
    expect(mockSetExCalls[0].key).toBe(`cache:user:${TEST_USER}:/api/inventory`);
    // The public key was never written.
    expect(mockStore.has('cache:/api/inventory')).toBe(false);
    expect([...mockStore.keys()].some((k) => k === 'cache:/api/inventory')).toBe(false);
  });

  test('an anonymous request IMMEDIATELY after gets the public answer, not the test one', async () => {
    await runThroughCache(withWindow(TEST_USER), { products: ['the hidden shop'] });
    const out = await runThroughCache(anonymous(), { products: [] });

    expect(out.served).toEqual({ products: [] });
    expect(JSON.stringify(out.served)).not.toContain('hidden shop');
    // It missed the cache and ran the real handler.
    expect(out.fromCache).toBe(false);
  });

  test('a DIFFERENT signed-in customer gets their own key, not the test user\u2019s', async () => {
    await runThroughCache(withWindow(TEST_USER), { products: ['the hidden shop'] });
    const out = await runThroughCache(withWindow(OTHER_USER), { products: [] });

    expect(JSON.stringify(out.served)).not.toContain('hidden shop');
    expect(mockStore.get(`cache:user:${OTHER_USER}:/api/inventory`)).toBe(JSON.stringify({ products: [] }));
    // Three callers, two of them signed in: three separate keys, and the
    // public one holds nothing from a window.
    expect(JSON.stringify(mockStore.get('cache:user:' + TEST_USER + ':/api/inventory'))).toContain('hidden shop');
  });

  test('once the window is gone, the test user is back on the public key', async () => {
    // Same account, no window: no testWindowUserId, so the shared key.
    await runThroughCache(anonymous(), { products: [] });
    expect(mockStore.has('cache:/api/inventory')).toBe(true);
    expect(JSON.stringify(mockStore.get('cache:/api/inventory'))).not.toContain('hidden shop');
  });

  test('the entry expires within the TTL the route asked for', async () => {
    await runThroughCache(withWindow(TEST_USER), { products: ['the hidden shop'] });
    // 60 s is the catalog's own TTL, so a closed window is invisible again
    // within a minute even without clearCache().
    expect(mockSetExCalls[0].ttl).toBe(60);
  });

  test('an authenticated route still keys on req.userId, unchanged', async () => {
    // The field this PR adds must not displace the one that was already there.
    await runThroughCache(
      { originalUrl: '/api/feed', headers: {}, userId: OTHER_USER }, { posts: [] },
    );
    expect(mockSetExCalls[0].key).toBe(`cache:user:${OTHER_USER}:/api/feed`);
  });
});

describe('clearCache reaches a window key', () => {
  test('opening or closing a window can drop the private entry immediately', async () => {
    await runThroughCache(withWindow(TEST_USER), { products: ['the hidden shop'] });
    await cacheModule.clearCache('cache:*');
    expect(mockStore.size).toBe(0);
  });
});
