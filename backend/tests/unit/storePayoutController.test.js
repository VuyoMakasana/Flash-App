'use strict';
/**
 * tests/unit/storePayoutController.test.js
 *
 * Partner stores Stage 0 PR 6 -- "Get paid": the store's own Paystack
 * subaccount. Five properties, all of them upstream of a shop's income:
 *
 *   1. percentage_charge is 10 at creation -- the fallback that fails in the
 *      store's favour if PR 7 ever routes a payment without a per-order
 *      transaction_charge (proven on the real test API: the store would be
 *      overpaid, never short-paid).
 *   2. The password is checked BEFORE anything is created at Paystack, and a
 *      wrong one creates nothing anywhere.
 *   3. An orphan is never left live: if Paystack creates the subaccount but
 *      our row cannot be written -- including when a double-submit loses the
 *      race for v54's one-active-row index -- the new subaccount is switched
 *      off at Paystack at once, and only its code is logged.
 *   4. A replaced subaccount is switched off at Paystack too, AFTER the new
 *      row is committed, so a store is never left with nothing active.
 *   5. Only the last four digits are persisted, audited or returned. The full
 *      account number and the password never appear in a log line, an audit
 *      row, an email or a response. tests/unit/storePayoutNoLeak.test.js
 *      proves the same for the logger, Sentry and the error handler.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/StoreSubaccount', () => ({
  getActiveForStore: jest.fn(),
  getSupersededCode: jest.fn(),
  replaceForStore: jest.fn(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
jest.mock('../../src/services/paystackService', () => ({
  createSubaccount: jest.fn(),
  deactivateSubaccount: jest.fn(),
  getBankList: jest.fn(),
}));
jest.mock('../../src/services/emailService', () => ({
  sendStorePayoutDestinationChangedEmail: jest.fn().mockResolvedValue(null),
}));
jest.mock('bcryptjs', () => ({ compare: jest.fn() }));

const bcrypt = require('bcryptjs');
const db = require('../../src/config/database');
const StoreSubaccount = require('../../src/models/StoreSubaccount');
const StoreAction = require('../../src/models/StoreAction');
const paystackService = require('../../src/services/paystackService');
const { sendStorePayoutDestinationChangedEmail } = require('../../src/services/emailService');
const StorePayoutController = require('../../src/controllers/storePayoutController');

const STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER = 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu';
const ACCOUNT = '1234567890';
const PASSWORD = 'the-owners-password';

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}
const mockReq = (body = {}) => ({
  storeId: STORE, storeUserId: USER, params: {}, query: {},
  body: { account_number: ACCOUNT, bank_code: '632005', account_name: 'Thandi Boutique CC', password: PASSWORD, ...body },
});

const savedRow = (over = {}) => ({
  id: 'ssssssss-ssss-4sss-8sss-ssssssssssss',
  bank_name: 'Absa Bank Limited, South Africa', bank_code: '632005',
  account_last4: '7890', account_name: 'Thandi Boutique CC', ...over,
});

// The real response shape, copied from a live TEST-mode call on 2026-12-27 --
// including Paystack echoing the FULL account number back.
const paystackCreated = (code = 'ACCT_zpk74jasun7ujmk') => ({
  status: true,
  message: 'Subaccount created',
  data: {
    business_name: 'Thandi Boutique', account_number: ACCOUNT, percentage_charge: 10,
    settlement_bank: 'Absa Bank Limited, South Africa', currency: 'ZAR',
    subaccount_code: code, is_verified: false, settlement_schedule: 'AUTO',
    active: true, domain: 'test', id: 2985094,
  },
});

let logs;
beforeEach(() => {
  jest.clearAllMocks();
  logs = [];
  jest.spyOn(console, 'error').mockImplementation((...a) => logs.push(a.join(' ')));
  jest.spyOn(console, 'warn').mockImplementation((...a) => logs.push(a.join(' ')));
  // The owner lookup is the controller's first query.
  db.query.mockResolvedValue({ rows: [{
    password_hash: '$2a$10$hash', email: 'owner@example.test',
    owner_name: 'Thandi', store_name: 'Thandi Boutique',
  }] });
  bcrypt.compare.mockResolvedValue(true);
  StoreSubaccount.getSupersededCode.mockResolvedValue(null);
  StoreSubaccount.replaceForStore.mockResolvedValue(savedRow());
  paystackService.createSubaccount.mockResolvedValue(paystackCreated());
  paystackService.deactivateSubaccount.mockResolvedValue({ status: true });
});
afterEach(() => jest.restoreAllMocks());

describe('what is sent to Paystack', () => {
  test('percentage_charge is 10 -- the fallback that fails in the store\'s favour', async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    expect(paystackService.createSubaccount).toHaveBeenCalledWith({
      businessName: 'Thandi Boutique',
      bankCode: '632005',
      accountNumber: ACCOUNT,
      percentageCharge: 10,
    });
    expect(StorePayoutController.FALLBACK_PERCENTAGE_CHARGE).toBe(10);
  });

  test("the store's own name is the business name, so the founder can recognise it", async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    expect(paystackService.createSubaccount.mock.calls[0][0].businessName).toBe('Thandi Boutique');
  });
});

describe('the password is the gate', () => {
  test('a wrong password creates nothing at Paystack and writes nothing', async () => {
    bcrypt.compare.mockResolvedValue(false);
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0]).toEqual({ error: "That password isn't right. Nothing was changed." });
    expect(paystackService.createSubaccount).not.toHaveBeenCalled();
    expect(StoreSubaccount.replaceForStore).not.toHaveBeenCalled();
    expect(StoreAction.log).not.toHaveBeenCalled();
  });

  test('an unknown or deactivated store user is 401, with nothing created', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(paystackService.createSubaccount).not.toHaveBeenCalled();
  });

  test('the owner lookup is scoped to the caller\'s own store as well as their user id', async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    expect(db.query.mock.calls[0][1]).toEqual([USER, STORE]);
  });
});

describe('orphans are never left live at Paystack', () => {
  test('our row fails to write: the new subaccount is deactivated at once', async () => {
    StoreSubaccount.replaceForStore.mockRejectedValue(new Error('connection terminated'));
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);

    expect(paystackService.deactivateSubaccount).toHaveBeenCalledWith('ACCT_zpk74jasun7ujmk');
    expect(res.status).toHaveBeenCalledWith(500);
    expect(StoreAction.log).not.toHaveBeenCalled();
    expect(sendStorePayoutDestinationChangedEmail).not.toHaveBeenCalled();
  });

  test('a double-submit that loses the one-active-row index is an orphan too', async () => {
    // What Postgres raises when v54's partial unique index is violated.
    const dup = new Error('duplicate key value violates unique constraint "idx_store_subaccounts_one_active"');
    dup.code = '23505';
    StoreSubaccount.replaceForStore.mockRejectedValue(dup);
    await StorePayoutController.setPayout(mockReq(), mockRes());
    expect(paystackService.deactivateSubaccount).toHaveBeenCalledWith('ACCT_zpk74jasun7ujmk');
  });

  test('only the code is logged -- never the account number or the name', async () => {
    StoreSubaccount.replaceForStore.mockRejectedValue(new Error('connection terminated'));
    await StorePayoutController.setPayout(mockReq(), mockRes());

    const all = logs.join('\n');
    expect(all).toMatch(/ACCT_zpk74jasun7ujmk/);
    expect(all).not.toMatch(new RegExp(ACCOUNT));
    expect(all).not.toMatch(/Thandi Boutique CC/);
    expect(all).not.toMatch(new RegExp(PASSWORD));
  });

  test('a failed deactivation does not turn into a second error for the owner', async () => {
    StoreSubaccount.replaceForStore.mockRejectedValue(new Error('connection terminated'));
    paystackService.deactivateSubaccount.mockRejectedValue(new Error('paystack down'));
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'Could not save your bank details. Please try again.' });
  });
});

describe('replacing a bank account', () => {
  test('the old subaccount is deactivated at Paystack, after the new row is committed', async () => {
    StoreSubaccount.getSupersededCode.mockResolvedValue('ACCT_oldoldoldoldold');
    const order = [];
    StoreSubaccount.replaceForStore.mockImplementation(async () => { order.push('db-write'); return savedRow(); });
    paystackService.deactivateSubaccount.mockImplementation(async () => { order.push('deactivate'); return { status: true }; });

    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);

    expect(paystackService.deactivateSubaccount).toHaveBeenCalledWith('ACCT_oldoldoldoldold');
    // Order matters: a store must never be left with nothing active.
    expect(order).toEqual(['db-write', 'deactivate']);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('a failed deactivation of the old one does not fail the change the owner made', async () => {
    StoreSubaccount.getSupersededCode.mockResolvedValue('ACCT_oldoldoldoldold');
    paystackService.deactivateSubaccount.mockResolvedValue({ status: false, message: 'Subaccount not found' });
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/could not deactivate superseded subaccount ACCT_oldoldoldoldold/);
  });

  test('nothing is deactivated when there was nothing on file', async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    expect(paystackService.deactivateSubaccount).not.toHaveBeenCalled();
  });
});

describe('what is stored, audited, emailed and returned', () => {
  test('only the last four digits are persisted, and the bank name is Paystack\'s own', async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    const [storeId, payload] = StoreSubaccount.replaceForStore.mock.calls[0];
    expect(storeId).toBe(STORE);
    expect(payload).toEqual({
      subaccountCode: 'ACCT_zpk74jasun7ujmk',
      bankCode: '632005',
      bankName: 'Absa Bank Limited, South Africa',
      accountLast4: '7890',
      accountName: 'Thandi Boutique CC',
      createdBy: USER,
    });
    expect(JSON.stringify(payload)).not.toMatch(new RegExp(ACCOUNT));
  });

  test('the audit row carries the bank code and last four digits, and nothing else', async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    expect(StoreAction.log).toHaveBeenCalledWith(
      USER, STORE, 'store_subaccount_set', 'store_subaccounts', savedRow().id,
      { bank_code: '632005', account_last4: '7890' },
    );
    const metadata = JSON.stringify(StoreAction.log.mock.calls[0][5]);
    expect(metadata).not.toMatch(new RegExp(ACCOUNT));
    expect(metadata).not.toMatch(/Thandi/);
    expect(metadata).not.toMatch(/ACCT_/);
  });

  test('the email carries the bank and last four digits only', async () => {
    await StorePayoutController.setPayout(mockReq(), mockRes());
    const [to, payload] = sendStorePayoutDestinationChangedEmail.mock.calls[0];
    expect(to).toBe('owner@example.test');
    expect(JSON.stringify(payload)).not.toMatch(new RegExp(ACCOUNT));
    expect(JSON.stringify(payload)).not.toMatch(new RegExp(PASSWORD));
    expect(payload.accountLast4).toBe('7890');
  });

  test('a failed email does not undo a change the owner successfully made', async () => {
    sendStorePayoutDestinationChangedEmail.mockRejectedValue(new Error('resend down'));
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].payout).toEqual(savedRow());
  });

  test('the response never carries the subaccount code or the account number', async () => {
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    const body = JSON.stringify(res.json.mock.calls[0][0]);
    expect(body).not.toMatch(/ACCT_/);
    expect(body).not.toMatch(new RegExp(ACCOUNT));
    expect(body).not.toMatch(new RegExp(PASSWORD));
    expect(res.json.mock.calls[0][0].message).toBe(
      'Saved. Your share of every order will be paid into Absa Bank Limited, South Africa ****7890.',
    );
  });
});

describe('when Paystack refuses or is down', () => {
  test('a refusal naming the account number is explained, and nothing is written', async () => {
    paystackService.createSubaccount.mockResolvedValue({ status: false, message: 'Account number is invalid' });
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json.mock.calls[0][0]).toEqual({
      error: 'That bank account was not accepted. Please check the bank and the account number.',
    });
    expect(StoreSubaccount.replaceForStore).not.toHaveBeenCalled();
  });

  test('an unknown bank code is explained the same way', async () => {
    paystackService.createSubaccount.mockResolvedValue({ status: false, message: 'Settlement Bank is invalid' });
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.json.mock.calls[0][0].error).toMatch(/Please check the bank and the account number/);
  });

  test('any other refusal becomes the generic provider message', async () => {
    paystackService.createSubaccount.mockResolvedValue({ status: false, message: 'Something odd' });
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.json.mock.calls[0][0]).toEqual({ error: StorePayoutController.PROVIDER_DOWN });
  });

  test('a thrown provider error is a 502, and its message never carries what was sent', async () => {
    paystackService.createSubaccount.mockRejectedValue(new Error('socket hang up'));
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json.mock.calls[0][0]).toEqual({ error: StorePayoutController.PROVIDER_DOWN });
    expect(logs.join('\n')).not.toMatch(new RegExp(ACCOUNT));
  });

  test('a success with no subaccount_code is treated as a failure', async () => {
    paystackService.createSubaccount.mockResolvedValue({ status: true, data: {} });
    const res = mockRes();
    await StorePayoutController.setPayout(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(StoreSubaccount.replaceForStore).not.toHaveBeenCalled();
  });
});

describe('reading what is on file', () => {
  test('nothing set yet is null, not a 404', async () => {
    StoreSubaccount.getActiveForStore.mockResolvedValue(null);
    const res = mockRes();
    await StorePayoutController.getPayout(mockReq(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ payout: null });
  });

  test('what is on file comes back without the subaccount code', async () => {
    StoreSubaccount.getActiveForStore.mockResolvedValue(savedRow());
    const res = mockRes();
    await StorePayoutController.getPayout(mockReq(), res);
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toMatch(/ACCT_/);
  });
});

describe('the bank list', () => {
  test('33 banks come back as name and code only, sorted', async () => {
    paystackService.getBankList.mockResolvedValue({ status: true, data: [
      { name: 'Nedbank', code: '198765', currency: 'ZAR', type: 'basa', id: 157 },
      { name: 'Absa Bank Limited, South Africa', code: '632005', currency: 'ZAR', type: 'basa', id: 140 },
    ] });
    const res = mockRes();
    await StorePayoutController.listBanks(mockReq(), res);
    expect(res.json).toHaveBeenCalledWith({ banks: [
      { name: 'Absa Bank Limited, South Africa', code: '632005' },
      { name: 'Nedbank', code: '198765' },
    ] });
  });

  test('AN EMPTY LIST IS A FAILURE, not a success -- this is the bug that shipped', async () => {
    // Paystack answers 200 with zero banks when the country parameter is
    // wrong ("south_africa"). The retired page treated that as success and
    // rendered an empty dropdown.
    paystackService.getBankList.mockResolvedValue({ status: true, data: [] });
    const res = mockRes();
    await StorePayoutController.listBanks(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json.mock.calls[0][0].error).toMatch(/Could not load the bank list/);
  });

  test('a thrown error is a 502', async () => {
    paystackService.getBankList.mockRejectedValue(new Error('socket hang up'));
    const res = mockRes();
    await StorePayoutController.listBanks(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(502);
  });
});
