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

let redisStore = null;
// Kept so limiters that need their own store (see makeOwnStore) can create
// one; null when Redis isn't configured.
let redisClient = null;

if (process.env.REDIS_URL && process.env.REDIS_URL !== 'disabled') {
  try {
    const { RedisStore } = require('rate-limit-redis');
    const { createClient } = require('redis');

    redisClient = createClient({ url: process.env.REDIS_URL });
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

// A separate store with its own key prefix, for limiters whose counters must
// never mix with another limiter's (express-rate-limit 7 also refuses a store
// shared between limiters). In-memory when Redis isn't configured.
function makeOwnStore(prefix) {
  if (!redisClient) return {};
  try {
    const { RedisStore } = require('rate-limit-redis');
    return {
      store: new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
        prefix,
      }),
    };
  } catch (_) {
    return {};
  }
}

// General API rate limiter — 100 requests per 15 minutes
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
  skip: (req) =>
    req.path === '/drivers/location' || req.path.startsWith('/webhooks'),
  ...storeOption,
});

// Auth endpoints — 10 per 15 minutes
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later.' },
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
// per-account, not just per-IP — same reasoning as the user/driver
// forgot-password flow's shared authLimiter, but this is a privileged
// surface so the cap is tighter and per-account rather than relying on the
// generic router-wide limiter alone.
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

// Cash OTP — 3 per minute
const otpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many OTP requests. Please wait before trying again.' },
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

// FI-168: driver bank-account validation (Paystack /bank/validate, a paid
// check that uses the driver's ID number). Per driver, not per IP: 5 an hour
// and 10 a day. Mounted after authentication and after input validation, so
// only well-formed checks that will reach Paystack count.
const BANK_VERIFY_LIMIT_MESSAGE = {
  error: "You've tried to check your bank details too many times. Please wait a while and try again, or contact support if you need help.",
  code: 'RATE_LIMITED',
};
const bankVerifyHourlyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `bank-verify-hour:${req.userId}`,
  message: BANK_VERIFY_LIMIT_MESSAGE,
  ...makeOwnStore('rl:bank-verify-hour:'),
});
const bankVerifyDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `bank-verify-day:${req.userId}`,
  message: BANK_VERIFY_LIMIT_MESSAGE,
  ...makeOwnStore('rl:bank-verify-day:'),
});

module.exports = {
  limiter,
  bankVerifyHourlyLimiter,
  bankVerifyDailyLimiter,
  authLimiter,
  adminLimiter,
  adminPasswordResetLimiter,
  storeAuthLimiter,
  storeAccountLoginLimiter,
  storePasswordResetLimiter,
  storeOnboardingLimiter,
  storeWriteLimiter,
  orderLimiter,
  locationLimiter,
  otpLimiter,
  trustRequestLimiter,
  paymentLimiter,
  messageLimiter,
  reportLimiter,
};
