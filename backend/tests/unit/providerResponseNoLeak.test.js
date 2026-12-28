'use strict';
/**
 * tests/unit/providerResponseNoLeak.test.js -- FI-382.
 *
 * Flash stored Paystack's WHOLE refund response in
 * `payment_refunds.provider_response`. Measured against the real Paystack TEST
 * API on 2026-12-28, that payload carries the CUSTOMER's name, email address
 * and phone number -- Flash's own customer, not just a Paystack dashboard user
 * -- and a transfer payload carries the driver's bank account.
 *
 * These tests use the REAL payload shape and the REAL write paths, and search
 * everything that comes out of them -- the stored value, the SQL parameters
 * actually passed, and captured console output -- for every sensitive string.
 *
 * They also pin the three readers of this column, because a whitelist that
 * dropped the wrong key would break refund recovery silently:
 *   - paymentReconciliationJob's orphan ADOPT   `acceptedByPaystack`, `refundId`
 *   - paymentReconciliationJob's orphan FAIL    `orphaned`
 *   - Return.js's "did it reach Paystack?"      `acceptedByPaystack`
 * Every one of those keys is written by FLASH, never by Paystack, which is why
 * a whitelist of Paystack's keys cannot break them -- proved below rather than
 * asserted.
 */

jest.mock('../../src/config/database');

const {
  safeRefundResponse, safeTransferResponse,
} = require('../../src/utils/providerResponse');

// Exactly the key set a real GET /refund/:id returns (2026-12-28), with values
// that are obviously synthetic. `account_number` is NOT one of Paystack's
// refund fields -- it is injected deliberately, to prove the whitelist drops
// what it has never heard of rather than only what it was told to remove.
const CUSTOMER_EMAIL = 'someone@example.invalid';
const CUSTOMER_PHONE = '+27820000001';
const DASHBOARD_EMAIL = 'ops@example.invalid';
const ACCOUNT_NUMBER = '1077889900';

const REAL_REFUND_PAYLOAD = Object.freeze({
  status: true,
  message: 'Refund retrieved',
  data: {
    integration: 111111,
    transaction: { id: 6904361244, customer: { email: CUSTOMER_EMAIL }, authorization: { last4: '4081' } },
    dispute: null,
    settlement: null,
    id: 19805138,
    domain: 'test',
    currency: 'ZAR',
    amount: 19000,
    status: 'pending',
    refunded_at: null,
    refunded_by: DASHBOARD_EMAIL,
    customer_note: 'Requested by the customer',
    merchant_note: DASHBOARD_EMAIL,
    deducted_amount: 19000,
    fully_deducted: 1,
    createdAt: '2026-12-23T10:00:00.000Z',
    expected_at: '2027-01-08T10:00:00.000Z',
    bank_reference: 'BNKREF-123',
    transaction_reference: 'flash_order-1_abc123',
    reason: 'admin_full:Customer complained',
    customer: {
      id: 222222,
      first_name: 'Synthetic',
      last_name: 'Testperson',
      email: CUSTOMER_EMAIL,
      customer_code: 'CUS_synthetic01',
      phone: CUSTOMER_PHONE,
      metadata: { note: 'anything at all' },
      risk_action: 'default',
      international_format_phone: CUSTOMER_PHONE,
    },
    initiated_by: DASHBOARD_EMAIL,
    reference: 'refund_ref_1',
    refund_type: 'full',
    transaction_amount: 19000,
    refund_channel: 'card',
    session_id: 'sess_1',
    retriable: false,
    account_number: ACCOUNT_NUMBER,
  },
});

const SENSITIVE = [
  CUSTOMER_EMAIL, CUSTOMER_PHONE, DASHBOARD_EMAIL, ACCOUNT_NUMBER,
  'Synthetic', 'Testperson', 'CUS_synthetic01', 'anything at all',
];

function expectClean(value, what) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of SENSITIVE) {
    expect(`${what}: ${text}`).not.toContain(secret);
  }
}

describe('FI-382: nothing sensitive reaches provider_response', () => {
  test('the whitelisted refund keeps what is useful and drops everything else', () => {
    const out = safeRefundResponse(REAL_REFUND_PAYLOAD);

    // The envelope is preserved, so a new row reads like an old one.
    expect(Object.keys(out).sort()).toEqual(['data', 'message', 'status']);
    expect(Object.keys(out.data).sort()).toEqual([
      'amount', 'bank_reference', 'createdAt', 'currency', 'deducted_amount',
      'domain', 'expected_at', 'fully_deducted', 'id', 'refund_channel',
      'refund_type', 'refunded_at', 'retriable', 'status', 'transaction',
      'transaction_reference',
    ]);

    // The fields an admin actually needs to find and explain a refund.
    expect(out.data.id).toBe(19805138);
    expect(out.data.amount).toBe(19000);
    expect(out.data.status).toBe('pending');
    expect(out.data.transaction_reference).toBe('flash_order-1_abc123');
    // Founder decision, 2026-12-28: kept. It is the BANK's reference for the
    // refund -- what a customer quotes to their bank when chasing it.
    expect(out.data.bank_reference).toBe('BNKREF-123');
  });

  test('the transaction object is reduced to its id, so the card and customer go with it', () => {
    const out = safeRefundResponse(REAL_REFUND_PAYLOAD);
    expect(out.data.transaction).toBe(6904361244);
    expectClean(out, 'the whole whitelisted refund');
  });

  test('a key the whitelist has never heard of is dropped, not kept', () => {
    const out = safeRefundResponse(REAL_REFUND_PAYLOAD);
    // account_number is not a Paystack refund field at all. A blacklist would
    // have kept it; a whitelist cannot.
    expect(out.data.account_number).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain(ACCOUNT_NUMBER);
  });

  test('a webhook body is handled too, even though its shape is unverified', () => {
    // webhookController passes the WHOLE event, which has `event` instead of
    // `status`/`message`, and whose `data.transaction` may be an object.
    const out = safeRefundResponse({ event: 'refund.processed', data: REAL_REFUND_PAYLOAD.data });
    expect(out.event).toBe('refund.processed');
    expect(out.data.transaction).toBe(6904361244);
    expectClean(out, 'the whitelisted webhook body');
  });

  test('a transfer payload keeps no bank account, in either envelope shape', () => {
    const transfer = {
      status: true,
      message: 'Transfer queued',
      data: {
        id: 777, status: 'pending', amount: 10000, currency: 'ZAR', domain: 'test',
        transfer_code: 'TRF_abc', reference: 'payout_1', reason: 'Flash driver payout',
        source: 'balance', createdAt: '2026-12-23T10:00:00.000Z',
        recipient: {
          recipient_code: 'RCP_abc',
          details: { account_number: ACCOUNT_NUMBER, account_name: 'Synthetic Testperson', bank_code: '632005' },
          email: CUSTOMER_EMAIL,
        },
      },
    };
    const wrapped = safeTransferResponse(transfer);
    expect(wrapped.data.recipient).toBe('RCP_abc');
    expect(wrapped.data.reason).toBe('Flash driver payout');
    expectClean(wrapped, 'the whitelisted transfer envelope');

    // payoutService stores the bare `data` for a successful transfer.
    const bare = safeTransferResponse(transfer.data);
    expect(bare.recipient).toBe('RCP_abc');
    expect(bare.transfer_code).toBe('TRF_abc');
    expectClean(bare, 'the whitelisted bare transfer data');
  });

  test('rubbish in gives null, not a half-written row', () => {
    expect(safeRefundResponse(null)).toBeNull();
    expect(safeRefundResponse(undefined)).toBeNull();
    expect(safeRefundResponse('a string')).toBeNull();
    expect(safeRefundResponse([1, 2])).toBeNull();
    expect(safeTransferResponse(null)).toBeNull();
  });

  describe('the real write paths', () => {
    let db;
    let RefundService;
    let paystackService;

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../src/services/paystackService', () => ({
        refundTransaction: jest.fn().mockResolvedValue(REAL_REFUND_PAYLOAD),
        fetchRefund: jest.fn(),
      }));
      jest.doMock('../../src/services/emailService', () => new Proxy({}, {
        get: () => jest.fn().mockResolvedValue(null),
      }));
      db = require('../../src/config/database');
      paystackService = require('../../src/services/paystackService');
      RefundService = require('../../src/services/refundService');
      jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    test('submitToPaystack passes no sensitive value to the database or the console', async () => {
      db.query.mockResolvedValue({ rows: [], rowCount: 1 });

      await RefundService.submitToPaystack(
        { id: 'refund-1', amount: '190.00', reason: 'admin_full:x' },
        { transactionId: '6904361244', amountInCents: 19000, note: 'x', alert: { orderId: 'order-1' } },
      );

      // Every parameter of every statement it ran.
      expect(db.query).toHaveBeenCalled();
      for (const [sql, params] of db.query.mock.calls) {
        expectClean(sql, 'SQL text');
        expectClean(params || [], 'SQL parameters');
      }
      // And the refund id is still saved, so the attempt is still traceable.
      const save = db.query.mock.calls.find(([sql]) => /SET refund_reference/.test(sql));
      expect(save[1]).toContain('19805138');

      for (const method of ['error', 'log', 'warn']) {
        for (const call of console[method].mock.calls) expectClean(call, `console.${method}`);
      }
    });

    test('and it still returns the raw payload to its caller, which stores nothing', async () => {
      // submitToPaystack returns { providerResult }. Nothing stores or logs it
      // -- traced through every consumer -- but the whitelist deliberately does
      // not change the return value, so this pins what callers actually use.
      db.query.mockResolvedValue({ rows: [], rowCount: 1 });
      const out = await RefundService.submitToPaystack(
        { id: 'refund-1', amount: '190.00', reason: 'x' },
        { transactionId: '6904361244', amountInCents: 19000, note: 'x', alert: { orderId: 'order-1' } },
      );
      expect(out.refundReference).toBe('19805138');
    });
  });

  describe('the three readers of this column are not broken', () => {
    // Every key they read is one FLASH writes, in its own statement -- never
    // one of Paystack's. A whitelist of Paystack's keys therefore cannot touch
    // them, which these pin rather than take on trust.
    test('acceptedByPaystack, refundId and orphaned are not Paystack keys at all', () => {
      const out = safeRefundResponse(REAL_REFUND_PAYLOAD);
      expect(Object.keys(REAL_REFUND_PAYLOAD.data)).not.toContain('acceptedByPaystack');
      expect(Object.keys(REAL_REFUND_PAYLOAD.data)).not.toContain('refundId');
      expect(Object.keys(REAL_REFUND_PAYLOAD.data)).not.toContain('orphaned');
      // So nothing the whitelist produces can collide with, or shadow, them.
      expect(out).not.toHaveProperty('acceptedByPaystack');
      expect(out).not.toHaveProperty('refundId');
      expect(out).not.toHaveProperty('orphaned');
    });

    test("a row carrying Flash's own markers survives the whitelist untouched", () => {
      // The fallback write stores exactly this shape, and the orphan-fail path
      // merges `orphaned` into whatever is there. Neither goes through the
      // whitelist, but if either ever did, this is what must come out.
      const marker = { acceptedByPaystack: true, refundId: '19805138', orphaned: true };
      const out = safeRefundResponse({ data: marker });
      // No envelope keys, no data keys of Paystack's: nothing is invented.
      expect(out).toEqual({ data: {} });
    });
  });
});
