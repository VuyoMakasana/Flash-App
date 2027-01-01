'use strict';

// ─── The 19:30 SAST evening digest (alert centre Stage A, PR 3) ────────────
//
// ONE email a day to the founder alert recipients, covering the SAST calendar
// day so far (00:00 SAST up to the send time). It exists for two reasons:
//
//   1. TEN alert events are WhatsApp-tier — `channels: []` in ALERT_EVENTS —
//      and SIX of those reach nobody at all until Stage B: order_new_paid,
//      driver_reassigned, driver_suspended, order_stuck_delivered,
//      chat_report and return_requested. Each has exactly one raise() call
//      site and no sender of its own. Until WhatsApp exists, this is the only
//      place those six are seen.
//      The other FOUR are already emailed by their own senders (order
//      escalations, returns awaiting review, cancelled delivery codes and
//      Feed reports — FI-352), so the digest counts them as a daily total
//      rather than as the only sighting. Checking that distinction means
//      looking for direct senders too, not only for raise() call sites:
//      assuming the latter was enough is what put the withdrawn FI-351 in
//      the register.
//      ELEVEN AND FIVE UNTIL STAGE 0 PR 10. store_application was the fifth
//      of those, and it was in the list wrongly: the sender it was credited
//      with belongs to the WEBSITE form (marketing_applications), while a
//      shop applying through the PORTAL alerted nobody at all. PR 10 gave the
//      portal path its own instant email, so store_application is email-tier
//      now and no longer waits for Stage B (FI-354).
//   2. The alert-email budget can stop alert mail for the rest of the day.
//      The digest is how that is found out, which is why it is the one thing
//      allowed past the budget (THE DIGEST RULE in alertService.js). It still
//      counts towards the day's total; it is simply never refused.
//
// WHAT IT MAY CONTAIN: counts and rand amounts. No names, email addresses,
// phone numbers, addresses, order numbers, ids, chat or report text (founder's
// condition, 2026-12-25). Not even a driver id — the instant driver_suspended
// alert carries one, a count of suspensions does not need to.
//
// AT MOST ONCE PER SAST DAY (FI-349): the day is claimed inside this function,
// not in a catchUpIf veto — catchUpIf is synchronous and cannot await a
// database claim, and it would in any case only cover the startup catch-up,
// not the 19:30 tick racing it. A failed claim means do not run.
//
// IF THE CLAIM IS HELD BUT NOTHING WAS SENT, the claim is released
// (founder's decision (b), 2026-12-25), so the next restart inside the awake
// window tries again. Released ONLY when nothing at all went out: releasing
// after a partial send would let a retry deliver a second copy to the
// recipients who already had one.

const alertService = require('./alertService');
const emailService = require('./emailService');
const dailyRunService = require('./dailyRunService');
const DailyJobRun = require('../models/DailyJobRun');
const DigestStats = require('../models/DigestStats');
const DriverWallet = require('../models/DriverWallet');
const storeReview = require('./storeReview');
const storeWeeklyEmail = require('./storeWeeklyEmailService');
const { formatRand: rand } = require('../utils/format');
const { publicStock } = require('../utils/productCatalog');

const JOB_NAME = 'evening-digest';
const RECONCILIATION_JOB = 'wallet-and-refund-reconciliation';
const ADMIN_PANEL_URL = 'https://api.flashdelivery.co.za/admin-panel';

// Hard-coded for the same reason as the SOS link added in #162: APP_URL is
// the API host today, but the founder's decision is that an admin link must
// not be able to break if that env var is ever repointed.

const NOT_TRACKED = 'not tracked yet';

// South African time is the only clock these numbers mean anything in. A Node
// build without full ICU would throw on the time zone, so both fall back to
// something true rather than to a wrong or invented figure.
function sastLongDate(when) {
  try {
    return new Intl.DateTimeFormat('en-ZA', {
      timeZone: 'Africa/Johannesburg', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    }).format(when);
  } catch (_err) {
    return null;
  }
}

function sastTime(when) {
  if (!when) return null;
  const date = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-ZA', {
      timeZone: 'Africa/Johannesburg', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
  } catch (_err) {
    return null;
  }
}

// Each read is isolated: one unavailable table must not cost the whole digest.
// A section that could not be read says so instead of printing 0, because a
// zero that is really "the query failed" is the one thing worse than no
// digest at all.
async function safely(label, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    console.warn(`[Digest] ${label} could not be read — ${err.message}`);
    return { ...fallback, unavailable: true };
  }
}

async function gather(sastDate) {
  const [orders, events, cancellations, money, reports, digestTier, awaitingReview, catalogue, wallets, reconciliationRanAt, budget, shops, shopsAppliedToday, weeklyShopEmails] =
    await Promise.all([
      safely('orders placed', () => DigestStats.ordersPlaced(sastDate), {}),
      safely('order events', () => DigestStats.orderEvents(sastDate), {}),
      safely('cancellations', () => DigestStats.cancellations(sastDate), {}),
      safely('money', () => DigestStats.money(sastDate), {}),
      safely('reports', () => DigestStats.reports(sastDate), {}),
      safely('digest-tier counts', () => DigestStats.digestTier(sastDate), {}),
      safely('returns awaiting review', async () => ({ count: await DigestStats.awaitingReturnReview() }), {}),
      safely('catalogue stock', async () => ({ rows: await DigestStats.activeCatalogueStock() }), { rows: [] }),
      safely('wallet check', () => DriverWallet.findLedgerMismatches(), {}),
      safely('reconciliation marker', async () => ({ at: await DailyJobRun.findRun(RECONCILIATION_JOB, sastDate) }), {}),
      safely('alert email budget', () => emailService.alertEmailBudgetToday(), {}),
      // The three buckets come from services/storeReview.js -- the SAME read
      // model the admin review screen renders and the same bucketing the
      // gate-watch alert uses. A second count written here would be a second
      // definition of "needs attention", free to drift from the screen the
      // founder opens from this very email (Stage 0 PR 10).
      safely('shops needing attention', () => storeReview.listForReview(), { attention: {} }),
      safely('shops that applied today', async () => ({ count: await DigestStats.storeApplicationsToday(sastDate) }), {}),
      safely('weekly shop emails', () => storeWeeklyEmail.outcomesFor(sastDate), {}),
    ]);

  // Counted with the SAME publicStock() the customer-facing catalogue uses,
  // so "sold out" here means exactly what it means to a customer.
  let soldOut = null;
  if (!catalogue.unavailable) {
    soldOut = (catalogue.rows || []).filter((row) => publicStock(row).sold_out).length;
  }

  return { orders, events, cancellations, money, reports, digestTier, awaitingReview, soldOut, wallets, reconciliationRanAt, budget, shops, shopsAppliedToday, weeklyShopEmails };
}

// How many shops sit in one of storeReview's buckets. The bucket keys come
// from storeReview.BUCKETS, never written out here, so a renamed bucket is a
// loud failure rather than a line that quietly reads 0 for ever.
function bucket(shops, key) {
  if (!shops || shops.unavailable) return 'could not be read';
  const ids = (shops.attention || {})[key];
  return Array.isArray(ids) ? String(ids.length) : 'could not be read';
}

// A number, or "could not be read" — never a 0 standing in for a failed query.
function count(section, key) {
  if (!section || section.unavailable) return 'could not be read';
  return String(section[key] ?? 0);
}

function isQuietDay(d) {
  const zero = [
    d.orders.placed, d.cancellations.total, d.money.cardPayments, d.money.refundsStarted,
    d.money.refundsCompleted, d.events.delivered, d.events.escalated, d.events.stuckAtDelivered,
    d.reports.chatReports, d.reports.feedReports, d.reports.returnsRequested,
    d.reports.storeApplications, d.reports.driversSuspended, d.digestTier.lowRatings,
    d.digestTier.driverSignups, d.digestTier.contactMessages, d.digestTier.waitlistSignups,
    // A shop applying is not a quiet day (Stage 0 PR 10). The three bucket
    // counts are deliberately NOT here: they are standing state, not things
    // that happened today, and a day on which two applications simply carried
    // on waiting is still a quiet day.
    (d.shopsAppliedToday || {}).count,
  ];
  // Only a day whose every section was READ and was zero is quiet. A day with
  // an unreadable section is not quiet, it is unknown.
  const anyUnavailable = [d.orders, d.cancellations, d.money, d.events, d.reports, d.digestTier,
    d.shopsAppliedToday]
    .some((s) => !s || s.unavailable);
  return !anyUnavailable && zero.every((v) => Number(v || 0) === 0);
}

function buildLines(data, now) {
  const longDate = sastLongDate(now);
  const clock = sastTime(now);
  const lines = [];

  lines.push(
    longDate && clock
      ? `Flash evening digest — ${longDate}, 00:00 to ${clock} SAST.`
      : 'Flash evening digest — the SAST calendar day so far.',
  );

  if (isQuietDay(data)) {
    lines.push('');
    lines.push('Quiet day: nothing was placed, cancelled, refunded or reported today.');
  }

  const { orders, events, cancellations, money, reports, digestTier } = data;

  lines.push('');
  lines.push('TODAY AT A GLANCE');
  lines.push(orders.unavailable
    ? 'Orders placed: could not be read'
    : `Orders placed: ${orders.placed} (card ${orders.card}, cash ${orders.cash}`
      + `${orders.unknownMethod ? `, no method recorded ${orders.unknownMethod}` : ''})`);
  lines.push(money.unavailable
    ? 'Card payments received: could not be read'
    : `Card payments received: ${money.cardPayments} (${rand(money.cardPaymentsTotal)})`);
  lines.push(events.unavailable
    ? 'Delivered: could not be read'
    : `Delivered: ${events.delivered}, of which completed: ${events.completed}`);
  lines.push(`Cancelled: ${count(cancellations, 'total')}`);
  if (!cancellations.unavailable) {
    lines.push(`  cancelled by the customer: ${cancellations.byCustomer}`);
    lines.push(`  no driver was available: ${cancellations.noDriver}`);
    lines.push(`  the store did not accept in time: ${cancellations.storeNotAccepted}`);
    lines.push(`  payment was never completed: ${cancellations.paymentNotCompleted}`);
    lines.push(`  other (a driver or an admin cancelled it): ${cancellations.other}`);
  }
  lines.push(money.unavailable
    ? 'Refunds started today: could not be read'
    : `Refunds started today: ${money.refundsStarted} (${rand(money.refundsStartedTotal)})`);

  // SHOPS (Stage 0 PR 10). Three counts that are TRUE RIGHT NOW, not totals
  // for the day: "two applications are waiting" is the useful number, where a
  // day count would say nothing about the four still sitting there from last
  // week. The day figure is the parenthesis, so both are here. Every one of
  // them is a count of shops -- never a shop's name, its owner or its town.
  lines.push('');
  lines.push('SHOPS');
  lines.push(`New applications waiting for you: ${bucket(data.shops, storeReview.BUCKETS.NEW_APPLICATION)}`
    + ` (${count(data.shopsAppliedToday, 'count')} arrived today)`);
  lines.push(`Shops ready for a test order: ${bucket(data.shops, storeReview.BUCKETS.READY_FOR_TEST_ORDER)}`);
  lines.push('Shops that lost a gate and are hidden from customers: '
    + `${bucket(data.shops, storeReview.BUCKETS.LOST_A_GATE)}`);

  lines.push('');
  lines.push('NO INSTANT CHANNEL YET — the digest is the only place these appear');
  lines.push(orders.unavailable
    ? `Orders that reached 'waiting for a driver': could not be read`
    : `Orders that reached 'waiting for a driver': ${orders.reachedReady} (of the orders placed today)`);
  lines.push(`Orders taken off a driver: ${NOT_TRACKED}`);
  lines.push(`Drivers auto-suspended: ${count(reports, 'driversSuspended')}`);
  lines.push(`Orders stuck at delivered: ${count(events, 'stuckAtDelivered')}`);
  lines.push(`Chat reports filed: ${count(reports, 'chatReports')}`);
  lines.push(`Returns requested: ${count(reports, 'returnsRequested')}`);

  lines.push('');
  lines.push('ALSO WHATSAPP-TIER, but these already email you through their own senders');
  lines.push(`Orders escalated for attention: ${count(events, 'escalated')}`);
  lines.push(`Returns waiting for review right now: ${count(data.awaitingReview, 'count')}`);
  // The WEBSITE form, not the portal: marketing_applications with
  // applicant_type 'seller'. It has emailed on every submission since #29
  // (routes/marketingRoutes.js), which is why it belongs in this section --
  // but the old label, "Store applications", read as though it covered the
  // portal too, and it never has. The portal's own count is in SHOPS above
  // (FI-354).
  lines.push(`Seller enquiries from the website form: ${count(reports, 'storeApplications')}`);
  // Feed reports belong HERE, not above: feedController.alertAdmins() has
  // emailed both admin addresses on every report since #132 (decision 8), so
  // the digest is a daily total, not the first anybody hears of one. It sat
  // in the section above until FI-351 was withdrawn.
  lines.push(`Feed reports filed: ${count(reports, 'feedReports')}`);
  lines.push(orders.unavailable
    ? 'Delivery codes cancelled after 5 wrong tries: could not be read'
    : `Delivery codes cancelled after 5 wrong tries: ${orders.codeCancelled} (of the orders placed today)`);

  lines.push('');
  lines.push('COUNTED FOR THE DIGEST');
  lines.push(cancellations.unavailable
    ? 'Orders cancelled by a customer: could not be read'
    : `Orders cancelled by a customer: ${cancellations.byCustomer} (the same orders as the split above)`);
  lines.push(money.unavailable
    ? 'Refunds completed: could not be read'
    : `Refunds completed: ${money.refundsCompleted} (${rand(money.refundsCompletedTotal)})`);
  lines.push(`Ratings of 1 or 2 stars: ${count(digestTier, 'lowRatings')}`);
  lines.push(`Drivers signed up: ${count(digestTier, 'driverSignups')}`);
  lines.push(`Contact-form messages: ${count(digestTier, 'contactMessages')}`);
  lines.push(`Waitlist signups: ${count(digestTier, 'waitlistSignups')}`);
  lines.push(`Products currently sold out: ${data.soldOut === null ? 'could not be read' : data.soldOut}`);

  lines.push('');
  lines.push('ALERT EMAIL HEALTH');
  const budget = data.budget || {};
  if (budget.unavailable || typeof budget.sent !== 'number') {
    lines.push('The alert-email count could not be read.');
  } else {
    lines.push(`Alert emails sent today: ${budget.sent} of ${budget.limit}.`);
    if (budget.blocked) {
      lines.push(
        `The daily budget stopped alert emails today at ${budget.limit} — ${budget.suppressed} `
        + 'were suppressed and did not go out. Verification and password-reset emails are unaffected.',
      );
    } else if (budget.warning) {
      // Names the threshold that was actually crossed, read from the one
      // place it is defined (emailService.ALERT_EMAIL_WARNING_AT) rather than
      // written out here, so the two can never disagree.
      lines.push(
        `Warning: alert emails passed the warning level of ${emailService.ALERT_EMAIL_WARNING_AT} `
        + `today (${budget.sent} sent, limit ${budget.limit}).`,
      );
    } else {
      lines.push('The daily budget has not stopped anything today.');
    }
    if (budget.fellBackToday) {
      lines.push(
        `The alert counter fell back to the in-memory count today (${(budget.fallbackReasons || []).join(', ')}), `
        + 'so the figure above may be lower than the real one.',
      );
    } else {
      lines.push(`The counter is reading from the ${budget.source === 'db' ? 'database' : 'in-memory count'}.`);
    }
  }

  // Only when a shop was left out: on every other day, and on a Monday when
  // everybody was emailed, there is nothing here to act on (founder's change
  // C, 2026-12-29).
  const weekly = data.weeklyShopEmails || {};
  if (weekly.unavailable) {
    lines.push('Whether any weekly shop email was skipped could not be read.');
  } else if (weekly.skipped > 0) {
    lines.push(`Weekly shop emails: ${weekly.sent} sent, ${weekly.skipped} skipped because today's email budget ran low.`);
  }

  lines.push('');
  lines.push('WALLET CHECK');
  const ranAt = sastTime((data.reconciliationRanAt || {}).at);
  if ((data.reconciliationRanAt || {}).unavailable) {
    lines.push('Whether the reconciliation ran today could not be read.');
  } else if (ranAt) {
    lines.push(`Today's reconciliation ran at ${ranAt}.`);
  } else {
    lines.push('Today\'s reconciliation has NOT run — nothing claimed its day. That is worth a look.');
  }
  lines.push(data.wallets.unavailable
    ? 'Wallets that disagree with their ledger: could not be read'
    : `Wallets that disagree with their ledger right now: ${data.wallets.count}`
      + `${data.wallets.count > 0 ? ` (${rand(data.wallets.total)} in total)` : ''}`);

  lines.push('');
  lines.push(
    'Reassignments are not counted anywhere: the cron that takes an order off a driver records '
    + "only the driver's cancel count and the requeue, so there is no row to count. That is why it "
    + "reads 'not tracked yet' above.",
  );

  return lines;
}

/**
 * Run the evening digest. Never throws: a cron job must not fail because a
 * report could not be assembled.
 *
 * @returns {Promise<{ran: boolean, reason?: string, sent?: number}>}
 */
async function run({ now = new Date() } = {}) {
  const { claimed, sastDate, failed } = await dailyRunService.claimToday(JOB_NAME, now);
  if (!claimed) return { ran: false, reason: failed ? 'claim failed' : 'already sent today' };

  let lines = [];
  try {
    const data = await gather(sastDate);
    lines = buildLines(data, now);
  } catch (err) {
    // gather() already isolates each read, so reaching here means the build
    // itself broke. Hand the day back rather than burning it on no email.
    console.error(`[Digest] could not be built for ${sastDate} — ${err.message}`);
    await dailyRunService.releaseToday(JOB_NAME, sastDate);
    return { ran: false, reason: 'build failed' };
  }

  const longDate = sastLongDate(now);
  const result = await alertService.raise({
    event: 'digest_evening',
    title: longDate ? `evening digest, ${longDate}` : 'evening digest',
    lines,
    link: ADMIN_PANEL_URL,
  });

  const sent = result.delivered || 0;
  if (sent === 0) {
    // Nothing reached anybody: no recipients, or every send failed. Safe to
    // release, because no recipient can receive a duplicate of nothing.
    await dailyRunService.releaseToday(JOB_NAME, sastDate);
    return { ran: true, sent: 0, reason: 'nothing was sent' };
  }

  console.log(`[Digest] evening digest for ${sastDate}: sent to ${sent} recipient(s).`);
  return { ran: true, sent };
}

module.exports = { run, buildLines, JOB_NAME, ADMIN_PANEL_URL };
