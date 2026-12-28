'use strict';
/**
 * tests/unit/storeTestWindowMiddleware.test.js
 *
 * Partner stores Stage 0 PR 8 -- the middleware that gives the PUBLIC catalog
 * and storefront reads a viewer, for the one account with a test window open
 * and for nobody else.
 *
 * This is the one place in the codebase where a token is accepted outside
 * `authenticate`, so the rules it must follow are asserted here:
 *
 *   - NORMALLY IT DOES NOTHING. While no window is open anywhere -- which is
 *     every minute of every day except the hour a test order is placed -- it
 *     returns without parsing a token or touching the database, so the public
 *     reads stay byte-for-byte what they are today.
 *   - IT NEVER SETS `req.userId`, only `req.testWindowUserId`, so nothing else
 *     on a public route starts behaving as if the request were authenticated.
 *   - ONLY A CUSTOMER TOKEN COUNTS: a driver's, a store's or an admin's token,
 *     a token signed with another secret, an expired one, a malformed one and
 *     a revoked one all leave the request untouched.
 *   - A VALID CUSTOMER WITH NO WINDOW GETS NOTHING.
 *   - IT FAILS CLOSED AND NEVER BLOCKS A CATALOG READ: any error at all is
 *     swallowed and `next()` is still called.
 */
jest.mock('../../src/config/database');

const jwt = require('jsonwebtoken');
const db = require('../../src/config/database');
const storeGates = require('../../src/services/storeGates');

const USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SECRET = 'test-jwt-secret-for-the-window-middleware';

let middleware;

beforeAll(() => {
  process.env.JWT_SECRET = SECRET;
  middleware = require('../../src/middleware/storeTestWindow');
});

const token = (payload, { secret = SECRET, expiresIn = '15m' } = {}) =>
  jwt.sign(payload, secret, { expiresIn, algorithm: 'HS256' });

const req = (authorization) => ({ headers: authorization ? { authorization } : {} });

/** Runs the middleware and reports what it set and whether next() was called. */
async function run(request) {
  let called = false;
  await middleware.storeTestWindowContext(request, {}, () => { called = true; });
  return { called, viewer: request.testWindowUserId, userId: request.userId };
}

beforeEach(() => {
  jest.clearAllMocks();
  storeGates.resetTestWindowCache();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** The three queries in order: any window open, token revoked, user's window. */
const answers = ({ anyOpen = true, revoked = false, userWindow = true } = {}) => {
  db.query.mockResolvedValueOnce({ rows: [{ open: anyOpen }] });            // anyTestWindowOpen
  db.query.mockResolvedValueOnce({ rows: revoked ? [{ '?column?': 1 }] : [] }); // revoked_tokens
  db.query.mockResolvedValueOnce({ rows: [{ open: userWindow }] });         // userHasOpenWindow
};

test('while no window is open anywhere it parses nothing and reads nothing further', async () => {
  db.query.mockResolvedValueOnce({ rows: [{ open: false }] });
  const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user', jti: 'j1' })}`));
  expect(out.called).toBe(true);
  expect(out.viewer).toBeUndefined();
  // Exactly one query: the cached "any window open" check, and nothing else.
  expect(db.query).toHaveBeenCalledTimes(1);
});

test('a customer with an open window becomes the viewer, and never req.userId', async () => {
  answers();
  const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user', jti: 'j1' })}`));
  expect(out.viewer).toBe(USER_ID);
  expect(out.userId).toBeUndefined();
  expect(out.called).toBe(true);
});

test('a customer with NO open window gets nothing', async () => {
  answers({ userWindow: false });
  const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user', jti: 'j1' })}`));
  expect(out.viewer).toBeUndefined();
});

test('a REVOKED token gets nothing, and the window is never looked up', async () => {
  answers({ revoked: true });
  const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user', jti: 'gone' })}`));
  expect(out.viewer).toBeUndefined();
  expect(db.query).toHaveBeenCalledTimes(2);
});

describe('tokens that are not a customer\u2019s', () => {
  test.each([
    ['a driver token', { id: USER_ID, role: 'driver', jti: 'j' }],
    ['a store token', { storeId: USER_ID, role: 'store', jti: 'j' }],
    ['an admin token', { id: USER_ID, role: 'admin', jti: 'j' }],
    ['no role at all', { id: USER_ID, jti: 'j' }],
    ['an id that is not a uuid', { id: 'not-a-uuid', role: 'user', jti: 'j' }],
  ])('%s is ignored', async (_name, payload) => {
    db.query.mockResolvedValueOnce({ rows: [{ open: true }] });
    const out = await run(req(`Bearer ${token(payload)}`));
    expect(out.viewer).toBeUndefined();
    expect(out.called).toBe(true);
  });

  test('a token signed with another secret is ignored', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ open: true }] });
    const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user' }, { secret: 'someone-elses-secret' })}`));
    expect(out.viewer).toBeUndefined();
  });

  test('an expired token is ignored', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ open: true }] });
    const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user' }, { expiresIn: '-1m' })}`));
    expect(out.viewer).toBeUndefined();
  });

  test('a missing or malformed header is ignored', async () => {
    db.query.mockResolvedValue({ rows: [{ open: true }] });
    expect((await run(req())).viewer).toBeUndefined();
    expect((await run(req('Bearer'))).viewer).toBeUndefined();
    expect((await run(req('Basic abc'))).viewer).toBeUndefined();
    expect((await run(req('Bearer not.a.token'))).viewer).toBeUndefined();
  });
});

test('a database failure never blocks the catalog read', async () => {
  db.query.mockRejectedValue(new Error('connection terminated'));
  const out = await run(req(`Bearer ${token({ id: USER_ID, role: 'user', jti: 'j' })}`));
  expect(out.called).toBe(true);
  expect(out.viewer).toBeUndefined();
});
