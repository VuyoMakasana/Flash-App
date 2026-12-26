'use strict';

// ─── At-most-once-per-SAST-day for a daily cron job (FI-349) ───────────────
//
// WHY. cronRunner.dueForCatchUp() filters on `nowMinutes >
// toMinutes(j.dailyAtSast)` and nothing else: it asks whether a daily job's
// time has passed today, never whether that job already ran today. So every
// daily job re-runs on every start inside the awake window. Observed in
// production on 2026-12-24: the 06:56 wallet/refund reconciliation emailed
// its mismatch alert again at 13:33 and 19:17 SAST after two deploys — three
// sends of one daily alert. The catch-up itself is worth keeping (a job must
// not be skipped because the process happened to be down at its time), so
// what was missing was a durable marker. v53 added it.
//
// THE RULE WHEN THE CLAIM ITSELF FAILS: the job does NOT run. A database
// error, or the table missing after a v53 rollback, both mean the marker
// cannot be trusted, and running unclaimed is exactly what FI-349 is about.
// Failing closed makes the digest and the reconciliation alert stop going out
// rather than go out repeatedly; the v53 rollback file records that as its
// deliberate consequence. It never throws into the cron either way.
//
// Nothing here logs personal data: a job name, a date and a database error
// about a two-column marker table are all it can ever see.

const DailyJobRun = require('../models/DailyJobRun');
const { sastDateKey } = require('../jobs/cronRunner');

/**
 * Claim today for `jobName`.
 *
 * @returns {Promise<{claimed: boolean, sastDate: string, failed: boolean}>}
 *   `claimed` is true only for the caller that actually got the row.
 *   `failed` distinguishes "somebody else has today" from "the claim broke",
 *   which read the same to the caller (do not run) but not to a reader of
 *   the logs.
 */
async function claimToday(jobName, now = new Date()) {
  const sastDate = sastDateKey(now);
  try {
    const claimed = await DailyJobRun.claim(jobName, sastDate);
    if (!claimed) {
      console.log(
        `[DailyRun] ${jobName}: ${sastDate} was already claimed — not running it again today (FI-349).`,
      );
    }
    return { claimed, sastDate, failed: false };
  } catch (err) {
    console.error(
      `[DailyRun] ${jobName}: could not claim ${sastDate}, so it is NOT RUNNING today. `
      + `Check that public.daily_job_runs exists (v53). Detail: ${err.message}`,
    );
    return { claimed: false, sastDate, failed: true };
  }
}

/**
 * Hand today's claim back, so a later restart or catch-up may retry it.
 *
 * ONLY safe when NOTHING was sent at all (founder's decision, 2026-12-25,
 * option (b)): releasing after a partial send would let the next catch-up
 * send a second copy to the recipients who already got one. The caller
 * proves "nothing was sent" from its own result; this function does not
 * guess, and never throws.
 */
async function releaseToday(jobName, sastDate) {
  try {
    const deleted = await DailyJobRun.release(jobName, sastDate);
    console.warn(
      `[DailyRun] ${jobName}: nothing was sent for ${sastDate}, so its claim was released `
      + `(${deleted} row). The next restart inside the awake window will try again.`,
    );
    return deleted;
  } catch (err) {
    // The claim stays. That errs towards not re-sending, which is the safe
    // direction for anything that emails.
    console.error(
      `[DailyRun] ${jobName}: could not release the claim for ${sastDate}; it stays claimed `
      + `and will not retry today. Detail: ${err.message}`,
    );
    return 0;
  }
}

module.exports = { claimToday, releaseToday };
