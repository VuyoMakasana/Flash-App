'use strict';

/**
 * rateLimiter.js — Flash API rate limiting
 *
 * HIGH-1 FIX: When REDIS_URL is set, all rate-limit counters are stored in
 * Redis so multiple backend instances share a single counter per client.
 * Without this, each instance has its own in-memory counter and an attacker
 * can bypass limits by hitting N instances N times.
 *
 * Falls back to in-memory store (default express-rate-limit behaviour) when
 * REDIS_URL is not configured, which is fine for single-instance development.
 */

const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const logger = require('../config/logger');
const { verifyAccessTokenSignature } = require('../utils/helpers');

let redisStore = null;

if (process.env.REDIS_URL && process.env.REDIS_URL !== 'disabled') {
  try {
    const { RedisStore } = require('rate-limit-redis');
    const { createClient } = require('redis');

    const redisClient = createClient({ url: process.env.REDIS_URL });
    redisClient.connect().catch((err) => {
      console.error('[RateLimiter] Redis connection error — falling back to memory store:', err.message);
    });

    redisStore = new RedisStore({
      sendCommand: (...args) => redisClient.sendCommand(args),
    });

    console.log('[RateLimiter] Using Redis store for distributed rate limiting');
  } catch (err) {
    console.warn('[RateLimiter] rate-limit-redis not available — using memory store:', err.message);
  }
}

const storeOption = redisStore ? { store: redisStore } : {};

// ── Customer and driver auth limits (C1, founder decision E2) ─────────────
// Before C1 one counter covered every /api/auth/* route: 10 requests per 15
// minutes per IP, including /refresh and /logout. Every signed-in phone
// refreshes about every 15 minutes, so people sharing one IP (a Wi-Fi, or a
// mobile network that puts many customers behind one address) used up each
// other's budget and were locked out.
//
// Now (applied per route in authRoutes.js, and to the emailed-link page
// POSTs):
//   Sign-in (email login, Apple, Google)
//     - per account: 5 wrong passwords per 15 minutes (email login only;
//       Apple/Google carry no email to key on);
//     - per IP: 50 failed sign-ins per 15 minutes.
//     Only a 401 (wrong credentials) counts. A sign-in that succeeds, or a
//     correct password that is refused for another reason (email not
//     verified, driver suspended), never counts, so people sharing an IP
//     don't block each other.
//   Email-sending and account creation (register, forgot/reset password,
//   verify, resend, and the emailed reset-page POSTs)
//     - per IP: 20 requests per 15 minutes, all counted;
//     - per email: 5 per 15 minutes for forgot-password and resend.
//   Session (/refresh, /logout, accept-terms): no auth limit. They still
//   count toward the general API limit (below: per account or per IP).
//
// The lock is never permanent: a window starts at the first request for that
// key that reaches the limiter (for sign-in, any attempt: one that turns out
// not to be a 401 is taken back off the count, but the window it opened
// stays) and clears completely 15 minutes later. So a lock never lasts more
// than 15 minutes from the first attempt in its window, and may be shorter
// (FI-254). A request refused with 429 doesn't count, so it doesn't extend
// the lock. "Forgot password?" is never blocked by a sign-in lock (different
// counters).
// The per-account key is the role plus the email after the route's own
// normalizeEmail() (see normalizedEmailKey), so case or Gmail-dot variants of
// one address share one counter.
const AUTH_WINDOW_MS = 15 * 60 * 1000;

// "Too many attempts. Try again in X minutes." with the real time left on
// this key's window (Retry-After is also set by express-rate-limit).
function minutesLeft(req, windowMs) {
  const resetTime = req.rateLimit && req.rateLimit.resetTime;
  const ms = resetTime instanceof Date ? resetTime.getTime() - Date.now() : windowMs;
  return Math.max(1, Math.ceil(ms / 60000));
}

// prefix + " Try again in X minutes.", e.g. "Too many attempts. Try again in
// 12 minutes." Both apps show it as is (code RATE_LIMITED, C1).
function tooManyHandler(prefix) {
  return function tooMany(req, res, _next, options) {
    const minutes = minutesLeft(req, options.windowMs);
    const resetTime = req.rateLimit && req.rateLimit.resetTime;
    const retryAfterSeconds = resetTime instanceof Date
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : Math.ceil(options.windowMs / 1000);
    // send() with an object (not json()), like express-rate-limit's own
    // handler: the emailed-link pages (emailLinkPages.withHtmlLimitPage) swap
    // an object 429 body for a page.
    res.status(429).send({
      error: `${prefix} Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      code: 'RATE_LIMITED',
      retryAfterSeconds,
    });
  };
}
const tooManyAttempts = tooManyHandler('Too many attempts.');

// Only a wrong-credentials answer counts as a failed sign-in.
const onlyWrongCredentialsCount = (_req, res) => res.statusCode !== 401;

// authRoutes.js runs each route's body('email').normalizeEmail() BEFORE these
// limiters, so req.body.email is already the normalised address the
// controller looks up (case and Gmail-dot variants share one key).
function normalizedEmailKey(req) {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  return email || 'no-email';
}

function authLimiterOptions(extra) {
  return {
    windowMs: AUTH_WINDOW_MS,
    standardHeaders: true,
    legacyHeaders: false,
    handler: tooManyAttempts,
    ...extra,
    ...storeOption,
  };
}

// Sign-in, per IP: 50 failed sign-ins per 15 minutes.
const signInIpLimiter = rateLimit(authLimiterOptions({
  max: 50,
  skipSuccessfulRequests: true,
  requestWasSuccessful: onlyWrongCredentialsCount,
}));

// Sign-in, per account: 5 wrong passwords per 15 minutes. One instance per
// role, so a customer and a driver with the same email never share a lock.
function createSignInAccountLimiter(role) {
  return rateLimit(authLimiterOptions({
    max: 5,
    skipSuccessfulRequests: true,
    requestWasSuccessful: onlyWrongCredentialsCount,
    keyGenerator: (req) => `${role}:${normalizedEmailKey(req)}`,
  }));
}
const userSignInAccountLimiter = createSignInAccountLimiter('user');
const driverSignInAccountLimiter = createSignInAccountLimiter('driver');

// C1b (founder, FI-251 option 3): a successful password reset clears that
// account's sign-in lock, so someone keeping the lock on can't stop the
// owner signing in with the new password. The key is built exactly as the
// login route builds it: the same express-validator normalizeEmail() on the
// account's stored email (it is idempotent, so a stored address and every
// typed variant of it give one key). Only the per-account lock is cleared;
// the per-IP counters are untouched. Best effort: the reset has already
// succeeded, so a failure is logged (role only, never the email) and the
// lock just runs out as usual.
async function clearSignInLock(role, email) {
  const limiter = role === 'driver' ? driverSignInAccountLimiter : userSignInAccountLimiter;
  try {
    const req = { body: { email: String(email || '') } };
    await body('email').normalizeEmail().run(req);
    await limiter.resetKey(`${role}:${normalizedEmailKey(req)}`);
  } catch (err) {
    logger.warn({ role, err: err && err.message }, 'Could not clear the sign-in lock after a password reset');
  }
}

// Email-sending and account creation, per IP: 20 requests per 15 minutes.
const emailActionIpLimiter = rateLimit(authLimiterOptions({ max: 20 }));

// Forgot-password and resend, per email: 5 per 15 minutes. Keyed whatever
// the email, so the answer never shows whether an account exists.
function createEmailActionAccountLimiter(role) {
  return rateLimit(authLimiterOptions({
    max: 5,
    keyGenerator: (req) => `${role}:${normalizedEmailKey(req)}`,
  }));
}
const userEmailActionAccountLimiter = createEmailActionAccountLimiter('user');
const driverEmailActionAccountLimiter = createEmailActionAccountLimiter('driver');

// ── General API limit (C1b, founder decision 2026-12-12, FI-250) ──────────
// Mounted on /api/ in server.js and used for the emailed-link page GETs.
// Before C1b: 100 requests per 15 minutes per IP for everyone, so customers
// behind one mobile-network IP blocked each other (one person opening the
// app used about 25 requests in 3 minutes).
//
// Now the counter depends on who is asking:
//   - A customer or driver access token with a genuine signature
//     (verifyAccessTokenSignature: JWT_SECRET, HS256 pinned) counts against
//     that ACCOUNT, wherever it comes from: customers 300, drivers 600 per
//     15 minutes. A token that expired up to 15 minutes ago still counts
//     against its account (the app's 401 -> refresh -> retry stays in the
//     person's own counter); an older one does not, so an old leaked token
//     can't be used to use up a real person's counter.
//   - Anything else (no token, a forged or "alg: none" token, an older
//     expired token, admin and store-portal tokens, which have their own
//     secrets and limiters) counts against the IP: 600 per 15 minutes.
// The signature check is cheap (an HMAC); revocation is not checked here
// (that needs the database): a revoked token only uses its own account's
// counter, and middleware/auth.js still refuses it.
const GENERAL_WINDOW_MS = 15 * 60 * 1000;
const GENERAL_ACCOUNT_LIMITS = Object.freeze({ user: 300, driver: 600 });
const GENERAL_IP_LIMIT = 600;
const EXPIRED_TOKEN_GRACE_SECONDS = 15 * 60;

// The account a request is counted against, or null for the per-IP
// counter. Computed once per request (limit and keyGenerator both ask).
function generalLimitAccount(req) {
  if (Object.prototype.hasOwnProperty.call(req, '_generalLimitAccount')) return req._generalLimitAccount;
  let account = null;
  const header = req.headers && req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const claims = verifyAccessTokenSignature(header.slice('Bearer '.length));
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      claims
      && Object.prototype.hasOwnProperty.call(GENERAL_ACCOUNT_LIMITS, claims.role)
      && claims.id
      && typeof claims.exp === 'number'
      && claims.exp > nowSeconds - EXPIRED_TOKEN_GRACE_SECONDS
    ) {
      account = { role: claims.role, id: String(claims.id) };
    }
  }
  req._generalLimitAccount = account;
  return account;
}

const limiter = rateLimit({
  windowMs: GENERAL_WINDOW_MS,
  limit: (req) => {
    const account = generalLimitAccount(req);
    return account ? GENERAL_ACCOUNT_LIMITS[account.role] : GENERAL_IP_LIMIT;
  },
  keyGenerator: (req) => {
    const account = generalLimitAccount(req);
    return account ? `account:${account.role}:${account.id}` : `ip:${req.ip}`;
  },
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many requests.'),
  skip: (req) =>
    req.path === '/drivers/location' || req.path.startsWith('/webhooks'),
  ...storeOption,
});

// Admin login — 5 per 15 minutes (brute-force protection for privileged endpoint)
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many admin login attempts, please try again later.' },
  skipSuccessfulRequests: false,
  ...storeOption,
});

// Normalized-email key for the admin password-reset limiter below. (The
// per-account admin LOGIN lockout is services/adminLoginLockout.js, enforced
// on both admin logins. An older, never-wired login limiter that used to sit
// here was deleted: FI-089, #89.)
function normalizeAdminEmailKey(req) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  return email || '__no_email_provided__';
}


// ADMIN PLATFORM PHASE 2 — forgot-password request, admin surface. Keyed by
// normalizeAdminEmailKey above (a
// forgot-password request always carries an email in its body, same shape),
// so a burst of reset requests against one specific account is capped
// per-account, not just per-IP — same idea as the user/driver
// forgot-password per-email limit above (C1).
const adminPasswordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again later.' },
  keyGenerator: normalizeAdminEmailKey,
  ...storeOption,
});

// Create order — 5 per minute
const orderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many orders created. Please wait a moment.' },
  ...storeOption,
});

// Driver location updates — 60 per minute (HTTP route)
const locationLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Location updates too frequent. Please reduce frequency.' },
  ...storeOption,
});

// Payment initiation — 10 per 15 minutes. Previously only the general
// 100/15min limiter covered /payments/initialize and /charge-saved-card —
// the two endpoints most exposed to card-testing/fraud attempts (rapidly
// trying many saved cards, or hammering Paystack initialization).
const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many payment attempts. Please wait before trying again.' },
  ...storeOption,
});

// Delivery code (FI-292 / FI-295, founder-approved 2026-12-20). Before, one
// otpLimiter (3 per minute per IP) covered send-code, confirm and cash-fail
// together, so drivers behind one mobile-network address shared it and a
// resend, a typo and a retry inside a minute hit it. Now each route has its
// own counter, keyed by the DRIVER (req.userId, set by authenticate, which
// runs before these in paymentRoutes.js); the IP is only the fallback when
// there is no signed-in user. The real brake on guessing is in the database:
// 5 wrong tries cancel a code (cashOtpService.checkOtpInTransaction). These
// counters live in memory on a single Render instance (no Redis there): they
// reset on a restart, which is acceptable because the wrong-try count does not.
function driverOrIpKey(req) {
  return req.userId ? `driver:${req.userId}` : `ip:${req.ip}`;
}
function bodyOrderKey(req) {
  const id = req.body && req.body.orderId;
  return typeof id === 'string' && id ? id.slice(0, 64) : 'none';
}

// New codes: 3 per order per 10 minutes (decision B). Only a code actually
// sent counts (a refused request sends no code and costs nothing).
const deliveryCodeSendLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 3,
  keyGenerator: (req) => `code-send:${driverOrIpKey(req)}:${bodyOrderKey(req)}`,
  skipFailedRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many new codes for this order.'),
  ...storeOption,
});

// Confirm: 10 per minute per driver (each wrong code is also counted in the
// database, 5 per code).
const deliveryCodeConfirmLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: (req) => `code-confirm:${driverOrIpKey(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many tries.'),
  ...storeOption,
});

// Report a cash payment failed: 5 per minute per driver.
const cashFailLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: (req) => `cash-fail:${driverOrIpKey(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many requests.'),
  ...storeOption,
});

// Order chat — 20 per minute. Previously covered only by the blanket
// 100/15min `/api/` limiter, shared with every other endpoint a user calls
// -- a chat flood could burn a user's entire API budget for the whole app,
// while still being a fairly loose ceiling for spam specifically. 20/min
// is generous for real back-and-forth conversation (one every 3s sustained)
// but stops a scripted flood.
const messageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many messages sent. Please slow down.' },
  ...storeOption,
});

// Chat report/block — 5 per hour. §2.7 audit: these should be rare, real
// events, not something a legitimate user needs to do repeatedly in a short
// window -- also raises the cost of using the report queue itself as a
// harassment tool against a specific driver/customer.
const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many reports/blocks submitted. Please wait before trying again.' },
  ...storeOption,
});

// Feed phase 1: per CUSTOMER (req.userId, set by authenticate, which runs
// first in feedRoutes.js), not per IP, so people behind one mobile-network
// address don't share a counter; the IP is only the fallback.
function customerOrIpKey(req) {
  return req.userId ? `user:${req.userId}` : `ip:${req.ip}`;
}
// Comments: 10 per minute per customer, enough for a real conversation, not a
// flood.
const feedCommentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: (req) => `feed-comment:${customerOrIpKey(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many comments. Please slow down.'),
  ...storeOption,
});
// Likes: 60 per minute per customer (a fast scroll, not a script).
const feedLikeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => `feed-like:${customerOrIpKey(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many likes. Please slow down.'),
  ...storeOption,
});
// Reports and blocks together: 10 per hour per customer. Rare, real events;
// the limit also stops the report queue being used to harass a store.
const feedReportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => `feed-report:${customerOrIpKey(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  handler: tooManyHandler('Too many reports or blocks. Please try again later.'),
  ...storeOption,
});

// Trusted driver requests — 3 per hour (HIGH-2)
const trustRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many trusted driver requests. Please wait before trying again.' },
  ...storeOption,
});

// ADMIN PLATFORM PHASE 3 — Store Admin Portal login, its own dedicated
// counter (FLASH_STORE_ADMIN_DESIGN.md §5.5): "a credential-stuffing
// attempt against one store's login shouldn't be able to exhaust the
// rate-limit budget for a different store's legitimate login attempts, or
// for the internal admin panel's." Same IP-keyed shape as adminLimiter.
const storeAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts, please try again later.' },
  skipSuccessfulRequests: false,
  ...storeOption,
});

function normalizeStoreEmailKey(req) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  return email || '__no_email_provided__';
}

// Per-account brute-force lockout (the same idea as the admin login lockout in
// services/adminLoginLockout.js) — an attacker spreading guesses against one store account across
// many IPs still hits a real per-account cap.
const storeAccountLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many failed login attempts for this account. Please try again later.' },
  skipSuccessfulRequests: true,
  keyGenerator: normalizeStoreEmailKey,
  ...storeOption,
});

const storePasswordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again later.' },
  keyGenerator: normalizeStoreEmailKey,
  ...storeOption,
});

// Phase 3 — public store-onboarding applications. Unauthenticated and it
// writes two rows per call, so it is the most abusable endpoint the store
// portal exposes: unthrottled it would let anyone mass-create pending stores
// and, because store_users.email is globally unique, squat real businesses'
// email addresses. Keyed by IP rather than email, since the email is exactly
// what an abuser would vary.
const storeOnboardingLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many applications from this network. Please try again later.' },
  ...storeOption,
});

// ADMIN PLATFORM PHASE 3 — write-endpoint rate limiting for the Store Admin
// Portal (CLAUDE.md's own scale rule: "rate limiting on every write
// endpoint especially order-related"). IP-keyed (a store account is a real
// staff member, not a customer — the realistic abuse case is a compromised
// or malicious session hammering writes, not casual overuse) at a level
// generous enough for real, busy order-acceptance/inventory-update traffic
// but well below what a scripted flood needs.
const storeWriteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
  ...storeOption,
});

module.exports = {
  limiter,
  GENERAL_ACCOUNT_LIMITS,
  GENERAL_IP_LIMIT,
  AUTH_WINDOW_MS,
  tooManyAttempts,
  signInIpLimiter,
  userSignInAccountLimiter,
  driverSignInAccountLimiter,
  clearSignInLock,
  emailActionIpLimiter,
  userEmailActionAccountLimiter,
  driverEmailActionAccountLimiter,
  adminLimiter,
  adminPasswordResetLimiter,
  storeAuthLimiter,
  storeAccountLoginLimiter,
  storePasswordResetLimiter,
  storeOnboardingLimiter,
  storeWriteLimiter,
  orderLimiter,
  locationLimiter,
  deliveryCodeSendLimiter,
  deliveryCodeConfirmLimiter,
  cashFailLimiter,
  trustRequestLimiter,
  paymentLimiter,
  messageLimiter,
  reportLimiter,
  feedCommentLimiter,
  feedLikeLimiter,
  feedReportLimiter,
};
