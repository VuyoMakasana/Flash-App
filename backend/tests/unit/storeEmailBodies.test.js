'use strict';

// The exact words of every store email Stage 0 PR 14 adds or changes, as they
// would be posted to Resend. The founder approved this wording on 2026-12-31,
// so a changed sentence should fail here first.
//
// sendEmail() is module-local, so spying on the exports would intercept
// nothing. A fake RESEND_API_KEY and a mocked fetch read the real body
// (the pattern storeRejectionEmail.test.js uses).

const SAVED_KEY = process.env.RESEND_API_KEY;
const PORTAL = 'https://flash-store-portal.onrender.com';
const SUPPORT = 'support@flashdelivery.co.za';

let emailService;
let pool;

beforeAll(() => {
  process.env.RESEND_API_KEY = 're_test_not_a_real_key';
  delete process.env.STORE_PORTAL_URL;
  jest.resetModules();
  jest.doMock('../../src/config/database', () => ({
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    connect: jest.fn(), on: jest.fn(), end: jest.fn(),
  }));
  pool = require('../../src/config/database');
  emailService = require('../../src/services/emailService');
});

afterAll(() => {
  if (SAVED_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = SAVED_KEY;
});

beforeEach(() => {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'm1' }) });
  for (const level of ['log', 'warn']) jest.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); delete global.fetch; });

const posted = () => global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));

const SUMMARY = {
  orders: 12, checking: 0, itemSalesRand: 3480, settledItemSalesRand: 3480,
  commissionRand: 348, commissionRate: 0.1, shareRand: 3132, owedRand: 0,
};
const weekly = (over = {}, extra = {}) => emailService.sendStoreWeeklyEmail({
  storeId: 's1', storeName: 'Kwazakhele Threads', from: '2026-12-28', to: '2027-01-03',
  summary: { ...SUMMARY, ...over }, recipients: ['owner@shop.test'], ...extra,
});
const launch = (over) => emailService.sendStoreLaunchAnnouncementEmail({
  storeId: 's1', storeName: 'Kwazakhele Threads', recipients: ['owner@shop.test'],
  version: 'live', stepsLeft: '', testOrderLeft: false, ...over,
});

describe('the weekly email', () => {
  test('exactly the approved wording', async () => {
    await weekly();
    const [mail] = posted();
    expect(mail.subject).toBe('Your Flash week: 28 December \u2013 3 January');
    expect(mail.text).toBe(`Hi Kwazakhele Threads,

Here's how last week went, Monday 28 December to Sunday 3 January.

Orders                      12
Item sales                  R3 480.00
Flash's commission (10%)    \u2212R348.00
Your share                  R3 132.00

Paystack pays your share into your bank account.

See your shop's figures: ${PORTAL}/analytics

Questions? ${SUPPORT}`);
  });

  test('no percentage when the week had no single rate', async () => {
    await weekly({ commissionRate: null });
    expect(posted()[0].text).toContain("Flash's commission          \u2212R348.00");
    expect(posted()[0].text).not.toContain('%');
  });

  test('says how many orders are still being checked', async () => {
    await weekly({ checking: 1 });
    await weekly({ checking: 3 });
    const [one, three] = posted();
    expect(one.text).toContain('1 order is still being checked, so it is not in the commission or share totals.');
    expect(three.text).toContain('3 orders are still being checked, so they are not in the commission or share totals.');
  });

  test('an amount owed is stated with no promise about how it is settled', async () => {
    await weekly({ owedRand: 120 });
    const { text, html } = posted()[0];
    expect(text).toContain("Owed to Flash: R120.00. That's your share of a refunded order. Flash will contact you about settling it.");
    for (const body of [text, html]) expect(body).not.toMatch(/invoice|deduct|automatic/i);
  });

  test('nothing owed, nothing being checked: neither line appears', async () => {
    await weekly();
    expect(posted()[0].text).not.toMatch(/Owed|checked/);
  });

  test('one email per recipient, never a shared To line', async () => {
    await weekly({}, { recipients: ['a@shop.test', 'b@shop.test'] });
    expect(posted().map((m) => m.to)).toEqual([['a@shop.test'], ['b@shop.test']]);
  });
});

describe('the launch announcement', () => {
  test('a live shop', async () => {
    await launch();
    const [mail] = posted();
    expect(mail.subject).toBe('Your Flash shop is now open to customers');
    expect(mail.text).toBe(`Hi Kwazakhele Threads,

Flash has opened partner shops, and yours is live. Customers can see it and order from it now.

When a customer pays by card, Paystack pays your share into your bank account.

Your shop: ${PORTAL}

Questions? ${SUPPORT}`);
  });

  test('a shop with steps left', async () => {
    await launch({ version: 'steps_left', stepsLeft: 'where you get paid, the partner agreement', testOrderLeft: true });
    const [mail] = posted();
    expect(mail.subject).toBe("Flash has opened partner shops: what's left for yours");
    expect(mail.text).toBe(`Hi Kwazakhele Threads,

Flash has opened partner shops. Customers can't see yours yet, because there's still something to finish: where you get paid, the partner agreement.

Finish it here: ${PORTAL}/setup

After that, we'll place one test order with your shop. Your shop opens once that's done.

Questions? ${SUPPORT}`);
  });

  test('...whose test order is already done is not told to expect another', async () => {
    await launch({ version: 'steps_left', stepsLeft: 'at least 3 items for sale', testOrderLeft: false });
    const { text, html } = posted()[0];
    expect(text).not.toContain('test order');
    expect(html).not.toContain('test order');
  });

  test('only the test order left', async () => {
    await launch({ version: 'test_order', testOrderLeft: true });
    const [mail] = posted();
    expect(mail.subject).toBe("Flash has opened partner shops: what's left for yours");
    expect(mail.text).toBe(`Hi Kwazakhele Threads,

Flash has opened partner shops, and everything on your side is done. The last step is ours: we'll place one test order with your shop. Your shop opens once that's done.

Questions? ${SUPPORT}`);
  });

  test('only a live shop is ever told it is live, or that a shop opens by itself', async () => {
    await launch({ version: 'steps_left', stepsLeft: 'where you get paid', testOrderLeft: true });
    await launch({ version: 'test_order', testOrderLeft: true });
    for (const { subject, text, html } of posted()) {
      expect(`${subject} ${text} ${html}`).not.toMatch(/is live|now open to customers|on its own/i);
    }
  });
});

describe('every new email', () => {
  const all = async () => {
    await weekly({ owedRand: 120, checking: 2 });
    await launch();
    await launch({ version: 'steps_left', stepsLeft: 'where you get paid', testOrderLeft: true });
    await launch({ version: 'test_order', testOrderLeft: true });
    return posted();
  };

  test('promises no payout timing', async () => {
    for (const { text, html } of await all()) {
      for (const body of [text, html]) {
        expect(body).not.toMatch(/within|business day|working day|hours|tomorrow|next day|instant|immediately/i);
      }
    }
  });

  test('says the same thing in its HTML part as in its text part', async () => {
    const unescape = (s) => s.replace(/&#39;|&#039;|&rsquo;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
    for (const { text, html } of await all()) {
      const flat = unescape(html);
      for (const line of text.split('\n\n').filter((l) => !/^Orders|: https/.test(l))) {
        const words = line.replace(/\s+/g, ' ').trim();
        expect(flat.replace(/<[^>]+>/g, '')).toContain(words);
      }
    }
  });

  test('a shop name is escaped in the HTML part', async () => {
    await weekly({}, { storeName: '<img src=x onerror=alert(1)>' });
    await launch({ storeName: '<img src=x onerror=alert(1)>' });
    for (const { html } of posted()) expect(html).not.toContain('<img src=x');
  });
});

describe('the support address', () => {
  test('is in all eight store emails, in both parts', async () => {
    await emailService.sendStorePasswordResetEmail('o@shop.test', 'tok');
    await emailService.sendStoreWelcomeEmail('o@shop.test', 'Nomsa', 'tok');
    await emailService.sendStoreApplicationRejectedEmail('o@shop.test', { ownerName: 'Nomsa', reason: 'x' });
    await emailService.sendStorePayoutDestinationChangedEmail('o@shop.test', {
      ownerName: 'Nomsa', storeName: 'Shop', bankName: 'Bank', accountLast4: '4321',
    });
    pool.query.mockResolvedValueOnce({ rows: [{ owner_email: 'o@shop.test' }] });
    await emailService.sendStoreNewOrderEmail({ storeId: 's1', orderNumber: 'FL-1', total: 100, itemCount: 1 });
    await weekly();
    await launch();
    await launch({ version: 'test_order' });

    const mails = posted();
    expect(mails).toHaveLength(8);
    for (const { subject, text, html } of mails) {
      expect({ subject, text: text.includes(SUPPORT), html: html.includes(SUPPORT) })
        .toEqual({ subject, text: true, html: true });
      // "Contact Flash support" with no address is what this replaced.
      expect(`${text} ${html}`).not.toMatch(/Flash\s+support(?!\s+at)/);
    }
  });

  test('is written down once in the backend source', () => {
    const fs = require('fs');
    const path = require('path');
    const src = path.join(__dirname, '../../src');
    const holders = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.jsx?$/.test(entry.name) && fs.readFileSync(full, 'utf8').includes(SUPPORT)) {
          holders.push(path.relative(src, full).replace(/\\/g, '/'));
        }
      }
    }(src));
    expect(holders).toEqual(['config/support.js']);
  });
});

describe('who may receive the money figures', () => {
  test('active owners, managers and finance, from store_users only', async () => {
    pool.query.mockClear();
    pool.query.mockResolvedValueOnce({
      rows: [
        { store_id: 's1', email: 'Owner@shop.test' },
        { store_id: 's1', email: 'owner@shop.test ' },
        { store_id: 's1', email: 'fin@shop.test' },
      ],
    });
    expect(await emailService.getStoreFinancialRecipients('s1')).toEqual(['Owner@shop.test', 'fin@shop.test']);
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0];
    expect(params).toEqual([['s1'], ['owner', 'store_manager', 'finance']]);
    expect(sql).toMatch(/is_active = true/);
    expect(sql).not.toMatch(/owner_email|FROM stores/);
  });

  test('the announcement asks for owners only', async () => {
    pool.query.mockClear();
    pool.query.mockResolvedValueOnce({ rows: [{ store_id: 's2', email: 'o2@shop.test' }] });
    const owners = await emailService.getStoreOwnerRecipients(['s1', 's2']);
    expect(pool.query.mock.calls[0][1]).toEqual([['s1', 's2'], ['owner']]);
    expect(owners.get('s1')).toBeUndefined();
    expect(owners.get('s2')).toEqual(['o2@shop.test']);
  });

  test('a failed lookup throws, so it can never pass for "nobody to email"', async () => {
    pool.query.mockRejectedValueOnce(new Error('down'));
    await expect(emailService.getStoreFinancialRecipients('s1')).rejects.toThrow('down');
  });
});
