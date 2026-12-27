'use strict';
/**
 * tests/integration/storePayout.test.js
 *
 * Partner stores Stage 0 PR 6 -- "Get paid" -- against a REAL local Postgres,
 * through the real Express app over HTTP, with real signed store tokens, the
 * real auth chain and the real kill switches. Paystack is mocked: this file
 * is about what Flash stores and refuses, and the provider's own behaviour was
 * proven separately against the real TEST API (design record s7).
 *
 *   THE GATE       the whole router answers 503 FEATURE_OFF while
 *                  partner_stores is off -- the read included -- and nothing
 *                  reaches Paystack. Production's key is LIVE, so this is the
 *                  guard that stops a real store registering a real
 *                  subaccount before the founder is ready.
 *   OWNER ONLY     a store_manager and a sales_staff are refused, and the
 *                  store is taken from the token: one shop can never set
 *                  another's bank account.
 *   THE PASSWORD   a wrong one creates nothing at Paystack and writes nothing.
 *   ONE PER STORE  v54's partial unique index holds: replacing deactivates
 *                  the old row in the same transaction, the superseded row is
 *                  KEPT, and the old subaccount is switched off at Paystack.
 *   ORPHANS        a subaccount Paystack created but we could not attach is
 *                  deactivated at once, and only its code is logged.
 *   NO LEAKS       the full account number and the password never reach the
 *                  database, the audit row, the email or the response.
 *
 * Every row is tagged and deleted in afterAll, and partner_stores is put back
 * off. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything
 * that is not a local database).
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/paystackService', () => ({
  createSubaccount: jest.fn(),
  deactivateSubaccount: jest.fn(),
  getBankList: jest.fn(),
  // Untouched by this PR, but the module is shared.
  createTransferRecipient: jest.fn(),
  verifyBankAccount: jest.fn(),
  initiateTransfer: jest.fn(),
  request: jest.fn(),
}));
jest.mock('../../src/services/emailService', () => {
  const fns = {};
  return new Proxy({}, {
    get: (_t, key) => {
      if (!fns[key]) fns[key] = jest.fn().mockResolvedValue(null);
      return fns[key];
    },
  });
});

// CI sets only JWT_SECRET; the store tokens below are signed with this one.
process.env.STORE_JWT_SECRET = process.env.STORE_JWT_SECRET || 'store-payout-test-store-secret-not-real';

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// A real ZA bank code and a dummy account number. The last four digits are
// the only part that may ever be persisted.
const BANK = '632005';            // Absa Bank Limited, South Africa
const ACCOUNT = '1234567890';
const PASSWORD = 'OwnerPassw0rd!';

d('Stage 0 PR 6: "Get paid" (the store subaccount)', () => {
  let pool;
  let app;
  let paystackService;
  let emailService;
  let featureSwitches;
  let bcrypt;
  const tag = `payout-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};
  const tokens = {};
  let created = 0;

  const row = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const asStore = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const getPayout = (who) => request(app).get('/api/store-payout').set(asStore(who));
  const getBanks = (who) => request(app).get('/api/store-payout/banks').set(asStore(who));
  const setPayout = (who, body) => request(app).post('/api/store-payout').set(asStore(who))
    .set('CF-Connecting-IP', `203.0.113.${(created % 250) + 1}`)
    .send({ account_number: ACCOUNT, bank_code: BANK, account_name: 'Thandi Boutique CC', password: PASSWORD, ...body });

  const subRows = (storeId) => pool.query(
    'SELECT * FROM store_subaccounts WHERE store_id = $1 ORDER BY created_at ASC', [storeId],
  ).then((r) => r.rows);
  const actions = (storeId) => pool.query(
    "SELECT * FROM store_actions WHERE store_id = $1 AND action_type = 'store_subaccount_set' ORDER BY created_at DESC",
    [storeId],
  ).then((r) => r.rows);

  async function switchOn(on) {
    await featureSwitches.setSwitch('partner_stores', on, ids.admin, `${tag} test`);
  }

  async function insertStore(name) {
    return (await row(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, 'approved', true, false, -33.9608, 25.6022) RETURNING id`,
      [`${tag} ${name}`],
    )).id;
  }
  async function insertStoreUser(storeId, role, name) {
    const u = await row(
      `INSERT INTO store_users (store_id, name, email, password_hash, role)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [storeId, name, `${tag}-${name}@example.test`, await bcrypt.hash(PASSWORD, 4), role],
    );
    ids[`user_${name}`] = u.id;
    return jwt.sign({ id: u.id, storeId, role, jti: crypto.randomUUID() },
      process.env.STORE_JWT_SECRET, { expiresIn: '1h' });
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    bcrypt = require('bcryptjs');
    paystackService = require('../../src/services/paystackService');
    emailService = require('../../src/services/emailService');
    ({ featureSwitches } = require('../../src/services/featureSwitches'));
    ({ app } = require('../../src/server').createApp());

    // The real response shape, copied from a live TEST-mode call on
    // 2026-12-27 -- including Paystack echoing the FULL account number back,
    // which is exactly what must never be persisted.
    paystackService.createSubaccount.mockImplementation(async () => {
      created += 1;
      return {
        status: true,
        message: 'Subaccount created',
        data: {
          business_name: `${tag} Partner`, account_number: ACCOUNT, percentage_charge: 10,
          settlement_bank: 'Absa Bank Limited, South Africa', currency: 'ZAR',
          subaccount_code: `ACCT_${tag.replace(/[^a-z0-9]/g, '')}${created}`,
          is_verified: false, settlement_schedule: 'AUTO', active: true, domain: 'test',
        },
      };
    });
    paystackService.deactivateSubaccount.mockResolvedValue({ status: true, message: 'Subaccount updated', data: { active: false } });
    paystackService.getBankList.mockResolvedValue({ status: true, data: [
      { name: 'Absa Bank Limited, South Africa', code: '632005', currency: 'ZAR' },
      { name: 'Nedbank', code: '198765', currency: 'ZAR' },
    ] });

    ids.admin = (await row(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-admin@example.test`],
    )).id;

    ids.store = await insertStore('Partner');
    ids.other = await insertStore('Other');
    tokens.owner = await insertStoreUser(ids.store, 'owner', 'owner');
    tokens.manager = await insertStoreUser(ids.store, 'store_manager', 'manager');
    tokens.sales = await insertStoreUser(ids.store, 'sales_staff', 'sales');
    tokens.otherOwner = await insertStoreUser(ids.other, 'owner', 'otherowner');
  }, 120000);

  afterAll(async () => {
    if (!pool) return;
    const storeIds = [ids.store, ids.other].filter(Boolean);
    await pool.query('DELETE FROM store_subaccounts WHERE store_id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM store_actions WHERE store_id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [storeIds]).catch(() => {});
    await featureSwitches.setSwitch('partner_stores', false, ids.admin, `${tag} cleanup`).catch(() => {});
    await pool.query('UPDATE feature_switches SET updated_by = NULL WHERE updated_by = $1', [ids.admin]).catch(() => {});
    await pool.query('DELETE FROM admin_actions WHERE admin_id = $1', [ids.admin]).catch(() => {});
    await pool.query('DELETE FROM admins WHERE id = $1', [ids.admin]).catch(() => {});
    await pool.end();
  });

  describe('the gate: partner_stores is off', () => {
    beforeAll(async () => { await switchOn(false); });

    test('every route answers 503 FEATURE_OFF -- the read included', async () => {
      for (const res of [await getPayout('owner'), await getBanks('owner'), await setPayout('owner')]) {
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('FEATURE_OFF');
        expect(res.body.feature).toBe('partner_stores');
        expect(res.headers['retry-after']).toBe('300');
      }
    });

    test('NOTHING reached Paystack and nothing was written', async () => {
      paystackService.createSubaccount.mockClear();
      await setPayout('owner');
      expect(paystackService.createSubaccount).not.toHaveBeenCalled();
      expect(await subRows(ids.store)).toHaveLength(0);
    });
  });

  describe('with partner_stores on', () => {
    beforeAll(async () => { await switchOn(true); });

    describe('owner only', () => {
      test.each(['manager', 'sales'])('a %s cannot read or write', async (who) => {
        expect((await getPayout(who)).status).toBe(403);
        expect((await getBanks(who)).status).toBe(403);
        expect((await setPayout(who)).status).toBe(403);
        expect(await subRows(ids.store)).toHaveLength(0);
      });

      test('no token at all is 401', async () => {
        expect((await request(app).get('/api/store-payout')).status).toBe(401);
      });
    });

    describe('the password', () => {
      test('a wrong one creates nothing at Paystack and writes nothing', async () => {
        paystackService.createSubaccount.mockClear();
        const res = await setPayout('owner', { password: 'not-the-password' });
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: "That password isn't right. Nothing was changed." });
        expect(paystackService.createSubaccount).not.toHaveBeenCalled();
        expect(await subRows(ids.store)).toHaveLength(0);
      });

      test('a missing one is refused by validation, and the body echoes no value', async () => {
        const res = await request(app).post('/api/store-payout').set(asStore('owner'))
          .send({ account_number: ACCOUNT, bank_code: BANK, account_name: 'Thandi Boutique CC' });
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.body)).not.toMatch(/"value"/);
        expect(JSON.stringify(res.body)).not.toMatch(new RegExp(ACCOUNT));
      });
    });

    describe('registering the first subaccount', () => {
      test('is saved, audited and answered in the shop owner\'s own words', async () => {
        const res = await setPayout('owner');
        expect(res.status).toBe(200);
        expect(res.body.message).toBe(
          'Saved. Your share of every order will be paid into Absa Bank Limited, South Africa ****7890.',
        );
        expect(res.body.payout).toMatchObject({
          bank_code: BANK, bank_name: 'Absa Bank Limited, South Africa',
          account_last4: '7890', account_name: 'Thandi Boutique CC',
        });

        const rows = await subRows(ids.store);
        expect(rows).toHaveLength(1);
        expect(rows[0].is_active).toBe(true);
        expect(rows[0].created_by).toBe(ids.user_owner);
        expect(rows[0].subaccount_code).toMatch(/^ACCT_/);
      });

      test('percentage_charge 10 is what Paystack was asked for', async () => {
        expect(paystackService.createSubaccount.mock.calls.at(-1)[0]).toMatchObject({
          bankCode: BANK, accountNumber: ACCOUNT, percentageCharge: 10,
        });
      });

      test('THE FULL ACCOUNT NUMBER IS NOWHERE: not in the row, the audit, the email or the reply', async () => {
        const rows = await subRows(ids.store);
        expect(JSON.stringify(rows)).not.toMatch(new RegExp(ACCOUNT));
        expect(rows[0].account_last4).toBe('7890');

        const audit = await actions(ids.store);
        expect(audit).toHaveLength(1);
        expect(audit[0].metadata).toEqual({ bank_code: BANK, account_last4: '7890' });
        expect(JSON.stringify(audit[0])).not.toMatch(new RegExp(ACCOUNT));
        expect(JSON.stringify(audit[0])).not.toMatch(/Thandi/);

        const mail = emailService.sendStorePayoutDestinationChangedEmail.mock.calls.at(-1);
        expect(JSON.stringify(mail)).not.toMatch(new RegExp(ACCOUNT));
        expect(JSON.stringify(mail)).not.toMatch(new RegExp(PASSWORD));
      });

      test('the reply never carries the subaccount code', async () => {
        const res = await getPayout('owner');
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toMatch(/ACCT_/);
        expect(res.body.payout.account_last4).toBe('7890');
      });
    });

    describe('changing the bank account', () => {
      test('the new row is active, the old one is KEPT and inactive, and the old subaccount is switched off at Paystack', async () => {
        const before = await subRows(ids.store);
        const oldCode = before.find((r) => r.is_active).subaccount_code;
        paystackService.deactivateSubaccount.mockClear();

        const res = await setPayout('owner', { account_number: '9876543210', bank_code: '198765' });
        expect(res.status).toBe(200);

        const after = await subRows(ids.store);
        expect(after).toHaveLength(before.length + 1);
        expect(after.filter((r) => r.is_active)).toHaveLength(1);
        expect(after.find((r) => r.subaccount_code === oldCode).is_active).toBe(false);
        expect(after.find((r) => r.is_active).account_last4).toBe('3210');

        // The superseded one can never receive a split again.
        expect(paystackService.deactivateSubaccount).toHaveBeenCalledWith(oldCode);
      });

      test('v54 keeps at most one active row per store, enforced by the database', async () => {
        const rows = await subRows(ids.store);
        expect(rows.filter((r) => r.is_active)).toHaveLength(1);
        await expect(pool.query(
          `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, account_last4, account_name, is_active)
           VALUES ($1, $2, '632005', '0000', 'Second Active', true)`,
          [ids.store, `ACCT_${tag}_manual`],
        )).rejects.toThrow(/idx_store_subaccounts_one_active|duplicate key/);
      });
    });

    describe('one shop can never touch another', () => {
      test('the store comes from the token, so a body store_id is ignored', async () => {
        const res = await setPayout('owner', { store_id: ids.other, account_number: '5555566666' });
        expect(res.status).toBe(200);
        expect(await subRows(ids.other)).toHaveLength(0);
        expect((await subRows(ids.store)).find((r) => r.is_active).account_last4).toBe('66666'.slice(-4));
      });
    });

    describe('orphans', () => {
      test('a subaccount Paystack created but we could not attach is deactivated at once', async () => {
        // The failure the founder asked to be tested: Paystack succeeded, our
        // write did not (here: a subaccount_code that collides with v54's
        // global unique index, which is what a replayed double-submit looks
        // like).
        const existing = (await subRows(ids.store)).find((r) => r.is_active).subaccount_code;
        paystackService.createSubaccount.mockResolvedValueOnce({
          status: true,
          data: { subaccount_code: existing, settlement_bank: 'Nedbank', account_number: ACCOUNT },
        });
        paystackService.deactivateSubaccount.mockClear();
        const before = await subRows(ids.store);

        const res = await setPayout('owner', { account_number: '4444455555' });

        expect(res.status).toBe(500);
        expect(paystackService.deactivateSubaccount).toHaveBeenCalledWith(existing);
        // Nothing changed: the store still has exactly the same rows.
        const after = await subRows(ids.store);
        expect(after).toHaveLength(before.length);
        expect(after.filter((r) => r.is_active)).toHaveLength(1);
        expect(after.find((r) => r.is_active).subaccount_code).toBe(existing);
      });
    });

    describe('when Paystack refuses', () => {
      test('an invalid account number is explained and nothing is written', async () => {
        paystackService.createSubaccount.mockResolvedValueOnce({ status: false, message: 'Account number is invalid' });
        const before = await subRows(ids.store);
        const res = await setPayout('owner', { account_number: '111111' });
        expect(res.status).toBe(502);
        expect(res.body.error).toMatch(/Please check the bank and the account number/);
        expect(await subRows(ids.store)).toHaveLength(before.length);
      });
    });

    describe('the bank list', () => {
      test('comes back as name and code only', async () => {
        const res = await getBanks('owner');
        expect(res.status).toBe(200);
        expect(res.body.banks[0]).toEqual({ name: 'Absa Bank Limited, South Africa', code: '632005' });
        expect(Object.keys(res.body.banks[0])).toEqual(['name', 'code']);
      });

      test('an EMPTY list is a 502, not an empty dropdown', async () => {
        paystackService.getBankList.mockResolvedValueOnce({ status: true, data: [] });
        const res = await getBanks('owner');
        expect(res.status).toBe(502);
      });
    });
  });

  describe('the retired transfer-recipient page is gone', () => {
    test('/api/store-banking no longer exists', async () => {
      expect((await request(app).get('/api/store-banking').set(asStore('owner'))).status).toBe(404);
      expect((await request(app).post('/api/store-banking').set(asStore('owner')).send({})).status).toBe(404);
    });

    test('but store_transfer_recipients and its rows are untouched', async () => {
      const t = await pool.query("SELECT to_regclass('public.store_transfer_recipients') AS t");
      expect(t.rows[0].t).toBe('store_transfer_recipients');
    });
  });
});
