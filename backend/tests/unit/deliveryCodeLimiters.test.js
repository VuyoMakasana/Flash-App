'use strict';
/**
 * tests/unit/deliveryCodeLimiters.test.js
 *
 * FI-295 (with the FI-292 fix, founder-approved 2026-12-20): the delivery-code
 * routes have their own counters, keyed by the DRIVER's user id (set by
 * authenticate, which runs first), falling back to the IP only without a
 * user. Before, one 3-per-minute counter per IP covered send-code, confirm and
 * cash-fail together, so drivers on one mobile-network address shared it.
 *
 *   send code   3 new codes per order per 10 minutes (refused sends don't count)
 *   confirm     10 per minute per driver
 *   cash fail   5 per minute per driver
 *
 * Every request below comes from the SAME IP (supertest on localhost).
 */

jest.mock('../../src/config/database');

const express = require('express');
const request = require('supertest');
const {
  deliveryCodeSendLimiter, deliveryCodeConfirmLimiter, cashFailLimiter,
} = require('../../src/middleware/rateLimiter');

let seq = 0;
const freshId = () => { seq += 1; return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`; };

// A stand-in for authenticate: sets req.userId from a header (or not), then
// the limiter, then a handler that answers with the status the test asks for.
function appWith(limiter) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.get('x-test-user');
    if (id) req.userId = id;
    next();
  });
  app.post('/x', limiter, (req, res) => res.status(Number(req.get('x-test-status') || 200)).json({ ok: true }));
  return app;
}
const hit = (app, { user, status, orderId } = {}) => {
  const r = request(app).post('/x');
  if (user) r.set('x-test-user', user);
  if (status) r.set('x-test-status', String(status));
  return r.send(orderId ? { orderId } : {});
};

describe('confirm: 10 per minute per driver', () => {
  test('two drivers on one IP do not share a counter', async () => {
    const app = appWith(deliveryCodeConfirmLimiter);
    const a = freshId();
    const b = freshId();
    for (let i = 0; i < 10; i += 1) expect((await hit(app, { user: a })).statusCode).toBe(200);
    const refused = await hit(app, { user: a });
    expect(refused.statusCode).toBe(429);
    expect(refused.body).toEqual(expect.objectContaining({ code: 'RATE_LIMITED' }));
    expect(refused.body.error).toMatch(/^Too many tries\. Try again in 1 minute\.$/);
    // Same IP, another driver: untouched.
    expect((await hit(app, { user: b })).statusCode).toBe(200);
  });

  test('without a signed-in user it falls back to the IP', async () => {
    const app = appWith(deliveryCodeConfirmLimiter);
    for (let i = 0; i < 10; i += 1) expect((await hit(app)).statusCode).toBe(200);
    expect((await hit(app)).statusCode).toBe(429);
    // A driver on that same IP has their own counter.
    expect((await hit(app, { user: freshId() })).statusCode).toBe(200);
  });
});

describe('send code: 3 new codes per order per 10 minutes', () => {
  test('the 4th new code for one order is refused; another order and another driver are not', async () => {
    const app = appWith(deliveryCodeSendLimiter);
    const driver = freshId();
    const order = freshId();
    for (let i = 0; i < 3; i += 1) expect((await hit(app, { user: driver, orderId: order })).statusCode).toBe(200);
    const refused = await hit(app, { user: driver, orderId: order });
    expect(refused.statusCode).toBe(429);
    expect(refused.body.error).toMatch(/^Too many new codes for this order\. Try again in 10 minutes\.$/);
    expect((await hit(app, { user: driver, orderId: freshId() })).statusCode).toBe(200);
    expect((await hit(app, { user: freshId(), orderId: order })).statusCode).toBe(200);
  });

  test('a refused send (no code sent) does not count', async () => {
    const app = appWith(deliveryCodeSendLimiter);
    const driver = freshId();
    const order = freshId();
    for (let i = 0; i < 5; i += 1) expect((await hit(app, { user: driver, orderId: order, status: 409 })).statusCode).toBe(409);
    for (let i = 0; i < 3; i += 1) expect((await hit(app, { user: driver, orderId: order })).statusCode).toBe(200);
    expect((await hit(app, { user: driver, orderId: order })).statusCode).toBe(429);
  });
});

describe('cash fail: 5 per minute per driver', () => {
  test('two drivers on one IP do not share a counter', async () => {
    const app = appWith(cashFailLimiter);
    const a = freshId();
    for (let i = 0; i < 5; i += 1) expect((await hit(app, { user: a })).statusCode).toBe(200);
    expect((await hit(app, { user: a })).statusCode).toBe(429);
    expect((await hit(app, { user: freshId() })).statusCode).toBe(200);
  });
});

describe('paymentRoutes wiring', () => {
  const { authenticate } = require('../../src/middleware/auth');
  const router = require('../../src/routes/paymentRoutes');
  const handlersOf = (path) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post);
    return layer.route.stack.map((s) => s.handle);
  };

  test.each([
    ['/cash/send-otp', deliveryCodeSendLimiter],
    ['/cash/confirm', deliveryCodeConfirmLimiter],
    ['/cash/fail', cashFailLimiter],
  ])('%s has its own limiter, AFTER authenticate (so it counts per driver)', (path, limiter) => {
    const handlers = handlersOf(path);
    const auth = handlers.indexOf(authenticate);
    const lim = handlers.indexOf(limiter);
    expect(auth).toBeGreaterThanOrEqual(0);
    expect(lim).toBeGreaterThan(auth);
  });

  test('the shared per-IP otpLimiter is gone', () => {
    expect(require('../../src/middleware/rateLimiter').otpLimiter).toBeUndefined();
  });
});
