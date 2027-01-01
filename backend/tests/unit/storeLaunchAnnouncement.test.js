'use strict';

// FI-404 -- the founder-pressed "partner shops are open" announcement
// (Stage 0 PR 14). Its wording is pinned in storeEmailBodies.test.js; this
// file is about when it refuses, who gets which version, and that nobody can
// be emailed twice.

jest.mock('../../src/config/database', () => ({
  query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  connect: jest.fn(), on: jest.fn(), end: jest.fn(),
}));

const AdminAction = require('../../src/models/AdminAction');
const DailyJobRun = require('../../src/models/DailyJobRun');
const partnerStores = require('../../src/services/partnerStores');
const storeReview = require('../../src/services/storeReview');
const emailService = require('../../src/services/emailService');
const launch = require('../../src/services/storeLaunchAnnouncement');
const { handleAnnouncement } = require('../../src/adminLaunchAnnouncement');

const NOW = new Date('2027-01-05T09:00:00.000Z');
const LATER = new Date('2027-01-06T09:00:00.000Z');

const shop = (id, missing = [], over = {}) => ({
  id, name: `Shop ${id}`, status: 'approved', is_active: true, is_flash_owned: false, missing, ...over,
});

let markers;
let budget;
let shops;
let owners;
let logged;

beforeEach(() => {
  markers = new Map();
  budget = { sent: 8, limit: 60 };
  shops = [
    shop('live'),
    shop('steps', ['payout', 'agreement', 'test_order']),
    shop('test', ['test_order']),
  ];
  owners = { live: ['l@x.test'], steps: ['s@x.test'], test: ['t@x.test'] };
  logged = [];
  for (const level of ['log', 'warn', 'error']) {
    jest.spyOn(console, level).mockImplementation((...args) => logged.push(args.join(' ')));
  }

  jest.spyOn(DailyJobRun, 'claim').mockImplementation(async (name, date) => {
    if (markers.has(name)) return false;
    markers.set(name, date);
    return true;
  });
  jest.spyOn(DailyJobRun, 'release').mockImplementation(async (name) => (markers.delete(name) ? 1 : 0));
  jest.spyOn(DailyJobRun, 'listByPrefix').mockImplementation(async (prefix) => [...markers]
    .map(([name, sastDate]) => ({ key: name.slice(prefix.length), sastDate })));
  jest.spyOn(partnerStores, 'partnerStoresLive').mockResolvedValue(true);
  jest.spyOn(storeReview, 'listForReview').mockImplementation(async () => ({ stores: shops, attention: {} }));
  jest.spyOn(emailService, 'getStoreOwnerRecipients').mockImplementation(async (ids) => new Map(
    ids.filter((id) => owners[id]).map((id) => [id, owners[id]]),
  ));
  jest.spyOn(emailService, 'alertEmailBudgetToday').mockImplementation(async () => ({ ...budget }));
  jest.spyOn(emailService, 'sendStoreLaunchAnnouncementEmail').mockImplementation(async ({ recipients }) => (
    { sent: recipients.length, total: recipients.length, suppressed: 0, results: [] }));
  jest.spyOn(AdminAction, 'logStrict').mockResolvedValue();
  jest.spyOn(AdminAction, 'log').mockResolvedValue();
});

afterEach(() => jest.restoreAllMocks());

const send = (now = NOW) => launch.send({ adminId: 'admin-1', now });
const emailed = () => emailService.sendStoreLaunchAnnouncementEmail.mock.calls.map(([args]) => args.storeId);

describe('while partner shops are switched off', () => {
  beforeEach(() => partnerStores.partnerStoresLive.mockResolvedValue(false));

  test('the preview and the send both refuse, in the founder\'s words', async () => {
    const refusal = {
      canSend: false,
      message: 'Partner shops are still switched off, so this email would be false.',
      alreadySent: null,
      noOwner: null,
    };
    expect(await launch.preview()).toEqual(refusal);
    expect(await send()).toEqual(refusal);
    expect(emailed()).toEqual([]);
    expect(AdminAction.logStrict).not.toHaveBeenCalled();
    expect(markers.size).toBe(0);
  });
});

describe('the preview', () => {
  test('counts shops, addresses, versions and what is left of the budget', async () => {
    expect(await launch.preview()).toEqual({
      canSend: true,
      message: 'This will email 3 shops (3 addresses): 1 live, 1 with steps left, '
        + "1 waiting for our test order. Today's email budget has 52 left.",
      alreadySent: null,
      noOwner: null,
    });
  });

  test('sends nothing, claims nothing and records nothing', async () => {
    await launch.preview();
    expect(emailed()).toEqual([]);
    expect(markers.size).toBe(0);
    expect(AdminAction.logStrict).not.toHaveBeenCalled();
    expect(AdminAction.log).not.toHaveBeenCalled();
  });

  test('never hands the page an address', async () => {
    expect(JSON.stringify(await launch.preview())).not.toContain('@');
    expect(JSON.stringify(await send())).not.toContain('@');
  });

  test('counts only approved, active partner shops', async () => {
    shops.push(
      shop('flash', [], { is_flash_owned: true }),
      shop('pending', [], { status: 'pending', is_active: false }),
      shop('suspended', [], { status: 'suspended', is_active: false }),
    );
    for (const id of ['flash', 'pending', 'suspended']) owners[id] = [`${id}@x.test`];
    expect((await launch.preview()).message).toMatch(/^This will email 3 shops \(3 addresses\)/);
    await send();
    expect(emailed()).toEqual(['live', 'steps', 'test']);
  });

  test('names the shops with no active owner', async () => {
    delete owners.steps;
    const out = await launch.preview();
    expect(out.noOwner).toBe("No active owner login, so these can't be emailed: Shop steps.");
    expect(out.message).toMatch(/^This will email 2 shops/);
  });

  test('says so when there is nobody to email', async () => {
    owners = {};
    expect(await launch.preview()).toMatchObject({ canSend: false, message: launch.MESSAGES.NO_OWNERS });
    shops = [];
    expect(await launch.preview()).toMatchObject({ canSend: false, message: launch.MESSAGES.NO_SHOPS });
  });

  test('a failed read says nothing was sent, not that there are no shops', async () => {
    storeReview.listForReview.mockRejectedValue(new Error('down'));
    expect(await launch.preview()).toMatchObject({ canSend: false, message: launch.MESSAGES.UNREADABLE });
    expect(await send()).toMatchObject({ canSend: false, message: launch.MESSAGES.UNREADABLE });
  });
});

describe('the budget: all of them or none of them', () => {
  test('refuses when the send would go past today\'s budget, and sends nothing', async () => {
    budget.sent = 58;
    const message = "This needs 3 emails and today's budget has 2 left. Nothing was sent.";
    expect(await launch.preview()).toMatchObject({ canSend: false, message });
    expect(await send()).toMatchObject({ canSend: false, message });
    expect(emailed()).toEqual([]);
  });

  test('goes ahead when it fits exactly', async () => {
    budget.sent = 57;
    expect(await launch.preview()).toMatchObject({ canSend: true });
  });

  test('is checked again at the send, not remembered from the preview', async () => {
    expect((await launch.preview()).canSend).toBe(true);
    budget.sent = 60;
    expect((await send()).message).toBe("This needs 3 emails and today's budget has 0 left. Nothing was sent.");
    expect(emailed()).toEqual([]);
  });
});

describe('which version each shop gets', () => {
  test('live, steps left, and only the test order left', async () => {
    await send();
    const calls = emailService.sendStoreLaunchAnnouncementEmail.mock.calls.map(([a]) => a);
    expect(calls[0]).toMatchObject({ storeId: 'live', version: 'live', testOrderLeft: false });
    expect(calls[1]).toMatchObject({
      storeId: 'steps', version: 'steps_left', testOrderLeft: true,
      stepsLeft: 'where you get paid, the partner agreement',
    });
    expect(calls[2]).toMatchObject({ storeId: 'test', version: 'test_order', testOrderLeft: true });
  });

  test('a shop that lost a step after its test order is not promised another one', async () => {
    shops = [shop('steps', ['products'])];
    await send();
    expect(emailService.sendStoreLaunchAnnouncementEmail.mock.calls[0][0])
      .toMatchObject({ version: 'steps_left', stepsLeft: 'at least 3 items for sale', testOrderLeft: false });
  });
});

describe('the audit record', () => {
  test('is written before the first email', async () => {
    await send();
    expect(AdminAction.logStrict).toHaveBeenCalledWith('admin-1', 'store_launch_announcement', 'stores', null, {
      store_ids: ['live', 'steps', 'test'], shops: 3, addresses: 3,
    });
    expect(AdminAction.logStrict.mock.invocationCallOrder[0])
      .toBeLessThan(emailService.sendStoreLaunchAnnouncementEmail.mock.invocationCallOrder[0]);
  });

  test('if it cannot be written, nothing is sent', async () => {
    AdminAction.logStrict.mockRejectedValue(new Error('down'));
    expect(await send()).toMatchObject({ canSend: false, message: launch.MESSAGES.AUDIT_FAILED });
    expect(emailed()).toEqual([]);
    expect(markers.size).toBe(0);
  });

  test('holds ids and counts, never an address or a name', async () => {
    await send();
    const written = JSON.stringify([...AdminAction.logStrict.mock.calls, ...AdminAction.log.mock.calls]);
    expect(written).not.toContain('@');
    expect(written).not.toContain('Shop ');
  });
});

describe('nobody is emailed twice', () => {
  test('a double click sends one copy each', async () => {
    const answers = await Promise.all([send(), send()]);
    expect(emailed().sort()).toEqual(['live', 'steps', 'test']);
    const total = answers.map((a) => Number((/^Sent to (\d+)/.exec(a.message) || [0, 0])[1]));
    expect(total[0] + total[1]).toBe(3);
  });

  test('a second send on another day reaches only new shops, and says when the first went', async () => {
    expect((await send()).message).toBe('Sent to 3 shops.');
    expect(await launch.preview()).toMatchObject({
      canSend: false,
      message: 'Every approved partner shop has already had this email.',
      alreadySent: "Sent on 5 January to 3 shops. Only shops that haven't had it will be emailed.",
    });

    shops.push(shop('new', ['payout', 'test_order']));
    owners.new = ['n@x.test'];
    emailService.sendStoreLaunchAnnouncementEmail.mockClear();
    expect((await send(LATER)).message).toBe('Sent to 1 shop.');
    expect(emailed()).toEqual(['new']);
    expect((await launch.preview()).alreadySent)
      .toBe("Sent on 5 January to 3 shops and on 6 January to 1 shop. Only shops that haven't had it will be emailed.");
  });

  test('shops missed because alerts used the budget are named, and a second press emails only those', async () => {
    emailService.sendStoreLaunchAnnouncementEmail
      .mockResolvedValueOnce({ sent: 1, total: 1, suppressed: 0, results: [] })
      .mockResolvedValueOnce({ sent: 0, total: 1, suppressed: 1, results: [] })
      .mockRejectedValueOnce(new Error('the recipient t@x.test is suppressed'));
    expect((await send()).message)
      .toBe('Sent to 1 shop. Not reached: Shop steps, Shop test. Preview and send again to email only those.');
    expect(AdminAction.log).toHaveBeenCalledWith('admin-1', 'store_launch_announcement_result', 'stores', null, {
      sent_store_ids: ['live'], missed_store_ids: ['steps', 'test'],
    });
    expect(logged.join('\n')).not.toContain('@');

    emailService.sendStoreLaunchAnnouncementEmail.mockClear();
    expect((await send()).message).toBe('Sent to 2 shops.');
    expect(emailed()).toEqual(['steps', 'test']);
  });

  // Found by clicking through the real page: the send that answers last is
  // the one on the screen, and the missed shop may be in the other answer.
  test('two sends at once: neither answer hides a shop the other one missed', async () => {
    const works = emailService.sendStoreLaunchAnnouncementEmail.getMockImplementation();
    emailService.sendStoreLaunchAnnouncementEmail.mockImplementation(async (args) => {
      if (args.storeId === 'steps') throw new Error('mail server said no');
      return works(args);
    });
    const answers = await Promise.all([send(), send()]);

    for (const { message } of answers) {
      expect(message).toMatch(/Not reached: Shop steps|Preview again to check that every shop got it/);
    }
  });

  test('if a shop cannot be claimed it is not emailed, and is reported as missed', async () => {
    DailyJobRun.claim.mockRejectedValue(new Error('down'));
    expect((await send()).message).toMatch(/^Sent to 0 shops\. Not reached: Shop live, Shop steps, Shop test\./);
    expect(emailed()).toEqual([]);
  });
});

describe('the page request', () => {
  const context = { currentAdmin: { id: 'admin-1' } };

  test('a GET can preview but can never send, whatever it asks for', async () => {
    const out = await handleAnnouncement({ method: 'get', query: { announcement: 'preview' } }, context);
    expect(out.announcement.canSend).toBe(true);
    for (const request of [
      { method: 'get', query: { announcement: 'send' } },
      { method: 'get', query: {}, payload: { announcement: 'send' } },
    ]) {
      expect(await handleAnnouncement(request, context)).toBeNull();
    }
    expect(emailed()).toEqual([]);
  });

  test('a POST sends as the signed-in admin', async () => {
    const out = await handleAnnouncement({ method: 'post', payload: { announcement: 'send' } }, context);
    expect(out.announcement.message).toBe('Sent to 3 shops.');
    expect(AdminAction.logStrict.mock.calls[0][0]).toBe('admin-1');
  });

  test('a POST with no signed-in admin, or about something else, does nothing here', async () => {
    expect(await handleAnnouncement({ method: 'post', payload: { announcement: 'send' } }, {})).toBeNull();
    expect(await handleAnnouncement({ method: 'post', payload: {} }, context)).toBeNull();
    expect(await handleAnnouncement({ method: 'get', query: { storeId: 'x' } }, context)).toBeNull();
    expect(emailed()).toEqual([]);
  });
});
