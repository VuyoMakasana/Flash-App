'use strict';
/**
 * tests/integration/storeWeeklyEmail.test.js -- Stage 0 PR 14.
 *
 * The Monday shop email and the launch announcement against a REAL local
 * Postgres, down to the HTTP body that would be posted to Resend (fetch is
 * mocked; nothing leaves this machine). What only a real database can prove:
 *
 *   THE WEEK     an order at 21:59 UTC on Sunday is in last week, one at
 *                22:00 UTC is already Monday in South Africa and is not.
 *   THE PEOPLE   active owner, store manager and finance logins get the
 *                figures. Sales staff, switched-off logins and
 *                stores.owner_email never do.
 *   THE CLAIMS   daily_job_runs really does stop a second copy, for two runs
 *                at once and for two presses of the announcement button.
 *   THE SHOPS    Flash's own shop, a suspended shop and an application are
 *                left out by the real query.
 *
 * Dates are far in the future so no other suite's markers can be touched, and
 * every row this file writes is deleted in afterAll. Skipped without
 * DATABASE_URL.
 */
const crypto = require('crypto');

const SAVED_RESEND_KEY = process.env.RESEND_API_KEY;
process.env.RESEND_API_KEY = 're_test_key_for_integration_tests';

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// Monday 6 January 2031, 08:00 SAST. Last week: 30 December 2030 - 5 January.
const MONDAY = new Date('2031-01-06T06:00:00.000Z');
const TODAY = '2031-01-06';

d('the Monday shop email and the launch announcement (local Postgres)', () => {
  let pool;
  let emailService;
  let weekly;
  let launch;
  let partnerStores;
  let DailyJobRun;
  let savedBudget;
  const savedFetch = global.fetch;
  const tag = `weekly-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};

  const row = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const address = (name) => `${tag}-${name}@example.test`;
  const posted = () => global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
  /** Only this file's own mail: another suite's leftover shop must not fail it. */
  const mine = () => posted().filter((m) => m.to[0].startsWith(tag));

  async function insertStore(name, { status = 'approved', active = true, flash = false } = {}) {
    return (await row(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, owner_email)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [`${tag} ${name}`, status, active, flash, address(`${name}-owneremail`)],
    )).id;
  }
  const insertUser = (storeId, role, name, active = true) => pool.query(
    `INSERT INTO store_users (store_id, name, email, password_hash, role, is_active)
     VALUES ($1, $2, $3, 'x', $4, $5)`,
    [storeId, name, address(name), role, active],
  );
  async function insertOrder(storeId, createdAt, { subtotal = 100, rate = 0.1, status = 'paid', isReturn = false } = {}) {
    await pool.query(
      `INSERT INTO orders (
         order_number, user_id, status, delivery_mode, time_slot, subtotal, delivery_fee, total, driver_payout,
         store_id, payment_method, payment_status, is_return_order, store_commission, commission_rate_applied,
         pickup_address, dropoff_address, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, created_at)
       VALUES ($1, $2, 'delivered', 'fleet', 'asap', $3, 90, $4, 67.50, $5, 'card', $6, $7, $8, $9,
         '12 Pickup Street', '99 Customer Road', -33.96, 25.60, -33.95, 25.61, $10)`,
      [`${tag}-${crypto.randomBytes(3).toString('hex')}`, ids.customer, subtotal, subtotal + 90, storeId,
        status, isReturn, subtotal * rate, rate, createdAt],
    );
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    emailService = require('../../src/services/emailService');
    weekly = require('../../src/services/storeWeeklyEmailService');
    launch = require('../../src/services/storeLaunchAnnouncement');
    partnerStores = require('../../src/services/partnerStores');
    DailyJobRun = require('../../src/models/DailyJobRun');

    savedBudget = await row('SELECT sast_date::text AS d, sent, suppressed FROM public.alert_email_budget');
    ids.customer = (await row(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [tag, address('customer')],
    )).id;
    ids.admin = (await row(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [tag, address('admin')],
    )).id;

    ids.main = await insertStore('main');
    ids.other = await insertStore('other');
    ids.flash = await insertStore('flash', { flash: true });
    ids.suspended = await insertStore('suspended', { status: 'suspended', active: false });
    ids.pending = await insertStore('pending', { status: 'pending', active: false });

    await insertUser(ids.main, 'owner', 'owner');
    await insertUser(ids.main, 'store_manager', 'manager');
    await insertUser(ids.main, 'finance', 'finance');
    await insertUser(ids.main, 'sales_staff', 'sales');
    await insertUser(ids.main, 'finance', 'leaver', false);
    for (const name of ['other', 'flash', 'suspended', 'pending']) await insertUser(ids[name], 'owner', `${name}-owner`);

    // The two edges of the SAST week, then things that must not count.
    await insertOrder(ids.main, '2030-12-29 22:00:00', { subtotal: 100 }); // Monday 00:00 SAST: in
    await insertOrder(ids.main, '2031-01-05 21:59:00', { subtotal: 200 }); // Sunday 23:59 SAST: in
    await insertOrder(ids.main, '2030-12-29 21:59:00', { subtotal: 1000 }); // Sunday before: out
    await insertOrder(ids.main, '2031-01-05 22:00:00', { subtotal: 2000 }); // this Monday: out
    await insertOrder(ids.main, '2031-01-02 10:00:00', { subtotal: 4000, status: 'refunded' });
    await insertOrder(ids.main, '2031-01-02 10:00:00', { subtotal: 0, isReturn: true });
    // `other` sold at two different rates, so no one percentage is true.
    await insertOrder(ids.other, '2031-01-02 10:00:00', { subtotal: 100, rate: 0.1 });
    await insertOrder(ids.other, '2031-01-03 10:00:00', { subtotal: 100, rate: 0.2 });
    for (const name of ['flash', 'suspended', 'pending']) await insertOrder(ids[name], '2031-01-02 10:00:00');
  }, 120000);

  const clearMarkers = () => pool.query(
    `DELETE FROM public.daily_job_runs
      WHERE starts_with(job_name, 'store-weekly-email:') AND sast_date >= '2031-01-01'
         OR (starts_with(job_name, 'store-launch-announcement:')
             AND substr(job_name, length('store-launch-announcement:') + 1) = ANY($1::text[]))`,
    [Object.values(ids).map(String)],
  );

  beforeEach(async () => {
    global.fetch = jest.fn().mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ id: 'm' }) }));
    for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation(() => {});
    jest.spyOn(partnerStores, 'partnerStoresLive').mockResolvedValue(true);
    emailService.resetAlertEmailBudget();
    await pool.query('DELETE FROM public.alert_email_budget');
    await clearMarkers();
  });
  afterEach(() => { jest.restoreAllMocks(); global.fetch = savedFetch; });

  afterAll(async () => {
    if (!pool) return;
    const stores = [ids.main, ids.other, ids.flash, ids.suspended, ids.pending].filter(Boolean);
    await clearMarkers().catch(() => {});
    await pool.query('DELETE FROM public.alert_email_budget').catch(() => {});
    if (savedBudget) {
      await pool.query(
        'INSERT INTO public.alert_email_budget (id, sast_date, sent, suppressed) VALUES (true, $1, $2, $3)',
        [savedBudget.d, savedBudget.sent, savedBudget.suppressed],
      ).catch(() => {});
    }
    await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [ids.admin]).catch(() => {});
    await pool.query('DELETE FROM store_refund_recoveries WHERE store_id = ANY($1::uuid[])', [stores]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE store_id = ANY($1::uuid[])', [stores]).catch(() => {});
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [stores]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [stores]).catch(() => {});
    await pool.query('DELETE FROM admins WHERE id = $1', [ids.admin]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [ids.customer]).catch(() => {});
    if (SAVED_RESEND_KEY === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = SAVED_RESEND_KEY;
    emailService.resetAlertEmailBudget();
    await pool.end().catch(() => {});
  });

  describe('the weekly email', () => {
    test('the right people, the right week, the right figures', async () => {
      const out = await weekly.run({ now: MONDAY });
      expect(out.sent).toEqual(expect.arrayContaining([ids.main, ids.other]));

      const main = mine().filter((m) => m.text.includes(`${tag} main`));
      expect(main.map((m) => m.to[0]).sort()).toEqual([address('finance'), address('manager'), address('owner')]);
      expect(main[0].subject).toBe('Your Flash week: 30 December \u2013 5 January');
      // 100 + 200 only: both edges in, both neighbours out, no refund, no return.
      expect(main[0].text).toMatch(/Orders +2\n/);
      expect(main[0].text).toMatch(/Item sales +R300\.00\n/);
      expect(main[0].text).toMatch(/Flash's commission \(10%\) +\u2212R30\.00\n/);
      expect(main[0].text).toMatch(/Your share +R270\.00\n/);
    });

    test('two rates in one week: the amount is right and no percentage is claimed', async () => {
      await weekly.run({ now: MONDAY });
      const [other] = mine().filter((m) => m.text.includes(`${tag} other`));
      expect(other.text).toMatch(/Flash's commission +\u2212R30\.00\n/);
      expect(other.text).not.toContain('%');
    });

    test('Flash\'s own shop, a suspended shop and an application get nothing', async () => {
      const out = await weekly.run({ now: MONDAY });
      for (const name of ['flash', 'suspended', 'pending']) {
        expect(out.sent).not.toContain(ids[name]);
        expect(mine().some((m) => m.text.includes(`${tag} ${name}`))).toBe(false);
      }
    });

    test('two instances at once, then a restart: one copy each', async () => {
      await Promise.all([weekly.run({ now: MONDAY }), weekly.run({ now: MONDAY })]);
      await weekly.run({ now: new Date('2031-01-06T12:00:00Z') });
      expect(mine().map((m) => m.to[0]).sort()).toEqual(
        ['finance', 'manager', 'other-owner', 'owner'].map(address).sort(),
      );
    });

    // 40 sent leaves 20, so even the shop with one address would eat into the
    // headroom. (At 39 that shop is emailed: it leaves exactly 20.)
    test('low budget: skipped, and recorded where the digest reads it', async () => {
      const budget = jest.spyOn(emailService, 'alertEmailBudgetToday').mockResolvedValue({ sent: 40, limit: 60 });
      const out = await weekly.run({ now: MONDAY });
      expect(mine()).toEqual([]);
      expect(out.skipped).toEqual(expect.arrayContaining([ids.main, ids.other]));
      const outcomes = await weekly.outcomesFor(TODAY);
      expect(outcomes).toEqual({ sent: 0, skipped: out.skipped.length });

      budget.mockRestore();
      const skipped = await DailyJobRun.listByPrefix(weekly.SKIPPED_PREFIX, { sastDate: TODAY });
      expect(skipped.map((r) => r.key).sort()).toEqual([...out.skipped].sort());
    });

    test('a refund recorded as owed that week is in the email', async () => {
      const order = await row(`SELECT id FROM orders WHERE store_id = $1 LIMIT 1`, [ids.main]);
      await pool.query(
        `INSERT INTO store_refund_recoveries (order_id, store_id, amount, cause, status, created_at)
         VALUES ($1, $2, 120, 'refund', 'owed', '2031-01-05T21:59:00Z'),
                ($1, $2, 555, 'refund', 'owed', '2031-01-05T22:00:00Z')`,
        [order.id, ids.main],
      );
      await weekly.run({ now: MONDAY });
      const [main] = mine().filter((m) => m.text.includes(`${tag} main`));
      expect(main.text).toContain('Owed to Flash: R120.00.');
    });
  });

  describe('the launch announcement', () => {
    const send = () => launch.send({ adminId: ids.admin });
    const toMine = () => mine().map((m) => m.to[0]).sort();

    test('owners only, in the version that is true, with an audit row', async () => {
      const out = await send();
      expect(out.message).toMatch(/^Sent to \d+ shops\.$/);
      expect(toMine()).toEqual([address('other-owner'), address('owner')]);
      const [mail] = mine();
      expect(mail.subject).toBe("Flash has opened partner shops: what's left for yours");
      expect(mail.text).toContain('something to finish: where to collect from, where you get paid, '
        + 'the partner agreement, at least 3 items for sale.');

      const audit = (await pool.query(
        'SELECT action_type, target_id, metadata FROM admin_actions WHERE admin_id = $1 ORDER BY created_at', [ids.admin],
      )).rows;
      expect(audit.map((a) => a.action_type)).toEqual([launch.ACTION_SENDING, launch.ACTION_RESULT]);
      expect(audit[1].metadata.sent_store_ids).toEqual(expect.arrayContaining([ids.main, ids.other]));
      expect(JSON.stringify(audit)).not.toContain('@');
    });

    test('two presses at once, then a third: one copy per owner', async () => {
      await Promise.all([send(), send()]);
      await send();
      expect(toMine()).toEqual([address('other-owner'), address('owner')]);
    });

    test('while the switch is off nothing is sent, claimed or recorded', async () => {
      await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [ids.admin]);
      partnerStores.partnerStoresLive.mockResolvedValue(false);
      expect((await send()).message).toBe('Partner shops are still switched off, so this email would be false.');
      expect(posted()).toEqual([]);
      expect(await DailyJobRun.listByPrefix(`${launch.MARKER_PREFIX}${ids.main}`)).toEqual([]);
      expect(await row('SELECT count(*)::int AS n FROM admin_actions WHERE admin_id = $1', [ids.admin])).toEqual({ n: 0 });
    });
  });

  test('listByPrefix treats _ and % as letters, not wildcards', async () => {
    await pool.query(
      `INSERT INTO public.daily_job_runs (job_name, sast_date)
       VALUES ('store-weekly-email:t_st:a', '2031-02-01'), ('store-weekly-email:test:b', '2031-02-01')`,
    );
    expect(await DailyJobRun.listByPrefix('store-weekly-email:t_st:')).toEqual([{ key: 'a', sastDate: '2031-02-01' }]);
    expect(await DailyJobRun.listByPrefix('store-weekly-email:%')).toEqual([]);
  });
});
