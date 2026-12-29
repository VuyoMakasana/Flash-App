'use strict';

// ─── One definition of "which SAST day is this timestamp in" ───────────────
//
// This schema mixes the two timestamp kinds, and the SAST day boundary is
// wrong for one of them if you use the other's expression:
//
//   timestamptz          -- order_cancellations.created_at, payment_refunds.*,
//                           orders.delivered_at and the four flag/escalation
//                           columns, chat_reports, feed_reports,
//                           driver_penalties, driver_ratings, app_ratings,
//                           marketing_applications, marketing_waitlist,
//                           marketing_contact_messages, stores,
//                           store_refund_recoveries, store_users,
//                           admin_actions
//   timestamp (no zone)  -- orders.created_at, payments.created_at,
//                           drivers.created_at, return_requests.created_at
//
// The no-zone columns hold UTC digits, because every connection to this
// database runs with its session timezone at UTC (the same fact Order.js:518
// records for drivers.updated_at). They must be re-tagged as UTC BEFORE being
// converted, or Postgres reads them as already being in the target zone and
// the result is two hours out — which silently moves every order placed after
// 22:00 SAST onto the wrong day. Integration tests assert both at 22:30 UTC.
//
// WHY THIS FILE EXISTS (Stage 0 PR 13). These two expressions lived as local
// constants inside models/DigestStats.js, which was correct while the digest
// was the only reader. The store money summary needs the same rule over a
// RANGE of days, and over a query that mixes both column kinds in one answer
// (orders.created_at is no-zone, store_refund_recoveries.created_at is
// timestamptz). A second copy is how the 22:00-SAST bug gets reintroduced, so
// the rule moved here and DigestStats imports it. `tzDay`/`utcDay` produce
// byte-identical SQL to the constants they replaced, so the digest's own tests
// pass unchanged — that is the point of keeping them, not an accident.

const JHB = 'Africa/Johannesburg';

/**
 * The SAST calendar date a timestamp column falls on, as a SQL expression.
 *
 * `tz` is for `timestamptz`; `utc` is for `timestamp` without a zone holding
 * UTC digits. Everything else here is built from these two, so there is one
 * place that knows which conversion a column needs.
 */
const sastDate = {
  tz: (col) => `(${col} AT TIME ZONE '${JHB}')::date`,
  utc: (col) => `((${col} AT TIME ZONE 'UTC') AT TIME ZONE '${JHB}')::date`,
};

// One SAST day, compared against $1. Byte-identical to DigestStats' originals.
const tzDay = (col) => `${sastDate.tz(col)} = $1::date`;
const utcDay = (col) => `${sastDate.utc(col)} = $1::date`;

/**
 * An inclusive SAST date range, against two caller-chosen placeholders.
 *
 * The placeholder numbers are explicit because these clauses are composed into
 * queries that already carry a store id and sometimes a status list — guessing
 * $1/$2 here is how a clause ends up comparing a date to a uuid.
 *
 * Inclusive at both ends: the callers pass real calendar dates ("the Monday"
 * and "today"), and a half-open range would silently drop today's orders.
 */
const tzRange = (col, fromIdx, toIdx) => `${sastDate.tz(col)} BETWEEN $${fromIdx}::date AND $${toIdx}::date`;
const utcRange = (col, fromIdx, toIdx) => `${sastDate.utc(col)} BETWEEN $${fromIdx}::date AND $${toIdx}::date`;

/**
 * The Monday of the SAST week a 'YYYY-MM-DD' SAST date key falls in.
 *
 * Monday, not Sunday: the weekly shop email reports Monday-to-Sunday, and the
 * portal's "this week" has to mean the same week as the email a shop owner got
 * on Monday morning, or the two disagree in front of the person they are both
 * for.
 *
 * Built with UTC getters on a date-only string so it cannot be shifted by the
 * server's own timezone — the whole file exists because of that class of bug.
 */
function weekStart(sastDateKey) {
  const d = new Date(`${sastDateKey}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`weekStart: not a date key: ${sastDateKey}`);
  // getUTCDay(): 0 = Sunday. Sunday belongs to the week that began six days
  // earlier, which is what the email's Monday-to-Sunday window means.
  const shift = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - shift);
  return d.toISOString().slice(0, 10);
}

/** The 1st of the SAST month a 'YYYY-MM-DD' SAST date key falls in. */
function monthStart(sastDateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(sastDateKey || ''))) {
    throw new Error(`monthStart: not a date key: ${sastDateKey}`);
  }
  return `${String(sastDateKey).slice(0, 7)}-01`;
}

/** `days` whole days before a SAST date key, as a date key. */
function daysBefore(sastDateKey, days) {
  const d = new Date(`${sastDateKey}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new Error(`daysBefore: not a date key: ${sastDateKey}`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

module.exports = {
  JHB,
  sastDate,
  tzDay,
  utcDay,
  tzRange,
  utcRange,
  weekStart,
  monthStart,
  daysBefore,
};
