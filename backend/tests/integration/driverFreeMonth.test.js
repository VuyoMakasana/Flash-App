'use strict';
/**
 * tests/integration/driverFreeMonth.test.js
 *
 * Free first month for drivers (founder, 2026-12-16; PR 1), against a REAL
 * local Postgres: the row lock and the money queries are the guarantees, so
 * they run for real here.
 *  - Approval grants one R0, 30-day, unlimited monthly plan (FREE_TRIAL).
 *  - A second approval, and many grants at the same moment, still leave one.
 *  - An already-approved driver with no history gets exactly one on profile
 *    load; a driver with any past plan, or not approved, gets none.
 *  - With FEATURE_DRIVER_FREE_MONTH=off nothing new is granted and a running
 *    free month is untouched.
 *  - Revenue and paying-subscriber figures ignore FREE_TRIAL and
 *    TEST_MODE_GRANT rows; only a real paid plan counts.
 *  - A free month never blocks account deletion; a paid plan still does.
 * Rows are tagged and deleted in afterAll. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

d('free first month (real database)', () => {
  let pool;
  let Admin;
  let Driver;
  let Subscription;
  let driverFreeMonth;
  const tag = `dfm-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  let n = 0;
  const created = [];

  async function newDriver(status = 'pending_documents') {
    n += 1;
    const { rows } = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status)
       VALUES ($1, $2, 'x', $3) RETURNING id`,
      [`${tag} ${n}`, `${tag}-${n}@example.test`, status],
    );
    created.push(rows[0].id);
    return rows[0].id;
  }

  const subsOf = async (driverId) => (await pool.query(
    'SELECT * FROM driver_subscriptions WHERE driver_id = $1 ORDER BY created_at', [driverId],
  )).rows;

  async function addPlan(driverId, { reference, price = 350, expiresInDays = 30, status = 'active' }) {
    await pool.query(
      `INSERT INTO driver_subscriptions (driver_id, plan_type, price, deliveries_limit, expires_at, status, paystack_reference)
       VALUES ($1, 'monthly', $2, NULL, NOW() + ($3 || ' days')::interval, $4, $5)`,
      [driverId, price, String(expiresInDays), status, reference],
    );
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Admin = require('../../src/models/Admin');
    Driver = require('../../src/models/Driver');
    Subscription = require('../../src/models/Subscription');
    driverFreeMonth = require('../../src/services/driverFreeMonth');
  });

  afterAll(async () => {
    if (!pool) return;
    // By id: account deletion renames the email. driver_subscriptions rows
    // go with their driver (ON DELETE CASCADE).
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])', [created]);
    await pool.query('DELETE FROM drivers WHERE id = ANY($1::uuid[])', [created]);
  });

  afterEach(() => { delete process.env.FEATURE_DRIVER_FREE_MONTH; });

  test('approval grants one R0, 30-day, unlimited monthly plan marked FREE_TRIAL', async () => {
    const id = await newDriver();
    const before = Date.now();
    await Admin.updateDriverStatus(id, 'approved');

    const subs = await subsOf(id);
    expect(subs).toHaveLength(1);
    const [s] = subs;
    expect(s.plan_type).toBe('monthly');
    expect(Number(s.price)).toBe(0);
    expect(s.deliveries_limit).toBeNull();
    expect(s.status).toBe('active');
    expect(s.paystack_reference).toBe('FREE_TRIAL');
    const days = (new Date(s.expires_at).getTime() - before) / DAY;
    expect(days).toBeGreaterThan(29.99);
    expect(days).toBeLessThan(30.01);
  });

  test('a second approval leaves exactly one free month', async () => {
    const id = await newDriver();
    await Admin.updateDriverStatus(id, 'approved');
    await Admin.updateDriverStatus(id, 'approved');
    expect(await subsOf(id)).toHaveLength(1);
  });

  test('ten grants at the same moment (approvals and app opens) create exactly one', async () => {
    const id = await newDriver('approved');
    const results = await Promise.all([
      ...Array.from({ length: 5 }, () => Subscription.grantDriverFreeMonth(id)),
      ...Array.from({ length: 5 }, () => driverFreeMonth.freeMonthForProfile({ id, status: 'approved' })),
    ]);
    expect(await subsOf(id)).toHaveLength(1);
    expect(results.slice(0, 5).filter(Boolean)).toHaveLength(1);
    // Every profile answer that ran after the grant shows the same end date.
    const ends = (await subsOf(id))[0].expires_at.toISOString();
    for (const r of results.slice(5).filter(Boolean)) expect(r).toEqual({ ends_at: ends });
  });

  test('already approved with no history: exactly one, from the profile load', async () => {
    const id = await newDriver('approved');
    const first = await driverFreeMonth.freeMonthForProfile({ id, status: 'approved' });
    const second = await driverFreeMonth.freeMonthForProfile({ id, status: 'approved' });
    const subs = await subsOf(id);
    expect(subs).toHaveLength(1);
    expect(first).toEqual({ ends_at: subs[0].expires_at.toISOString() });
    expect(second).toEqual(first);
  });

  test.each([
    ['an expired paid plan', { reference: 'flash_paid_old', expiresInDays: -5, status: 'expired' }],
    ['a cancelled paid plan', { reference: 'flash_paid_c', expiresInDays: -1, status: 'expired' }],
    ['a DRIVER_TEST_MODE grant', { reference: 'TEST_MODE_GRANT' }],
    ['a running paid plan', { reference: 'flash_paid_now' }],
  ])('a driver with %s gets no free month', async (_label, plan) => {
    const id = await newDriver('approved');
    await addPlan(id, plan);
    await Admin.updateDriverStatus(id, 'approved');
    expect(await driverFreeMonth.freeMonthForProfile({ id, status: 'approved' })).toBeNull();
    const subs = await subsOf(id);
    expect(subs).toHaveLength(1);
    expect(subs[0].paystack_reference).toBe(plan.reference);
  });

  test.each(['pending_documents', 'under_review', 'rejected'])('a %s driver gets none', async (status) => {
    const id = await newDriver(status);
    await Admin.updateDriverStatus(id, status);
    expect(await Subscription.grantDriverFreeMonth(id)).toBeNull();
    expect(await subsOf(id)).toHaveLength(0);
  });

  test('switch off: no new free months; a running one is untouched and still shown', async () => {
    const running = await newDriver();
    await Admin.updateDriverStatus(running, 'approved');
    const runningSub = (await subsOf(running))[0];

    process.env.FEATURE_DRIVER_FREE_MONTH = 'off';
    const id = await newDriver();
    await Admin.updateDriverStatus(id, 'approved');
    expect(await driverFreeMonth.freeMonthForProfile({ id, status: 'approved' })).toBeNull();
    expect(await subsOf(id)).toHaveLength(0);

    const after = await subsOf(running);
    expect(after).toHaveLength(1);
    expect(after[0].expires_at.toISOString()).toBe(runningSub.expires_at.toISOString());
    expect(await driverFreeMonth.freeMonthForProfile({ id: running, status: 'approved' }))
      .toEqual({ ends_at: runningSub.expires_at.toISOString() });

    // Back on: the driver approved while it was off gets theirs on profile load.
    delete process.env.FEATURE_DRIVER_FREE_MONTH;
    expect(await driverFreeMonth.freeMonthForProfile({ id, status: 'approved' })).not.toBeNull();
    expect(await subsOf(id)).toHaveLength(1);
  });

  test('revenue and paying subscribers ignore FREE_TRIAL and TEST_MODE_GRANT; a real plan counts', async () => {
    const today = async () => {
      const trend = await Admin.getDailyTrends(1);
      return trend[trend.length - 1].revenue;
    };
    const f0 = await Admin.getFinancials();
    const t0 = await today();

    const trial = await newDriver();
    await Admin.updateDriverStatus(trial, 'approved');                 // FREE_TRIAL, R0
    const tester = await newDriver('approved');
    await addPlan(tester, { reference: 'TEST_MODE_GRANT', price: 350 }); // never charged

    const f1 = await Admin.getFinancials();
    expect(f1.flashRevenue.driverSubscriptions).toBe(f0.flashRevenue.driverSubscriptions);
    expect(f1.driverSubscriptionProduct.revenue).toBe(f0.driverSubscriptionProduct.revenue);
    expect(f1.driverSubscriptionProduct.activeSubscribers).toBe(f0.driverSubscriptionProduct.activeSubscribers);
    expect(f1.driverSubscriptionProduct.onFreeMonth).toBe(f0.driverSubscriptionProduct.onFreeMonth + 1);
    expect(await today()).toBe(t0);

    const payer = await newDriver('approved');
    await addPlan(payer, { reference: `flash_paid_${tag}`, price: 350 });
    const f2 = await Admin.getFinancials();
    expect(f2.flashRevenue.driverSubscriptions).toBe(f0.flashRevenue.driverSubscriptions + 350);
    expect(f2.driverSubscriptionProduct.activeSubscribers).toBe(f0.driverSubscriptionProduct.activeSubscribers + 1);
    expect(await today()).toBe(t0 + 350);

    // A legacy row with no reference still counts as a subscriber (as before
    // this change) and, as before, not as revenue.
    const legacy = await newDriver('approved');
    await addPlan(legacy, { reference: null });
    const f3 = await Admin.getFinancials();
    expect(f3.driverSubscriptionProduct.activeSubscribers).toBe(f0.driverSubscriptionProduct.activeSubscribers + 2);
    expect(f3.flashRevenue.driverSubscriptions).toBe(f0.flashRevenue.driverSubscriptions + 350);
  });

  test('a free month never blocks account deletion; a paid plan still does', async () => {
    const onTrial = await newDriver();
    await Admin.updateDriverStatus(onTrial, 'approved');
    await expect(Driver.deleteAccount(onTrial)).resolves.not.toThrow();
    const gone = (await pool.query('SELECT name FROM drivers WHERE id = $1', [onTrial])).rows[0];
    expect(gone.name).toBe('Deleted Driver');

    const payer = await newDriver('approved');
    await addPlan(payer, { reference: `flash_paid_del_${tag}` });
    await expect(Driver.deleteAccount(payer)).rejects.toThrow('ACTIVE_SUBSCRIPTION');
  });
});
