'use strict';
/**
 * tests/unit/emailLinkPages.test.js
 *
 * Customer email links (verify email, reset password) open pages on the API
 * host instead of flash:// deep links, which the user app can't open and
 * Gmail drops. Before this, GET /verify-email and GET /reset-password were
 * 404s. Covers, on the real Express app:
 *   - GET pages for a valid, expired, used and unknown token;
 *   - nothing is spent on GET (link scanners); the POST spends it once;
 *   - POST success and failure for both pages, password rules, mismatch;
 *   - no-store and noindex on every page; no script tags;
 *   - the token never appears in a log line (pino request log included);
 *   - the JSON API (/api/auth/user/verify-email, /reset-password) answers
 *     exactly as before, through the same shared service;
 *   - the emails use https page links and contain no flash:// link.
 */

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

// A small in-memory email_tokens table behind the mocked pg pool.
const mockDb = { tokens: [], users: new Map(), revokedFor: [], clientSql: [] };
function mockFindToken(token, type) {
  return mockDb.tokens.find((t) => t.token === token && t.type === type);
}
function mockQuery(sql, params = []) {
  const now = Date.now();
  if (/SELECT used_at, \(expires_at <= NOW\(\)\) AS expired/.test(sql)) {
    const t = mockFindToken(params[0], params[1]);
    return { rows: t ? [{ used_at: t.used_at, expired: t.expires_at <= now }] : [], rowCount: t ? 1 : 0 };
  }
  if (/UPDATE email_tokens\s+SET used_at = NOW\(\)/.test(sql)) {
    const t = mockFindToken(params[0], params[1]);
    if (!t || t.used_at || t.expires_at <= now) return { rows: [], rowCount: 0 };
    t.used_at = new Date(now);
    return { rows: [{ user_id: t.user_id }], rowCount: 1 };
  }
  if (/UPDATE users SET email_verified = true/.test(sql)) {
    mockDb.users.get(params[0]).email_verified = true;
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE users SET password_hash = \$1/.test(sql)) {
    mockDb.users.get(params[1]).password_hash = params[0];
    return { rows: [], rowCount: 1 };
  }
  if (/UPDATE refresh_tokens SET revoked_at = NOW\(\)/.test(sql)) {
    mockDb.revokedFor.push(params[0]);
    return { rows: [], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
}
// Transaction-aware: BEGIN snapshots the fake tables, ROLLBACK restores them,
// COMMIT keeps the changes. mockFailOn (a regex) makes the next matching
// statement inside a transaction throw, to test a failure part-way through.
// Every statement the pooled client runs is recorded in mockDb.clientSql.
let mockFailOn = null;
function mockSnapshot() {
  return {
    tokens: mockDb.tokens.map((t) => ({ ...t })),
    users: new Map([...mockDb.users].map(([id, u]) => [id, { ...u }])),
    revokedFor: [...mockDb.revokedFor],
  };
}
function mockRestore(snap) {
  mockDb.tokens.splice(0, mockDb.tokens.length, ...snap.tokens);
  mockDb.users.clear();
  for (const [id, u] of snap.users) mockDb.users.set(id, u);
  mockDb.revokedFor.splice(0, mockDb.revokedFor.length, ...snap.revokedFor);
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
const pool = require('../../src/config/database');
const { redactUrl, redactQuery } = require('../../src/utils/redactUrl');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const HOUR = 60 * 60 * 1000;
let seq = 0;
function makeToken(type, { expiresIn = HOUR, used = false } = {}) {
  seq += 1;
  const token = `${String(seq).padStart(4, '0')}${'ab'.repeat(46)}`; // 96 chars, like the real ones
  mockDb.tokens.push({
    token, type, user_id: USER_ID,
    expires_at: Date.now() + expiresIn,
    used_at: used ? new Date() : null,
  });
  return token;
}
const VERIFY = 'email_verification';
const RESET = 'password_reset';

let app;
const savedRender = process.env.RENDER;
beforeAll(() => {
  process.env.RENDER = 'true'; // production client-IP handling (CF-Connecting-IP)
  app = require('../../src/server').createApp().app;
});
afterAll(() => { if (savedRender === undefined) delete process.env.RENDER; else process.env.RENDER = savedRender; });

let ipSeq = 0;
const freshIp = () => `203.0.113.${(ipSeq += 1)}`;

beforeEach(() => {
  mockDb.tokens.length = 0;
  mockDb.users.clear();
  mockDb.users.set(USER_ID, { email_verified: false, password_hash: 'old-hash' });
  mockDb.revokedFor.length = 0;
  mockDb.clientSql.length = 0;
  mockFailOn = null;
  mockLogLines.length = 0;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

function expectPageHeaders(res) {
  expect(res.headers['content-type']).toMatch(/^text\/html/);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.text).not.toMatch(/<script/i);
}

const get = (path) => request(app).get(path).set('CF-Connecting-IP', freshIp());
const postForm = (path, form, ip = freshIp()) =>
  request(app).post(path).set('CF-Connecting-IP', ip).type('form').send(form);

// ── GET /verify-email ───────────────────────────────────────────────────────

describe('GET /verify-email', () => {
  test('a valid link shows the "Confirm my email" form and spends nothing', async () => {
    const token = makeToken(VERIFY);
    const res = await get(`/verify-email?token=${token}`);
    expect(res.status).toBe(200);
    expectPageHeaders(res);
    expect(res.text).toContain('Confirm my email');
    expect(res.text).toContain('<form method="post" action="/verify-email">');
    expect(res.text).toContain(`name="token" value="${token}"`);
    expect(mockDb.tokens[0].used_at).toBeNull();
    expect(mockDb.users.get(USER_ID).email_verified).toBe(false);
  });

  test('opening the link twice (e.g. a mail scanner first) still leaves it usable', async () => {
    const token = makeToken(VERIFY);
    await get(`/verify-email?token=${token}`);
    const res = await get(`/verify-email?token=${token}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Confirm my email');
  });

  test('an expired link says so and how to get a new one', async () => {
    const token = makeToken(VERIFY, { expiresIn: -1000 });
    const res = await get(`/verify-email?token=${token}`);
    expect(res.status).toBe(410);
    expectPageHeaders(res);
    expect(res.text).toContain('This link has expired');
    expect(res.text).toContain('24 hours');
    expect(res.text).toContain('Resend Email');
    expect(res.text).not.toContain(token);
  });

  test('a used link says so', async () => {
    const token = makeToken(VERIFY, { used: true });
    const res = await get(`/verify-email?token=${token}`);
    expect(res.status).toBe(410);
    expect(res.text).toContain('This link has already been used');
    expect(res.text).not.toContain(token);
  });

  test('an unknown, missing, repeated or oversized token is "doesn\'t work", and is never echoed', async () => {
    for (const q of ['?token=nope<script>', '', '?token=a&token=b', `?token=${'x'.repeat(200)}`]) {
      const res = await get(`/verify-email${q}`);
      expect(res.status).toBe(400);
      expectPageHeaders(res);
      expect(res.text).toContain('This link doesn&#39;t work');
      expect(res.text).not.toContain('nope');
      expect(res.text).not.toContain('xxxx');
    }
  });

  test('a password-reset token is not accepted on the verify page', async () => {
    const token = makeToken(RESET);
    const res = await get(`/verify-email?token=${token}`);
    expect(res.status).toBe(400);
  });

  test('a database error shows a plain error page, not a stack', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection refused'));
    const res = await get(`/verify-email?token=${makeToken(VERIFY)}`);
    expect(res.status).toBe(500);
    expectPageHeaders(res);
    expect(res.text).toContain('Something went wrong on our side');
    expect(res.text).not.toContain('connection refused');
  });
});

// ── POST /verify-email ──────────────────────────────────────────────────────

describe('POST /verify-email', () => {
  test('confirms the email and spends the token', async () => {
    const token = makeToken(VERIFY);
    const res = await postForm('/verify-email', { token });
    expect(res.status).toBe(200);
    expectPageHeaders(res);
    expect(res.text).toContain('Email confirmed');
    expect(res.text).toContain('Open Flash and sign in.');
    expect(mockDb.users.get(USER_ID).email_verified).toBe(true);
    expect(mockDb.tokens[0].used_at).not.toBeNull();
  });

  test('a second POST with the same link is "already used"', async () => {
    const token = makeToken(VERIFY);
    await postForm('/verify-email', { token });
    const res = await postForm('/verify-email', { token });
    expect(res.status).toBe(410);
    expect(res.text).toContain('This link has already been used');
  });

  test('an expired or unknown token changes nothing', async () => {
    const expired = makeToken(VERIFY, { expiresIn: -1000 });
    expect((await postForm('/verify-email', { token: expired })).status).toBe(410);
    expect((await postForm('/verify-email', { token: 'unknown' })).status).toBe(400);
    expect((await postForm('/verify-email', {})).status).toBe(400);
    expect(mockDb.users.get(USER_ID).email_verified).toBe(false);
  });

  test('the POST uses the email-action limit (20 per 15 minutes) and refuses with a page showing the minutes left', async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) {
      const r = await postForm('/verify-email', { token: 'unknown' }, ip);
      expect(r.status).toBe(400);
    }
    const blocked = await postForm('/verify-email', { token: 'unknown' }, ip);
    expect(blocked.status).toBe(429);
    expectPageHeaders(blocked);
    expect(blocked.text).toContain('Too many attempts');
    expect(blocked.text).toContain('Try again in 15 minutes, then open the link from your email again.');
  });

  test('the page POSTs and /api/auth/user/verify-email share the one email-action counter', async () => {
    const ip = freshIp();
    const a = await postForm('/verify-email', { token: 'unknown' }, ip);
    const b = await request(app).post('/api/auth/user/verify-email').set('CF-Connecting-IP', ip).send({ token: 'unknown' });
    expect(Number(b.headers['ratelimit-remaining'])).toBe(Number(a.headers['ratelimit-remaining']) - 1);
  });

  test('GET is not limited by the email-action limiter (20), only by the general one', async () => {
    const ip = freshIp();
    for (let i = 0; i < 22; i++) {
      const r = await request(app).get('/verify-email?token=unknown').set('CF-Connecting-IP', ip);
      expect(r.status).toBe(400);
    }
  });

  // C1b: the page GETs carry no token, so they use the per-IP general limit
  // (600 per 15 minutes).
  test('GETs use the general API limit (600 per 15 minutes per IP) and refuse with a page, without a lookup', async () => {
    const ip = freshIp();
    for (let i = 0; i < 600; i++) {
      const path = i % 2 ? '/verify-email?token=unknown' : '/reset-password?token=unknown';
      const r = await request(app).get(path).set('CF-Connecting-IP', ip);
      expect(r.status).toBe(400);
    }
    pool.query.mockClear();
    const blocked = await request(app).get('/reset-password?token=unknown').set('CF-Connecting-IP', ip);
    expect(blocked.status).toBe(429);
    expectPageHeaders(blocked);
    expect(blocked.text).toContain('Too many attempts');
    expect(blocked.text).toContain('Try again in 15 minutes');
    expect(pool.query).not.toHaveBeenCalled();
  }, 240000);

  test('page GETs and /api/ share the one general counter', async () => {
    const ip = freshIp();
    const a = await request(app).get('/verify-email?token=unknown').set('CF-Connecting-IP', ip);
    const b = await request(app).get('/api/status/hours').set('CF-Connecting-IP', ip);
    expect(Number(b.headers['ratelimit-remaining'])).toBe(Number(a.headers['ratelimit-remaining']) - 1);
  });
});

// ── GET /reset-password ─────────────────────────────────────────────────────

describe('GET /reset-password', () => {
  test('a valid link shows the new-password form and spends nothing', async () => {
    const token = makeToken(RESET);
    const res = await get(`/reset-password?token=${token}`);
    expect(res.status).toBe(200);
    expectPageHeaders(res);
    expect(res.text).toContain('Set a new password');
    expect(res.text).toContain('<form method="post" action="/reset-password">');
    expect(res.text).toMatch(/name="password" type="password" autocomplete="new-password" minlength="10"/);
    expect(res.text).toMatch(/name="confirm" type="password"/);
    expect(res.text).toContain('At least 10 characters.');
    expect(mockDb.tokens[0].used_at).toBeNull();
  });

  test('expired, used and unknown links each get their own page', async () => {
    const expired = await get(`/reset-password?token=${makeToken(RESET, { expiresIn: -1 })}`);
    expect(expired.status).toBe(410);
    expect(expired.text).toContain('This link has expired');
    expect(expired.text).toContain('1 hour');
    expect(expired.text).toContain('Forgot password?');

    const used = await get(`/reset-password?token=${makeToken(RESET, { used: true })}`);
    expect(used.status).toBe(410);
    expect(used.text).toContain('This link has already been used');

    const unknown = await get('/reset-password?token=unknown');
    expect(unknown.status).toBe(400);
    expect(unknown.text).toContain('This link doesn&#39;t work');
  });

  test('a verification token is not accepted on the reset page', async () => {
    const res = await get(`/reset-password?token=${makeToken(VERIFY)}`);
    expect(res.status).toBe(400);
  });
});

// ── POST /reset-password ────────────────────────────────────────────────────

describe('POST /reset-password', () => {
  const GOOD = 'a-new-password-1';

  test('changes the password, spends the token and signs out other devices', async () => {
    const token = makeToken(RESET);
    const res = await postForm('/reset-password', { token, password: GOOD, confirm: GOOD });
    expect(res.status).toBe(200);
    expectPageHeaders(res);
    expect(res.text).toContain('Password changed');
    expect(res.text).toContain('Open Flash and sign in with your new password.');
    expect(mockDb.users.get(USER_ID).password_hash).toBe(`hashed:${GOOD}`);
    expect(mockDb.tokens[0].used_at).not.toBeNull();
    expect(mockDb.revokedFor).toEqual([USER_ID]);
  });

  test('too short: the form comes back with the rule, nothing changes, link still usable', async () => {
    const token = makeToken(RESET);
    const res = await postForm('/reset-password', { token, password: 'short', confirm: 'short' });
    expect(res.status).toBe(400);
    expect(res.text).toContain('Your password needs at least 10 characters.');
    expect(res.text).toContain(`name="token" value="${token}"`);
    expect(res.text).not.toContain('short"'); // the typed password is never echoed
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-hash');
    expect(mockDb.tokens[0].used_at).toBeNull();
  });

  test('mismatched passwords: the form comes back, nothing changes', async () => {
    const token = makeToken(RESET);
    const res = await postForm('/reset-password', { token, password: GOOD, confirm: `${GOOD}x` });
    expect(res.status).toBe(400);
    expect(res.text).toContain('The two passwords don&#39;t match.');
    expect(res.text).not.toContain(GOOD);
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-hash');
  });

  test('missing password or confirmation, or repeated fields, are refused', async () => {
    const token = makeToken(RESET);
    expect((await postForm('/reset-password', { token })).status).toBe(400);
    expect((await postForm('/reset-password', { token, password: GOOD })).status).toBe(400);
    expect((await postForm('/reset-password', `token=${token}&password=${GOOD}&password=${GOOD}&confirm=${GOOD}`)).status).toBe(400);
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-hash');
  });

  test('a dead link is reported before any password complaint', async () => {
    const res = await postForm('/reset-password', { token: makeToken(RESET, { used: true }), password: 'x' });
    expect(res.status).toBe(410);
    expect(res.text).toContain('This link has already been used');
  });

  test('a link works once', async () => {
    const token = makeToken(RESET);
    await postForm('/reset-password', { token, password: GOOD, confirm: GOOD });
    const again = await postForm('/reset-password', { token, password: 'another-password', confirm: 'another-password' });
    expect(again.status).toBe(410);
    expect(mockDb.users.get(USER_ID).password_hash).toBe(`hashed:${GOOD}`);
  });

  test('expired and unknown tokens change nothing', async () => {
    const expired = makeToken(RESET, { expiresIn: -1 });
    expect((await postForm('/reset-password', { token: expired, password: GOOD, confirm: GOOD })).status).toBe(410);
    expect((await postForm('/reset-password', { token: 'unknown', password: GOOD, confirm: GOOD })).status).toBe(400);
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-hash');
  });

  test('a failure after the token is spent and the password written is fully rolled back; the link then works', async () => {
    const token = makeToken(RESET);
    // Fails on the LAST statement of the transaction: by then the token is
    // marked used and the password hash written.
    mockFailOn = /UPDATE refresh_tokens SET revoked_at/;
    const res = await postForm('/reset-password', { token, password: GOOD, confirm: GOOD });
    expect(res.status).toBe(500);
    expect(res.text).toContain('Something went wrong on our side');
    expect(res.text).not.toContain('deadlock');
    expect(res.text).not.toMatch(/hasn(&#39;|')t been used/);

    // This request's statements, in order: the spend and the password write
    // did run, then ROLLBACK, and no COMMIT.
    const sql = mockDb.clientSql;
    expect(sql[0]).toBe('BEGIN');
    expect(sql.some((q) => /UPDATE email_tokens\s+SET used_at/.test(q))).toBe(true);
    expect(sql.some((q) => /UPDATE users SET password_hash/.test(q))).toBe(true);
    expect(sql).toContain('ROLLBACK');
    expect(sql).not.toContain('COMMIT');

    // Nothing stuck: token unused, password unchanged, nobody signed out.
    expect(mockDb.tokens[0].used_at).toBeNull();
    expect(mockDb.users.get(USER_ID).password_hash).toBe('old-hash');
    expect(mockDb.revokedFor).toEqual([]);

    // The same link works on retry.
    const retry = await postForm('/reset-password', { token, password: GOOD, confirm: GOOD });
    expect(retry.status).toBe(200);
    expect(mockDb.users.get(USER_ID).password_hash).toBe(`hashed:${GOOD}`);
    expect(mockDb.tokens[0].used_at).not.toBeNull();
  });

  test('a failed email confirmation is rolled back too', async () => {
    const token = makeToken(VERIFY);
    mockFailOn = /UPDATE users SET email_verified/;
    expect((await postForm('/verify-email', { token })).status).toBe(500);
    expect(mockDb.tokens[0].used_at).toBeNull();
    expect(mockDb.users.get(USER_ID).email_verified).toBe(false);
    expect((await postForm('/verify-email', { token })).status).toBe(200);
    expect(mockDb.users.get(USER_ID).email_verified).toBe(true);
  });
});

// ── Tokens never reach the logs ─────────────────────────────────────────────

describe('tokens in logs', () => {
  test('pino request logs for every page call contain no token', async () => {
    const v = makeToken(VERIFY);
    const r = makeToken(RESET);
    await get(`/verify-email?token=${v}`);
    await postForm('/verify-email', { token: v });
    await get(`/reset-password?token=${r}`);
    await postForm('/reset-password', { token: r, password: 'a-new-password-1', confirm: 'a-new-password-1' });
    await get('/reset-password?token=some-unknown-token-value');

    const all = mockLogLines.join('\n');
    expect(mockLogLines.length).toBeGreaterThan(0);
    expect(all).toMatch(/\/verify-email\?token=\[REDACTED\]/);
    expect(all).toMatch(/\/reset-password\?token=\[REDACTED\]/);
    for (const secret of [v, r, 'some-unknown-token-value', 'a-new-password-1']) {
      expect(all).not.toContain(secret);
    }
  });

  test('the request log still redacts the authorization header', async () => {
    await request(app).get('/verify-email?token=x').set('Authorization', 'Bearer secret-header-value');
    expect(mockLogLines.join('\n')).not.toContain('secret-header-value');
  });

  test('a 404 under any path does not log or echo a token query value', async () => {
    const res = await request(app).get('/no-such-page?token=leaky-token-value&page=2');
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('leaky-token-value');
    expect(mockLogLines.join('\n')).not.toContain('leaky-token-value');
  });

  test('redactUrl replaces any *token* query value and keeps everything else', () => {
    expect(redactUrl('/reset-password?token=abc')).toBe('/reset-password?token=[REDACTED]');
    expect(redactUrl('/x?page=2&refreshToken=abc&access_token=def#frag')).toBe('/x?page=2&refreshToken=[REDACTED]&access_token=[REDACTED]#frag');
    expect(redactUrl('/x?TOKEN=abc&token')).toBe('/x?TOKEN=[REDACTED]&token');
    expect(redactUrl('/x?to%6Ben=abc')).toBe('/x?to%6Ben=[REDACTED]');
    expect(redactUrl('/plain/path')).toBe('/plain/path');
    expect(redactUrl(undefined)).toBeUndefined();
    expect(redactQuery({ token: ['a', 'b'], page: '2' })).toEqual({ token: '[REDACTED]', page: '2' });
    expect(redactQuery({ a: { token: 'x', keep: 'y' }, list: [{ refreshToken: 'z' }, 'v'] }))
      .toEqual({ a: { token: '[REDACTED]', keep: 'y' }, list: [{ refreshToken: '[REDACTED]' }, 'v'] });
    expect(redactUrl('/x?a[token]=abc&a%5Btoken%5D=def&b[0][accessToken]=ghi&page=1'))
      .toBe('/x?a[token]=[REDACTED]&a%5Btoken%5D=[REDACTED]&b[0][accessToken]=[REDACTED]&page=1');
  });

  test('nested token query values never reach the request log', async () => {
    await request(app).get('/verify-email?a[token]=nested-secret-one&b[0][token]=nested-secret-two');
    const all = mockLogLines.join('\n');
    expect(all).not.toContain('nested-secret-one');
    expect(all).not.toContain('nested-secret-two');
  });
});

// ── The JSON API is unchanged ───────────────────────────────────────────────

describe('JSON API, same service, same answers', () => {
  const api = (path, body) => request(app).post(`/api/auth/user/${path}`).set('CF-Connecting-IP', freshIp()).send(body);

  test('verify-email: success, then the same link is refused with the old message', async () => {
    const token = makeToken(VERIFY);
    const ok = await api('verify-email', { token });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ success: true, message: 'Email verified. You can now log in.' });
    const again = await api('verify-email', { token });
    expect(again.status).toBe(400);
    expect(again.body).toEqual({ error: 'Invalid or expired verification link. Please request a new one.' });
  });

  test('reset-password: success, short password and dead token keep their old answers', async () => {
    const token = makeToken(RESET);
    const short = await api('reset-password', { token, newPassword: 'short' });
    expect(short.status).toBe(400);
    const ok = await api('reset-password', { token, newPassword: 'a-new-password-1' });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ success: true, message: 'Password updated. Please log in with your new password.' });
    expect(mockDb.revokedFor).toEqual([USER_ID]);
    const again = await api('reset-password', { token, newPassword: 'a-new-password-2' });
    expect(again.status).toBe(400);
    expect(again.body).toEqual({ error: 'Invalid or expired reset link. Please request a new one.' });
  });
});

// ── The emails ──────────────────────────────────────────────────────────────

describe('verification and reset emails', () => {
  function loadEmailServiceCapturing() {
    const sent = [];
    const saved = { key: process.env.RESEND_API_KEY, app: process.env.APP_URL };
    process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
    process.env.APP_URL = 'https://api.flashdelivery.co.za';
    const savedFetch = global.fetch;
    global.fetch = jest.fn(async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ id: 'email_1' }), text: async () => '' };
    });
    let svc;
    jest.isolateModules(() => { svc = jest.requireActual('../../src/services/emailService'); });
    const restore = () => {
      global.fetch = savedFetch;
      if (saved.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved.key;
      if (saved.app === undefined) delete process.env.APP_URL; else process.env.APP_URL = saved.app;
    };
    return { svc, sent, restore };
  }

  test.each([
    ['sendEmailVerificationEmail', 'verify-email'],
    ['sendPasswordResetEmail', 'reset-password'],
  ])('%s: the button and the copy link are the https page; no flash:// anywhere', async (fn, path) => {
    const { svc, sent, restore } = loadEmailServiceCapturing();
    try {
      await svc[fn]('customer@example.com', 'tok123');
      expect(sent).toHaveLength(1);
      const { html, text } = sent[0];
      const link = `https://api.flashdelivery.co.za/${path}?token=tok123`;
      expect(html).toContain(`<a href="${link}"`);
      expect(html.split(link).length - 1).toBe(2); // button + copy link
      expect(text).toContain(link);
      expect(`${html}\n${text}`).not.toMatch(/flash:\/\//);
    } finally {
      restore();
    }
  });
});
