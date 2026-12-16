'use strict';
/**
 * tests/unit/adminAlertExtraEmails.test.js
 *
 * ADMIN_ALERT_EXTRA_EMAILS (founder, 2026-12-16): every admin alert also goes
 * to these comma-separated addresses, for when the admins table inbox is
 * unavailable. The admin account itself is unchanged.
 *  - unset or empty: exactly today's list (the admins table);
 *  - set: admins first, then the extras, de-duplicated ignoring case;
 *  - invalid values ignored, with a warning that never contains them;
 *  - the admins lookup failing (or finding nobody) still sends to the extras;
 *  - every one of the seven admin alert functions uses this list;
 *  - the "sent" log line gives a count, never the addresses.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const email = require('../../src/services/emailService');

const ADMINS = [{ email: 'founder@flash.test' }, { email: 'ops@flash.test' }];
let savedExtra;

beforeEach(() => {
  savedExtra = process.env.ADMIN_ALERT_EXTRA_EMAILS;
  delete process.env.ADMIN_ALERT_EXTRA_EMAILS;
  pool.query = jest.fn().mockResolvedValue({ rows: ADMINS });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  if (savedExtra === undefined) delete process.env.ADMIN_ALERT_EXTRA_EMAILS;
  else process.env.ADMIN_ALERT_EXTRA_EMAILS = savedExtra;
  jest.restoreAllMocks();
});

describe('getAdminEmails', () => {
  test('unset: exactly the admins table list, unchanged', async () => {
    expect(await email.getAdminEmails()).toEqual(['founder@flash.test', 'ops@flash.test']);
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('set but empty or only commas and spaces: exactly the admins table list', async () => {
    for (const value of ['', '   ', ' , ,']) {
      process.env.ADMIN_ALERT_EXTRA_EMAILS = value;
      expect(await email.getAdminEmails()).toEqual(['founder@flash.test', 'ops@flash.test']);
    }
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('an extra address is added after the admins', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = 'backup@gmail.test';
    expect(await email.getAdminEmails()).toEqual(['founder@flash.test', 'ops@flash.test', 'backup@gmail.test']);
  });

  test('several, with spaces around them', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = ' one@x.test ,two@y.test ';
    expect(await email.getAdminEmails()).toEqual(['founder@flash.test', 'ops@flash.test', 'one@x.test', 'two@y.test']);
  });

  test('duplicates removed ignoring case, against the admins and within the list', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = 'FOUNDER@flash.test, backup@gmail.test, Backup@Gmail.test';
    expect(await email.getAdminEmails()).toEqual(['founder@flash.test', 'ops@flash.test', 'backup@gmail.test']);
  });

  test('invalid values ignored, with a warning that gives a count and never the values', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = 'not-an-email, backup@gmail.test, a@b, x y@z.test, @nope.test, secret-thing@';
    expect(await email.getAdminEmails()).toEqual(['founder@flash.test', 'ops@flash.test', 'backup@gmail.test']);
    expect(console.warn).toHaveBeenCalledTimes(1);
    const warning = console.warn.mock.calls[0].join(' ');
    expect(warning).toMatch(/ignored 5 value/);
    for (const bad of ['not-an-email', 'a@b', 'x y@z.test', 'nope.test', 'secret-thing', 'backup@gmail.test']) {
      expect(warning).not.toContain(bad);
    }
  });

  test('the warning is logged once per value, not on every alert', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = 'bad-one-time, backup@gmail.test';
    await email.getAdminEmails();
    await email.getAdminEmails();
    await email.getAdminEmails();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  test('the admins lookup fails: the extras still get it', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = 'backup@gmail.test';
    pool.query = jest.fn().mockRejectedValue(new Error('connection reset'));
    expect(await email.getAdminEmails()).toEqual(['backup@gmail.test']);
  });

  test('the admins table is empty: the extras still get it', async () => {
    process.env.ADMIN_ALERT_EXTRA_EMAILS = 'backup@gmail.test';
    pool.query = jest.fn().mockResolvedValue({ rows: [] });
    expect(await email.getAdminEmails()).toEqual(['backup@gmail.test']);
  });

  test('unset and the lookup fails: an empty list, as today', async () => {
    pool.query = jest.fn().mockRejectedValue(new Error('connection reset'));
    expect(await email.getAdminEmails()).toEqual([]);
  });
});

describe('every admin alert function uses the list (real send through the Resend API)', () => {
  const CALLS = {
    sendReturnAwaitingReviewEmail: (m) => m.sendReturnAwaitingReviewEmail({ returnId: 'r1', orderNumber: 'FL-1', refundAmount: '100.00' }),
    sendSosAlertEmail: (m) => m.sendSosAlertEmail({ alertId: 'a1', orderId: 'o1', orderNumber: 'FL-1', triggeredByRole: 'driver', pickupAddress: 'A', dropoffAddress: 'B', lat: -33.9, lng: 25.6 }),
    sendOrderEscalationEmail: (m) => m.sendOrderEscalationEmail({ id: 'o1', order_number: 'FL-1', total: '130.00' }, 'acceptance'),
    sendPaymentAlertEmail: (m) => m.sendPaymentAlertEmail({ title: 'A refund failed', orderId: 'o1', amount: '130.00' }),
    sendOrderMissedEmail: (m) => m.sendOrderMissedEmail({ id: 'o1', order_number: 'FL-1', total: '130.00' }, 'acceptance'),
    sendMarketingLeadEmail: (m) => m.sendMarketingLeadEmail({ kind: 'waitlist', email: 'lead@x.test', role: 'customer' }),
    sendAdminAlertEmail: (m) => m.sendAdminAlertEmail({ subject: 'a new driver application', lines: ['x'] }),
  };

  async function sendWith(name, { extra, adminsFail = false }) {
    let sent = null;
    const logs = [];
    await jest.isolateModulesAsync(async () => {
      const savedKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
      if (extra === undefined) delete process.env.ADMIN_ALERT_EXTRA_EMAILS;
      else process.env.ADMIN_ALERT_EXTRA_EMAILS = extra;
      global.fetch = jest.fn(async (_url, init) => {
        sent = JSON.parse(init.body);
        return { ok: true, json: async () => ({ id: 'em_1' }) };
      });
      console.log.mockImplementation((...args) => logs.push(args.join(' ')));
      const db = require('../../src/config/database');
      db.query = adminsFail
        ? jest.fn().mockRejectedValue(new Error('connection reset'))
        : jest.fn().mockResolvedValue({ rows: ADMINS });
      const m = jest.requireActual('../../src/services/emailService');
      await CALLS[name](m);
      if (savedKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = savedKey;
    });
    return { sent, logs };
  }

  test.each(Object.keys(CALLS))('%s: admins plus the extra', async (name) => {
    const { sent } = await sendWith(name, { extra: 'backup@gmail.test' });
    expect(sent.to).toEqual(['founder@flash.test', 'ops@flash.test', 'backup@gmail.test']);
  });

  test.each(Object.keys(CALLS))('%s: unset, exactly the admins (today)', async (name) => {
    const { sent } = await sendWith(name, { extra: undefined });
    expect(sent.to).toEqual(['founder@flash.test', 'ops@flash.test']);
  });

  test.each(Object.keys(CALLS))('%s: admins lookup fails, the extra still gets it', async (name) => {
    const { sent } = await sendWith(name, { extra: 'backup@gmail.test', adminsFail: true });
    expect(sent.to).toEqual(['backup@gmail.test']);
  });

  test('the "sent" log line gives a count, never an address', async () => {
    const { logs } = await sendWith('sendAdminAlertEmail', { extra: 'backup@gmail.test' });
    const line = logs.find((l) => l.includes('[Email] Sent to'));
    expect(line).toMatch(/Sent to 3 recipient\(s\) via Resend API/);
    expect(logs.join('\n')).not.toMatch(/@/);
  });
});
