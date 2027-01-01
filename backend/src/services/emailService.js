// backend/src/services/emailService.js
// Install: npm install nodemailer   (run inside backend/)
'use strict';

const nodemailer = require('nodemailer');
const pool = require('../config/database');
// One notion of "what day is it in South Africa", owned by the cron runner
// (it has no requires of its own, so this adds nothing to the load path).
const { sastDateKey } = require('../jobs/cronRunner');
const { SUPPORT_EMAIL } = require('../config/support');
const { formatRand, formatPercent, formatLongDay, formatDayRange } = require('../utils/format');

// How a store email ends, unless one of its own sentences already says how to
// reach support (Stage 0 PR 14).
const SUPPORT_LINE = `Questions? ${SUPPORT_EMAIL}`;
const SUPPORT_LINE_HTML = '<p style="color:#6b7280;font-size:13px">Questions? '
  + `<a href="mailto:${SUPPORT_EMAIL}" style="color:#111827">${SUPPORT_EMAIL}</a></p>`;

// FLASH — deploy/Sentry/admin-email pass: real, individual admin accounts
// have existed since Phase 0 (the `admins` table), but these operational
// notifications were still pointed at a static ADMIN_EMAIL env var left
// over from the old single-shared-credential model. Reading the real
// admins table means adding a second admin later automatically notifies
// them too, with no config change — the env var could only ever reach one
// inbox. Notifies every real admin (there is exactly one today); per-admin
// routing (e.g. only whoever handled a related record) is a natural,
// separate extension for once there's more than one, not built here.
//
// ADMIN_ALERT_EXTRA_EMAILS (optional, comma-separated; founder, 2026-12-16):
// extra inboxes that get every admin alert as well as the admins table, for
// when an admin's own inbox is unavailable. It changes no admin account and
// no login. Used by every admin alert (all of them come through here):
// sendReturnAwaitingReviewEmail, sendSosAlertEmail, sendOrderEscalationEmail,
// sendPaymentAlertEmail, sendOrderMissedEmail, sendMarketingLeadEmail,
// sendAdminAlertEmail.
//   - unset or empty: exactly the admins table list, as before;
//   - set: the admins first, then the extras, de-duplicated ignoring case;
//   - an address that isn't one is ignored, with a warning that gives only
//     the count (never the address);
//   - if the admins lookup fails or finds nobody, alerts still go to the
//     extras (before, they were skipped).
const EMAIL_SHAPE = /^[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']+$/;
const EMAIL_MAX_LENGTH = 254;
let extrasParsed = { raw: undefined, emails: [] };

function extraAdminAlertEmails(raw = process.env.ADMIN_ALERT_EXTRA_EMAILS) {
  // Parsed once per value, so the warning is logged once, not on every alert.
  if (raw === extrasParsed.raw) return extrasParsed.emails;
  const emails = [];
  let invalid = 0;
  for (const part of String(raw ?? '').split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate.length <= EMAIL_MAX_LENGTH && EMAIL_SHAPE.test(candidate)) emails.push(candidate);
    else invalid += 1;
  }
  if (invalid) {
    console.warn(`[Email] ADMIN_ALERT_EXTRA_EMAILS: ignored ${invalid} value(s) that are not email addresses`);
  }
  extrasParsed = { raw, emails };
  return emails;
}

async function getAdminEmails() {
  let admins = [];
  try {
    const result = await pool.query('SELECT email FROM admins ORDER BY created_at ASC');
    admins = result.rows.map((r) => r.email);
  } catch (err) {
    console.error('[Email] Failed to look up admin emails from database:', err.message);
  }

  const extras = extraAdminAlertEmails();
  if (!extras.length) return admins;

  const seen = new Set();
  const recipients = [];
  for (const email of [...admins, ...extras]) {
    const key = String(email ?? '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    recipients.push(email);
  }
  return recipients;
}

// For log lines: how many recipients, never who (addresses are personal data).
function recipientCount(to) {
  return Array.isArray(to) ? to.length : 1;
}

// FI-313 — who at a store is told about a new order.
//
// The same three roles storeOrderRoutes.js already gates order access on
// (FLASH_STORE_ADMIN_DESIGN.md §5.3's RBAC table: Owner, Store Manager, Sales
// Staff). Finance, inventory and marketing staff are deliberately excluded:
// they cannot accept or reject an order, so telling them is noise they cannot
// act on. Written here, next to getAdminEmails, because it is the same job for
// a different audience.
const STORE_ORDER_ROLES = ['owner', 'store_manager', 'sales_staff'];

// stores.owner_email is NULLABLE and is NULL in production for Flash Closet
// (founder, 2026-12-23), whose only active order-visible account is the owner
// login in store_users -- so the store_users rows are the real source and
// owner_email is an extra, not a fallback. Each lookup fails independently:
// one erroring must not cost the alert the other's addresses.
async function getStoreOrderRecipients(storeId) {
  if (!storeId) return [];

  const candidates = [];

  try {
    const store = await pool.query('SELECT owner_email FROM stores WHERE id = $1', [storeId]);
    const ownerEmail = store.rows[0]?.owner_email;
    if (ownerEmail) candidates.push(ownerEmail);
  } catch (err) {
    console.error('[Email] Failed to look up store owner_email:', err.message);
  }

  try {
    const staff = await pool.query(
      `SELECT email FROM store_users
        WHERE store_id = $1
          AND is_active = true
          AND role = ANY($2::text[])
        ORDER BY created_at ASC`,
      [storeId, STORE_ORDER_ROLES],
    );
    for (const row of staff.rows) {
      if (row.email) candidates.push(row.email);
    }
  } catch (err) {
    console.error('[Email] Failed to look up store order recipients:', err.message);
  }

  // De-duplicated ignoring case — the same rule getAdminEmails uses above, and
  // it matters here: owner_email and the owner's store_users row are usually
  // the same inbox.
  const seen = new Set();
  const recipients = [];
  for (const email of candidates) {
    const key = String(email ?? '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    recipients.push(email);
  }
  return recipients;
}

// Who at a shop is told about its MONEY (founder, 2026-12-31): the three roles
// that can already open Analytics (storeAnalyticsRoutes.js). Sales staff are
// left out because they are not shown a shop's financials anywhere else.
const STORE_FINANCIAL_ROLES = ['owner', 'store_manager', 'finance'];

/**
 * Active staff addresses per store, for the given roles.
 *
 * From store_users ONLY. Not stores.owner_email, which getStoreOrderRecipients
 * above also uses: that column is whatever was typed on an application form,
 * and money figures go only to somebody who can sign in to that shop.
 *
 * THROWS if the read fails, unlike getStoreOrderRecipients. "Nobody to email"
 * and "could not find out" need different answers from both callers.
 *
 * @returns {Promise<Map<string, string[]>>} store id -> addresses
 */
async function storeUserEmails(storeIds, roles) {
  const result = await pool.query(
    `SELECT store_id, email FROM store_users
      WHERE store_id = ANY($1::uuid[])
        AND is_active = true
        AND role = ANY($2::text[])
      ORDER BY created_at ASC, id ASC`,
    [storeIds, roles],
  );
  const byStore = new Map();
  const seen = new Set();
  for (const { store_id: storeId, email } of result.rows) {
    const address = String(email ?? '').trim();
    const key = `${storeId} ${address.toLowerCase()}`;
    if (!address || seen.has(key)) continue;
    seen.add(key);
    byStore.set(storeId, [...(byStore.get(storeId) || []), address]);
  }
  return byStore;
}

/** The weekly email's recipients for one shop. */
async function getStoreFinancialRecipients(storeId) {
  return (await storeUserEmails([storeId], STORE_FINANCIAL_ROLES)).get(storeId) || [];
}

/** The launch announcement's recipients: owners only (founder, 2026-12-31). */
async function getStoreOwnerRecipients(storeIds) {
  return storeUserEmails(storeIds, ['owner']);
}

// Build transporter once at module load.
// Reads SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS from environment.
// Falls back to a "test account" logger in development when SMTP is not configured.
function createTransporter() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
    // Development fallback: just log emails to console instead of sending them.
    return null;
  }

  return nodemailer.createTransport({
    host:   process.env.SMTP_HOST,
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_PORT === '465', // true for 465, false for 587
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    tls: {
      rejectUnauthorized: process.env.NODE_ENV === 'production',
    },
    // CRITICAL FIX: nodemailer has no timeout by default, so a wrong host/port
    // or blocked outbound connection hangs the underlying socket for minutes
    // instead of failing fast — confirmed live: a bad SMTP config left
    // /register and /resend-verification hanging past 170s with no response,
    // since both awaited this send directly in the request path.
    connectionTimeout: 10_000,
    greetingTimeout:   10_000,
    socketTimeout:     10_000,
  });
}

const transporter = createTransporter();
const FROM_ADDRESS = process.env.EMAIL_FROM || 'Flash <noreply@flashdelivery.co.za>';
const APP_URL      = process.env.APP_URL    || 'http://localhost:3000';
// The Store Admin Portal is a separate deployment from this backend, so it is
// NOT APP_URL (which points at the public app domain, not at the portal).
// Defaulted rather than required so the reset email keeps working without extra
// configuration; override once the portal moves to its own subdomain.
const STORE_PORTAL_URL = process.env.STORE_PORTAL_URL || 'https://flash-store-portal.onrender.com';

// Resend's HTTP API key. Resend's SMTP password IS the API key, so an existing
// SMTP-configured deployment needs no new environment variable — but
// RESEND_API_KEY is preferred where it's set, because naming the thing it
// actually is beats inheriting it from an SMTP field.
const RESEND_API_KEY = process.env.RESEND_API_KEY
  || (/(^|\.)resend\.com$/i.test(process.env.SMTP_HOST || '') ? process.env.SMTP_PASS : null);

// Send over Resend's HTTPS API (port 443) instead of SMTP.
//
// Why this exists: Render blocks outbound traffic on SMTP ports 25, 465 and
// 587 for free web services, so nodemailer could never open a TCP connection
// at all from this deployment. It failed at connectionTimeout every time --
// "Connection timeout", ~10s, before auth or TLS was even attempted. Confirmed
// live in production, and confirmed against Render's own changelog. Resend
// itself was never the problem: all five of its SMTP ports answer from an
// unrestricted network, and its HTTPS API responds in under a second.
//
// Port 443 is not, and realistically will not be, blocked. This also returns a
// structured JSON error on failure rather than a socket timeout, which is what
// makes the silent-failure problem fixable at all.
async function sendViaResendApi({ to, subject, html, text }) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: FROM_ADDRESS, to: Array.isArray(to) ? to : [to], subject, html, text }),
    // Belt and braces: fetch has no default timeout either, and this runs in a
    // fire-and-forget path where a hung request would leak quietly.
    signal: AbortSignal.timeout(15_000),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    // Surface Resend's own message -- it is specific and actionable (an
    // unverified sending domain, for instance, says exactly that).
    throw new Error(
      `Resend API ${response.status}: ${payload.message || payload.name || 'unknown error'}`,
    );
  }

  return { messageId: payload.id, via: 'resend-api' };
}

async function sendEmail({ to, subject, html, text }) {
  // Preferred path. Tried first wherever an API key is available, because SMTP
  // is unreachable from this platform (see sendViaResendApi above).
  if (RESEND_API_KEY) {
    const info = await sendViaResendApi({ to, subject, html, text });
    console.log(`[Email] Sent to ${recipientCount(to)} recipient(s) via Resend API — id: ${info.messageId}`);
    return info;
  }

  if (!transporter) {
    // Nothing configured. In production this is a failed send, never a quiet
    // "success": refuse WITHOUT printing the recipient or the body, because
    // the body can hold a live password-reset link (CodeRabbit on #124,
    // founder decision 2026-12-11). Every caller catches this rejection.
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Email not sent: no email transport is configured (RESEND_API_KEY or SMTP_HOST/SMTP_USER)');
    }
    // Development only: print to the console so you can still test.
    console.log('[Email] DEV MODE — would send email:');
    console.log(`  To:      ${to}`);
    console.log(`  Subject: ${subject}`);
    console.log(`  Body:    ${text || '(html only)'}`);
    return { messageId: 'dev-mode-no-send' };
  }

  // Retained for any deployment using a non-Resend SMTP provider, or one on a
  // network that permits SMTP egress.
  const info = await transporter.sendMail({
    from:    FROM_ADDRESS,
    to,
    subject,
    html,
    text,
  });

  console.log(`[Email] Sent to ${recipientCount(to)} recipient(s) via SMTP — messageId: ${info.messageId}`);
  return info;
}

// ─── Admin alerts: one send per recipient ──────────────────────────────────
// Every admin alert used to go out as ONE send with the whole recipient list
// in `to`. On 2026-12-22 a real "Action needed" / "Missed order" pair never
// arrived while one admin address sat on Resend's bounce list, and nothing in
// the logs could say whether Resend had dropped that one recipient or refused
// the whole message: the only thing kept from the response was its id.
//
// Resend's own documentation does not state what happens to the other
// recipients when one address in `to` is suppressed, so this does NOT claim to
// fix suppression. What it does is make one address unable to affect the
// others, and make a failure visible: each recipient is its own send, with its
// own id and its own log line, so one rejection no longer costs every admin
// the alert.
//
// Throws only when EVERY recipient failed -- that preserves the previous
// contract (a single multi-recipient send threw on an API error, and all seven
// callers catch), while a partial success now reports rather than throws.
//
// Log lines carry the alert type and the recipient's INDEX, never the address:
// addresses are personal data, which is the same reason recipientCount() above
// exists.
// A provider's own error text can quote the address it rejected ("the
// recipient x@y.com is suppressed"), so the message is redacted before it
// reaches a log line. The rule is that an address never gets logged, and
// "unless the provider puts it there" is not a rule.
function redactEmails(message) {
  return String(message ?? '').replace(/[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']+/g, '[address]');
}

// ─── The daily alert-email budget (founder, 2026-12-24) ────────────────────
//
// Resend's free plan allows 100 emails a day and 3,000 a month, shared by
// EVERY email Flash sends. At 50 orders a day the store new-order alert alone
// is 100 sends -- the whole daily cap -- and the next email verification or
// password reset simply fails. A customer who cannot verify an address or
// reset a password is a worse outcome than an alert Flash misses, so alert
// email gets a budget and transactional email gets the rest.
//
// WHY THE GUARD LIVES IN sendPerRecipient AND NOWHERE ELSE: this is the only
// function both the admin alerts and the store alert pass through, and the
// 19:30 digest will use it too. Everything transactional -- email
// verification, customer and driver password resets, store welcome, store
// password reset, payout-destination-changed -- calls sendEmail() DIRECTLY
// and so is exempt structurally, not by a flag somebody could set wrong. The
// guard is not in its code path at all.
//
// Only SUCCESSFUL alert sends are counted: a rejected send costs no Resend
// quota, so counting it would stop alerts early for nothing. Transactional
// sends are not counted either -- the 60 is a budget for alerts, not a
// measure of the whole account.
//
// WHERE THE COUNT LIVES (v51 + this PR). public.alert_email_budget holds one
// row -- the SAST date and the day's sent/suppressed totals -- so the count
// survives a deploy or restart. Before v51 the counter was in memory only,
// which meant a mid-day deploy on a day that had already reached the limit
// let alert email run past it; the reserved remainder was not a hard floor.
// It is now.
//
// The in-memory counter did not go away: it is the FALLBACK. If the row
// cannot be read or written -- a database error, a hung server, or a
// developer database that has not run v51 -- the guard decides on the
// in-memory count instead, and says so once a day. A database problem can
// never block an alert send; the only thing that refuses a send is a count
// that genuinely reached the limit.
const ALERT_EMAIL_DEFAULT_LIMIT = 60;
const ALERT_EMAIL_WARNING_AT = 45;

let alertLimitParsed = { raw: undefined, limit: ALERT_EMAIL_DEFAULT_LIMIT };

// Optional. Unset, empty, or anything that is not a positive whole number
// falls back to the default, and says so WITHOUT printing the value -- the
// same shape as extraAdminAlertEmails() above, and parsed once per value so
// the warning is logged once rather than on every alert.
function alertEmailDailyLimit(raw = process.env.ALERT_EMAIL_DAILY_LIMIT) {
  if (raw === alertLimitParsed.raw) return alertLimitParsed.limit;
  let limit = ALERT_EMAIL_DEFAULT_LIMIT;
  const candidate = String(raw ?? '').trim();
  if (candidate) {
    const parsed = Number(candidate);
    if (Number.isInteger(parsed) && parsed > 0) limit = parsed;
    else console.warn('[Email] ALERT_EMAIL_DAILY_LIMIT: invalid value ignored, using the default');
  }
  alertLimitParsed = { raw, limit };
  return limit;
}

let alertDay = { date: null, sent: 0, suppressed: 0, warned: false, blockLogged: false };

function currentAlertDay(now = new Date()) {
  const date = sastDateKey(now);
  if (alertDay.date !== date) {
    alertDay = { date, sent: 0, suppressed: 0, warned: false, blockLogged: false };
  }
  return alertDay;
}

// What the 19:30 digest reads to tell the founder the guard tripped, and the
// only way anybody finds out that it did.
function alertEmailBudget(now = new Date()) {
  const day = currentAlertDay(now);
  const limit = alertEmailDailyLimit();
  return {
    date:       day.date,
    sent:       day.sent,
    suppressed: day.suppressed,
    limit,
    warning:    day.sent >= ALERT_EMAIL_WARNING_AT,
    blocked:    day.sent >= limit,
  };
}

// Test-only: the budget is process-wide state, so a test that fills it would
// otherwise leak into the next one.
function resetAlertEmailBudget() {
  alertDay = { date: null, sent: 0, suppressed: 0, warned: false, blockLogged: false };
  alertLimitParsed = { raw: undefined, limit: ALERT_EMAIL_DEFAULT_LIMIT };
  budgetFallback = { date: null, logged: new Set() };
}

// ─── The persisted count: public.alert_email_budget (v51) ──────────────────
//
// One row, keyed by a boolean primary key that makes a second row impossible,
// holding the SAST date and the day's totals. Three statements, each atomic on
// its own, so two instances can never both claim the last slot:
//
//   RESERVE  claims a slot and returns the new totals. A different sast_date
//            IS the daily reset -- no separate midnight job, no read-then-
//            write race at the rollover.
//   SUPPRESS hands a claimed slot back when it turned out to be over budget,
//            and records it as suppressed instead.
//   RELEASE  hands a claimed slot back when the send itself failed, with no
//            suppressed bump, because only SUCCESSFUL sends are counted.
const RESERVE_SQL = `
  INSERT INTO public.alert_email_budget (id, sast_date, sent, suppressed, updated_at)
  VALUES (true, $1, 1, 0, now())
  ON CONFLICT (id) DO UPDATE
     SET sent       = CASE WHEN public.alert_email_budget.sast_date <> EXCLUDED.sast_date
                           THEN 1 ELSE public.alert_email_budget.sent + 1 END,
         suppressed = CASE WHEN public.alert_email_budget.sast_date <> EXCLUDED.sast_date
                           THEN 0 ELSE public.alert_email_budget.suppressed END,
         sast_date  = EXCLUDED.sast_date,
         updated_at = now()
  RETURNING sent, suppressed`;

const SUPPRESS_SQL = `
  UPDATE public.alert_email_budget
     SET sent = GREATEST(sent - 1, 0), suppressed = suppressed + 1, updated_at = now()
   WHERE id AND sast_date = $1
  RETURNING sent, suppressed`;

const RELEASE_SQL = `
  UPDATE public.alert_email_budget
     SET sent = GREATEST(sent - 1, 0), updated_at = now()
   WHERE id AND sast_date = $1
  RETURNING sent, suppressed`;

const READ_SQL = `
  SELECT sast_date::text AS sast_date, sent, suppressed
    FROM public.alert_email_budget
   WHERE id`;

// A connected-but-hung server has no bound of its own (the pool's
// connectionTimeoutMillis only covers getting a connection), and an alert must
// never delay the thing it is reporting on.
const ALERT_BUDGET_DB_TIMEOUT_MS = 2000;

// Which fallback reasons have already been logged today. Logged once per
// process per day PER REASON CLASS: there are only three, so it cannot spam,
// and a timeout at 09:00 does not hide a missing table at 15:00.
let budgetFallback = { date: null, logged: new Set() };

// 'missing table' | 'timeout' | 'error' -- a class, never the raw text, and
// the text is redacted anyway in case the server quoted an address.
function budgetFailureReason(err) {
  if (err && err.flashBudgetTimeout) return 'timeout';
  if (err && err.code === '42P01') return 'missing table';
  return 'error';
}

function noteBudgetFallback(err, date) {
  const reason = budgetFailureReason(err);
  if (budgetFallback.date !== date) budgetFallback = { date, logged: new Set() };
  if (!budgetFallback.logged.has(reason)) {
    budgetFallback.logged.add(reason);
    console.warn(
      `[Email] Alert-email budget: the persisted count is unavailable (${reason}) — `
      + 'the guard is running on the in-memory count for the rest of the day, so a restart '
      + `would reset it. Detail: ${redactEmails(err && err.message)}`,
    );
  }
  return reason;
}

// Promise.race subscribes to the query, so a later rejection is still handled
// and never surfaces as an unhandled rejection.
async function withBudgetTimeout(queryPromise) {
  let timer = null;
  try {
    return await Promise.race([
      queryPromise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(Object.assign(new Error('the alert-budget query did not answer in time'), { flashBudgetTimeout: true })),
          ALERT_BUDGET_DB_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Claim one alert-email send.
 *
 * @returns {{allowed: boolean, reserved: boolean, sent: number,
 *            suppressed: number, source: 'db'|'memory'}}
 *   `reserved` is true only when a database slot was actually claimed, which
 *   is what tells the caller whether this send is already counted (database
 *   path: counted up front, released if the send fails) or still has to be
 *   counted after the fact (in-memory fallback path, unchanged from before).
 *
 * Never throws and never refuses because of a database problem: the only
 * thing that refuses a send is a count that genuinely reached the limit.
 */
async function reserveAlertEmailSlot({ limit, bypass = false, now = new Date() }) {
  const date = sastDateKey(now);
  const day = currentAlertDay(now);

  try {
    const reserved = await withBudgetTimeout(pool.query(RESERVE_SQL, [date]));
    const row = reserved && reserved.rows ? reserved.rows[0] : null;
    // An answer that is not a counted row is a database problem, not a
    // verdict: fall back rather than refuse. Without this, anything that
    // answers the query with something else -- a proxy, a stubbed pool -- would
    // read as "over budget" and silently stop every alert.
    if (!row || !Number.isInteger(row.sent) || !Number.isInteger(row.suppressed)) {
      throw new Error('the alert-budget row came back without its counts');
    }
    // Adopt the stored totals. After a restart they are the only real ones,
    // and keeping them mirrored means a mid-day database outage continues from
    // the true number instead of from zero.
    day.sent = row.sent;
    day.suppressed = row.suppressed;

    if (bypass || row.sent <= limit) {
      return { allowed: true, reserved: true, sent: row.sent, suppressed: row.suppressed, source: 'db' };
    }

    // Over budget: hand the slot back and record it as suppressed instead.
    try {
      const back = await withBudgetTimeout(pool.query(SUPPRESS_SQL, [date]));
      if (back.rows[0]) {
        day.sent = back.rows[0].sent;
        day.suppressed = back.rows[0].suppressed;
      }
    } catch (err) {
      // The slot stays counted. Over-counting by one is the safe direction --
      // it protects the transactional remainder, which is the whole point of
      // the budget -- so it is deliberately NOT corrected. Same reasoning as
      // a reservation that answers after the 2 s race has already given up
      // (founder's condition 2): that slot stays counted too, because by then
      // nobody knows whether the server applied it.
      noteBudgetFallback(err, date);
    }
    return { allowed: false, reserved: false, sent: day.sent, suppressed: day.suppressed, source: 'db' };
  } catch (err) {
    noteBudgetFallback(err, date);
  }

  // ── In-memory fallback: exactly the decision this guard made before v51 ──
  if (!bypass && day.sent >= limit) {
    day.suppressed += 1;
    return { allowed: false, reserved: false, sent: day.sent, suppressed: day.suppressed, source: 'memory' };
  }
  return { allowed: true, reserved: false, sent: day.sent, suppressed: day.suppressed, source: 'memory' };
}

// Hand a claimed slot back after the send itself failed. Only successful
// sends are counted, so a failed one must not keep its slot. Best effort: if
// this fails the slot stays counted, which errs the safe way.
async function releaseAlertEmailSlot(now = new Date()) {
  const date = sastDateKey(now);
  const day = currentAlertDay(now);
  day.sent = Math.max(day.sent - 1, 0);
  try {
    const back = await withBudgetTimeout(pool.query(RELEASE_SQL, [date]));
    if (back.rows[0]) {
      day.sent = back.rows[0].sent;
      day.suppressed = back.rows[0].suppressed;
    }
  } catch (err) {
    noteBudgetFallback(err, date);
  }
}

/**
 * The day's real totals, for the 19:30 SAST digest (Stage A PR 3).
 *
 * `source` says where THESE numbers came from: 'db' when the row was read,
 * 'memory' when it could not be and the in-memory count answered instead.
 * `fellBackToday` is separate on purpose: the guard may have run on memory at
 * 09:00 and the database may be healthy again by 19:30, and the digest should
 * still be able to say "the alert counter fell back to memory today".
 *
 * Never throws.
 */
async function alertEmailBudgetToday(now = new Date()) {
  const date = sastDateKey(now);
  const day = currentAlertDay(now);
  const limit = alertEmailDailyLimit();
  const fellBackToday = budgetFallback.date === date && budgetFallback.logged.size > 0;
  const shape = (sent, suppressed, source) => ({
    date,
    sent,
    suppressed,
    limit,
    warning: sent >= ALERT_EMAIL_WARNING_AT,
    blocked: sent >= limit,
    source,
    fellBackToday,
    fallbackReasons: fellBackToday ? [...budgetFallback.logged] : [],
  });

  try {
    const read = await withBudgetTimeout(pool.query(READ_SQL));
    const row = read && read.rows ? read.rows[0] : null;
    if (row && !Number.isInteger(row.sent)) {
      // Same rule as the reserve: an answer that is not a counted row means
      // the stored total is unknown, not that it is zero.
      throw new Error('the alert-budget row came back without its counts');
    }
    // No row yet, or a row still holding yesterday's date: nothing has been
    // sent since midnight SAST. The next reserve rewrites it.
    if (!row || row.sast_date !== date) return shape(0, 0, 'db');
    day.sent = row.sent;
    day.suppressed = row.suppressed;
    return shape(row.sent, row.suppressed, 'db');
  } catch (err) {
    noteBudgetFallback(err, date);
    return shape(day.sent, day.suppressed, 'memory');
  }
}

// The one place a multi-recipient alert is fanned out, so a second channel
// (WhatsApp, SMS) can later be added here rather than in every sender.
// `label` identifies the alert in the log and is never an address: the alert
// type for an admin alert, the store id for a store alert.
//
// `bypassDailyBudget` is for the 19:30 evening digest and nothing else
// (founder, 2026-12-24): the digest is how the founder learns the guard
// tripped at all, so blocking it would hide exactly the thing it reports. It
// still COUNTS towards the day's total -- it is simply never refused.
async function sendPerRecipient({ label, to, subject, html, text, bypassDailyBudget = false }) {
  const recipients = Array.isArray(to) ? to : [to];
  const results = [];
  let sent = 0;
  let suppressed = 0;

  for (let i = 0; i < recipients.length; i += 1) {
    const day = currentAlertDay();
    const limit = alertEmailDailyLimit();

    // Claimed per recipient, not once per alert, so the limit is respected
    // exactly: an alert that starts at 59 sends its first recipient and
    // suppresses the rest rather than overshooting by the whole fan-out.
    // The slot is claimed BEFORE the send (reserve-then-release), so two
    // instances can never both take the last one.
    const slot = await reserveAlertEmailSlot({ limit, bypass: bypassDailyBudget });

    if (!slot.allowed) {
      // One per recipient, counted as the loop reaches it -- not the whole
      // remainder each time, which double-counted every recipient after the
      // first (caught by alertEmailBudget.test.js before this ever ran).
      // reserveAlertEmailSlot has already recorded it, in the row or in
      // memory, so it is only tallied for this call's return value here.
      suppressed += 1;
      if (!day.blockLogged) {
        day.blockLogged = true;
        console.warn(
          `[Email] Daily alert-email budget reached (${slot.sent}/${limit} on ${day.date}) — `
          + 'alert and store emails are paused until tomorrow so verification and password-reset '
          + 'emails keep working. It will be in the evening digest.',
        );
      }
      results.push({ index: i, ok: false, suppressed: true });
      continue;
    }

    try {
      const info = await sendEmail({ to: recipients[i], subject, html, text });
      sent += 1;
      // The database path counted this send when it claimed the slot; the
      // in-memory fallback path counts it here, after the fact, exactly as
      // the guard did before v51.
      if (!slot.reserved) day.sent += 1;
      if (!day.warned && day.sent >= ALERT_EMAIL_WARNING_AT) {
        day.warned = true;
        console.warn(`[Email] Alert-email budget warning: ${day.sent}/${limit} used on ${day.date}.`);
      }
      results.push({ index: i, ok: true, messageId: info?.messageId ?? null });
      console.log(`[Email] ${label}: recipient ${i} sent — id: ${info?.messageId ?? 'none'}`);
    } catch (err) {
      // Only successful sends are counted, so a claimed slot goes back.
      if (slot.reserved) await releaseAlertEmailSlot();
      const reason = redactEmails(err.message);
      results.push({ index: i, ok: false, error: reason });
      console.warn(`[Email] ${label}: recipient ${i} failed — ${reason}`);
    }
  }

  // Being over budget is not a failure, so it must not throw: every caller
  // treats a rejection as "the alert broke". The throw still fires when every
  // recipient was actually ATTEMPTED and every attempt failed, which is the
  // contract the seven admin-alert callers were written against.
  if (recipients.length > 0 && sent === 0 && suppressed === 0) {
    throw new Error(`${label}: all ${recipients.length} recipient(s) failed`);
  }

  return { sent, total: recipients.length, suppressed, results };
}

async function sendAdminAlert({ alertType, to, subject, html, text, bypassDailyBudget = false }) {
  return sendPerRecipient({ label: alertType, to, subject, html, text, bypassDailyBudget });
}

// ─── Password Reset ────────────────────────────────────────────────────────

async function sendPasswordResetEmail(toEmail, resetToken) {
  // Opens the backend's own reset page (src/routes/emailLinkPages.js), which
  // works in any browser. There is no app deep link: the user app registers
  // no URL scheme, and Gmail drops custom-scheme links, so that button did
  // nothing. The app's paste-the-code screen stays as a fallback (text body).
  const resetLink = `${APP_URL}/reset-password?token=${encodeURIComponent(resetToken)}`;

  return sendEmail({
    to:      toEmail,
    subject: 'Reset your Flash password',
    text:    `You asked to reset your Flash password.\n\nOpen this link to set a new password:\n${resetLink}\n\nThen open Flash and sign in.\n\nIf the link won't open, you can enter this code in the Flash app instead:\n${resetToken}\n\nThis link expires in 1 hour. If you did not ask for this, ignore this email.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Reset your password</h2>
    <p style="color:#6b7280">You requested a password reset for your Flash account. Tap the button below to set a new password.</p>
    <div style="text-align:center;margin:24px 0">
      <a href="${resetLink}" style="display:inline-block;background:#0a0a0a;color:#fff;text-decoration:none;padding:14px 32px;border-radius:12px;font-weight:700;font-size:16px">Reset Password</a>
    </div>
    <p style="color:#9ca3af;font-size:13px">This link expires in <strong>1 hour</strong>. If you did not request this, ignore this email — your account is safe.</p>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Can't tap the button? Copy this link:<br>
      <span style="color:#6b7280;word-break:break-all">${resetLink}</span>
    </p>
  </div>
</body>
</html>`,
  });
}

// ─── Driver Password Reset (G-B) ───────────────────────────────────────────

async function sendDriverPasswordResetEmail(toEmail, resetToken) {
  // Opens the backend's own driver reset page (src/routes/emailLinkPages.js),
  // which works in any browser. Link only: the driver app has no
  // paste-the-code screen, so a code in the email would have nowhere to go.
  const resetLink = `${APP_URL}/driver/reset-password?token=${encodeURIComponent(resetToken)}`;

  return sendEmail({
    to:      toEmail,
    subject: 'Reset your Flash Driver password',
    text:    `You asked to reset the password for your Flash Driver account.\n\nOpen this link to set a new password:\n${resetLink}\n\nThen open the Flash Driver app and sign in.\n\nThis link expires in 1 hour and works once. If you did not ask for this, ignore this email.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Reset your driver password</h2>
    <p style="color:#6b7280">You requested a password reset for your Flash Driver account. Tap the button below to set a new password.</p>
    <div style="text-align:center;margin:24px 0">
      <a href="${resetLink}" style="display:inline-block;background:#0a0a0a;color:#fff;text-decoration:none;padding:14px 32px;border-radius:12px;font-weight:700;font-size:16px">Reset Password</a>
    </div>
    <p style="color:#9ca3af;font-size:13px">This link expires in <strong>1 hour</strong> and works once. If you did not request this, ignore this email — your account is safe.</p>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Can't tap the button? Copy this link:<br>
      <span style="color:#6b7280;word-break:break-all">${resetLink}</span>
    </p>
  </div>
</body>
</html>`,
  });
}

// ─── Email Verification ────────────────────────────────────────────────────

async function sendEmailVerificationEmail(toEmail, verifyToken) {
  // Opens the backend's own confirm page (src/routes/emailLinkPages.js); see
  // sendPasswordResetEmail above for why there is no app deep link.
  const verifyLink = `${APP_URL}/verify-email?token=${encodeURIComponent(verifyToken)}`;

  return sendEmail({
    to:      toEmail,
    subject: 'Verify your Flash email address',
    text:    `Welcome to Flash!\n\nConfirm your email address by opening this link:\n${verifyLink}\n\nThen open Flash and sign in.\nThis link expires in 24 hours.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Verify your email</h2>
    <p style="color:#6b7280">Welcome to Flash! Tap the button below to confirm your email address and start ordering.</p>
    <div style="text-align:center;margin:24px 0">
      <a href="${verifyLink}" style="display:inline-block;background:#0a0a0a;color:#fff;text-decoration:none;padding:14px 32px;border-radius:12px;font-weight:700;font-size:16px">Verify Email</a>
    </div>
    <p style="color:#9ca3af;font-size:13px">This link expires in <strong>24 hours</strong>.</p>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Can't tap the button? Copy this link:<br>
      <span style="color:#6b7280;word-break:break-all">${verifyLink}</span>
    </p>
  </div>
</body>
</html>`,
  });
}

// ─── Returns — awaiting final review ───────────────────────────────────────
// Fired the instant a return's reverse-delivery order reaches 'completed'
// while the return itself is still 'approved' (i.e. dispatched but not yet
// finalized) — closes the gap where nothing would otherwise tell anyone a
// return is sitting ready for the manual refund/reject decision. Email to
// every real admin (getAdminEmails, above) is the only currently-real
// notification channel — there is no in-app admin push/socket alert today.

async function sendReturnAwaitingReviewEmail({ returnId, orderNumber, refundAmount }) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping return-awaiting-review notification');
    return null;
  }

  return sendAdminAlert({
    alertType: 'return_awaiting_review',
    to:      adminEmails,
    subject: `Return ready for final review — ${orderNumber}`,
    text:    `Return ${returnId} (order ${orderNumber}) has been delivered back to the store and is awaiting your final decision.\n\nRefund amount if approved: R${parseFloat(refundAmount).toFixed(2)}\n\nFinalize or reject via POST /api/returns/${returnId}/finalize-refund or /reject.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Return ready for final review</h2>
    <p style="color:#6b7280">The item for order <strong>${orderNumber}</strong> has been delivered back to the store. It's awaiting your final decision — refund or reject.</p>
    <p style="color:#111827;font-size:20px;font-weight:800">R${parseFloat(refundAmount).toFixed(2)} <span style="color:#6b7280;font-size:13px;font-weight:400">refund if approved</span></p>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Return ID: ${returnId}
    </p>
  </div>
</body>
</html>`,
  });
}

// ─── SOS alert — immediate, regardless of who's watching the panel ────────
// Addendum 2 §4's own notification tiering named this as the single most
// important item to wire up first: before this, an SOS alert only ever
// reached a live Socket.io connection to the 'admin' room (sosController.js's
// io.to('admin').emit) — missed entirely if nobody had the panel open at
// that exact moment. Email fires regardless, the same way
// sendReturnAwaitingReviewEmail already proved out for returns.

// NO LONGER THE SOS PATH (Stage A PR 2, 2026-12-25). sosController raises
// the alert through alertService now. That body carries the live-location
// maps link and a direct admin-panel link -- the founder's deliberate SAFETY
// EXCEPTION to the no-personal-data rule, for SOS only -- but it carries
// neither the pickup nor the dropoff address, which this function still
// takes. Kept only because it is still covered by tests; do not wire it back
// up without dropping the two address arguments first.
async function sendSosAlertEmail({ alertId, orderId, orderNumber, triggeredByRole, pickupAddress, dropoffAddress, lat, lng }) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping SOS alert notification');
    return null;
  }

  const mapsLink = (lat != null && lng != null)
    ? `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`
    : null;

  return sendAdminAlert({
    alertType: 'sos_alert',
    to:      adminEmails,
    subject: `SOS ALERT — order ${orderNumber || orderId}`,
    text:    `An SOS alert was just triggered by a ${triggeredByRole} on order ${orderNumber || orderId}.\n\n`
      + `Pickup: ${pickupAddress || '(not recorded)'}\nDropoff: ${dropoffAddress || '(not recorded)'}\n`
      + (mapsLink ? `Live location: ${mapsLink}\n` : 'Live location: not provided\n')
      + `\nAlert ID: ${alertId}\nAcknowledge it in the admin panel as soon as you've responded.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:3px solid #C20012">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#C20012;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:24px;font-weight:900;letter-spacing:2px">SOS ALERT</span>
      </div>
    </div>
    <p style="color:#111827;font-size:16px">Triggered by a <strong>${triggeredByRole}</strong> on order <strong>${orderNumber || orderId}</strong>.</p>
    <p style="color:#6b7280;margin-bottom:4px"><strong>Pickup:</strong> ${pickupAddress || '(not recorded)'}</p>
    <p style="color:#6b7280;margin-top:0"><strong>Dropoff:</strong> ${dropoffAddress || '(not recorded)'}</p>
    ${mapsLink ? `<div style="text-align:center;margin:24px 0"><a href="${mapsLink}" style="display:inline-block;background:#C20012;color:#fff;text-decoration:none;padding:14px 32px;border-radius:12px;font-weight:700;font-size:16px">Open Live Location</a></div>` : '<p style="color:#9ca3af">No location data was provided.</p>'}
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Alert ID: ${alertId} — acknowledge it in the admin panel as soon as you've responded.
    </p>
  </div>
</body>
</html>`,
  });
}

// ─── Store missed-order reliability (§2.12 audit) ──────────────────────────
// Same reasoning as sendSosAlertEmail directly above: a live
// io.to('admin') socket alert is real, but nothing if the panel isn't
// open at that exact moment. A new order reaching pending_store_
// acceptance previously had no admin-facing signal at all -- not even a
// socket alert, let alone this durable fallback. Not fired on every
// order (that would just become noise to ignore at real volume) -- only
// once an order has actually been sitting long enough that it's at real
// risk of being auto-cancelled, and again, distinctly, if that auto-
// cancellation actually happens.
const ESCALATION_STAGE_LABEL = {
  acceptance:  'awaiting store acceptance',
  preparation: 'marked ready for pickup',
};

async function sendOrderEscalationEmail({ id, order_number, total }, stage) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping order escalation notification');
    return null;
  }
  const stageLabel = ESCALATION_STAGE_LABEL[stage] || stage;
  const amount = parseFloat(total || 0).toFixed(2);

  return sendAdminAlert({
    alertType: 'order_escalation',
    to:      adminEmails,
    subject: `Action needed — order ${order_number} still ${stageLabel}`,
    text:    `Order ${order_number} (R${amount}) has been ${stageLabel} for a while and will be automatically `
      + `cancelled and refunded soon if nobody acts on it.\n\nHandle it now in the admin panel: order ID ${id}.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:2px solid #f59e0b">
    <h2 style="color:#111827;margin-top:0">Action needed — order ${order_number}</h2>
    <p style="color:#6b7280">This order has been <strong>${stageLabel}</strong> for a while now and will be automatically cancelled and refunded soon if nobody acts on it.</p>
    <p style="color:#111827;font-size:20px;font-weight:800">R${amount}</p>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Order ID: ${id}
    </p>
  </div>
</body>
</html>`,
  });
}

// Step 1 (#102): money that needs a human. Sent when a charge was refunded
// automatically (a late or duplicate payment) or when a refund has failed
// MAX_AUTOMATIC_REFUND_ATTEMPTS times and automatic retries have stopped.
// Content is internal only: ids, amounts and the reason, never card data.
async function sendPaymentAlertEmail({ title, orderId, amount, details = [] }) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping payment alert');
    return null;
  }
  const amountText = amount != null ? `R${parseFloat(amount).toFixed(2)}` : 'unknown amount';
  const lines = [`Order: ${orderId || 'unknown'}`, `Amount: ${amountText}`, ...details];
  return sendAdminAlert({
    alertType: 'payment_alert',
    to:      adminEmails,
    subject: `Payment alert — ${title}`,
    text:    `${title}\n\n${lines.join('\n')}\n\nCheck it in the admin panel and in the Paystack dashboard.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:2px solid #f59e0b">
    <h2 style="color:#111827;margin-top:0">${title}</h2>
    ${lines.map((l) => `<p style="color:#374151;margin:4px 0">${l}</p>`).join('\n    ')}
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Check it in the admin panel and in the Paystack dashboard.
    </p>
  </div>
</body>
</html>`,
  });
}

async function sendOrderMissedEmail({ id, order_number, total }, stage) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping missed-order notification');
    return null;
  }
  const stageLabel = ESCALATION_STAGE_LABEL[stage] || stage;
  const amount = parseFloat(total || 0).toFixed(2);

  return sendAdminAlert({
    alertType: 'order_missed',
    to:      adminEmails,
    subject: `Missed order — ${order_number} was auto-cancelled`,
    text:    `Order ${order_number} (R${amount}) was automatically cancelled just now because it was never `
      + `${stageLabel} in time. The customer has already been notified and refunded in full.\n\nOrder ID: ${id}.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:2px solid #C20012">
    <h2 style="color:#111827;margin-top:0">Missed order — ${order_number}</h2>
    <p style="color:#6b7280">This order was just automatically cancelled because it was never <strong>${stageLabel}</strong> in time. The customer has already been notified and refunded in full.</p>
    <p style="color:#111827;font-size:20px;font-weight:800">R${amount} <span style="color:#6b7280;font-size:13px;font-weight:400">refunded</span></p>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Order ID: ${id}
    </p>
  </div>
</body>
</html>`,
  });
}

// ─── Marketing site leads (waitlist / contact / driver+seller applications) ─
// Same notification shape as sendReturnAwaitingReviewEmail / sendSosAlertEmail
// above — email to every real admin, since there is no other real-time
// channel for these (no admin currently has the panel open watching for a
// new public-site submission the way an order/return is watched).
async function sendMarketingLeadEmail({ kind, email, role, name, subject, message, applicantType, city }) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping marketing lead notification');
    return null;
  }

  let subjectLine, textBody, htmlBody;

  if (kind === 'waitlist') {
    subjectLine = `New early-access signup — ${email}`;
    textBody = `${email} joined the FLASH early-access list as a ${role}.`;
    htmlBody = `<p><strong>${escapeHtmlLite(email)}</strong> joined the FLASH early-access list as a <strong>${escapeHtmlLite(role)}</strong>.</p>`;
  } else if (kind === 'contact') {
    subjectLine = `New contact message — ${subject} (${name})`;
    textBody = `From: ${name} <${email}>\nSubject: ${subject}\n\n${message}`;
    htmlBody = `<p><strong>${escapeHtmlLite(name)}</strong> (${escapeHtmlLite(email)}) — subject: <strong>${escapeHtmlLite(subject)}</strong></p><p>${escapeHtmlLite(message).replace(/\n/g, '<br>')}</p>`;
  } else if (kind === 'application') {
    subjectLine = `New ${applicantType} application — ${name}`;
    textBody = `${name} <${email}> applied to be a ${applicantType}${city ? ` (${city})` : ''}.\n\n${message}`;
    htmlBody = `<p><strong>${escapeHtmlLite(name)}</strong> (${escapeHtmlLite(email)}) applied to be a <strong>${escapeHtmlLite(applicantType)}</strong>${city ? ` in ${escapeHtmlLite(city)}` : ''}.</p><p>${escapeHtmlLite(message).replace(/\n/g, '<br>')}</p>`;
  } else {
    return null;
  }

  return sendAdminAlert({
    alertType: 'marketing_lead',
    to:      adminEmails,
    subject: subjectLine,
    text:    textBody,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">${escapeHtmlLite(subjectLine)}</h2>
    <div style="color:#374151">${htmlBody}</div>
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      From the flashdelivery.co.za marketing site — visible in the admin panel.
    </p>
  </div>
</body>
</html>`,
  });
}

// Minimal escaping — same purpose as adminPanel.js's own escapeHtml, kept
// local here since these two files don't otherwise share helpers.
function escapeHtmlLite(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// FI-029 (#58): the admin socket room has no listener (the AdminJS panel
// never joins it), so email is the admin alert channel. A general alert for
// things that need a person but aren't money (sendPaymentAlertEmail covers
// those): a driver's connection lost mid-delivery, a new driver application
// ready to review. Every value is escaped (names come from users).
//
// `bypassDailyBudget` exists for the 19:30 evening digest and nothing else.
// It is never passed by a call site: alertService's email adapter reads it
// from the event definition, and only digest_evening carries it. Default
// false, so every existing caller behaves exactly as before.
async function sendAdminAlertEmail({ subject, lines = [], bypassDailyBudget = false }) {
  const adminEmails = await getAdminEmails();
  if (!adminEmails.length) {
    console.warn('[Email] No admin accounts found — skipping admin alert');
    return null;
  }
  const textLines = lines.map((l) => String(l ?? ''));
  return sendAdminAlert({
    alertType: 'admin_alert',
    bypassDailyBudget,
    to:      adminEmails,
    subject: `Flash alert — ${subject}`,
    text:    `${subject}\n\n${textLines.join('\n')}\n\nOpen the admin panel to act on it.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:2px solid #f59e0b">
    <h2 style="color:#111827;margin-top:0">${escapeHtmlLite(subject)}</h2>
    ${textLines.map((l) => `<p style="color:#374151;margin:4px 0">${escapeHtmlLite(l)}</p>`).join('\n    ')}
    <p style="color:#9ca3af;font-size:12px;border-top:1px solid #f3f4f6;padding-top:16px;margin-bottom:0">
      Open the admin panel to act on it.
    </p>
  </div>
</body>
</html>`,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// STORE PORTAL EMAILS (ported from test/close-coverage-gaps, store subset only).
// That branch's sendAdminPasswordResetEmail is deliberately NOT ported: it
// belongs to the admin password-reset feature, which has no routes, no
// controller methods and no admin_password_tokens table on this line.
// ─── Store Password Reset (Admin Platform Phase 3) ─────────────────────────
// Phase 1 fix: this used to instruct the recipient to "submit it with a POST
// request to /api/store-auth/reset-password". That was written before the
// portal had a reset page, and no real store owner can act on it. The portal
// now has /reset-password (a paste-the-code form), so the email links there.
// The raw code is still shown, because that page asks for it explicitly.
// Subject lines for the two store-account emails whose delivery Flash needs to
// be able to see. They live here as constants because TWO places depend on the
// exact string: the senders below, and the Resend webhook handler, which maps a
// bounce back to the kind of email that bounced (webhookController.handleResend).
//
// Same reasoning as STORE_STATUS_TRANSITIONS in models/Store.js -- if the
// sender and the consumer each spelled the subject out separately, editing one
// would silently stop bounces being attributed, and nothing would fail. A test
// asserts the senders actually use these.
const EMAIL_SUBJECTS = {
  STORE_WELCOME: 'Your Flash Store Portal account is ready',
  STORE_PASSWORD_RESET: 'Reset your Flash store account password',
  STORE_PAYOUT_DESTINATION_CHANGED: 'Your Flash payout account was changed',
};

// Maps a subject back to the store_users columns it should update. Used only by
// the webhook handler; kept beside the subjects so a new tracked email cannot be
// added without deciding where its status is recorded.
const TRACKED_EMAIL_KINDS = {
  [EMAIL_SUBJECTS.STORE_WELCOME]: {
    kind: 'welcome',
    statusColumn: 'welcome_email_status',
    timestampColumn: 'welcome_email_status_at',
  },
  [EMAIL_SUBJECTS.STORE_PASSWORD_RESET]: {
    kind: 'password_reset',
    statusColumn: 'reset_email_status',
    timestampColumn: 'reset_email_status_at',
  },
  // Tracked, but LOG-ONLY: statusColumn null means a failure is recorded in
  // email_events (and so is visible in the admin Email Events list) without
  // being mirrored onto a store_users column.
  //
  // It is tracked at all because this is the security notification for a payout
  // redirect -- if it bounces, an owner never learns where their settlement
  // money was pointed, which is precisely the invisible failure the bounce work
  // exists to remove. It gets no dedicated column because a third pair would
  // establish a pattern that does not scale; if "which owners missed this
  // specific warning" turns out to be a question worth answering in one read,
  // promoting it is a small additive migration.
  [EMAIL_SUBJECTS.STORE_PAYOUT_DESTINATION_CHANGED]: {
    kind: 'payout_destination_changed',
    statusColumn: null,
    timestampColumn: null,
  },
};

async function sendStorePasswordResetEmail(toEmail, resetToken) {
  const resetLink = `${STORE_PORTAL_URL}/reset-password`;

  return sendEmail({
    to:      toEmail,
    subject: EMAIL_SUBJECTS.STORE_PASSWORD_RESET,
    text:    `A password reset was requested for your Flash store account.\n\nReset code:\n${resetToken}\n\n`
      + `Open ${resetLink} and enter the code above to set a new password.\n\n`
      + `This code expires in 1 hour and can only be used once. If you did not request this, ignore this email — your account is safe.\n\n`
      + SUPPORT_LINE,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Reset your store account password</h2>
    <p style="color:#6b7280">A password reset was requested for your Flash store account. Use the code below to set a new password.</p>
    <div style="text-align:center;margin:24px 0">
      <code style="display:inline-block;background:#f3f4f6;color:#111827;padding:14px 20px;border-radius:12px;font-weight:700;font-size:15px;word-break:break-all">${resetToken}</code>
    </div>
    <div style="text-align:center;margin:24px 0">
      <a href="${resetLink}" style="display:inline-block;background:#0a0a0a;color:#fff;text-decoration:none;padding:14px 28px;border-radius:12px;font-weight:700;font-size:15px">Set a new password</a>
    </div>
    <p style="color:#6b7280;font-size:13px">Or open <a href="${resetLink}" style="color:#111827">${resetLink}</a> and enter the code above.</p>
    <p style="color:#9ca3af;font-size:13px">This code expires in <strong>1 hour</strong> and can only be used once. If you did not request this, ignore this email — your account is safe.</p>
    ${SUPPORT_LINE_HTML}
  </div>
</body>
</html>`,
  });
}

// ─── Store Owner Welcome (Admin Platform Phase 3, Option C onboarding) ─────
// Sent exactly once, at the moment a Flash admin clicks "Verify & Activate
// Onboarding" on a store's AdminJS record — the real completion of Option C
// (docs/ADMIN_PLATFORM_PHASE1_STORE_IDENTITY_PROPOSAL.md): the first
// store_users row for a newly-verified store gets a real, temporary
// password (force_password_reset = true, same structural guarantee as the
// founder's own seeded admin account), emailed here rather than ever
// displayed/logged in plaintext anywhere else.
async function sendStoreWelcomeEmail(toEmail, ownerName, inviteToken) {
  // Points at the dedicated first-password page rather than /reset-password.
  // Both spend the same store_password_tokens row through the same endpoint —
  // only the copy differs, and a newly-approved owner should not be greeted by
  // a page titled "Set a NEW password" asking for a "Reset code". The token
  // stays out of this URL deliberately: it is pasted from the code shown in
  // the email body, so a single-use credential never reaches browser history,
  // a Referer header, or the static host's access logs.
  const setPasswordLink = `${STORE_PORTAL_URL}/set-password`;

  return sendEmail({
    to:      toEmail,
    subject: EMAIL_SUBJECTS.STORE_WELCOME,
    text:    `Hi ${ownerName},

Your store has been approved and your Flash Store Portal account is ready.

`
      + `Set your password to get started.

Setup code:
${inviteToken}

`
      + `Open ${setPasswordLink} and enter the code above to choose your password.

`
      + `This code expires in 7 days and can only be used once. If you weren't expecting this, contact Flash support at ${SUPPORT_EMAIL}.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Your Store Portal account is ready</h2>
    <p style="color:#6b7280">Hi ${escapeHtmlLite(ownerName)}, your store has been approved. Set your password below to sign in for the first time.</p>
    <div style="text-align:center;margin:24px 0">
      <code style="display:inline-block;background:#f3f4f6;color:#111827;padding:14px 20px;border-radius:12px;font-weight:700;font-size:15px;word-break:break-all">${escapeHtmlLite(inviteToken)}</code>
    </div>
    <div style="text-align:center;margin:24px 0">
      <a href="${setPasswordLink}" style="display:inline-block;background:#0a0a0a;color:#fff;text-decoration:none;padding:14px 28px;border-radius:12px;font-weight:700;font-size:15px">Set your password</a>
    </div>
    <p style="color:#6b7280;font-size:13px">Or open <a href="${setPasswordLink}" style="color:#111827">${setPasswordLink}</a> and enter the code above.</p>
    <p style="color:#9ca3af;font-size:13px">This code expires in <strong>7 days</strong> and can only be used once. If you weren't expecting this, contact Flash support at ${SUPPORT_EMAIL}.</p>
  </div>
</body>
</html>`,
  });
}

// Phase 2a — sent whenever a store's payout destination changes.
//
// This is a security notification, not a courtesy. It is the one signal a store
// owner gets if somebody else redirected where their settlement money is sent,
// so it deliberately states what changed and what to do about it.
//
// The account number is NOT in this email -- only the bank and the last four
// digits, which is all that is needed to recognise the account. Flash does not
// hold the full number anyway (see migration v38).
async function sendStorePayoutDestinationChangedEmail(toEmail, { ownerName, storeName, bankName, accountLast4 }) {
  const where = `${bankName || 'your bank'} ••••${accountLast4 || ''}`;

  return sendEmail({
    to:      toEmail,
    subject: EMAIL_SUBJECTS.STORE_PAYOUT_DESTINATION_CHANGED,
    text:    `Hi ${ownerName || 'there'},

The payout account for ${storeName || 'your store'} was just changed.

Future settlements will be sent to:
${where}

If you made this change, nothing further is needed.

IF YOU DID NOT MAKE THIS CHANGE, contact Flash support at
${SUPPORT_EMAIL} immediately and change your password -- someone else may have access to your account.`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">Your payout account was changed</h2>
    <p style="color:#6b7280">Hi ${escapeHtmlLite(ownerName || 'there')}, the payout account for
      <strong>${escapeHtmlLite(storeName || 'your store')}</strong> was just changed. Future settlements
      will be sent to:</p>
    <div style="text-align:center;margin:24px 0">
      <code style="display:inline-block;background:#f3f4f6;color:#111827;padding:14px 20px;border-radius:12px;font-weight:700;font-size:15px">${escapeHtmlLite(where)}</code>
    </div>
    <p style="color:#6b7280;font-size:13px">If you made this change, nothing further is needed.</p>
    <p style="color:#b91c1c;font-size:13px"><strong>If you did not make this change</strong>, contact Flash
      support at ${SUPPORT_EMAIL} immediately and change your password &mdash; someone else may have access to your account.</p>
  </div>
</body>
</html>`,
  });
}

// ─── Store: an application was rejected (Stage 0 PR 9) ─────────────────────
// The ONE email in this file whose body contains text an admin typed. The
// reason is shown to the applicant verbatim, by design -- that is the point of
// collecting it -- so it is escaped in the HTML part with escapeHtmlLite, the
// same helper every user-supplied value here goes through. Control characters
// were already stripped and the length capped (adminPanel.js's
// sanitiseAdminReason) before it was stored, so the text part needs no further
// mangling and what the applicant reads is what was saved.
//
// Deliberately carries NO internal detail: not which gate failed, not who
// decided, not a link into a portal the account cannot use. Just the decision,
// the reason, and how to come back.
//
// NOT added to EMAIL_SUBJECTS / TRACKED_EMAIL_KINDS: that map exists so a
// bounce updates a store_users delivery column for accounts Flash depends on
// reaching. There is no action attached to a bounced rejection.
async function sendStoreApplicationRejectedEmail(toEmail, { ownerName, reason } = {}) {
  const name = ownerName || 'there';
  const reasonText = reason ? `\n${reason}\n` : '';

  return sendEmail({
    to:      toEmail,
    subject: 'About your Flash store application',
    text:    `Hi ${name},

Thank you for applying to open a shop on Flash. After reviewing your
application, we aren't able to approve it.
${reasonText}
You're welcome to apply again if your circumstances change. If you think this
is a mistake, contact Flash support at ${SUPPORT_EMAIL}.

-- Flash`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">About your Flash store application</h2>
    <p style="color:#6b7280">Hi ${escapeHtmlLite(name)}, thank you for applying to open a shop on
      Flash. After reviewing your application, we aren&rsquo;t able to approve it.</p>
    ${reason ? `<div style="background:#f3f4f6;color:#111827;padding:14px 18px;border-radius:12px;margin:20px 0;white-space:pre-wrap">${escapeHtmlLite(reason)}</div>` : ''}
    <p style="color:#6b7280;font-size:13px">You&rsquo;re welcome to apply again if your circumstances
      change. If you think this is a mistake, contact Flash support at ${SUPPORT_EMAIL}.</p>
  </div>
</body>
</html>`,
  });
}

// ─── Store: a new order is waiting to be accepted (FI-313) ─────────────────
// Why this exists: a paid order reaching pending_store_acceptance fired four
// signals and not one reached the store -- the customer got a push, the admin
// room got a socket alert, and the 5-minute escalation email went to admins
// only. Whether the store SAW the order depended entirely on somebody having
// the portal open. On 2026-12-23 a real R400 Flash Closet order was
// auto-cancelled and refunded for exactly that reason.
//
// Deliberately carries NO customer name, address, phone or any other personal
// data (founder, 2026-12-23): a store needs to know an order is waiting, what
// is in it and by when -- the customer's details are already in the portal,
// behind the store's own login, and an email is the wrong place for them.
//
// Not in EMAIL_SUBJECTS/TRACKED_EMAIL_KINDS: those map a FIXED subject to the
// store_users column its delivery status is recorded on, and this subject
// carries the order number, so it cannot be a key there. Bounce tracking for
// it would need the order id, which is a different shape of problem.
async function sendStoreNewOrderEmail({ storeId, orderNumber, total, itemCount, acceptBy }) {
  const recipients = await getStoreOrderRecipients(storeId);
  if (!recipients.length) {
    // Never throws and never logs an address: the store id is enough to find
    // the store, and the caller treats a missing recipient list as nothing to
    // do rather than a failure (founder, 2026-12-23).
    console.warn(`[Email] No order recipients for store ${storeId} — skipping new-order notification`);
    return null;
  }

  const amount = `R${Number(total || 0).toFixed(2)}`;
  const items = Number(itemCount || 0);
  const itemLabel = `${items} item${items === 1 ? '' : 's'}`;
  const acceptByText = formatAcceptByTime(acceptBy);

  // STORE_PORTAL_URL has a module-level default (the real portal), so in
  // practice this is always set. The guard honours the rule that a broken link
  // is worse than no link (founder, 2026-12-23): blanked deliberately, the
  // email drops the button and still says where to go.
  const ordersLink = STORE_PORTAL_URL ? `${STORE_PORTAL_URL}/orders` : null;

  const deadlineLine = acceptByText
    ? `Accept or reject it by ${acceptByText}, or Flash cancels and refunds it automatically.`
    : 'Accept or reject it soon, or Flash cancels and refunds it automatically.';

  // ONE SEND PER RECIPIENT, for the same reason the admin alerts do it, and in
  // this case the proven one: Flash Closet's recipients are both of the
  // founder's own addresses, and a single combined email to exactly that pair
  // is what Resend suppressed on 2026-12-23. Logged by store id and recipient
  // index, never by address; one failed recipient does not stop the others.
  return sendPerRecipient({
    label:   `store ${storeId}`,
    to:      recipients,
    subject: `New Flash order ${orderNumber} — action needed`,
    text:    `A new order is waiting for your store.

Order:  ${orderNumber}
Items:  ${itemLabel}
Total:  ${amount}

${deadlineLine}
${ordersLink ? `\nOpen the Orders page: ${ordersLink}\n` : '\nOpen the Orders page in your Flash Store Portal.\n'}
${SUPPORT_LINE}
`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;padding:32px 24px">
    <h2 style="color:#111827;margin-top:0">New order — action needed</h2>
    <p style="color:#6b7280">A new order is waiting for your store.</p>
    <table style="width:100%;border-collapse:collapse;margin:20px 0">
      <tr><td style="color:#6b7280;padding:6px 0">Order</td><td style="color:#111827;font-weight:700;text-align:right">${escapeHtmlLite(String(orderNumber || ''))}</td></tr>
      <tr><td style="color:#6b7280;padding:6px 0">Items</td><td style="color:#111827;text-align:right">${escapeHtmlLite(itemLabel)}</td></tr>
      <tr><td style="color:#6b7280;padding:6px 0">Total</td><td style="color:#111827;font-weight:700;text-align:right">${escapeHtmlLite(amount)}</td></tr>
    </table>
    <p style="color:#b91c1c;font-size:14px"><strong>${escapeHtmlLite(deadlineLine)}</strong></p>
    ${ordersLink ? `<div style="text-align:center;margin:28px 0">
      <a href="${escapeHtmlLite(ordersLink)}" style="display:inline-block;background:#111827;color:#ffffff;padding:14px 28px;border-radius:12px;text-decoration:none;font-weight:700">Open Orders</a>
    </div>` : '<p style="color:#6b7280;font-size:13px">Open the Orders page in your Flash Store Portal.</p>'}
    ${SUPPORT_LINE_HTML}
  </div>
</body>
</html>`,
  });
}

// The accept-by time in South African time, which is the only time a store
// owner reads a clock in. Returns null rather than a wrong string if the date
// is missing or unusable, so the caller can drop the figure instead of
// printing "Invalid Date" at somebody who is counting on it.
function formatAcceptByTime(acceptBy) {
  if (!acceptBy) return null;
  const when = acceptBy instanceof Date ? acceptBy : new Date(acceptBy);
  if (Number.isNaN(when.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-ZA', {
      timeZone: 'Africa/Johannesburg',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(when);
  } catch (_err) {
    // A Node build without full ICU would throw on the time zone; no figure
    // beats a figure in the wrong zone.
    return null;
  }
}

// ─── The two partner-shop emails (Stage 0 PR 14) ───────────────────────────
// Every sentence is the founder's approved wording (2026-12-31), written for
// a shop owner rather than for Flash. Neither promises WHEN a payout arrives
// (Paystack has never confirmed that in writing) or HOW an amount owed gets
// settled (still an open agreement decision). Neither carries an order
// number, a customer, a subaccount code or an account number.

function storeEmailHtml(heading, body) {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:sans-serif;background:#f5f5f5;padding:20px;margin:0">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-block;background:#0a0a0a;border-radius:16px;padding:16px">
        <span style="color:#fff;font-size:28px;font-weight:900;letter-spacing:4px">FLASH</span>
      </div>
    </div>
    <h2 style="color:#111827;margin-top:0">${heading}</h2>
${body}
    ${SUPPORT_LINE_HTML}
  </div>
</body>
</html>`;
}

const emailParagraph = (text) => `    <p style="color:#4b5563">${escapeHtmlLite(text)}</p>`;
const emailButton = (href, label) => `    <div style="text-align:center;margin:24px 0">
      <a href="${escapeHtmlLite(href)}" style="display:inline-block;background:#0a0a0a;color:#fff;text-decoration:none;padding:14px 28px;border-radius:12px;font-weight:700;font-size:15px">${escapeHtmlLite(label)}</a>
    </div>`;

/**
 * Last week's figures for one partner shop.
 *
 * `summary` is storeOrderMoney.buildSummary()'s answer: this prints it and
 * works nothing out. `recipients` is passed in, not looked up here, so the
 * list the caller checked against the daily budget is the list that is sent.
 */
async function sendStoreWeeklyEmail({ storeId, storeName, from, to, summary, recipients }) {
  const intro = `Here's how last week went, ${formatLongDay(from)} to ${formatLongDay(to)}.`;
  const rate = summary.commissionRate == null ? '' : ` (${formatPercent(summary.commissionRate)})`;
  const rows = [
    ['Orders', String(summary.orders)],
    ['Item sales', formatRand(summary.itemSalesRand)],
    [`Flash's commission${rate}`, `\u2212${formatRand(summary.commissionRand)}`],
    ['Your share', formatRand(summary.shareRand)],
  ];
  const notes = [];
  if (summary.checking === 1) {
    notes.push('1 order is still being checked, so it is not in the commission or share totals.');
  } else if (summary.checking > 1) {
    notes.push(`${summary.checking} orders are still being checked, so they are not in the commission or share totals.`);
  }
  notes.push('Paystack pays your share into your bank account.');
  if (summary.owedRand > 0) {
    notes.push(`Owed to Flash: ${formatRand(summary.owedRand)}. That's your share of a refunded order. `
      + 'Flash will contact you about settling it.');
  }
  // Analytics, not Orders: finance staff get this email and cannot open Orders.
  const link = `${STORE_PORTAL_URL}/analytics`;

  return sendPerRecipient({
    label:   `store ${storeId} weekly`,
    to:      recipients,
    subject: `Your Flash week: ${formatDayRange(from, to)}`,
    text:    `Hi ${storeName},

${intro}

${rows.map(([label, value]) => `${label.padEnd(28)}${value}`).join('\n')}

${notes.join('\n\n')}

See your shop's figures: ${link}

${SUPPORT_LINE}`,
    html: storeEmailHtml('Your Flash week', [
      emailParagraph(`Hi ${storeName},`),
      emailParagraph(intro),
      '    <table style="width:100%;border-collapse:collapse;margin:20px 0">',
      ...rows.map(([label, value]) => `      <tr><td style="color:#6b7280;padding:6px 0">${escapeHtmlLite(label)}</td>`
        + `<td style="color:#111827;font-weight:700;text-align:right">${escapeHtmlLite(value)}</td></tr>`),
      '    </table>',
      ...notes.map(emailParagraph),
      emailButton(link, "See your shop's figures"),
    ].join('\n')),
  });
}

/**
 * "Flash has opened partner shops", in the version that is true for this shop.
 * storeLaunchAnnouncement.js decides which; this only words it.
 */
async function sendStoreLaunchAnnouncementEmail({
  storeId, storeName, version, stepsLeft, testOrderLeft, recipients,
}) {
  const live = version === 'live';
  let paragraphs;
  let link = null;

  if (live) {
    paragraphs = [
      'Flash has opened partner shops, and yours is live. Customers can see it and order from it now.',
      'When a customer pays by card, Paystack pays your share into your bank account.',
    ];
    link = { lead: 'Your shop', label: 'Open your shop', href: STORE_PORTAL_URL };
  } else if (version === 'steps_left') {
    paragraphs = [
      "Flash has opened partner shops. Customers can't see yours yet, because there's still "
        + `something to finish: ${stepsLeft}.`,
    ];
    link = { lead: 'Finish it here', label: 'Finish setting up', href: `${STORE_PORTAL_URL}/setup` };
  } else {
    paragraphs = [
      'Flash has opened partner shops, and everything on your side is done. The last step is ours: '
        + "we'll place one test order with your shop. Your shop opens once that's done.",
    ];
  }
  const after = version === 'steps_left' && testOrderLeft
    ? "After that, we'll place one test order with your shop. Your shop opens once that's done."
    : null;

  return sendPerRecipient({
    label:   `store ${storeId} launch`,
    to:      recipients,
    subject: live
      ? 'Your Flash shop is now open to customers'
      : "Flash has opened partner shops: what's left for yours",
    text: [
      `Hi ${storeName},`,
      ...paragraphs,
      ...(link ? [`${link.lead}: ${link.href}`] : []),
      ...(after ? [after] : []),
      SUPPORT_LINE,
    ].join('\n\n'),
    html: storeEmailHtml(live ? 'Your shop is open to customers' : 'Flash has opened partner shops', [
      emailParagraph(`Hi ${storeName},`),
      ...paragraphs.map(emailParagraph),
      ...(link ? [emailButton(link.href, link.label)] : []),
      ...(after ? [emailParagraph(after)] : []),
    ].join('\n')),
  });
}

module.exports = {
  EMAIL_SUBJECTS,
  TRACKED_EMAIL_KINDS,
  sendPasswordResetEmail, sendDriverPasswordResetEmail, sendEmailVerificationEmail, sendReturnAwaitingReviewEmail,
  sendSosAlertEmail, sendOrderEscalationEmail, sendOrderMissedEmail, sendMarketingLeadEmail,
  sendPaymentAlertEmail, sendAdminAlertEmail,
  sendStorePasswordResetEmail, sendStoreWelcomeEmail, sendStoreApplicationRejectedEmail,
  sendStorePayoutDestinationChangedEmail,
  sendStoreNewOrderEmail,
  sendStoreWeeklyEmail, sendStoreLaunchAnnouncementEmail,
  getStoreFinancialRecipients, getStoreOwnerRecipients,
  // The daily alert-email budget (founder, 2026-12-24). The 19:30 digest
  // reads alertEmailBudgetToday (the persisted row, with the in-memory count
  // as its fallback); alertEmailBudget is the synchronous in-memory view of
  // this process only. The rest are exported for tests.
  alertEmailBudgetToday,
  alertEmailBudget,
  alertEmailDailyLimit, resetAlertEmailBudget,
  reserveAlertEmailSlot, releaseAlertEmailSlot,
  ALERT_EMAIL_DEFAULT_LIMIT, ALERT_EMAIL_WARNING_AT, ALERT_BUDGET_DB_TIMEOUT_MS,
  // Used by alertService to keep a provider's own error text out of the logs.
  redactEmails,
  // Exported for tests.
  getAdminEmails, extraAdminAlertEmails, getStoreOrderRecipients, sendAdminAlert, sendPerRecipient,
};
