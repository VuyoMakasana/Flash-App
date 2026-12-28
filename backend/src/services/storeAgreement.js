'use strict';

/**
 * storeAgreement.js -- partner stores Stage 0 PR 8.
 *
 * WHICH VERSION OF THE PARTNER-STORE AGREEMENT IS CURRENT, AND WHICH
 * ACCEPTANCES COUNT. The text itself is storeAgreementText.js.
 *
 * PUBLISHING THE REAL AGREEMENT IS TWO EDITS:
 *   1. replace src/services/storeAgreementText.js with the drafted text;
 *   2. in CURRENT below, set `version: 'v1'`, `draft: false` and
 *      `publishedAt` to the date it goes live, and move the old version into
 *      PREVIOUS.
 * Nothing else anywhere needs to change. v54's UNIQUE (store_id, version)
 * then makes the new version a NEW row, so no store silently inherits its
 * old acceptance -- it is asked again. That is the whole reason acceptance
 * is recorded against a version string rather than a boolean.
 *
 * THREE RULES, ALL FOUNDER DECISIONS OF 2026-12-28.
 *
 * 1. A DRAFT NEVER COUNTS. While `CURRENT.draft` is true, acceptableVersions()
 *    is EMPTY: no acceptance satisfies the customer-visibility gate, and none
 *    satisfies admin sign-off either. A draft is for testing the flow, not for
 *    binding anyone. This is why no partner store can go live on production
 *    before the real text exists (FI-326) -- which is the intended outcome,
 *    not a side effect.
 *
 * 2. A 30-DAY GRACE WINDOW. When a new NON-DRAFT version is published, a store
 *    that accepted the previous non-draft version stays visible for
 *    GRACE_DAYS, so publishing v2 does not take every partner store offline at
 *    once while owners catch up. The portal shows a reminder throughout.
 *    After the window the old acceptance stops counting.
 *
 * 3. A GRACE WINDOW CANNOT RESCUE A DRAFT. PREVIOUS only counts if it is
 *    itself non-draft, so `draft-0 -> v1` gives no grace at all: nobody was
 *    ever really bound by draft-0, so there is nothing to be gracious about.
 *
 * THE `{ current, previous }` OVERRIDES on the three functions below exist so
 * that the version RULES can be tested against every combination -- draft to
 * real, real to real, inside and outside the window -- without the tests
 * having to rewrite this file's constants. Production never passes them.
 *
 * FAIL-CLOSED EVERYWHERE. A missing publishedAt, an unparseable date or a
 * version string that looks like a draft (`/^draft/i`) all resolve to "does
 * not count". The regex is deliberately redundant with the `draft` flag: if
 * someone bumps the version and forgets the flag, the name still saves them.
 */

const TEXT = require('./storeAgreementText');

// --- THE TWO LINES THAT CHANGE WHEN THE REAL AGREEMENT IS PUBLISHED ---------
const CURRENT = Object.freeze({
  version: 'draft-0',
  draft: true,
  publishedAt: null, // ISO date; set when a non-draft version goes live
});

// The version CURRENT replaced. Only ever consulted during the grace window.
const PREVIOUS = Object.freeze({
  version: null,
  draft: true,
  publishedAt: null,
});
// ---------------------------------------------------------------------------

const GRACE_DAYS = 30;

const DRAFT_NAME = /^draft/i;

/** Is this version entry a draft -- by its flag, or by its own name? */
function isDraft(entry) {
  if (!entry || typeof entry.version !== 'string' || !entry.version) return true;
  return entry.draft === true || DRAFT_NAME.test(entry.version);
}

/** Milliseconds since a version was published, or null if that is unknowable. */
function publishedMsAgo(entry, now) {
  if (!entry || !entry.publishedAt) return null;
  const at = Date.parse(entry.publishedAt);
  if (Number.isNaN(at)) return null;
  return now - at;
}

/**
 * Is the previous version still inside its grace window?
 *
 * Needs ALL of: a non-draft CURRENT, a non-draft PREVIOUS, and a known
 * publication date for CURRENT that is less than GRACE_DAYS old. Anything
 * missing means no grace.
 */
function graceIsOpen(now = Date.now(), { current = CURRENT, previous = PREVIOUS } = {}) {
  if (isDraft(current) || isDraft(previous)) return false;
  const ago = publishedMsAgo(current, now);
  if (ago === null || ago < 0) return false;
  return ago < GRACE_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Every version string an acceptance may carry and still count, newest first.
 *
 * EMPTY while the current version is a draft. The callers treat an empty list
 * as "this gate cannot be satisfied", which is exactly right.
 */
function acceptableVersions(now = Date.now(), { current = CURRENT, previous = PREVIOUS } = {}) {
  if (isDraft(current)) return [];
  return graceIsOpen(now, { current, previous })
    ? [current.version, previous.version]
    : [current.version];
}

/** Days left in the grace window, for the portal's reminder. 0 when closed. */
function graceDaysRemaining(now = Date.now(), { current = CURRENT, previous = PREVIOUS } = {}) {
  if (!graceIsOpen(now, { current, previous })) return 0;
  const ago = publishedMsAgo(current, now);
  const msLeft = GRACE_DAYS * 24 * 60 * 60 * 1000 - ago;
  return Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000)));
}

/**
 * What the portal renders. The placeholder banner travels WITH the text, so
 * an owner cannot be shown a draft agreement without being told it is one.
 */
function agreementPayload() {
  return {
    version: CURRENT.version,
    isDraft: isDraft(CURRENT),
    placeholderBanner: isDraft(CURRENT) ? TEXT.PLACEHOLDER_BANNER : null,
    summaryTitle: TEXT.SUMMARY_TITLE,
    summary: TEXT.SUMMARY,
    clauses: TEXT.CLAUSES,
  };
}

module.exports = {
  CURRENT,
  PREVIOUS,
  GRACE_DAYS,
  isDraft,
  graceIsOpen,
  graceDaysRemaining,
  acceptableVersions,
  agreementPayload,
};
