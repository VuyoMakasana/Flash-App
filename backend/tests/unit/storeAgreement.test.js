'use strict';

/**
 * tests/unit/storeAgreement.test.js -- partner stores Stage 0 PR 8.
 *
 * The version rules, which decide whether a shop may be seen by customers at
 * all. Three founder decisions of 2026-12-28 are pinned here:
 *
 *   1. A DRAFT NEVER COUNTS -- not for customer visibility, not for admin
 *      sign-off, not even inside a grace window.
 *   2. A 30-DAY GRACE WINDOW after a real new version is published, so
 *      publishing v2 does not take every partner store offline at once.
 *   3. A GRACE WINDOW CANNOT RESCUE A DRAFT: draft-0 -> v1 gives no grace,
 *      because nobody was ever bound by draft-0.
 *
 * Everything here is pure, so the real clock is never needed: `now` and the
 * version entries are both injected.
 */

jest.mock('../../src/config/database');

const storeAgreement = require('../../src/services/storeAgreement');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2027-02-01T12:00:00.000Z');

const draft0 = { version: 'draft-0', draft: true, publishedAt: null };
const v1 = { version: 'v1', draft: false, publishedAt: '2027-01-20T00:00:00.000Z' };
const v2 = { version: 'v2', draft: false, publishedAt: '2027-01-25T00:00:00.000Z' };

describe('what counts as a draft', () => {
  test('the flag says so', () => {
    expect(storeAgreement.isDraft(draft0)).toBe(true);
    expect(storeAgreement.isDraft(v1)).toBe(false);
  });

  test("the NAME says so too, even if somebody forgets the flag", () => {
    // Deliberately redundant: bumping the version and forgetting `draft` is
    // the mistake this catches, and it fails in the safe direction.
    expect(storeAgreement.isDraft({ version: 'draft-1', draft: false })).toBe(true);
    expect(storeAgreement.isDraft({ version: 'DRAFT-2', draft: false })).toBe(true);
  });

  test('anything missing or malformed is treated as a draft', () => {
    expect(storeAgreement.isDraft(null)).toBe(true);
    expect(storeAgreement.isDraft({})).toBe(true);
    expect(storeAgreement.isDraft({ version: '', draft: false })).toBe(true);
    expect(storeAgreement.isDraft({ version: 42, draft: false })).toBe(true);
  });
});

describe('rule 1: a draft satisfies nothing', () => {
  test('the acceptable-version list is EMPTY while the current version is a draft', () => {
    expect(storeAgreement.acceptableVersions(NOW, { current: draft0, previous: v1 })).toEqual([]);
  });

  test('this is what the shipped configuration does today', () => {
    // draft-0 is what PR 8 ships, so no store can satisfy the agreement gate
    // on production until the real text is published (FI-326). Intended.
    expect(storeAgreement.isDraft(storeAgreement.CURRENT)).toBe(true);
    expect(storeAgreement.acceptableVersions(NOW)).toEqual([]);
    expect(storeAgreement.graceDaysRemaining(NOW)).toBe(0);
  });
});

describe('rule 2: the 30-day grace window', () => {
  test('a real new version accepts the previous real one while the window is open', () => {
    // v2 published 7 days ago.
    const versions = storeAgreement.acceptableVersions(NOW, { current: v2, previous: v1 });
    expect(versions).toEqual(['v2', 'v1']);
    expect(storeAgreement.graceIsOpen(NOW, { current: v2, previous: v1 })).toBe(true);
  });

  test('the days remaining count down from 30', () => {
    const published = Date.parse(v2.publishedAt);
    expect(storeAgreement.graceDaysRemaining(published + 1 * DAY, { current: v2, previous: v1 })).toBe(29);
    expect(storeAgreement.graceDaysRemaining(published + 29.5 * DAY, { current: v2, previous: v1 })).toBe(1);
  });

  test('once it closes, only the current version counts', () => {
    const closed = Date.parse(v2.publishedAt) + 31 * DAY;
    expect(storeAgreement.graceIsOpen(closed, { current: v2, previous: v1 })).toBe(false);
    expect(storeAgreement.acceptableVersions(closed, { current: v2, previous: v1 })).toEqual(['v2']);
    expect(storeAgreement.graceDaysRemaining(closed, { current: v2, previous: v1 })).toBe(0);
  });

  test('exactly 30 days is closed, not open -- the boundary is not generous', () => {
    const boundary = Date.parse(v2.publishedAt) + 30 * DAY;
    expect(storeAgreement.graceIsOpen(boundary, { current: v2, previous: v1 })).toBe(false);
  });
});

describe('rule 3: a grace window cannot rescue a draft', () => {
  test('draft-0 -> v1 gives no grace at all', () => {
    expect(storeAgreement.graceIsOpen(NOW, { current: v1, previous: draft0 })).toBe(false);
    expect(storeAgreement.acceptableVersions(NOW, { current: v1, previous: draft0 })).toEqual(['v1']);
  });

  test('a store that only ever accepted draft-0 is therefore not visible', () => {
    // The gate asks "is there an acceptance whose version is in this list".
    // draft-0 is not in it, so the answer is no.
    const versions = storeAgreement.acceptableVersions(NOW, { current: v1, previous: draft0 });
    expect(versions).not.toContain('draft-0');
  });
});

describe('fail-closed on anything unknowable', () => {
  test('a published date that is missing or unparseable means no grace', () => {
    const noDate = { version: 'v2', draft: false, publishedAt: null };
    const badDate = { version: 'v2', draft: false, publishedAt: 'not a date' };
    expect(storeAgreement.graceIsOpen(NOW, { current: noDate, previous: v1 })).toBe(false);
    expect(storeAgreement.graceIsOpen(NOW, { current: badDate, previous: v1 })).toBe(false);
    // The current version itself still counts -- only the grace is withheld.
    expect(storeAgreement.acceptableVersions(NOW, { current: noDate, previous: v1 })).toEqual(['v2']);
  });

  test('a version published in the future gives no grace either', () => {
    const future = { version: 'v2', draft: false, publishedAt: '2027-06-01T00:00:00.000Z' };
    expect(storeAgreement.graceIsOpen(NOW, { current: future, previous: v1 })).toBe(false);
  });

  test('a missing previous version is simply no grace, not an error', () => {
    expect(storeAgreement.graceIsOpen(NOW, { current: v2, previous: { version: null } })).toBe(false);
    expect(storeAgreement.acceptableVersions(NOW, { current: v2, previous: { version: null } }))
      .toEqual(['v2']);
  });
});

describe('what the portal is shown', () => {
  test('the placeholder banner travels WITH the text, so a draft cannot be shown without it', () => {
    const payload = storeAgreement.agreementPayload();
    expect(payload.isDraft).toBe(true);
    expect(typeof payload.placeholderBanner).toBe('string');
    expect(payload.placeholderBanner).toMatch(/not a legal agreement/i);
    expect(payload.version).toBe('draft-0');
  });

  test('it carries the summary and every clause, clause 5 included', () => {
    const payload = storeAgreement.agreementPayload();
    expect(payload.summary.length).toBeGreaterThan(0);
    expect(payload.clauses.length).toBe(12);
    const five = payload.clauses.find((c) => c.number === 5);
    expect(five.heading).toMatch(/Refunds, returns and chargebacks/);
    // FI-326: the recovery clause is the gate the whole arrangement rests on.
    expect(five.body).toMatch(/owed back to Flash/);
  });

  test('the summary is honest about clause 5 rather than only about the upside', () => {
    const payload = storeAgreement.agreementPayload();
    expect(payload.summary.join(' ')).toMatch(/you owe Flash that amount back/i);
  });
});
