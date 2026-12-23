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
 *
 * FI-313 (2026-12-23): those seven alerts now send ONE EMAIL PER RECIPIENT
 * instead of one email addressed to all of them, so that one blocked address
 * cannot share a request with a working one. Every assertion below about WHO
 * gets an alert is unchanged; the assertions about HOW MANY requests carry it
 * were updated, and a new case pins one-address-per-send.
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

  // FI-313: admin alerts are now ONE SEND PER RECIPIENT, so every send is
  // collected and `recipients` is the list they cover between them. The
  // property these tests exist for -- every alert reaches the admins plus the
  // extras -- is unchanged; only the number of requests is.
  async function sendWith(name, { extra, adminsFail = false }) {
    const sends = [];
    const logs = [];
    await jest.isolateModulesAsync(async () => {
      const savedKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
      if (extra === undefined) delete process.env.ADMIN_ALERT_EXTRA_EMAILS;
      else process.env.ADMIN_ALERT_EXTRA_EMAILS = extra;
      global.fetch = jest.fn(async (_url, init) => {
        sends.push(JSON.parse(init.body));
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
    return { sends, recipients: sends.flatMap((s) => s.to), logs };
  }

  test.each(Object.keys(CALLS))('%s: admins plus the extra', async (name) => {
    const { recipients } = await sendWith(name, { extra: 'backup@gmail.test' });
    expect(recipients).toEqual(['founder@flash.test', 'ops@flash.test', 'backup@gmail.test']);
  });

  test.each(Object.keys(CALLS))('%s: unset, exactly the admins (today)', async (name) => {
    const { recipients } = await sendWith(name, { extra: undefined });
    expect(recipients).toEqual(['founder@flash.test', 'ops@flash.test']);
  });

  test.each(Object.keys(CALLS))('%s: admins lookup fails, the extra still gets it', async (name) => {
    const { recipients } = await sendWith(name, { extra: 'backup@gmail.test', adminsFail: true });
    expect(recipients).toEqual(['backup@gmail.test']);
  });

  // FI-313: the point of the change. One address can no longer share a request
  // with another, so one blocked address cannot take the others down with it.
  test.each(Object.keys(CALLS))('%s: one send per recipient, one address each', async (name) => {
    const { sends } = await sendWith(name, { extra: 'backup@gmail.test' });
    expect(sends).toHaveLength(3);
    for (const send of sends) expect(send.to).toHaveLength(1);
  });

  test('the log lines give counts and recipient indexes, never an address', async () => {
    const { logs } = await sendWith('sendAdminAlertEmail', { extra: 'backup@gmail.test' });
    // One "Sent to 1 recipient(s)" per send, now that each send is one address.
    expect(logs.filter((l) => /Sent to 1 recipient\(s\) via Resend API/.test(l))).toHaveLength(3);
    // And one per-recipient line per send, identified by index, not address.
    for (const index of [0, 1, 2]) {
      expect(logs.some((l) => l.includes(`admin_alert: recipient ${index} sent`))).toBe(true);
    }
    expect(logs.join('\n')).not.toMatch(/@/);
  });
});
