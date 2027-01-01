'use strict';

// The Monday shop email's RULES (Stage 0 PR 14): when it runs, who is skipped
// and why, and what a restart does. Its wording is in storeEmailBodies.test.js
// and its SQL is in tests/integration/storeWeeklyEmail.test.js.

jest.mock('../../src/config/database', () => ({
  query: jest.fn(), connect: jest.fn(), on: jest.fn(), end: jest.fn(),
}));

const pool = require('../../src/config/database');
const DailyJobRun = require('../../src/models/DailyJobRun');
const Store = require('../../src/models/Store');
const partnerStores = require('../../src/services/partnerStores');
const emailService = require('../../src/services/emailService');
const weekly = require('../../src/services/storeWeeklyEmailService');

// Monday 4 January 2027, 06:00 UTC = 08:00 SAST.
const MONDAY = new Date('2027-01-04T06:00:00.000Z');
const NEXT_MONDAY = new Date('2027-01-11T06:00:00.000Z');

const shop = (n) => ({ id: `store-${n}`, name: `Secret Shop Name ${n}` });
const SOLD = {
  orders: 2, item_sales: '200', settled_item_sales: '200', commission: '20', checking: 0,
  min_rate: '0.1', max_rate: '0.1', unrated: 0,
};

let markers; // public.daily_job_runs, as a Set of "name|date"
let sold; // store id -> summary row
let owed; // store id -> amount
let budget;
let logged;

beforeEach(() => {
  markers = new Set();
  sold = {};
  owed = {};
  budget = { sent: 0, limit: 60 };
  logged = [];
  for (const level of ['log', 'warn', 'error']) {
    jest.spyOn(console, level).mockImplementation((...args) => logged.push(args.join(' ')));
  }

  jest.spyOn(DailyJobRun, 'claim').mockImplementation(async (name, date) => {
    const key = `${name}|${date}`;
    if (markers.has(key)) return false;
    markers.add(key);
    return true;
  });
  jest.spyOn(DailyJobRun, 'release').mockImplementation(async (name, date) => (markers.delete(`${name}|${date}`) ? 1 : 0));
  jest.spyOn(DailyJobRun, 'listByPrefix').mockImplementation(async (prefix, { sastDate = null } = {}) => [...markers]
    .map((key) => key.split('|'))
    .filter(([name, date]) => name.startsWith(prefix) && (!sastDate || date === sastDate))
    .map(([name, date]) => ({ key: name.slice(prefix.length), sastDate: date })));

  jest.spyOn(partnerStores, 'partnerStoresLive').mockResolvedValue(true);
  jest.spyOn(Store, 'listApprovedPartnerStores').mockResolvedValue([shop(1), shop(2), shop(3)]);
  pool.query.mockImplementation(async (sql, [storeId]) => ({
    rows: [/store_refund_recoveries/.test(sql)
      ? { owed: owed[storeId] || 0 }
      : (storeId in sold ? sold[storeId] : SOLD)],
  }));

  jest.spyOn(emailService, 'getStoreFinancialRecipients').mockResolvedValue(['a@shop.test', 'b@shop.test']);
  jest.spyOn(emailService, 'alertEmailBudgetToday').mockImplementation(async () => ({ ...budget }));
  jest.spyOn(emailService, 'sendStoreWeeklyEmail').mockImplementation(async ({ recipients }) => {
    budget.sent += recipients.length;
    return { sent: recipients.length, total: recipients.length, suppressed: 0, results: [] };
  });
});

afterEach(() => jest.restoreAllMocks());

const emailed = () => emailService.sendStoreWeeklyEmail.mock.calls.map(([args]) => args.storeId);

describe('when it runs', () => {
  test('only on a Monday in South Africa, and it covers the Monday to Sunday before', () => {
    expect(weekly.lastWeek(MONDAY)).toEqual({ today: '2027-01-04', from: '2026-12-28', to: '2027-01-03' });
    // 22:30 UTC on Sunday is already Monday in South Africa...
    expect(weekly.lastWeek(new Date('2027-01-03T22:30:00Z'))).toMatchObject({ today: '2027-01-04' });
    // ...21:30 UTC on Sunday is not yet, and 22:30 UTC on Monday is Tuesday.
    expect(weekly.lastWeek(new Date('2027-01-03T21:30:00Z'))).toBeNull();
    expect(weekly.lastWeek(new Date('2027-01-04T22:30:00Z'))).toBeNull();
  });

  test.each([5, 6, 7, 8, 9, 10])('does nothing on 2027-01-%i', async (day) => {
    const now = new Date(Date.UTC(2027, 0, day, 6));
    expect(await weekly.run({ now })).toEqual({ ran: false, reason: 'not Monday' });
    expect(emailed()).toEqual([]);
    expect(markers.size).toBe(0);
  });

  test('does nothing while partner shops are switched off, and leaves no marker', async () => {
    partnerStores.partnerStoresLive.mockResolvedValue(false);
    expect(await weekly.run({ now: MONDAY })).toEqual({ ran: false, reason: 'partner shops are off' });
    expect(Store.listApprovedPartnerStores).not.toHaveBeenCalled();
    expect(emailed()).toEqual([]);
    expect(markers.size).toBe(0);
  });

  test('reads last week, and only last week', async () => {
    await weekly.run({ now: MONDAY });
    for (const [, params] of pool.query.mock.calls) {
      expect(params.slice(1)).toEqual(['2026-12-28', '2027-01-03']);
    }
  });
});

describe('who gets one', () => {
  test('a quiet week sends nothing; a refund owed in a quiet week still does', async () => {
    const nothing = { orders: 0, item_sales: 0, settled_item_sales: 0, commission: 0, checking: 0 };
    sold = { 'store-1': nothing, 'store-2': nothing };
    owed = { 'store-2': '120' };
    const out = await weekly.run({ now: MONDAY });
    expect(out.sent).toEqual(['store-2', 'store-3']);
    expect(emailService.sendStoreWeeklyEmail.mock.calls[0][0].summary).toMatchObject({ orders: 0, owedRand: 120 });
  });

  test('a shop with nobody active to email is reported by id, not treated as sent', async () => {
    emailService.getStoreFinancialRecipients.mockResolvedValueOnce([]);
    const out = await weekly.run({ now: MONDAY });
    expect(out.noRecipients).toEqual(['store-1']);
    expect(out.sent).toEqual(['store-2', 'store-3']);
  });
});

describe('the 20-slot headroom', () => {
  test('a shop is emailed when it leaves exactly 20 slots, and skipped when it would leave 19', async () => {
    budget.sent = 38; // 38 + 2 = 40 of 60: exactly 20 left
    let out = await weekly.run({ now: MONDAY });
    expect(out.sent).toEqual(['store-1']);
    expect(out.skipped).toEqual(['store-2', 'store-3']);

    markers.clear();
    budget.sent = 39;
    out = await weekly.run({ now: MONDAY });
    expect(out.sent).toEqual([]);
    expect(out.skipped).toEqual(['store-1', 'store-2', 'store-3']);
  });

  test('skipped shops reach all three places: the log, the result and the digest', async () => {
    budget.sent = 38;
    const out = await weekly.run({ now: MONDAY });
    expect(out.skipped).toEqual(['store-2', 'store-3']);
    expect(logged.join('\n')).toMatch(/skipped to keep 20 emails free for alerts: store-2, store-3/);
    expect(await weekly.outcomesFor('2027-01-04')).toEqual({ sent: 1, skipped: 2 });
  });

  test('a skipped shop is not retried later the same day, even if slots came back', async () => {
    budget.sent = 39;
    await weekly.run({ now: MONDAY });
    budget.sent = 0;
    const later = await weekly.run({ now: new Date('2027-01-04T12:00:00Z') });
    expect(later).toMatchObject({ ran: true, sent: [], skipped: [] });
    expect(emailed()).toEqual([]);
  });

  test('...and is first in line the next Monday, so the same shops are not always the ones left out', async () => {
    budget.sent = 38;
    await weekly.run({ now: MONDAY });
    emailService.sendStoreWeeklyEmail.mockClear();
    budget.sent = 36; // room for two shops
    const out = await weekly.run({ now: NEXT_MONDAY });
    expect(out.sent).toEqual(['store-2', 'store-3']);
    expect(out.skipped).toEqual(['store-1']);
  });

  test('a budget that runs out during the send counts as skipped, not failed', async () => {
    emailService.sendStoreWeeklyEmail.mockResolvedValueOnce({ sent: 0, total: 2, suppressed: 2, results: [] });
    const out = await weekly.run({ now: MONDAY });
    expect(out.skipped).toEqual(['store-1']);
    expect(out.failed).toEqual([]);
  });
});

describe('restarts and failures', () => {
  test('a restart the same Monday sends nobody a second copy', async () => {
    await weekly.run({ now: MONDAY });
    const again = await weekly.run({ now: new Date('2027-01-04T11:17:00Z') });
    expect(again).toMatchObject({ ran: true, sent: [], failed: [] });
    expect(emailed()).toEqual(['store-1', 'store-2', 'store-3']);
  });

  test('a restart picks up the shops a crash never reached', async () => {
    markers.add(`${weekly.CLAIM_PREFIX}store-1|2027-01-04`);
    markers.add(`${weekly.SENT_PREFIX}store-1|2027-01-04`);
    const out = await weekly.run({ now: MONDAY });
    expect(out.sent).toEqual(['store-2', 'store-3']);
  });

  test('two instances running together send one copy each', async () => {
    const [a, b] = await Promise.all([weekly.run({ now: MONDAY }), weekly.run({ now: MONDAY })]);
    expect([...a.sent, ...b.sent].sort()).toEqual(['store-1', 'store-2', 'store-3']);
    expect(emailed().sort()).toEqual(['store-1', 'store-2', 'store-3']);
    expect(await weekly.outcomesFor('2027-01-04')).toEqual({ sent: 3, skipped: 0 });
  });

  test('one shop failing does not stop the others, and a restart tries it again', async () => {
    emailService.sendStoreWeeklyEmail.mockRejectedValueOnce(new Error('store store-1 weekly: all 2 recipient(s) failed'));
    const out = await weekly.run({ now: MONDAY });
    expect(out).toMatchObject({ failed: ['store-1'], sent: ['store-2', 'store-3'] });
    expect((await weekly.run({ now: MONDAY })).sent).toEqual(['store-1']);
  });

  test('a failed read for one shop fails that shop only', async () => {
    emailService.getStoreFinancialRecipients.mockRejectedValueOnce(new Error('connection lost'));
    const out = await weekly.run({ now: MONDAY });
    expect(out).toMatchObject({ failed: ['store-1'], noRecipients: [], sent: ['store-2', 'store-3'] });
  });

  test('if the claim cannot be made, nothing is sent', async () => {
    DailyJobRun.claim.mockRejectedValue(new Error('relation "daily_job_runs" does not exist'));
    const out = await weekly.run({ now: MONDAY });
    expect(out).toMatchObject({ ran: true, sent: [], failed: ['store-1', 'store-2', 'store-3'] });
    expect(emailed()).toEqual([]);
  });

  test('never throws, even when the shops cannot be read', async () => {
    Store.listApprovedPartnerStores.mockRejectedValue(new Error('down'));
    await expect(weekly.run({ now: MONDAY })).resolves.toEqual({
      ran: false, reason: 'the shops could not be read',
    });
  });
});

test('the logs carry ids and counts: no shop name, no address, no amount', async () => {
  sold = { 'store-1': { ...SOLD, item_sales: '987654.32', settled_item_sales: '987654.32' } };
  budget.sent = 36;
  emailService.sendStoreWeeklyEmail.mockRejectedValueOnce(new Error('the recipient a@shop.test is on the suppression list'));
  emailService.getStoreFinancialRecipients.mockResolvedValueOnce(['a@shop.test']).mockResolvedValueOnce([]);
  await weekly.run({ now: MONDAY });

  const all = logged.join('\n');
  expect(all).toContain('store-1');
  expect(all).not.toMatch(/@shop\.test/);
  expect(all).not.toContain('Secret Shop Name');
  expect(all).not.toContain('987654');
});
