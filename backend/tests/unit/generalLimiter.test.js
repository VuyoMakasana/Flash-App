'use strict';

// C1b (founder decision 2026-12-12, FI-250): the general /api/ limit counts
// a request against the ACCOUNT when it carries a genuinely signed customer
// or driver token (customers 300, drivers 600 per 15 minutes), and against
// the IP otherwise (600 per 15 minutes). A token that expired up to 15
// minutes ago still counts against its account; an older one falls to the
// IP. Forged and "alg: none" tokens fall to the IP. The answer when refused:
// "Too many requests. Try again in X minutes.", code RATE_LIMITED.

jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database', () => {
  const empty = { rows: [], rowCount: 0 };
  const query = jest.fn().mockResolvedValue(empty);
  return {
    query,
    connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
    on: jest.fn(), end: jest.fn(),
  };
});

const jwt = require('jsonwebtoken');
const request = require('supertest');
const { GENERAL_ACCOUNT_LIMITS, GENERAL_IP_LIMIT } = require('../../src/middleware/rateLimiter');

const PATH = '/api/status/hours'; // public, no auth needed; the limiter runs first
const nowSeconds = () => Math.floor(Date.now() / 1000);
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

let seq = 0;
const freshId = () => { seq += 1; return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`; };
let ipSeq = 0;
const freshIp = () => { ipSeq += 1; return `203.0.${100 + Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`; };

const tokenFor = (role, id, claims = {}, secret = process.env.JWT_SECRET, options = {}) =>
  jwt.sign({ id, role, jti: `jti-${id}`, exp: nowSeconds() + 900, ...claims }, secret, options);

let app;
const savedRender = process.env.RENDER;
beforeAll(() => {
  process.env.RENDER = 'true'; // production client-IP handling (CF-Connecting-IP)
  app = require('../../src/server').createApp().app;
});
afterAll(() => { if (savedRender === undefined) delete process.env.RENDER; else process.env.RENDER = savedRender; });
afterEach(() => jest.restoreAllMocks());

const hit = (ip, token, path = PATH) => {
  const r = request(app).get(path).set('CF-Connecting-IP', ip);
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r;
};
const limitOf = (res) => Number(res.headers['ratelimit-limit']);
const remainingOf = (res) => Number(res.headers['ratelimit-remaining']);

test('the numbers are the approved ones', () => {
  expect(GENERAL_ACCOUNT_LIMITS).toEqual({ user: 300, driver: 600 });
  expect(GENERAL_IP_LIMIT).toBe(600);
});

test('two customers behind one IP get separate counters', async () => {
  const ip = freshIp();
  const a = tokenFor('user', freshId());
  const b = tokenFor('user', freshId());
  const a1 = await hit(ip, a);
  const a2 = await hit(ip, a);
  const b1 = await hit(ip, b);
  expect(limitOf(a1)).toBe(300);
  expect(remainingOf(a2)).toBe(remainingOf(a1) - 1);
  expect(remainingOf(b1)).toBe(299); // B starts fresh, not after A's hits
});

test('one account across two IPs shares one counter', async () => {
  const token = tokenFor('user', freshId());
  const first = await hit(freshIp(), token);
  const second = await hit(freshIp(), token);
  expect(remainingOf(second)).toBe(remainingOf(first) - 1);
});

test('a driver token gets the driver number (600)', async () => {
  const res = await hit(freshIp(), tokenFor('driver', freshId()));
  expect(limitOf(res)).toBe(600);
  expect(remainingOf(res)).toBe(599);
});

test('a customer and a driver with the same id never share a counter', async () => {
  const id = freshId();
  const ip = freshIp();
  await hit(ip, tokenFor('user', id));
  const driver = await hit(ip, tokenFor('driver', id));
  expect(remainingOf(driver)).toBe(599);
});

test('no token: per IP, 600', async () => {
  const ip = freshIp();
  const first = await hit(ip);
  const second = await hit(ip);
  expect(limitOf(first)).toBe(600);
  expect(remainingOf(second)).toBe(remainingOf(first) - 1);
});

test.each([
  ['a forged token (wrong secret)', () => tokenFor('user', freshId(), {}, 'not-the-real-secret')],
  ['an "alg: none" token', () => `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ id: freshId(), role: 'user', exp: nowSeconds() + 900 })}.`],
  ['a token signed with the real secret but HS512', () => tokenFor('user', freshId(), {}, process.env.JWT_SECRET, { algorithm: 'HS512' })],
  ['a token for another role (admin claim on JWT_SECRET)', () => tokenFor('admin', freshId())],
  ['an expired token older than 15 minutes', () => tokenFor('user', freshId(), { exp: nowSeconds() - 16 * 60 })],
  ['junk', () => 'not.a.jwt'],
])('%s falls to the per-IP counter', async (_label, makeToken) => {
  const ip = freshIp();
  const before = await hit(ip); // no token: the IP counter
  const res = await hit(ip, makeToken());
  expect(limitOf(res)).toBe(600);
  expect(remainingOf(res)).toBe(remainingOf(before) - 1); // same counter as the IP
});

test('a token that expired within the last 15 minutes still counts against its account', async () => {
  const id = freshId();
  const ip = freshIp();
  const live = await hit(ip, tokenFor('user', id));
  const expired = await hit(freshIp(), tokenFor('user', id, { exp: nowSeconds() - 10 * 60 }));
  expect(limitOf(expired)).toBe(300);
  expect(remainingOf(expired)).toBe(remainingOf(live) - 1);
});

test('a customer is refused after 300, with the minutes left and code RATE_LIMITED; another customer on the same IP is not', async () => {
  const ip = freshIp();
  const token = tokenFor('user', freshId());
  for (let i = 0; i < 300; i++) expect((await hit(ip, token)).status).not.toBe(429);
  const blocked = await hit(ip, token);
  expect(blocked.status).toBe(429);
  expect(blocked.body).toEqual({
    error: 'Too many requests. Try again in 15 minutes.',
    code: 'RATE_LIMITED',
    retryAfterSeconds: expect.any(Number),
  });
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  expect((await hit(ip, tokenFor('user', freshId()))).status).not.toBe(429);
  expect((await hit(ip)).status).not.toBe(429); // the IP counter is untouched
}, 240000);

test('no token: refused after 600 from one IP; a signed-in customer on that IP is not', async () => {
  const ip = freshIp();
  for (let i = 0; i < 600; i++) expect((await hit(ip)).status).not.toBe(429);
  const blocked = await hit(ip);
  expect(blocked.status).toBe(429);
  expect(blocked.body.error).toBe('Too many requests. Try again in 15 minutes.');
  expect(blocked.body.code).toBe('RATE_LIMITED');
  expect((await hit(ip, tokenFor('user', freshId()))).status).not.toBe(429);
}, 240000);

test('driver location pings and webhooks are still never counted', async () => {
  const token = tokenFor('driver', freshId());
  const ip = freshIp();
  const before = await hit(ip, token);
  await hit(ip, token, '/api/drivers/location');
  await request(app).post('/api/webhooks/paystack').set('CF-Connecting-IP', ip).send({});
  const after = await hit(ip, token);
  expect(remainingOf(after)).toBe(remainingOf(before) - 1);
});
