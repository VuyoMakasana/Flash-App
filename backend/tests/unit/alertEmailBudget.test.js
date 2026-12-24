'use strict';
/**
 * tests/unit/alertEmailBudget.test.js
 *
 * The daily alert-email budget (founder, 2026-12-24).
 *
 * Resend's free plan allows 100 emails a day across everything Flash sends. At
 * 50 orders a day the store new-order alert alone is 100 sends, so the next
 * email verification or password reset would simply fail. The guard caps ALERT
 * email and leaves the remainder for transactional email.
 *
 * The property that matters most here is the last one: a transactional send
 * goes through at and past the limit, because it never enters the guarded
 * function at all.
 *
 * WHICH PATH EACH BLOCK EXERCISES. The count is persisted in
 * public.alert_email_budget (v51), with the in-memory counter kept as the
 * fallback. The automocked pool answers every query with `undefined`, so the
 * blocks below this header run the IN-MEMORY FALLBACK path -- deliberately:
 * they are the proof that falling back changes none of the guard's behaviour.
 * The last two blocks drive the persisted path against an emulated row.
 */

// emailService reads RESEND_API_KEY once at module load to choose the API path.
const SAVED_RESEND_KEY = process.env.RESEND_API_KEY;
process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';

jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const emailService = require('../../src/services/emailService');
const {
  sendPerRecipient,
  alertEmailBudget,
  alertEmailDailyLimit,
  resetAlertEmailBudget,
  alertEmailBudgetToday,
  ALERT_EMAIL_DEFAULT_LIMIT,
  ALERT_EMAIL_WARNING_AT,
  ALERT_BUDGET_DB_TIMEOUT_MS,
} = emailService;

const SAVED_LIMIT = process.env.ALERT_EMAIL_DAILY_LIMIT;

let fetchCalls;
let failNext;

beforeEach(() => {
  resetAlertEmailBudget();
  delete process.env.ALERT_EMAIL_DAILY_LIMIT;
  fetchCalls = [];
  failNext = 0;
  global.fetch = jest.fn(async (_url, init) => {
    fetchCalls.push(JSON.parse(init.body));
    if (failNext > 0) {
      failNext -= 1;
      return { ok: false, status: 422, json: async () => ({ message: 'rejected' }) };
    }
    return { ok: true, json: async () => ({ id: `em_${fetchCalls.length}` }) };
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  if (SAVED_RESEND_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = SAVED_RESEND_KEY;
  if (SAVED_LIMIT === undefined) delete process.env.ALERT_EMAIL_DAILY_LIMIT;
  else process.env.ALERT_EMAIL_DAILY_LIMIT = SAVED_LIMIT;
});

const alert = (n = 1) => sendPerRecipient({
  label: 'test_alert',
  to: Array.from({ length: n }, (_, i) => `a${i}@example.test`),
  subject: 'subject',
  text: 'body',
  html: '<p>body</p>',
});

// Fills the day's budget using single-recipient alerts.
const fill = async (n) => {
  for (let i = 0; i < n; i += 1) await alert(1);
};

describe('the daily limit', () => {
  test('defaults to 60 when the variable is unset', () => {
    expect(alertEmailDailyLimit()).toBe(60);
    expect(ALERT_EMAIL_DEFAULT_LIMIT).toBe(60);
  });

  test('uses a valid override', () => {
    expect(alertEmailDailyLimit('5')).toBe(5);
  });

  test.each(['nope', '0', '-3', '2.5', ' '])('ignores the invalid value %p and keeps the default', (raw) => {
    expect(alertEmailDailyLimit(raw)).toBe(ALERT_EMAIL_DEFAULT_LIMIT);
  });

  test('an invalid value is reported WITHOUT printing it', () => {
    alertEmailDailyLimit('definitely-not-a-number');
    const logged = console.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('ALERT_EMAIL_DAILY_LIMIT: invalid value ignored');
    expect(logged).not.toContain('definitely-not-a-number');
  });

  test('is read from the environment by the guard', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '2';
    await fill(2);
    expect(alertEmailBudget().blocked).toBe(true);
    expect(alertEmailBudget().limit).toBe(2);
  });
});

describe('the guard', () => {
  test('stops alert email once the budget is spent, and does not throw', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '3';
    await fill(3);
    expect(fetchCalls).toHaveLength(3);

    const result = await alert(1);
    expect(result).toEqual(expect.objectContaining({ sent: 0, suppressed: 1 }));
    // No fourth send was attempted at all.
    expect(fetchCalls).toHaveLength(3);
  });

  test('suppression is not a failure: it never throws, unlike every-recipient-failed', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    await fill(1);
    await expect(alert(2)).resolves.toEqual(expect.objectContaining({ sent: 0, suppressed: 2 }));

    // ...but a real all-failed send still throws, which is the contract the
    // seven admin-alert callers were written against.
    resetAlertEmailBudget();
    failNext = 1;
    await expect(alert(1)).rejects.toThrow(/all 1 recipient\(s\) failed/);
  });

  test('is checked per recipient, so a fan-out cannot overshoot the limit', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '4';
    await fill(3);
    // 3 spent, 1 left, 3 recipients: exactly one goes out.
    const result = await alert(3);
    expect(result).toEqual(expect.objectContaining({ sent: 1, suppressed: 2 }));
    expect(fetchCalls).toHaveLength(4);
    expect(alertEmailBudget().sent).toBe(4);
  });

  test('counts successful sends only — a rejected send costs no quota', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '3';
    failNext = 2;
    // Both rejected by the provider, so this still throws "all failed" — the
    // point here is what it did to the budget, which is nothing.
    await expect(alert(2)).rejects.toThrow(/all 2 recipient\(s\) failed/);
    expect(alertEmailBudget().sent).toBe(0);
    await fill(3);
    expect(alertEmailBudget().sent).toBe(3);
    expect(alertEmailBudget().blocked).toBe(true);
  });

  test('logs the block once, not once per suppressed alert', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    await fill(1);
    await alert(1);
    await alert(1);
    await alert(1);
    const blockLines = console.warn.mock.calls
      .map((c) => c.join(' '))
      .filter((l) => l.includes('Daily alert-email budget reached'));
    expect(blockLines).toHaveLength(1);
  });

  test('the block message says transactional email keeps working, and names no address', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    await fill(1);
    await alert(1);
    const line = console.warn.mock.calls.map((c) => c.join(' '))
      .find((l) => l.includes('Daily alert-email budget reached'));
    expect(line).toContain('verification and password-reset');
    expect(line).toContain('evening digest');
    expect(line).not.toContain('@');
  });

  test('warns once when the day passes the warning mark', async () => {
    await fill(ALERT_EMAIL_WARNING_AT);
    expect(alertEmailBudget().warning).toBe(true);
    await fill(3);
    const warnLines = console.warn.mock.calls
      .map((c) => c.join(' '))
      .filter((l) => l.includes('Alert-email budget warning'));
    expect(warnLines).toHaveLength(1);
    // Still below the default limit, so nothing is blocked yet.
    expect(alertEmailBudget().blocked).toBe(false);
  });
});

describe('what the digest will read', () => {
  test('alertEmailBudget reports the day, the count, the limit and the suppressed total', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '2';
    await fill(2);
    await alert(2);
    expect(alertEmailBudget()).toEqual(expect.objectContaining({
      sent: 2, limit: 2, blocked: true, suppressed: 2,
    }));
    expect(alertEmailBudget().date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('the count rolls over on the South African day, not the UTC one', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    await fill(1);
    const today = alertEmailBudget().date;

    // 22:00 UTC is already the next day in South Africa (UTC+2).
    const sastTomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const rolled = alertEmailBudget(sastTomorrow);
    expect(rolled.date).not.toBe(today);
    expect(rolled.sent).toBe(0);
    expect(rolled.blocked).toBe(false);
  });

  test('the digest bypass sends even when the budget is spent, and still counts', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    await fill(1);
    expect(alertEmailBudget().blocked).toBe(true);

    const digest = await sendPerRecipient({
      label: 'evening_digest',
      to: ['founder@example.test'],
      subject: 'Flash — evening digest',
      text: 'counts',
      html: '<p>counts</p>',
      bypassDailyBudget: true,
    });

    expect(digest).toEqual(expect.objectContaining({ sent: 1, suppressed: 0 }));
    expect(fetchCalls).toHaveLength(2);
    // It counted towards the day's total: 1 spent + the digest.
    expect(alertEmailBudget().sent).toBe(2);
  });
});

describe('transactional email is exempt structurally', () => {
  test('a password reset still sends at and past the limit', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    await fill(1);
    expect(alertEmailBudget().blocked).toBe(true);

    await emailService.sendPasswordResetEmail('customer@example.test', 'token-123');
    await emailService.sendEmailVerificationEmail('customer@example.test', 'token-456');
    await emailService.sendStoreWelcomeEmail('owner@example.test', 'Owner', 'token-789');

    // Three transactional sends went out after the alert budget was spent.
    expect(fetchCalls).toHaveLength(4);
    // And they did NOT consume the alert budget, which is a budget for alerts.
    expect(alertEmailBudget().sent).toBe(1);
  });
});

// ─── The persisted count: public.alert_email_budget (v51) ──────────────────
//
// These two blocks drive the DATABASE path. `table` emulates the one row --
// the same CASE arithmetic the three statements do -- so the guard's
// behaviour can be pinned without a live Postgres; the real statements are
// proved against real Postgres in
// tests/integration/alertEmailBudgetPersistence.test.js.
const sastToday = () => new Date(Date.now() + 120 * 60_000).toISOString().slice(0, 10);

let table;        // the emulated row, or null for "no row yet"
let sqlSeen;      // every statement the guard issued, in order
let dbFailure;    // an Error to throw instead of answering
let hangForever;  // true: never answer, so the 2 s race decides

function emulate() {
  sqlSeen = [];
  dbFailure = null;
  hangForever = false;
  pool.query.mockImplementation((sql, params) => {
    const kind = /INSERT INTO public\.alert_email_budget/.test(sql) ? 'reserve'
      : /suppressed = suppressed \+ 1/.test(sql) ? 'suppress'
        : /SET sent = GREATEST\(sent - 1, 0\), updated_at/.test(sql) ? 'release'
          : 'read';
    sqlSeen.push(kind);
    if (hangForever) return new Promise(() => {});
    if (dbFailure) return Promise.reject(dbFailure);

    const date = params ? params[0] : null;
    if (kind === 'reserve') {
      if (!table || table.sast_date !== date) table = { sast_date: date, sent: 1, suppressed: 0 };
      else table.sent += 1;
    } else if (kind === 'suppress' && table && table.sast_date === date) {
      table.sent = Math.max(table.sent - 1, 0);
      table.suppressed += 1;
    } else if (kind === 'release' && table && table.sast_date === date) {
      table.sent = Math.max(table.sent - 1, 0);
    }
    return Promise.resolve({ rows: table ? [{ ...table }] : [] });
  });
}

describe('the persisted count (database path)', () => {
  beforeEach(() => {
    table = null;
    emulate();
  });

  test('a restart does not reset the day: the count comes from the row', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '3';
    // The row says the day's 3 alert emails are already spent...
    table = { sast_date: sastToday(), sent: 3, suppressed: 0 };
    // ...and this process has sent none of them, which is what a deploy looks
    // like. Before v51 the guard would have allowed 3 more.
    expect(alertEmailBudget().sent).toBe(0);

    const result = await alert(1);
    expect(result).toEqual(expect.objectContaining({ sent: 0, suppressed: 1 }));
    expect(fetchCalls).toHaveLength(0);
    // Claimed, found to be over, handed back and recorded as suppressed.
    expect(sqlSeen).toEqual(['reserve', 'suppress']);
    expect(table).toEqual({ sast_date: sastToday(), sent: 3, suppressed: 1 });
  });

  test('a successful send is counted in the row, once', async () => {
    await alert(1);
    expect(fetchCalls).toHaveLength(1);
    expect(sqlSeen).toEqual(['reserve']);
    expect(table).toEqual({ sast_date: sastToday(), sent: 1, suppressed: 0 });
  });

  test('a fan-out claims one slot per recipient', async () => {
    await alert(3);
    expect(sqlSeen).toEqual(['reserve', 'reserve', 'reserve']);
    expect(table.sent).toBe(3);
  });

  test('a failed send hands its slot back: only successful sends are counted', async () => {
    failNext = 1;
    // Every recipient attempted and every attempt failed still throws -- the
    // contract the seven admin-alert callers were written against, unchanged.
    await expect(alert(1)).rejects.toThrow('all 1 recipient(s) failed');
    expect(sqlSeen).toEqual(['reserve', 'release']);
    // Back to zero, and NOT counted as suppressed -- it was attempted.
    expect(table).toEqual({ sast_date: sastToday(), sent: 0, suppressed: 0 });
  });

  test('the digest bypass is never refused, and still counts in the row', async () => {
    process.env.ALERT_EMAIL_DAILY_LIMIT = '1';
    table = { sast_date: sastToday(), sent: 5, suppressed: 2 };
    const digest = await sendPerRecipient({
      label: 'evening_digest', to: ['founder@example.test'],
      subject: 'Flash — evening digest', text: 'counts', html: '<p>counts</p>',
      bypassDailyBudget: true,
    });
    expect(digest).toEqual(expect.objectContaining({ sent: 1, suppressed: 0 }));
    expect(sqlSeen).toEqual(['reserve']);
    expect(table).toEqual({ sast_date: sastToday(), sent: 6, suppressed: 2 });
  });

  test('a row left over from yesterday is reset, not added to', async () => {
    table = { sast_date: '2020-01-01', sent: 59, suppressed: 11 };
    await alert(1);
    expect(table).toEqual({ sast_date: sastToday(), sent: 1, suppressed: 0 });
  });

  test('the row, not this process, decides — and the mirror keeps it honest', async () => {
    table = { sast_date: sastToday(), sent: 44, suppressed: 0 };
    await alert(1);
    // ALERT_EMAIL_WARNING_AT is 45: the warning fires off the row's number,
    // which this process could not have known on its own.
    const logged = console.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('Alert-email budget warning: 45/60');
    expect(alertEmailBudget().sent).toBe(45);
  });

  test('alertEmailBudgetToday reads the row and reports source db', async () => {
    table = { sast_date: sastToday(), sent: 7, suppressed: 2 };
    await expect(alertEmailBudgetToday()).resolves.toEqual(expect.objectContaining({
      date: sastToday(), sent: 7, suppressed: 2, limit: 60,
      warning: false, blocked: false, source: 'db', fellBackToday: false, fallbackReasons: [],
    }));
  });

  test('alertEmailBudgetToday reports zero for a row still holding yesterday', async () => {
    table = { sast_date: '2020-01-01', sent: 60, suppressed: 9 };
    await expect(alertEmailBudgetToday()).resolves.toEqual(expect.objectContaining({
      sent: 0, suppressed: 0, blocked: false, source: 'db',
    }));
  });
});

describe('the fallback is visible (founder condition 1)', () => {
  beforeEach(() => {
    table = null;
    emulate();
  });

  test('a database error never blocks a send: the guard falls back and sends', async () => {
    dbFailure = new Error('connection terminated unexpectedly');
    const result = await alert(1);
    expect(result).toEqual(expect.objectContaining({ sent: 1, suppressed: 0 }));
    expect(fetchCalls).toHaveLength(1);
    expect(alertEmailBudget().sent).toBe(1);
  });

  test('it is logged once per process per day, with the reason class', async () => {
    dbFailure = new Error('connection terminated unexpectedly');
    await alert(1);
    await alert(1);
    await alert(1);
    const lines = console.warn.mock.calls.map((c) => c.join(' '))
      .filter((l) => l.includes('the persisted count is unavailable'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('(error)');
    expect(lines[0]).toContain('running on the in-memory count');
  });

  test('a missing table is its own reason class', async () => {
    dbFailure = Object.assign(new Error('relation "public.alert_email_budget" does not exist'), { code: '42P01' });
    await alert(1);
    const lines = console.warn.mock.calls.map((c) => c.join(' '))
      .filter((l) => l.includes('the persisted count is unavailable'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('(missing table)');
  });

  test('the logged detail never carries an address', async () => {
    dbFailure = new Error('permission denied for relation; reported by founder@example.test');
    await alert(1);
    const logged = console.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('the persisted count is unavailable (error)');
    expect(logged).toContain('[address]');
    expect(logged).not.toContain('founder@example.test');
  });

  test('an answer that is not a counted row falls back instead of refusing', async () => {
    // Found by the full suite: two admin-alert suites stub the pool so that
    // EVERY query answers with admin rows. Reading `sent` off such a row gave
    // undefined, which compared as over budget and silently stopped every
    // alert. An answer without counts is a database problem, not a verdict.
    pool.query.mockResolvedValue({ rows: [{ email: 'someone@example.test' }] });
    const result = await alert(1);
    expect(result).toEqual(expect.objectContaining({ sent: 1, suppressed: 0 }));
    expect(fetchCalls).toHaveLength(1);
    const lines = console.warn.mock.calls.map((c) => c.join(' '))
      .filter((l) => l.includes('the persisted count is unavailable'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('(error)');
    // And the address the stubbed row carried never reached the log.
    expect(lines[0]).not.toContain('someone@example.test');
  });

  test('alertEmailBudgetToday reports source memory and the day it fell back', async () => {
    dbFailure = new Error('connection terminated unexpectedly');
    await alert(1);
    const budget = await alertEmailBudgetToday();
    expect(budget).toEqual(expect.objectContaining({
      sent: 1, source: 'memory', fellBackToday: true, fallbackReasons: ['error'],
    }));
  });

  test('a hung database is given 2 seconds, then the send goes ahead anyway', async () => {
    jest.useFakeTimers();
    try {
      hangForever = true;
      const pending = alert(1);
      await jest.advanceTimersByTimeAsync(ALERT_BUDGET_DB_TIMEOUT_MS);
      const result = await pending;
      expect(result).toEqual(expect.objectContaining({ sent: 1, suppressed: 0 }));
      const lines = console.warn.mock.calls.map((c) => c.join(' '))
        .filter((l) => l.includes('the persisted count is unavailable'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('(timeout)');
    } finally {
      jest.useRealTimers();
    }
  });

  test('a reservation that answers after the race leaves its slot counted', async () => {
    jest.useFakeTimers();
    try {
      // The server is slow, not broken: it applies the increment at 3 s, a
      // second after the guard gave up waiting.
      pool.query.mockImplementation((sql, params) => {
        sqlSeen.push('reserve');
        return new Promise((resolve) => {
          setTimeout(() => {
            table = { sast_date: params[0], sent: (table ? table.sent : 0) + 1, suppressed: 0 };
            resolve({ rows: [{ ...table }] });
          }, 3000);
        });
      });
      const pending = alert(1);
      await jest.advanceTimersByTimeAsync(3100);
      await pending;
      // Over-counted by one, on purpose: nobody can know whether the server
      // applied it, and over-counting protects the transactional remainder.
      expect(table.sent).toBe(1);
      // And no statement was issued to try to correct it.
      expect(sqlSeen).toEqual(['reserve']);
    } finally {
      jest.useRealTimers();
    }
  });
});
