'use strict';
/**
 * tests/unit/storeSplitNoLeak.test.js
 *
 * Partner stores Stage 0 PR 7 -- the privacy proof (founder condition 4,
 * 2026-12-27).
 *
 * WHAT PAYSTACK HANDS US. Measured against the real test API on 2026-12-27,
 * the verify response -- and therefore the charge.success webhook body --
 * carries, inside `data.subaccount`:
 *
 *     "account_number": "1077889900",            <- the store's FULL bank account
 *     "business_name":  "Flash PR7 Split Probe",
 *     "settlement_bank": "Absa Bank Limited, South Africa",
 *
 * None of that may reach a log line, Sentry, the database, an email or an
 * alert. Only the cents and the subaccount code may.
 *
 * ABOUT THESE THREE VALUES, because this repository is public: they belong to
 * a TEST-MODE probe subaccount, and the account number is one I typed when
 * creating it -- ZA subaccounts are never name- or account-verified by
 * Paystack (proven in PR 6), which is why an arbitrary number was accepted.
 * No real shop's banking details appear here, and none ever should: what the
 * test needs is only three strings that must not show up in the output.
 *
 * These tests use the REAL payload shape and the REAL functions, and search
 * everything that comes out of them -- return values, INSERT parameters and
 * captured console output -- for the account number, the bank and the business
 * name.
 *
 * HONEST BOUNDARY, stated rather than hidden: `payment_refunds.provider_response`
 * still stores Paystack's whole REFUND response, which carries the Paystack
 * dashboard user's email address in `merchant_note` and `refunded_by`. That is
 * pre-existing behaviour, recorded as FI-382, and the founder deferred
 * trimming it to its own PR. PR 7 does not touch it -- what is proven below is
 * that PR 7's own new code copies nothing out of any provider payload.
 */

jest.mock('../../src/config/database');

const paystackService = require('../../src/services/paystackService');
const { checkAppliedSplit, splitMetadata } = require('../../src/services/storeSplitService');
const StoreRefundRecovery = require('../../src/services/storeRefundRecovery');

const ACCOUNT_NUMBER = '1077889900';
const BUSINESS_NAME = 'Flash PR7 Split Probe';
const BANK = 'Absa Bank Limited, South Africa';
const CODE = 'ACCT_ud5sbkqnhn5sxsd';

// Copied from a real TEST-mode verify response, 2026-12-27.
const REAL_VERIFY_PAYLOAD = {
  id: 6904361244,
  status: 'success',
  reference: 'pr7_full_1798405556653_4843',
  amount: 19000,
  currency: 'ZAR',
  fees: 749,
  fees_split: {
    paystack: 749, integration: 9251, subaccount: 9000,
    params: { bearer: 'account', transaction_charge: '10000', percentage_charge: '10' },
  },
  metadata: { orderId: 'order-1' },
  subaccount: {
    id: 2985151,
    subaccount_code: CODE,
    business_name: BUSINESS_NAME,
    description: BUSINESS_NAME,
    percentage_charge: 10,
    settlement_bank: BANK,
    account_number: ACCOUNT_NUMBER,
    currency: 'ZAR',
    active: true,
    is_verified: false,
  },
};

// Everything that must never appear, anywhere.
const SECRETS = [ACCOUNT_NUMBER, BUSINESS_NAME, BANK];
function assertClean(subject, label) {
  const text = typeof subject === 'string' ? subject : JSON.stringify(subject);
  for (const secret of SECRETS) {
    expect(`${label}: ${text}`).not.toContain(secret);
  }
}

describe('1. what comes back from Paystack is stripped at the boundary', () => {
  test('fetchTransactionStatus keeps the cents and the code, and drops the bank details', async () => {
    jest.spyOn(paystackService, 'request').mockResolvedValue({ status: true, data: REAL_VERIFY_PAYLOAD });

    const out = await paystackService.fetchTransactionStatus('pr7_full_1798405556653_4843');

    // What it keeps: what the split check needs.
    expect(out.subaccountCode).toBe(CODE);
    expect(out.feesSplit).toEqual(REAL_VERIFY_PAYLOAD.fees_split);
    expect(out.amount).toBe(19000);
    // What it drops: the store's bank account, its bank and its name.
    assertClean(out, 'fetchTransactionStatus');
    expect(JSON.stringify(out)).not.toMatch(/account_number|settlement_bank|business_name/);
  });

  test('the whole payload is never returned under any key', async () => {
    jest.spyOn(paystackService, 'request').mockResolvedValue({ status: true, data: REAL_VERIFY_PAYLOAD });
    const out = await paystackService.fetchTransactionStatus('ref');
    expect(Object.keys(out).sort()).toEqual([
      'amount', 'currency', 'definite', 'feesSplit', 'orderId', 'status', 'subaccountCode', 'transactionId',
    ]);
  });
});

describe('2. what the split check carries forward', () => {
  const expected = {
    storeId: 'store-1', subaccountCode: CODE, itemsC: 10000, deliveryC: 9000,
    premiumC: 0, totalC: 19000, commissionC: 1000, storeShareC: 9000, transactionChargeC: 10000,
  };

  test('the observed values are cents and a code -- nothing else, even on a mismatch', () => {
    const bad = {
      ...REAL_VERIFY_PAYLOAD.fees_split,
      subaccount: 8000, // wrong on purpose
    };
    const result = checkAppliedSplit({
      feesSplit: bad, appliedSubaccountCode: CODE, expected, storeCodes: [CODE],
    });
    expect(result.ok).toBe(false);
    assertClean(result, 'checkAppliedSplit result');
  });

  test('what is written to payments.metadata is cents and a code', () => {
    assertClean(splitMetadata(expected), 'payments.metadata');
  });
});

describe('3. the recovery record copies nothing out of a provider payload', () => {
  test('it writes order, store, amount, cause and the refund id -- and nothing else', async () => {
    const inserts = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        if (/FROM payments WHERE id/.test(sql)) {
          return {
            rows: [{
              order_id: 'order-1',
              // The metadata PR 7 itself wrote: cents and a code.
              metadata: { split: { store_id: 'store-1', store_share_c: 9000, subaccount_code: CODE } },
            }],
          };
        }
        if (/FROM store_refund_recoveries/.test(sql)) return { rows: [{ total: '0' }] };
        if (/INSERT INTO store_refund_recoveries/.test(sql)) { inserts.push([sql, params]); return { rows: [] }; }
        return { rows: [] };
      }),
    };

    const result = await StoreRefundRecovery.recordOwed(client, {
      orderId: 'order-1', paymentId: 'pay-1', refundAmount: 190, reason: 'customer_cancellation',
    });

    expect(result).toEqual({ recorded: true, amountC: 9000, cause: 'refund' });
    expect(inserts).toHaveLength(1);
    const [sql, params] = inserts[0];
    expect(params).toEqual(['order-1', 'store-1', 90, 'refund', null]);
    assertClean(sql, 'recovery INSERT sql');
    assertClean(params, 'recovery INSERT params');
  });
});

describe('4. nothing sensitive reaches the console', () => {
  let logged;
  beforeEach(() => {
    logged = [];
    const capture = (...args) => logged.push(args.map(String).join(' '));
    jest.spyOn(console, 'log').mockImplementation(capture);
    jest.spyOn(console, 'warn').mockImplementation(capture);
    jest.spyOn(console, 'error').mockImplementation(capture);
  });

  test('the recovery log line names ids and cents only', async () => {
    const client = {
      query: jest.fn(async (sql) => {
        if (/FROM payments WHERE id/.test(sql)) {
          return { rows: [{ order_id: 'order-1', metadata: { split: { store_id: 'store-1', store_share_c: 9000 } } }] };
        }
        if (/FROM store_refund_recoveries/.test(sql)) return { rows: [{ total: '0' }] };
        return { rows: [] };
      }),
    };
    await StoreRefundRecovery.recordOwed(client, {
      orderId: 'order-1', paymentId: 'pay-1', refundAmount: 50, reason: 'return',
    });
    expect(logged.join('\n')).toContain('order order-1');
    assertClean(logged.join('\n'), 'console');
  });

  test('a stripped transaction cannot put bank details in a log line even if everything is logged', async () => {
    jest.spyOn(paystackService, 'request').mockResolvedValue({ status: true, data: REAL_VERIFY_PAYLOAD });
    const out = await paystackService.fetchTransactionStatus('ref');
    // The worst case: somebody logs the whole thing the boundary handed back.
    console.log(JSON.stringify(out));
    assertClean(logged.join('\n'), 'console with the whole stripped object');
  });
});
