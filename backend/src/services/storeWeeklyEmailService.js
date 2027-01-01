'use strict';

// ─── The Monday shop email (partner stores, Stage 0 PR 14) ─────────────────
//
// Every Monday at 08:00 SAST, each approved partner shop is told how its last
// week went: Monday to Sunday, in the same figures its own Analytics screen
// shows, because both are built by services/storeOrderMoney.js. No money rule
// is written here.
//
// WHY A DAILY JOB THAT CHECKS FOR MONDAY. dailySast() only registers a daily
// slot, and that is what carries the awake-window guard and the startup
// catch-up. A hand-written Monday-only cron expression would lose both. So the
// job is offered every day and this function answers "not today" on six of
// them.
//
// NOTHING IS SENT WHILE `partner_stores` IS OFF, which is the state of
// production today: this job is dormant until the founder flips the switch.
//
// AT MOST ONCE PER SHOP PER MONDAY. A restart re-runs every daily job
// (FI-349), and at 08:00 two instances can overlap during a deploy. So each
// shop is claimed in public.daily_job_runs before anything is sent to it, by
// the same INSERT ... ON CONFLICT DO NOTHING the digest uses for its day. The
// claim is PER SHOP rather than for the whole job, so a crash after the third
// shop leaves the fourth to be picked up by the restart instead of losing it.
//
// Three kinds of row, all `<job>:<kind>:<store id>` on that Monday's date:
//
//   shop      this shop has been dealt with today (the claim)
//   sent      ...and its email went out
//   skipped   ...and it was left out because the alert budget was running low
//
// The last two exist for the 19:30 digest: by then the process that ran at
// 08:00 may be gone, so its return value cannot be what the digest reads.
//
// THE HEADROOM RULE (founder's change C, 2026-12-29). The day's alert-email
// budget is shared with every operational alert. A shop is skipped if emailing
// it would leave fewer than 20 slots, and is NOT retried later that day:
// retrying would spend exactly the headroom this protects. It goes to the
// front of the queue the following Monday, because in a fixed order the same
// shops would be the ones skipped every single week.
//
// WHAT IS LOGGED: store ids and counts. Never a shop's name, an address or an
// amount.

const pool = require('../config/database');
const DailyJobRun = require('../models/DailyJobRun');
const Store = require('../models/Store');
const dailyRunService = require('./dailyRunService');
const emailService = require('./emailService');
const partnerStores = require('./partnerStores');
const storeOrderMoney = require('./storeOrderMoney');
const { sastDateKey } = require('../jobs/cronRunner');
const { weekStart, daysBefore } = require('../utils/sastWindow');

const JOB_NAME = 'store-weekly-email';
const CLAIM_PREFIX = `${JOB_NAME}:shop:`;
const SENT_PREFIX = `${JOB_NAME}:sent:`;
const SKIPPED_PREFIX = `${JOB_NAME}:skipped:`;

/** How many of the day's alert-email slots this job must leave untouched. */
const ALERT_HEADROOM = 20;

/**
 * Last week's Monday and Sunday, or null when `now` is not a Monday in South
 * Africa. 22:30 UTC on a Sunday IS Monday there, and 22:30 UTC on a Monday is
 * not, which is why the day comes from sastDateKey and never from getDay().
 */
function lastWeek(now) {
  const today = sastDateKey(now);
  if (weekStart(today) !== today) return null;
  return { today, from: daysBefore(today, 7), to: daysBefore(today, 1) };
}

async function summaryFor(storeId, { from, to }) {
  const [summary, owed] = await Promise.all([
    pool.query(storeOrderMoney.summarySql(), [storeId, from, to]),
    pool.query(storeOrderMoney.owedSql(), [storeId, from, to]),
  ]);
  return storeOrderMoney.buildSummary({ summaryRow: summary.rows[0] || {}, owedRow: owed.rows[0] || {} });
}

/** What happened to one shop: 'sent' | 'skipped' | 'failed' | 'no_recipients' | 'quiet' | 'elsewhere'. */
async function handleShop(store, week, now) {
  const claimName = `${CLAIM_PREFIX}${store.id}`;
  const claim = await dailyRunService.claimToday(claimName, now);
  // Held by the other instance, or the claim itself broke. Either way this
  // process must not send: unclaimed is how a shop gets the same email twice.
  if (!claim.claimed) return claim.failed ? 'failed' : 'elsewhere';

  let delivered = 0;
  try {
    const summary = await summaryFor(store.id, week);
    // No "you sold nothing" email. A refund recorded as owed is still news,
    // even in a week with no orders: nothing else would tell the shop.
    if (summary.orders === 0 && summary.owedRand <= 0) return 'quiet';

    const recipients = await emailService.getStoreFinancialRecipients(store.id);
    if (!recipients.length) {
      console.warn(`[StoreWeekly] store ${store.id} has nobody active to email`);
      return 'no_recipients';
    }

    const budget = await emailService.alertEmailBudgetToday(now);
    if (budget.limit - budget.sent - recipients.length < ALERT_HEADROOM) {
      await dailyRunService.claimToday(`${SKIPPED_PREFIX}${store.id}`, now);
      return 'skipped';
    }

    const result = await emailService.sendStoreWeeklyEmail({
      storeId: store.id, storeName: store.name, from: week.from, to: week.to, summary, recipients,
    });
    delivered = result.sent;
    if (delivered === 0) {
      // Not an error: the budget ran out between the check above and the send,
      // because alerts were going out at the same moment.
      await dailyRunService.claimToday(`${SKIPPED_PREFIX}${store.id}`, now);
      return 'skipped';
    }
    await dailyRunService.claimToday(`${SENT_PREFIX}${store.id}`, now);
    return 'sent';
  } catch (err) {
    console.error(`[StoreWeekly] store ${store.id} failed: ${emailService.redactEmails(err.message)}`);
    // Handed back ONLY when nothing reached anybody, so a restart can try
    // again without sending anyone a second copy.
    if (delivered === 0) await dailyRunService.releaseToday(claimName, week.today);
    return delivered === 0 ? 'failed' : 'sent';
  }
}

/**
 * Run the Monday email. Never throws: a cron job must not fail because one
 * shop's email did.
 *
 * @returns {Promise<{ran: boolean, reason?: string, sent?: string[], skipped?: string[],
 *                    failed?: string[], noRecipients?: string[]}>} store ids
 */
async function run({ now = new Date() } = {}) {
  const week = lastWeek(now);
  if (!week) return { ran: false, reason: 'not Monday' };

  let queue;
  try {
    if (!(await partnerStores.partnerStoresLive())) return { ran: false, reason: 'partner shops are off' };
    const [stores, handled, skippedLastTime] = await Promise.all([
      Store.listApprovedPartnerStores(),
      DailyJobRun.listByPrefix(CLAIM_PREFIX, { sastDate: week.today }),
      DailyJobRun.listByPrefix(SKIPPED_PREFIX, { sastDate: week.from }),
    ]);
    const done = new Set(handled.map((row) => row.key));
    const first = new Set(skippedLastTime.map((row) => row.key));
    const waiting = stores.filter((s) => !done.has(s.id));
    queue = [...waiting.filter((s) => first.has(s.id)), ...waiting.filter((s) => !first.has(s.id))];
  } catch (err) {
    console.error(`[StoreWeekly] ${week.today}: the shops could not be read, so nothing was sent: ${err.message}`);
    return { ran: false, reason: 'the shops could not be read' };
  }

  // One shop at a time on purpose: each decision depends on how much budget
  // the one before it left.
  const outcome = { sent: [], skipped: [], failed: [], no_recipients: [], quiet: [], elsewhere: [] };
  for (const store of queue) {
    outcome[await handleShop(store, week, now)].push(store.id);
  }

  console.log(`[StoreWeekly] ${week.today}: ${outcome.sent.length} sent, ${outcome.skipped.length} skipped, `
    + `${outcome.failed.length} failed.`);
  if (outcome.skipped.length) {
    console.warn(`[StoreWeekly] ${week.today}: skipped to keep ${ALERT_HEADROOM} emails free for alerts: `
      + outcome.skipped.join(', '));
  }

  return {
    ran: true,
    sent: outcome.sent,
    skipped: outcome.skipped,
    failed: outcome.failed,
    noRecipients: outcome.no_recipients,
  };
}

/** How many shops were emailed and skipped on a SAST day. Read by the digest. */
async function outcomesFor(sastDate) {
  const [sent, skipped] = await Promise.all([
    DailyJobRun.listByPrefix(SENT_PREFIX, { sastDate }),
    DailyJobRun.listByPrefix(SKIPPED_PREFIX, { sastDate }),
  ]);
  return { sent: sent.length, skipped: skipped.length };
}

module.exports = {
  run, outcomesFor, lastWeek,
  JOB_NAME, CLAIM_PREFIX, SENT_PREFIX, SKIPPED_PREFIX, ALERT_HEADROOM,
};
