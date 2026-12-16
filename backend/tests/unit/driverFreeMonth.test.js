'use strict';
/**
 * tests/unit/driverFreeMonth.test.js
 *
 * Free first month for drivers (founder, 2026-12-16; PR 1), with the
 * database mocked. The race and the money queries are proven on a real
 * database in tests/integration/driverFreeMonth.test.js.
 *  - activateDriverPlan keeps the plan's own price unless one is passed.
 *  - The grant is the R0 monthly plan with the FREE_TRIAL marker.
 *  - The off switch stops new grants; errors never escape.
 *  - Approval (both paths go through Admin.updateDriverStatus) grants it.
 *  - The profile answer carries free_month, and only approved drivers are
 *    checked.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const Subscription = require('../../src/models/Subscription');
const { PLANS, FREE_TRIAL_REFERENCE, NON_REVENUE_DRIVER_PLAN_REFERENCES } = require('../../src/utils/constants');
const { featureSwitches, KEYS } = require('../../src/services/featureSwitches');
const driverFreeMonth = require('../../src/services/driverFreeMonth');

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  jest.restoreAllMocks();
  pool.query.mockReset();
});

describe('activateDriverPlan price', () => {
  test('without a price it stores the plan price (webhook and test-mode calls unchanged)', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [{ id: 's1' }] }) };
    await Subscription.activateDriverPlan('d1', 'monthly', 'ref_paid', client);
    const insert = client.query.mock.calls[1];
    expect(insert[0]).toMatch(/INSERT INTO driver_subscriptions/);
    expect(insert[1]).toEqual(['d1', 'monthly', PLANS.monthly.price, null, expect.any(Date), 'ref_paid']);
  });

  test('a price of 0 is stored as 0', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [{ id: 's1' }] }) };
    await Subscription.activateDriverPlan('d1', 'monthly', FREE_TRIAL_REFERENCE, client, { price: 0 });
    expect(client.query.mock.calls[1][1][2]).toBe(0);
  });
});

describe('grantDriverFreeMonth (one transaction, driver row locked)', () => {
  function clientWith({ status = 'approved', history = false } = {}) {
    const client = {
      query: jest.fn(async (sql) => {
        if (/FROM drivers WHERE id=\$1 FOR UPDATE/.test(sql)) return { rows: status ? [{ status }] : [] };
        if (/SELECT 1 FROM driver_subscriptions/.test(sql)) return { rows: history ? [{ '?column?': 1 }] : [] };
        if (/INSERT INTO driver_subscriptions/.test(sql)) return { rows: [{ id: 'trial-1' }] };
        return { rows: [] };
      }),
    };
    jest.spyOn(Subscription, 'transaction').mockImplementation(async (fn) => fn(client));
    return client;
  }

  test('an approved driver with no history gets R0 monthly, unlimited, 30 days, FREE_TRIAL', async () => {
    const client = clientWith();
    const before = Date.now();
    const row = await Subscription.grantDriverFreeMonth('d1');
    expect(row).toEqual({ id: 'trial-1' });
    const sqls = client.query.mock.calls.map(([sql]) => sql);
    expect(sqls[0]).toMatch(/FOR UPDATE/);           // the lock comes first
    const [, params] = client.query.mock.calls.find(([sql]) => /INSERT INTO driver_subscriptions/.test(sql));
    expect(params.slice(0, 4)).toEqual(['d1', 'monthly', 0, null]);
    expect(params[5]).toBe('FREE_TRIAL');
    const days = (params[4].getTime() - before) / DAY;
    expect(days).toBeGreaterThan(29.99);
    expect(days).toBeLessThan(30.01);
  });

  test('any plan history (paid, expired, cancelled or a test grant): nothing', async () => {
    const client = clientWith({ history: true });
    expect(await Subscription.grantDriverFreeMonth('d1')).toBeNull();
    expect(client.query.mock.calls.some(([sql]) => /INSERT/.test(sql))).toBe(false);
  });

  test.each(['pending_documents', 'under_review', 'rejected', 'suspended'])('a %s driver: nothing', async (status) => {
    const client = clientWith({ status });
    expect(await Subscription.grantDriverFreeMonth('d1')).toBeNull();
    expect(client.query.mock.calls.some(([sql]) => /INSERT/.test(sql))).toBe(false);
  });

  test('an unknown driver: nothing', async () => {
    clientWith({ status: null });
    expect(await Subscription.grantDriverFreeMonth('nope')).toBeNull();
  });
});

describe('the off switch (FEATURE_DRIVER_FREE_MONTH=off)', () => {
  test('driver_free_month is a known switch with no refusal message', () => {
    expect(KEYS).toContain('driver_free_month');
    expect(driverFreeMonth.SWITCH_KEY).toBe('driver_free_month');
  });

  test('off: no grant is attempted', async () => {
    jest.spyOn(featureSwitches, 'isEnabled').mockResolvedValue(false);
    const grant = jest.spyOn(Subscription, 'grantDriverFreeMonth');
    expect(await driverFreeMonth.grantIfEligible('d1')).toBeNull();
    expect(grant).not.toHaveBeenCalled();
  });

  test('on: the grant runs', async () => {
    jest.spyOn(featureSwitches, 'isEnabled').mockResolvedValue(true);
    jest.spyOn(Subscription, 'grantDriverFreeMonth').mockResolvedValue({ id: 't', expires_at: new Date() });
    expect(await driverFreeMonth.grantIfEligible('d1')).toEqual(expect.objectContaining({ id: 't' }));
  });

  test('a failing grant never throws', async () => {
    jest.spyOn(featureSwitches, 'isEnabled').mockResolvedValue(true);
    jest.spyOn(Subscription, 'grantDriverFreeMonth').mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(driverFreeMonth.grantIfEligible('d1')).resolves.toBeNull();
  });
});

describe('approval grants it (Admin.updateDriverStatus, both approval paths)', () => {
  const Admin = require('../../src/models/Admin');

  test('approved: status written, then the grant', async () => {
    pool.query.mockResolvedValue({ rows: [] });
    const grant = jest.spyOn(driverFreeMonth, 'grantIfEligible').mockResolvedValue(null);
    await Admin.updateDriverStatus('d1', 'approved');
    expect(pool.query.mock.calls[0][0]).toMatch(/UPDATE drivers SET status=\$1/);
    expect(grant).toHaveBeenCalledWith('d1');
  });

  test.each(['rejected', 'under_review'])('%s: no grant', async (status) => {
    pool.query.mockResolvedValue({ rows: [] });
    const grant = jest.spyOn(driverFreeMonth, 'grantIfEligible');
    await Admin.updateDriverStatus('d1', status);
    expect(grant).not.toHaveBeenCalled();
  });
});

describe('the profile answer (GET /api/drivers/me)', () => {
  test('not approved: no plan query at all', async () => {
    const state = jest.spyOn(Subscription, 'getDriverFreeMonthState');
    expect(await driverFreeMonth.freeMonthForProfile({ id: 'd1', status: 'pending_documents' })).toBeNull();
    expect(state).not.toHaveBeenCalled();
  });

  test('free month running: its end date, no grant attempt', async () => {
    const ends = new Date(Date.now() + 10 * DAY);
    jest.spyOn(Subscription, 'getDriverFreeMonthState').mockResolvedValue({ hasHistory: true, freeMonthEndsAt: ends });
    const grant = jest.spyOn(Subscription, 'grantDriverFreeMonth');
    expect(await driverFreeMonth.freeMonthForProfile({ id: 'd1', status: 'approved' })).toEqual({ ends_at: ends.toISOString() });
    expect(grant).not.toHaveBeenCalled();
  });

  test('a past plan and no free month running: null, no grant attempt', async () => {
    jest.spyOn(Subscription, 'getDriverFreeMonthState').mockResolvedValue({ hasHistory: true, freeMonthEndsAt: null });
    const grant = jest.spyOn(Subscription, 'grantDriverFreeMonth');
    expect(await driverFreeMonth.freeMonthForProfile({ id: 'd1', status: 'approved' })).toBeNull();
    expect(grant).not.toHaveBeenCalled();
  });

  test('approved, no history (approved before this shipped): granted, end date returned', async () => {
    const ends = new Date(Date.now() + 30 * DAY);
    jest.spyOn(Subscription, 'getDriverFreeMonthState').mockResolvedValue({ hasHistory: false, freeMonthEndsAt: null });
    jest.spyOn(featureSwitches, 'isEnabled').mockResolvedValue(true);
    jest.spyOn(Subscription, 'grantDriverFreeMonth').mockResolvedValue({ id: 't', expires_at: ends });
    expect(await driverFreeMonth.freeMonthForProfile({ id: 'd1', status: 'approved' })).toEqual({ ends_at: ends.toISOString() });
  });

  test('a failing check never breaks the profile', async () => {
    jest.spyOn(Subscription, 'getDriverFreeMonthState').mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(driverFreeMonth.freeMonthForProfile({ id: 'd1', status: 'approved' })).resolves.toBeNull();
  });

  test('getProfile returns driver.free_month and never the password hash', async () => {
    const Driver = require('../../src/models/Driver');
    const DriverController = require('../../src/controllers/driverController');
    jest.spyOn(Driver, 'findById').mockResolvedValue({ id: 'd1', status: 'approved', password_hash: 'h' });
    jest.spyOn(Driver, 'getDocuments').mockResolvedValue([]);
    jest.spyOn(Subscription, 'getDriverFreeMonthState').mockResolvedValue({ hasHistory: true, freeMonthEndsAt: new Date('2027-01-15T10:00:00.000Z') });
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    await DriverController.getProfile({ userId: 'd1' }, res);
    const body = res.json.mock.calls[0][0];
    expect(body.driver.free_month).toEqual({ ends_at: '2027-01-15T10:00:00.000Z' });
    expect(body.driver).not.toHaveProperty('password_hash');
  });
});

describe('money: the markers that are never revenue', () => {
  test('both FREE_TRIAL and TEST_MODE_GRANT are excluded', () => {
    expect([...NON_REVENUE_DRIVER_PLAN_REFERENCES].sort()).toEqual(['FREE_TRIAL', 'TEST_MODE_GRANT']);
  });

  test('the grant never touches Paystack', async () => {
    const paystack = require('../../src/services/paystackService');
    const spies = Object.keys(paystack)
      .filter((k) => typeof paystack[k] === 'function')
      .map((k) => jest.spyOn(paystack, k));
    const client = { query: jest.fn(async (sql) => {
      if (/FOR UPDATE/.test(sql)) return { rows: [{ status: 'approved' }] };
      if (/INSERT/.test(sql)) return { rows: [{ id: 't' }] };
      return { rows: [] };
    }) };
    jest.spyOn(Subscription, 'transaction').mockImplementation(async (fn) => fn(client));
    await Subscription.grantDriverFreeMonth('d1');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    const tables = client.query.mock.calls.map(([sql]) => sql).join('\n');
    expect(tables).not.toMatch(/driver_wallets|payout|refund/i);
  });
});
