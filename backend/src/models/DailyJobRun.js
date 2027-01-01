'use strict';

const BaseModel = require('./BaseModel');

// public.daily_job_runs (v53, applied to production 2026-12-26) — the
// at-most-once-per-SAST-day marker for a daily cron job. FI-349.
//
// SQL ONLY. The policy that a failed claim means "do not run" is a business
// rule and lives in services/dailyRunService.js; cronRunner stays free of
// database code entirely.
//
// THE PRIMARY KEY (job_name, sast_date) IS THE MECHANISM. `ON CONFLICT
// DO NOTHING ... RETURNING` returns a row only to the caller whose INSERT
// actually happened, in ONE statement — so of two racing callers exactly one
// gets the day, whether the rival is the 19:30 tick racing a restart's
// catch-up or a second Render instance. No read-then-write race, and no lock
// held across an email send.
const CLAIM_SQL = `
  INSERT INTO public.daily_job_runs (job_name, sast_date)
  VALUES ($1, $2)
  ON CONFLICT (job_name, sast_date) DO NOTHING
  RETURNING sast_date`;

// Hands a claimed day back, so the next restart or catch-up may retry it.
// Scoped to the one row by its full primary key: it can never touch another
// job's marker or another day's.
const RELEASE_SQL = `
  DELETE FROM public.daily_job_runs
   WHERE job_name = $1 AND sast_date = $2`;

class DailyJobRun extends BaseModel {
  static tableName = 'daily_job_runs';

  /**
   * Claim `sastDate` for `jobName`.
   * @returns {Promise<boolean>} true only for the caller that got the row.
   * Throws on a database error — the caller decides what that means.
   */
  static async claim(jobName, sastDate) {
    const result = await this.query(CLAIM_SQL, [jobName, sastDate]);
    return result.rowCount === 1;
  }

  /**
   * When a job's day was claimed, or null if it was not. Read-only: the
   * evening digest uses it to report whether the morning's reconciliation
   * actually ran today, which `ran_at` exists for.
   */
  static async findRun(jobName, sastDate) {
    const result = await this.query(
      `SELECT ran_at FROM public.daily_job_runs
        WHERE job_name = $1 AND sast_date = $2`,
      [jobName, sastDate],
    );
    return result.rows[0] ? result.rows[0].ran_at : null;
  }

  /**
   * Every marker whose job name starts with `prefix`, with the prefix cut off
   * as `key`. For the partner-shop emails (Stage 0 PR 14), which keep one row
   * per shop: `store-weekly-email:sent:<store id>`.
   *
   * starts_with, not LIKE: `_` is a wildcard in LIKE.
   *
   * @returns {Promise<Array<{key: string, sastDate: string}>>} one SAST day's
   *   rows, or every day's when no date is given
   */
  static async listByPrefix(prefix, { sastDate = null } = {}) {
    const result = await this.query(
      `SELECT substr(job_name, length($1::text) + 1) AS key, sast_date::text AS sast_date
         FROM public.daily_job_runs
        WHERE starts_with(job_name, $1::text)
          AND ($2::date IS NULL OR sast_date = $2::date)
        ORDER BY sast_date, job_name`,
      [prefix, sastDate],
    );
    return result.rows.map((row) => ({ key: row.key, sastDate: row.sast_date }));
  }

  /** @returns {Promise<number>} rows deleted: 1 if the claim was held, else 0. */
  static async release(jobName, sastDate) {
    const result = await this.query(RELEASE_SQL, [jobName, sastDate]);
    return result.rowCount;
  }
}

module.exports = DailyJobRun;
