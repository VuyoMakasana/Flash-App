'use strict';

// FI-256 (CodeRabbit on #127): POST /api/auth/logout acts only on a token
// whose signature is genuine (JWT_SECRET, HS256, as utils/helpers signs it).
// A forged or "alg: none" token changes nothing tied to it: no revoked_tokens
// row, no is_online change. An expired genuine token still logs its owner
// out. The refresh token in the body is revoked as before. The answer is
// always { success: true }.

const mockSql = [];
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database', () => {
  const empty = { rows: [], rowCount: 0 };
  const query = jest.fn(async (sql, params) => { mockSql.push({ sql, params }); return empty; });
  return {
    query,
    connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
    on: jest.fn(), end: jest.fn(),
  };
});

const jwt = require('jsonwebtoken');
const request = require('supertest');

const DRIVER_ID = '22222222-2222-4222-8222-222222222222';
const secret = () => process.env.JWT_SECRET;
const sign = (payload, options = {}) => jwt.sign(payload, secret(), { expiresIn: '15m', ...options });
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

let app;
beforeAll(() => { app = require('../../src/server').createApp().app; });
beforeEach(() => { mockSql.length = 0; });

const logout = (token, body = {}) => {
  const r = request(app).post('/api/auth/logout');
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r.send(body);
};
const revokedInserts = () => mockSql.filter((q) => /INSERT INTO revoked_tokens/.test(q.sql));
const onlineWrites = () => mockSql.filter((q) => /UPDATE drivers\s+SET is_online/.test(q.sql));
const refreshRevokes = () => mockSql.filter((q) => /UPDATE refresh_tokens SET revoked_at/.test(q.sql));

test('a valid driver token: its jti is revoked and the driver goes offline', async () => {
  const res = await logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'jti-valid' }));
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts().map((q) => q.params[0])).toEqual(['jti-valid']);
  expect(onlineWrites()).toHaveLength(1);
  expect(onlineWrites()[0].params).toEqual([false, DRIVER_ID, null, null]); // going offline keeps the stored position
});

test('an expired genuine token still logs its owner out', async () => {
  const token = jwt.sign({ id: DRIVER_ID, role: 'driver', jti: 'jti-expired', exp: Math.floor(Date.now() / 1000) - 3600 }, secret());
  const res = await logout(token);
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts().map((q) => q.params[0])).toEqual(['jti-expired']);
  expect(onlineWrites()).toHaveLength(1);
});

test('a forged token (wrong secret) changes nothing tied to it', async () => {
  const forged = jwt.sign({ id: DRIVER_ID, role: 'driver', jti: 'jti-forged' }, 'not-the-real-secret', { expiresIn: '15m' });
  const res = await logout(forged);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts()).toHaveLength(0);
  expect(onlineWrites()).toHaveLength(0); // the driver's is_online is untouched
});

test('an "alg: none" token changes nothing tied to it', async () => {
  const unsigned = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ id: DRIVER_ID, role: 'driver', jti: 'jti-none', exp: Math.floor(Date.now() / 1000) + 900 })}.`;
  const res = await logout(unsigned);
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts()).toHaveLength(0);
  expect(onlineWrites()).toHaveLength(0);
});

test('a token signed with the real secret but another algorithm (HS512) is refused', async () => {
  const res = await logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'jti-hs512' }, { algorithm: 'HS512' }));
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts()).toHaveLength(0);
  expect(onlineWrites()).toHaveLength(0);
});

test('junk in the Authorization header changes nothing', async () => {
  const res = await logout('not.a.jwt');
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts()).toHaveLength(0);
  expect(onlineWrites()).toHaveLength(0);
});

test('the refresh token in the body is revoked as before, even beside a forged bearer token', async () => {
  const forged = jwt.sign({ id: DRIVER_ID, role: 'driver', jti: 'x' }, 'wrong', { expiresIn: '15m' });
  const res = await logout(forged, { refreshToken: 'a-refresh-token' });
  expect(res.body).toEqual({ success: true });
  expect(refreshRevokes().map((q) => q.params[0])).toEqual(['a-refresh-token']);
  expect(revokedInserts()).toHaveLength(0);
  expect(onlineWrites()).toHaveLength(0);
});

test('a valid customer token: jti revoked, no driver is touched', async () => {
  const res = await logout(sign({ id: DRIVER_ID, role: 'user', jti: 'jti-user' }));
  expect(res.body).toEqual({ success: true });
  expect(revokedInserts().map((q) => q.params[0])).toEqual(['jti-user']);
  expect(onlineWrites()).toHaveLength(0);
});

test('the answer is identical whatever the token', async () => {
  const answers = await Promise.all([
    logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'a' })),
    logout(jwt.sign({ id: DRIVER_ID, role: 'driver', jti: 'b' }, 'wrong')),
    logout(null),
  ]);
  for (const a of answers) {
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ success: true });
  }
});

// G-C (decision E6): signing out clears this phone's push token from the
// account, but only when the token sent is the one on the account (the SQL
// matches both id and token) and only for a genuinely signed bearer token.
const PHONE = 'ExponentPushToken[phone-a]';
const pushClears = () => mockSql.filter((q) => /SET push_token = NULL WHERE id = \$1 AND push_token = \$2/.test(q.sql));

test('a valid driver token with its push token: clears it from that driver only', async () => {
  const res = await logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'jti-push' }), { pushToken: PHONE });
  expect(res.body).toEqual({ success: true });
  expect(pushClears()).toHaveLength(1);
  expect(pushClears()[0].sql).toMatch(/UPDATE drivers/);
  expect(pushClears()[0].params).toEqual([DRIVER_ID, PHONE]);
});

test('a valid customer token with its push token: clears it from the users table', async () => {
  await logout(sign({ id: DRIVER_ID, role: 'user', jti: 'jti-push-u' }), { pushToken: PHONE });
  expect(pushClears()).toHaveLength(1);
  expect(pushClears()[0].sql).toMatch(/UPDATE users/);
});

test('a forged token with a push token clears nothing', async () => {
  const forged = jwt.sign({ id: DRIVER_ID, role: 'driver', jti: 'f' }, 'wrong', { expiresIn: '15m' });
  const res = await logout(forged, { pushToken: PHONE });
  expect(res.body).toEqual({ success: true });
  expect(pushClears()).toHaveLength(0);
});

test('no push token (older apps) or a malformed one: nothing is cleared', async () => {
  await logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'n1' }));
  await logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'n2' }), { pushToken: 'not-a-push-token' });
  await logout(sign({ id: DRIVER_ID, role: 'driver', jti: 'n3' }), { pushToken: { $ne: null } });
  expect(pushClears()).toHaveLength(0);
});
