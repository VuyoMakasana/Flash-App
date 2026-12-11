'use strict';

// C1 (founder decision E2): customer and driver auth limits.
//   Sign-in: 5 wrong passwords per account + 50 failed sign-ins per IP per
//   15 minutes; successes (and correct-password refusals) never count.
//   Email-sending / sign-up: 20 per IP + 5 per email (forgot, resend) per
//   15 minutes. /refresh, /logout, accept-terms: no auth limit.
//   A 429 says "Too many attempts. Try again in X minutes." with the real
//   time left.
// Founder addition 3: the per-account lock only lasts its 15-minute window
// (never permanent, never extended by refused attempts), and "Forgot
// password?" still works while sign-in is locked.
//
// Replaces the FI-087 test of the single 10-per-15-minutes /api/auth counter
// (removed by C1). FI-087's rule still holds: each limiter applies once per
// request. FI-089 is unchanged (bottom).

jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database', () => {
  const empty = { rows: [], rowCount: 0 };
  return {
    query: jest.fn().mockResolvedValue(empty),
    connect: jest.fn().mockResolvedValue({ query: jest.fn().mockResolvedValue(empty), release: jest.fn() }),
    on: jest.fn(), end: jest.fn(),
  };
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const {
  signInIpLimiter,
  userSignInAccountLimiter,
  emailActionIpLimiter,
} = require('../../src/middleware/rateLimiter');

const LIMIT_MESSAGE = /^Too many attempts\. Try again in \d+ minutes?\.$/;
const FIFTEEN_MIN = 15 * 60 * 1000;

let ipCounter = 0;
const freshIp = () => { ipCounter += 1; return `198.51.${100 + Math.floor(ipCounter / 250)}.${ipCounter % 250 + 1}`; };
let emailCounter = 0;
const freshEmail = (domain = 'example.com') => { emailCounter += 1; return `person${emailCounter}@${domain}`; };

describe('C1: customer and driver auth limits through the real app', () => {
  let app;
  const savedRender = process.env.RENDER;
  beforeAll(() => {
    process.env.RENDER = 'true'; // production client-IP handling (CF-Connecting-IP)
    app = require('../../src/server').createApp().app;
  });
  afterAll(() => { if (savedRender === undefined) delete process.env.RENDER; else process.env.RENDER = savedRender; });
  afterEach(() => { jest.restoreAllMocks(); });

  const post = (route, ip, body) => request(app).post(route).set('CF-Connecting-IP', ip).send(body);
  const login = (email, ip, role = 'user') => post(`/api/auth/${role}/login`, ip, { email, password: 'wrong-password' });

  test('5 wrong passwords lock that account, from any IP; the 6th gets the real minutes left', async () => {
    const email = freshEmail();
    for (let i = 0; i < 5; i++) expect((await login(email, freshIp())).status).toBe(401);
    const blocked = await login(email, freshIp());
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({
      error: 'Too many attempts. Try again in 15 minutes.',
      code: 'RATE_LIMITED',
      retryAfterSeconds: expect.any(Number),
    });
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(14 * 60);
    expect(blocked.body.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('the minutes in the message are the real time left on the lock', async () => {
    const email = freshEmail();
    for (let i = 0; i < 5; i++) await login(email, freshIp());
    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow + 10 * 60 * 1000 + 30 * 1000);
    const blocked = await login(email, freshIp());
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe('Too many attempts. Try again in 5 minutes.');
  });

  test('addition 3: the lock is never permanent and refused attempts do not extend it', async () => {
    const email = freshEmail();
    const realNow = Date.now();
    for (let i = 0; i < 5; i++) await login(email, freshIp());
    // Keep hammering while locked: each refusal must not push the end later.
    const first = await login(email, freshIp());
    for (let i = 0; i < 5; i++) await login(email, freshIp());
    const later = await login(email, freshIp());
    expect(first.status).toBe(429);
    expect(later.status).toBe(429);
    expect(later.body.retryAfterSeconds).toBeLessThanOrEqual(first.body.retryAfterSeconds);
    // 15 minutes after the first wrong password, the account is open again.
    jest.spyOn(Date, 'now').mockReturnValue(realNow + FIFTEEN_MIN + 1000);
    expect((await login(email, freshIp())).status).toBe(401);
  });

  test('addition 3: "Forgot password?" still works while sign-in is locked', async () => {
    const email = freshEmail();
    for (let i = 0; i < 5; i++) await login(email, freshIp(), 'driver');
    expect((await login(email, freshIp(), 'driver')).status).toBe(429);
    const forgot = await post('/api/auth/driver/forgot-password', freshIp(), { email });
    expect(forgot.status).toBe(200);
    expect(forgot.body).toEqual({ success: true });
  });

  test('case and Gmail-dot variants of one address share one lock', async () => {
    const local = `lock${Date.now()}`;
    const variants = [
      `${local}@gmail.com`, `${local.toUpperCase()}@GMAIL.COM`, `${local[0]}.${local.slice(1)}@gmail.com`,
      `${local}@gmail.com`, `${local.slice(0, 2)}.${local.slice(2)}@Gmail.com`,
    ];
    for (const v of variants) expect((await login(v, freshIp())).status).toBe(401);
    expect((await login(`${local}@gmail.com`, freshIp())).status).toBe(429);
  });

  test('a customer lock does not lock a driver with the same email', async () => {
    const email = freshEmail();
    for (let i = 0; i < 5; i++) await login(email, freshIp(), 'user');
    expect((await login(email, freshIp(), 'user')).status).toBe(429);
    expect((await login(email, freshIp(), 'driver')).status).toBe(401);
  });

  test('another account is unaffected by a lock', async () => {
    const locked = freshEmail();
    const ip = freshIp();
    for (let i = 0; i < 6; i++) await login(locked, ip);
    expect((await login(freshEmail(), ip)).status).toBe(401);
  });

  // 25 of each (75 in all) from one IP: above every auth limit, below the
  // general 100 per 15 minutes.
  test('/refresh, /logout and accept-terms are never limited by the login limits', async () => {
    const ip = freshIp();
    for (let i = 0; i < 25; i++) {
      expect((await post('/api/auth/refresh', ip, { refreshToken: 'not-a-real-token' })).status).not.toBe(429);
      expect((await post('/api/auth/logout', ip, {})).status).not.toBe(429);
      expect((await post('/api/auth/user/accept-terms', ip, {})).status).not.toBe(429);
    }
  }, 120000);

  test('email-sending routes: 5 per email per 15 minutes, keyed whatever the email', async () => {
    const ip = freshIp();
    const email = freshEmail();
    for (let i = 0; i < 5; i++) {
      const r = await post('/api/auth/user/forgot-password', ip, { email });
      expect(r.status).toBe(200);
    }
    const blocked = await post('/api/auth/user/forgot-password', freshIp(), { email });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(LIMIT_MESSAGE);
    // Another email from the same IP still goes through.
    expect((await post('/api/auth/user/forgot-password', ip, { email: freshEmail() })).status).toBe(200);
  });

  test('email-sending and sign-up routes: 20 per IP per 15 minutes, all counted', async () => {
    const ip = freshIp();
    const routes = ['/api/auth/user/forgot-password', '/api/auth/driver/forgot-password', '/api/auth/user/resend-verification'];
    for (let i = 0; i < 20; i++) {
      const r = await post(routes[i % routes.length], ip, { email: freshEmail() });
      expect(r.status).not.toBe(429);
    }
    const blocked = await post('/api/auth/user/reset-password', ip, { token: 'not-a-real-token', newPassword: 'long-enough-password' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    // Sign-in from that IP is a different counter.
    expect((await login(freshEmail(), ip)).status).toBe(401);
  });

  test('each limiter is set once per route, and server.js no longer limits all of /api/auth/', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/routes/authRoutes.js'), 'utf8');
    expect(routes).not.toMatch(/router\.use\(/);
    for (const line of routes.split(/router\.post\(/).slice(1)) {
      for (const name of ['signInIpLimiter', 'userSignInAccountLimiter', 'driverSignInAccountLimiter', 'emailActionIpLimiter', 'userEmailActionAccountLimiter', 'driverEmailActionAccountLimiter']) {
        expect((line.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length).toBeLessThanOrEqual(1);
      }
    }
    const refreshRoute = routes.slice(routes.indexOf("router.post('/refresh'"), routes.indexOf("router.post('/logout'"));
    expect(refreshRoute).not.toMatch(/Limiter/);
    const server = fs.readFileSync(path.join(__dirname, '../../src/server.js'), 'utf8');
    // The routes are still mounted (app.use("/api/auth", authRoutes)); no
    // limiter is mounted on the whole prefix any more.
    expect(server).not.toMatch(/app\.use\(\s*["']\/api\/auth\/?["']\s*,\s*\w*[Ll]imiter/);
    expect(server).toMatch(/app\.use\(\s*["']\/api\/auth["']\s*,\s*authRoutes\s*\)/);
  });
});

// The sign-in limiters' counting rules, on a bare route whose status the test
// chooses (the real controllers need a real password hash to succeed).
describe('C1: what counts as a failed sign-in', () => {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.post('/sign-in', signInIpLimiter, userSignInAccountLimiter, (req, res) => res.status(req.body.status).json({}));
  app.post('/email-action', emailActionIpLimiter, (req, res) => res.status(200).json({}));
  const attempt = (ip, status, email = 'counting@example.com') =>
    request(app).post('/sign-in').set('X-Forwarded-For', ip).send({ email, status });

  test('successful sign-ins never count, per IP or per account', async () => {
    const ip = '203.0.113.10';
    for (let i = 0; i < 60; i++) expect((await attempt(ip, 200, 'ok@example.com')).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await attempt(ip, 401, 'ok@example.com')).status).toBe(401);
    expect((await attempt(ip, 401, 'ok@example.com')).status).toBe(429);
  });

  test('a correct password refused for another reason (403: email not verified, driver suspended) never counts', async () => {
    const ip = '203.0.113.11';
    for (let i = 0; i < 10; i++) expect((await attempt(ip, 403, 'pending@example.com')).status).toBe(403);
    expect((await attempt(ip, 401, 'pending@example.com')).status).toBe(401);
  });

  test('50 failed sign-ins from one IP, spread over many accounts, then that IP is refused', async () => {
    const ip = '203.0.113.12';
    for (let i = 0; i < 50; i++) expect((await attempt(ip, 401, `spray${i}@example.com`)).status).toBe(401);
    const blocked = await attempt(ip, 401, 'spray-next@example.com');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(LIMIT_MESSAGE);
    // Another IP is unaffected.
    expect((await attempt('203.0.113.13', 401, 'spray-next@example.com')).status).toBe(401);
  });
});

describe('FI-089: the unused adminAccountLoginLimiter is gone', () => {
  test('rateLimiter no longer exports it', () => {
    const limiters = require('../../src/middleware/rateLimiter');
    expect(limiters).not.toHaveProperty('adminAccountLoginLimiter');
    expect(limiters).toHaveProperty('adminPasswordResetLimiter'); // its sibling, still used
  });

  test('nothing in the backend source refers to it', () => {
    const root = path.join(__dirname, '../../src');
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(js|jsx)$/.test(entry.name) && fs.readFileSync(p, 'utf8').includes('adminAccountLoginLimiter')) hits.push(path.relative(root, p));
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });
});
