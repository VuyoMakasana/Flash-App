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
 */

// emailService reads RESEND_API_KEY once at module load to choose the API path.
const SAVED_RESEND_KEY = process.env.RESEND_API_KEY;
process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';

jest.mock('../../src/config/database');

const emailService = require('../../src/services/emailService');
const {
  sendPerRecipient,
  alertEmailBudget,
  alertEmailDailyLimit,
  resetAlertEmailBudget,
  ALERT_EMAIL_DEFAULT_LIMIT,
  ALERT_EMAIL_WARNING_AT,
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
