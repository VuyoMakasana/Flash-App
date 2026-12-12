'use strict';
/**
 * tests/unit/driverPasswordReset.test.js
 *
 * G-B (plan G2 / D1): driver "Forgot password?". Covers, on the real Express
 * app with an in-memory pg mock:
 *   - POST /api/auth/driver/forgot-password answers { success: true } for an
 *     unknown email (no row, no email) and for a known one (one fresh link,
 *     older links replaced, only the sha256 stored, the email gets the raw
 *     token);
 *   - POST /api/auth/driver/reset-password: success changes the driver's
 *     password and revokes only DRIVER refresh tokens; used, expired, unknown
 *     and badly shaped tokens are refused; the password rule;
 *   - cross-account-type: a customer reset token is refused on the driver
 *     endpoint and page, and a driver token is refused on the customer
 *     endpoint and page; neither account changes;
 *   - GET/POST /driver/reset-password pages (form, dead-link pages, success,
 *     mismatch), nothing spent on GET;
 *   - the auth rate limit applies to the new endpoints;
 *   - no token, reset link or email address in any log line (pino and
 *     console);
 *   - the driver email is a link-only https page link.
 */

const crypto = require('crypto');

jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));

// bcrypt at cost 12 is slow in pure JS and isn't what's under test.
jest.mock('bcryptjs', () => ({
  hash: jest.fn(async (pw) => `hashed:${pw}`),
  compare: jest.fn(async () => false),
}));

// Every pino line, pino-http request logs included, is kept in memory.
const mockLogLines = [];
jest.mock('../../src/config/logger', () => {
  const pino = jest.requireActual('pino');
  return pino({ level: 'info' }, { write: (line) => { mockLogLines.push(String(line)); } });
});

// The email senders are replaced (the content test loads the real module).
const mockSentDriverEmails = [];
const mockSentCustomerEmails = [];
jest.mock('../../src/services/emailService', () => {
  const actual = jest.requireActual('../../src/services/emailService');
  return {
    ...actual,
    sendDriverPasswordResetEmail: jest.fn(async (to, token) => { mockSentDriverEmails.push({ to, token }); }),
    sendPasswordResetEmail: jest.fn(async (to, token) => { mockSentCustomerEmails.push({ to, token }); }),
  };
});

const mockSha = (v) => require('crypto').createHash('sha256').update(v, 'utf8').digest('hex');

// In-memory tables behind the mocked pg pool.
const mockDb = {
  drivers: new Map(),      // id -> { email, password_hash }
  users: new Map(),        // id -> { email, password_hash }
  driverTokens: [],        // { driver_id, token_hash, expires_at, used_at }
  emailTokens: [],         // customer email_tokens: { token, type, user_id, expires_at, used_at }
  refreshTokens: [],       // { user_id, role, revoked_at }
  clientSql: [],
};
function mockQuery(sql, params = []) {
  const now = Date.now();
  // Driver lookups
  if (/SELECT \* FROM drivers WHERE email = \$1/.test(sql)) {
    const hit = [...mockDb.drivers].find(([, d]) => d.email === params[0]);
    return { rows: hit ? [{ id: hit[0], ...hit[1] }] : [], rowCount: hit ? 1 : 0 };
  }
  if (/SELECT \* FROM users WHERE email = \$1/.test(sql)) {
    const hit = [...mockDb.users].find(([, u]) => u.email === params[0]);
    return { rows: hit ? [{ id: hit[0], ...hit[1] }] : [], rowCount: hit ? 1 : 0 };
  }
  // Driver reset tokens (v48)
  if (/DELETE FROM driver_password_reset_tokens WHERE driver_id = \$1/.test(sql)) {
    const keep = mockDb.driverTokens.filter((t) => t.driver_id !== params[0]);
    mockDb.driverTokens.splice(0, mockDb.driverTokens.length, ...keep);
    return { rows: [], rowCount: 0 };
  }
  if (/INSERT INTO driver_password_reset_tokens/.test(sql)) {
    mockDb.driverTokens.push({ driver_id: params[0], token_hash: params[1], expires_at: params[2].getTime(), used_at: null });
    return { rows: [], rowCount: 1 };
  }
  if (/SELECT used_at, \(expires_at <= NOW\(\)\) AS expired\s+FROM driver_password_reset_tokens/.test(sql)) {
    const t = mockDb.driverTokens.find((r) => r.token_hash === params[0]);
    return { rows: t ? [{ used_at: t.used_at, expired: t.expires_at <= now }] : [], rowCount: t ? 1 : 0 };
  }
  if (/UPDATE driver_password_reset_tokens\s+SET used_at = NOW\(\)/.test(sql)) {
    const t = mockDb.driverTokens.find((r) => r.token_hash === params[0]);
    if (!t || t.used_at || t.expires_at <= now) return { rows: [], rowCount: 0 };
    t.used_at = new Date(now);
    return { rows: [{ driver_id: t.driver_id }], rowCount: 1 };
  }
  if (/UPDATE drivers SET password_hash = \$1/.test(sql)) {
    const d = mockDb.drivers.get(params[1]);
    d.password_hash = params[0];
    return { rows: /RETURNING email/.test(sql) ? [{ email: d.email }] : [], rowCount: 1 };
  }
  // Customer email_tokens (emailTokenService)
  if (/SELECT used_at, \(expires_at <= NOW\(\)\) AS expired\s+FROM email_tokens/.test(sql)) {
    const t = mockDb.emailTokens.find((r) => r.token === params[0] && r.type === params[1]);
    return { rows: t ? [{ used_at: t.used_at, expired: t.expires_at <= now }] : [], rowCount: t ? 1 : 0 };
  }
  if (/UPDATE email_tokens\s+SET used_at = NOW\(\)/.test(sql)) {
    const t = mockDb.emailTokens.find((r) => r.token === params[0] && r.type === params[1]);
    if (!t || t.used_at || t.expires_at <= now) return { rows: [], rowCount: 0 };
    t.used_at = new Date(now);
    return { rows: [{ user_id: t.user_id }], rowCount: 1 };
  }
  if (/UPDATE users SET password_hash = \$1/.test(sql)) {
    const u = mockDb.users.get(params[1]);
    u.password_hash = params[0];
    return { rows: /RETURNING email/.test(sql) ? [{ email: u.email }] : [], rowCount: 1 };
  }
  // Session revocation: driver-only (role filter) or the customer's (none).
  if (/UPDATE refresh_tokens SET revoked_at = NOW\(\)/.test(sql)) {
    const driverOnly = /role = 'driver'/.test(sql);
    let n = 0;
    for (const r of mockDb.refreshTokens) {
      if (r.user_id === params[0] && !r.revoked_at && (!driverOnly || r.role === 'driver')) {
        r.revoked_at = new Date(now); n += 1;
      }
    }
    return { rows: [], rowCount: n };
  }
  return { rows: [], rowCount: 0 };
}
let mockFailOn = null;
function mockSnapshot() {
  return {
    drivers: new Map([...mockDb.drivers].map(([id, d]) => [id, { ...d }])),
    users: new Map([...mockDb.users].map(([id, u]) => [id, { ...u }])),
    driverTokens: mockDb.driverTokens.map((t) => ({ ...t })),
    emailTokens: mockDb.emailTokens.map((t) => ({ ...t })),
    refreshTokens: mockDb.refreshTokens.map((t) => ({ ...t })),
  };
}
function mockRestore(snap) {
  for (const k of ['drivers', 'users']) {
    mockDb[k].clear();
    for (const [id, v] of snap[k]) mockDb[k].set(id, v);
  }
  for (const k of ['driverTokens', 'emailTokens', 'refreshTokens']) {
    mockDb[k].splice(0, mockDb[k].length, ...snap[k]);
  }
}
jest.mock('../../src/config/database', () => {
  const query = jest.fn(async (sql, params) => mockQuery(sql, params));
  const connect = jest.fn(async () => {
    let snap = null;
    return {
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        mockDb.clientSql.push(sql);
        if (sql === 'BEGIN') { snap = mockSnapshot(); return { rows: [] }; }
        if (sql === 'COMMIT') { snap = null; return { rows: [] }; }
        if (sql === 'ROLLBACK') { if (snap) mockRestore(snap); snap = null; return { rows: [] }; }
        if (mockFailOn && mockFailOn.test(sql)) { mockFailOn = null; throw new Error('deadlock detected'); }
        return mockQuery(sql, params);
      }),
    };
  });
  return { query, connect, on: jest.fn(), end: jest.fn() };
});

const request = require('supertest');
const service = require('../../src/services/driverPasswordResetService');

const DRIVER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const DRIVER_EMAIL = 'driver.person@example.com';
const USER_EMAIL = 'customer.person@example.com';
const HOUR = 60 * 60 * 1000;
const NEW_PW = 'a-new-driver-password';

// A driver link stored the way the service stores it (hash only).
function makeDriverToken({ expiresIn = HOUR, used = false, driverId = DRIVER_ID } = {}) {
  const token = crypto.randomBytes(48).toString('hex');
  mockDb.driverTokens.push({
    driver_id: driverId, token_hash: mockSha(token),
    expires_at: Date.now() + expiresIn, used_at: used ? new Date() : null,
  });
  return token;
}
// A customer link, stored as email_tokens stores it today (raw).
function makeCustomerToken() {
  const token = crypto.randomBytes(48).toString('hex');
  mockDb.emailTokens.push({ token, type: 'password_reset', user_id: USER_ID, expires_at: Date.now() + HOUR, used_at: null });
  return token;
}

let app;
const savedRender = process.env.RENDER;
beforeAll(() => {
  process.env.RENDER = 'true'; // production client-IP handling (CF-Connecting-IP)
  app = require('../../src/server').createApp().app;
});
afterAll(() => { if (savedRender === undefined) delete process.env.RENDER; else process.env.RENDER = savedRender; });

let ipSeq = 0;
const freshIp = () => `198.51.100.${(ipSeq += 1)}`;

// C1: forgot-password allows 5 per email per 15 minutes. These tests reuse
// the same two addresses many times, as if each test were its own 15 minutes.
const {
  userEmailActionAccountLimiter, driverEmailActionAccountLimiter,
  userSignInAccountLimiter, driverSignInAccountLimiter,
} = require('../../src/middleware/rateLimiter');

let consoleSpies = [];
beforeEach(() => {
  driverEmailActionAccountLimiter.resetKey(`driver:${DRIVER_EMAIL}`);
  userEmailActionAccountLimiter.resetKey(`user:${USER_EMAIL}`);
  driverSignInAccountLimiter.resetKey(`driver:${DRIVER_EMAIL}`);
  userSignInAccountLimiter.resetKey(`user:${USER_EMAIL}`);
  userSignInAccountLimiter.resetKey(`user:${DRIVER_EMAIL}`);
  mockDb.drivers.clear();
  mockDb.drivers.set(DRIVER_ID, { email: DRIVER_EMAIL, password_hash: 'old-driver-hash' });
  mockDb.users.clear();
  mockDb.users.set(USER_ID, { email: USER_EMAIL, password_hash: 'old-user-hash' });
  mockDb.driverTokens.length = 0;
  mockDb.emailTokens.length = 0;
  mockDb.refreshTokens.splice(0, mockDb.refreshTokens.length,
    { user_id: DRIVER_ID, role: 'driver', revoked_at: null },
    { user_id: DRIVER_ID, role: 'driver', revoked_at: null },
    // Same id, customer role: must survive a driver reset.
    { user_id: DRIVER_ID, role: 'user', revoked_at: null },
    { user_id: USER_ID, role: 'user', revoked_at: null });
  mockDb.clientSql.length = 0;
  mockFailOn = null;
  mockLogLines.length = 0;
  mockSentDriverEmails.length = 0;
  mockSentCustomerEmails.length = 0;
  consoleSpies = ['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());

// Everything any logger was given during the test.
function allLogText() {
  const consoleText = consoleSpies.flatMap((s) => s.mock.calls).map((args) => args.map((a) => {
    if (a instanceof Error) return `${a.message} ${a.stack}`;
    try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (_) { return String(a); }
  }).join(' ')).join('\n');
  return `${mockLogLines.join('\n')}\n${consoleText}`;
}

const forgot = (email, ip = freshIp()) =>
  request(app).post('/api/auth/driver/forgot-password').set('CF-Connecting-IP', ip).send({ email });
const reset = (token, newPassword = NEW_PW, ip = freshIp()) =>
  request(app).post('/api/auth/driver/reset-password').set('CF-Connecting-IP', ip).send({ token, newPassword });
const flush = () => new Promise((r) => setImmediate(r));
const driverSessionsRevoked = () => mockDb.refreshTokens.filter((r) => r.user_id === DRIVER_ID && r.role === 'driver' && r.revoked_at).length;

// ── The service ─────────────────────────────────────────────────────────────

describe('driverPasswordResetService', () => {
  test('a token is 96 lowercase hex characters; anything else is not token-shaped', () => {
    expect(service.isTokenShaped('a'.repeat(96))).toBe(true);
    for (const bad of [undefined, null, '', 'a'.repeat(95), 'a'.repeat(97), 'A'.repeat(96), ['a'.repeat(96)], { t: 1 }, 'z'.repeat(96)]) {
      expect(service.isTokenShaped(bad)).toBe(false);
    }
  });

  test('issueResetToken stores only the sha256 and replaces older links', async () => {
    const older = makeDriverToken();
    const token = await service.issueResetToken(DRIVER_ID);
    expect(service.isTokenShaped(token)).toBe(true);
    expect(mockDb.driverTokens).toHaveLength(1);
    expect(mockDb.driverTokens[0].token_hash).toBe(mockSha(token));
    expect(JSON.stringify(mockDb.driverTokens)).not.toContain(token);
    expect(await service.getTokenState(older)).toBe('invalid');
    expect(await service.getTokenState(token)).toBe('valid');
    const ttl = mockDb.driverTokens[0].expires_at - Date.now();
    expect(ttl).toBeGreaterThan(HOUR - 60000);
    expect(ttl).toBeLessThanOrEqual(HOUR);
  });

  test('a badly shaped token never reaches SQL', async () => {
    const pool = require('../../src/config/database');
    pool.query.mockClear();
    pool.connect.mockClear();
    expect(await service.getTokenState('not-a-token')).toBe('invalid');
    expect(await service.resetDriverPasswordWithToken(['x'], NEW_PW)).toEqual({ ok: false, state: 'invalid' });
    // (Other app start-up work may use the pool; none of it touches this table.)
    const tokenSql = pool.query.mock.calls.filter(([sql]) => /driver_password_reset_tokens/.test(sql));
    expect(tokenSql).toHaveLength(0);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('a failure part-way through the reset rolls everything back', async () => {
    const token = makeDriverToken();
    mockFailOn = /UPDATE refresh_tokens/;
    await expect(service.resetDriverPasswordWithToken(token, NEW_PW)).rejects.toThrow('deadlock detected');
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
    expect(mockDb.driverTokens[0].used_at).toBeNull();
    expect(driverSessionsRevoked()).toBe(0);
    expect(mockDb.clientSql).toContain('ROLLBACK');
  });
});

// ── POST /api/auth/driver/forgot-password ───────────────────────────────────

describe('POST /api/auth/driver/forgot-password', () => {
  test('an unknown email gets the same answer, and nothing is stored or sent', async () => {
    const res = await forgot('nobody-here@example.com');
    await flush();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mockDb.driverTokens).toHaveLength(0);
    expect(mockSentDriverEmails).toHaveLength(0);
  });

  test('a known driver email gets the same answer, one link, and the email carries the raw token', async () => {
    const res = await forgot(DRIVER_EMAIL);
    await flush();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(mockDb.driverTokens).toHaveLength(1);
    expect(mockSentDriverEmails).toHaveLength(1);
    expect(mockSentDriverEmails[0].to).toBe(DRIVER_EMAIL);
    expect(mockDb.driverTokens[0].token_hash).toBe(mockSha(mockSentDriverEmails[0].token));
    expect(mockSentCustomerEmails).toHaveLength(0);
  });

  test('a customer email is unknown here: generic answer, no customer link, no email', async () => {
    const res = await forgot(USER_EMAIL);
    await flush();
    expect(res.body).toEqual({ success: true });
    expect(mockDb.driverTokens).toHaveLength(0);
    expect(mockDb.emailTokens).toHaveLength(0);
    expect(mockSentDriverEmails).toHaveLength(0);
    expect(mockSentCustomerEmails).toHaveLength(0);
  });

  test('the answer is the same when the email fails to send', async () => {
    const { sendDriverPasswordResetEmail } = require('../../src/services/emailService');
    sendDriverPasswordResetEmail.mockImplementationOnce(async () => { throw new Error('smtp down'); });
    const res = await forgot(DRIVER_EMAIL);
    await flush();
    expect(res.body).toEqual({ success: true });
  });

  test('a missing email gets exactly the customer route answer, and nothing is stored or sent', async () => {
    const driverRes = await request(app).post('/api/auth/driver/forgot-password').set('CF-Connecting-IP', freshIp()).send({});
    const userRes = await request(app).post('/api/auth/user/forgot-password').set('CF-Connecting-IP', freshIp()).send({});
    await flush();
    expect(driverRes.status).toBe(userRes.status);
    expect(driverRes.body).toEqual(userRes.body);
    expect(mockDb.driverTokens).toHaveLength(0);
    expect(mockSentDriverEmails).toHaveLength(0);
  });

  test('C1 limits: 5 per email, then 20 per IP shared with the reset endpoint', async () => {
    const ip = freshIp();
    for (let i = 0; i < 5; i++) expect((await forgot('nobody@example.com', ip)).status).toBe(200);
    const perEmail = await forgot('nobody@example.com', freshIp());
    expect(perEmail.status).toBe(429);
    expect(perEmail.body.error).toMatch(/^Too many attempts\. Try again in \d+ minutes?\.$/);
    // Per IP: 20 email-sending requests in all (the 5 above count too).
    for (let i = 0; i < 15; i++) expect((await forgot(`nobody${i}@example.com`, ip)).status).toBe(200);
    expect((await forgot('someone-else@example.com', ip)).status).toBe(429);
    // Same IP counter as the reset endpoint.
    expect((await reset('a'.repeat(96), NEW_PW, ip)).status).toBe(429);
  });
});

// ── POST /api/auth/driver/reset-password ────────────────────────────────────

describe('POST /api/auth/driver/reset-password', () => {
  test('the full flow: request a link, reset, old link refused, sessions revoked', async () => {
    await forgot(DRIVER_EMAIL);
    await flush();
    const token = mockSentDriverEmails[0].token;

    const ok = await reset(token);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ success: true, message: 'Password updated. Please log in with your new password.' });
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe(`hashed:${NEW_PW}`);
    expect(driverSessionsRevoked()).toBe(2);
    // The customer-role row with the same id is untouched (role filter).
    expect(mockDb.refreshTokens.find((r) => r.role === 'user' && r.user_id === DRIVER_ID).revoked_at).toBeNull();
    expect(mockDb.refreshTokens.find((r) => r.user_id === USER_ID).revoked_at).toBeNull();

    const again = await reset(token, 'another-password-2');
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('Invalid or expired reset link. Please request a new one.');
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe(`hashed:${NEW_PW}`);
  });

  test('an expired link is refused and changes nothing', async () => {
    const token = makeDriverToken({ expiresIn: -1000 });
    const res = await reset(token);
    expect(res.status).toBe(400);
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
    expect(driverSessionsRevoked()).toBe(0);
  });

  test('a used link is refused and changes nothing', async () => {
    const token = makeDriverToken({ used: true });
    expect((await reset(token)).status).toBe(400);
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
  });

  test('an older link replaced by a newer request is refused', async () => {
    await forgot(DRIVER_EMAIL); await flush();
    await forgot(DRIVER_EMAIL); await flush();
    const [first, second] = mockSentDriverEmails.map((e) => e.token);
    expect((await reset(first)).status).toBe(400);
    expect((await reset(second)).status).toBe(200);
  });

  test('unknown, junk and missing tokens are refused', async () => {
    expect((await reset('b'.repeat(96))).status).toBe(400);
    expect((await reset('../../etc')).status).toBe(400);
    expect((await request(app).post('/api/auth/driver/reset-password').set('CF-Connecting-IP', freshIp()).send({ newPassword: NEW_PW })).status).toBe(400);
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
  });

  test('a password under 10 characters is refused and the link stays usable', async () => {
    const token = makeDriverToken();
    const res = await reset(token, 'short-pw');
    expect(res.status).toBe(400);
    expect(mockDb.driverTokens[0].used_at).toBeNull();
    expect((await reset(token)).status).toBe(200);
  });
});

// ── Cross-account-type ──────────────────────────────────────────────────────

describe('a link only works for its own account type', () => {
  test('a customer reset token is refused on the driver endpoint; neither account changes', async () => {
    const customerToken = makeCustomerToken();
    const res = await reset(customerToken);
    expect(res.status).toBe(400);
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-user-hash');
    expect(mockDb.emailTokens[0].used_at).toBeNull();
  });

  test('a driver reset token is refused on the customer endpoint; neither account changes', async () => {
    const driverToken = makeDriverToken();
    const res = await request(app).post('/api/auth/user/reset-password').set('CF-Connecting-IP', freshIp())
      .send({ token: driverToken, newPassword: NEW_PW });
    expect(res.status).toBe(400);
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-user-hash');
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
    expect(mockDb.driverTokens[0].used_at).toBeNull();
  });

  test('the same holds on the web pages', async () => {
    const customerToken = makeCustomerToken();
    const driverToken = makeDriverToken();
    const onDriverPage = await request(app).get(`/driver/reset-password?token=${customerToken}`).set('CF-Connecting-IP', freshIp());
    expect(onDriverPage.status).toBe(400);
    const onCustomerPage = await request(app).get(`/reset-password?token=${driverToken}`).set('CF-Connecting-IP', freshIp());
    expect(onCustomerPage.status).toBe(400);
    const postDriver = await request(app).post('/driver/reset-password').set('CF-Connecting-IP', freshIp()).type('form')
      .send({ token: customerToken, password: NEW_PW, confirm: NEW_PW });
    expect(postDriver.status).toBe(400);
    const postCustomer = await request(app).post('/reset-password').set('CF-Connecting-IP', freshIp()).type('form')
      .send({ token: driverToken, password: NEW_PW, confirm: NEW_PW });
    expect(postCustomer.status).toBe(400);
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-user-hash');
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
  });
});

// ── /driver/reset-password pages ────────────────────────────────────────────

describe('/driver/reset-password pages', () => {
  const getPage = (token) => request(app).get(`/driver/reset-password?token=${token}`).set('CF-Connecting-IP', freshIp());
  const postPage = (form) => request(app).post('/driver/reset-password').set('CF-Connecting-IP', freshIp()).type('form').send(form);

  function expectPageHeaders(res) {
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.text).not.toMatch(/<script/i);
  }

  test('a valid link shows the form posting to the driver page, and spends nothing', async () => {
    const token = makeDriverToken();
    const res = await getPage(token);
    expect(res.status).toBe(200);
    expectPageHeaders(res);
    expect(res.text).toContain('<form method="post" action="/driver/reset-password">');
    expect(res.text).toContain(`name="token" value="${token}"`);
    expect(mockDb.driverTokens[0].used_at).toBeNull();
    expect(res.text).not.toContain(DRIVER_EMAIL);
  });

  test('expired, used and unknown links get the driver wording', async () => {
    const expired = await getPage(makeDriverToken({ expiresIn: -1000 }));
    expect(expired.status).toBe(410);
    expect(expired.text).toContain('This link has expired');
    expect(expired.text).toContain('open the Flash Driver app, tap Forgot password?');
    const used = await getPage(makeDriverToken({ used: true }));
    expect(used.status).toBe(410);
    expect(used.text).toContain('open the Flash Driver app and sign in with it');
    const unknown = await getPage('c'.repeat(96));
    expect(unknown.status).toBe(400);
    expectPageHeaders(unknown);
  });

  test('POST sets the password, revokes driver sessions, and the link then reads as used', async () => {
    const token = makeDriverToken();
    const res = await postPage({ token, password: NEW_PW, confirm: NEW_PW });
    expect(res.status).toBe(200);
    expectPageHeaders(res);
    expect(res.text).toContain('Open the Flash Driver app and sign in with your new password.');
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe(`hashed:${NEW_PW}`);
    expect(driverSessionsRevoked()).toBe(2);
    const again = await postPage({ token, password: NEW_PW, confirm: NEW_PW });
    expect(again.status).toBe(410);
  });

  test('a mismatch or short password re-shows the driver form and spends nothing', async () => {
    const token = makeDriverToken();
    const mismatch = await postPage({ token, password: NEW_PW, confirm: 'something-else-1' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.text).toContain('The two passwords don&#39;t match.');
    expect(mismatch.text).toContain('action="/driver/reset-password"');
    const short = await postPage({ token, password: 'short', confirm: 'short' });
    expect(short.status).toBe(400);
    expect(mockDb.driverTokens[0].used_at).toBeNull();
    expect(mockDb.drivers.get(DRIVER_ID).password_hash).toBe('old-driver-hash');
  });

  test('the customer pages still post to /reset-password and say "Open Flash"', async () => {
    const token = makeCustomerToken();
    const form = await request(app).get(`/reset-password?token=${token}`).set('CF-Connecting-IP', freshIp());
    expect(form.text).toContain('<form method="post" action="/reset-password">');
    const done = await request(app).post('/reset-password').set('CF-Connecting-IP', freshIp()).type('form')
      .send({ token, password: NEW_PW, confirm: NEW_PW });
    expect(done.status).toBe(200);
    expect(done.text).toContain('Open Flash and sign in with your new password.');
  });

  test('the page POST shares the email-action limiter (20 per 15 minutes per IP)', async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) {
      const r = await request(app).post('/driver/reset-password').set('CF-Connecting-IP', ip).type('form').send({ token: 'x' });
      expect(r.status).toBe(400);
    }
    const blocked = await request(app).post('/driver/reset-password').set('CF-Connecting-IP', ip).type('form').send({ token: 'x' });
    expect(blocked.status).toBe(429);
    expect(blocked.text).toContain('Too many attempts');
  });
});

// ── C1b: a successful reset clears that account's sign-in lock (FI-251) ───

describe('C1b: a successful password reset clears the sign-in lock', () => {
  const login = (role, email) => request(app).post(`/api/auth/${role}/login`)
    .set('CF-Connecting-IP', freshIp()).send({ email, password: 'wrong-password' });
  const lock = async (role, email) => {
    for (let i = 0; i < 5; i++) expect((await login(role, email)).status).toBe(401);
    expect((await login(role, email)).status).toBe(429);
  };

  test('driver: locked, reset through the app, then sign-in is open again (typed in another case)', async () => {
    await lock('driver', DRIVER_EMAIL.toUpperCase());
    expect((await reset(makeDriverToken())).status).toBe(200);
    expect((await login('driver', DRIVER_EMAIL)).status).toBe(401);
  });

  test('driver: a reset through the emailed page clears it too', async () => {
    await lock('driver', DRIVER_EMAIL);
    const done = await request(app).post('/driver/reset-password').set('CF-Connecting-IP', freshIp()).type('form')
      .send({ token: makeDriverToken(), password: NEW_PW, confirm: NEW_PW });
    expect(done.status).toBe(200);
    expect((await login('driver', DRIVER_EMAIL)).status).toBe(401);
  });

  test('customer: locked, reset, then sign-in is open again', async () => {
    await lock('user', USER_EMAIL);
    const done = await request(app).post('/api/auth/user/reset-password').set('CF-Connecting-IP', freshIp())
      .send({ token: makeCustomerToken(), newPassword: NEW_PW });
    expect(done.status).toBe(200);
    expect((await login('user', USER_EMAIL)).status).toBe(401);
  });

  test('a failed reset (used link) leaves the lock on', async () => {
    await lock('driver', DRIVER_EMAIL);
    expect((await reset(makeDriverToken({ used: true }))).status).not.toBe(200);
    expect((await login('driver', DRIVER_EMAIL)).status).toBe(429);
  });

  test("a driver reset never clears a customer lock on the same email", async () => {
    await lock('user', DRIVER_EMAIL);
    expect((await reset(makeDriverToken())).status).toBe(200);
    expect((await login('user', DRIVER_EMAIL)).status).toBe(429);
  });
});

// ── Nothing sensitive in the logs ───────────────────────────────────────────

describe('logs', () => {
  test('no token, link, password or email address in any log line', async () => {
    await forgot(DRIVER_EMAIL);
    await forgot('nobody-at-all@example.com');
    await flush();
    const token = mockSentDriverEmails[0].token;
    await request(app).get(`/driver/reset-password?token=${token}`).set('CF-Connecting-IP', freshIp());
    await request(app).post('/driver/reset-password').set('CF-Connecting-IP', freshIp()).type('form')
      .send({ token, password: NEW_PW, confirm: NEW_PW });
    await reset(token);

    // A failing email send logs only its message.
    const { sendDriverPasswordResetEmail } = require('../../src/services/emailService');
    sendDriverPasswordResetEmail.mockImplementationOnce(async () => { throw new Error('smtp down'); });
    await forgot(DRIVER_EMAIL);
    await flush();

    const all = allLogText();
    expect(mockLogLines.length).toBeGreaterThan(0);
    expect(all).toMatch(/\/driver\/reset-password\?token=\[REDACTED\]/);
    // The failed send's token: the newest row's raw value isn't kept, so check
    // its hash instead.
    const failedSendHash = mockDb.driverTokens[mockDb.driverTokens.length - 1].token_hash;
    for (const secret of [token, mockSha(token), failedSendHash, NEW_PW, DRIVER_EMAIL, 'nobody-at-all@example.com']) {
      expect(all).not.toContain(secret);
    }
  });
});

// ── The email ───────────────────────────────────────────────────────────────

describe('sendDriverPasswordResetEmail', () => {
  test('a link-only https page link to /driver/reset-password; no code, no flash://', async () => {
    const sent = [];
    const saved = { key: process.env.RESEND_API_KEY, app: process.env.APP_URL };
    process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
    process.env.APP_URL = 'https://api.flashdelivery.co.za';
    const savedFetch = global.fetch;
    global.fetch = jest.fn(async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ id: 'email_1' }), text: async () => '' };
    });
    try {
      let svc;
      jest.isolateModules(() => { svc = jest.requireActual('../../src/services/emailService'); });
      const token = 'd'.repeat(96);
      await svc.sendDriverPasswordResetEmail('driver@example.com', token);
      expect(sent).toHaveLength(1);
      const { html, text, subject } = sent[0];
      const link = `https://api.flashdelivery.co.za/driver/reset-password?token=${token}`;
      expect(subject).toBe('Reset your Flash Driver password');
      expect(html).toContain(`<a href="${link}"`);
      expect(html.split(link).length - 1).toBe(2); // button + copy link
      // The token appears only inside the link (no paste-a-code fallback).
      expect(text.split(token).length - 1).toBe(1);
      expect(text).toContain(link);
      expect(text).not.toMatch(/code/i);
      expect(`${html}\n${text}`).not.toMatch(/flash:\/\//);
    } finally {
      global.fetch = savedFetch;
      if (saved.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved.key;
      if (saved.app === undefined) delete process.env.APP_URL; else process.env.APP_URL = saved.app;
    }
  });
});

// ── No email transport configured (CodeRabbit on #124, founder 2026-12-11) ──

describe('sendEmail with no transport configured', () => {
  const ENV_KEYS = ['NODE_ENV', 'RESEND_API_KEY', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'APP_URL'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ['RESEND_API_KEY', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) delete process.env[k];
    process.env.APP_URL = 'https://api.flashdelivery.co.za';
  });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  function loadFresh() {
    let svc;
    jest.isolateModules(() => { svc = jest.requireActual('../../src/services/emailService'); });
    return svc;
  }
  const token = 'e'.repeat(96);

  test.each([
    ['sendDriverPasswordResetEmail', 'driver.person@example.com'],
    ['sendPasswordResetEmail', 'customer.person@example.com'],
  ])('production: %s fails, and prints neither the recipient nor the body', async (fn, to) => {
    process.env.NODE_ENV = 'production';
    const svc = loadFresh();
    const fetchSpy = jest.spyOn(global, 'fetch');
    await expect(svc[fn](to, token)).rejects.toThrow('Email not sent: no email transport is configured');
    expect(fetchSpy).not.toHaveBeenCalled();
    const printed = allLogText();
    expect(printed).not.toContain(to);
    expect(printed).not.toContain(token);
    expect(printed).not.toContain('reset-password?token=');
  });

  test('development: still prints the email to the console and resolves', async () => {
    process.env.NODE_ENV = 'development';
    const svc = loadFresh();
    await expect(svc.sendDriverPasswordResetEmail('dev@example.com', token)).resolves.toEqual({ messageId: 'dev-mode-no-send' });
    const printed = allLogText();
    expect(printed).toContain('DEV MODE');
    expect(printed).toContain(`/driver/reset-password?token=${token}`);
  });
});
