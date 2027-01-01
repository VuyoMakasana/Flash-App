'use strict';
/**
 * tests/integration/storeSplit.test.js
 *
 * Partner stores Stage 0 PR 7 -- the split at payment time, against a REAL
 * local Postgres: real orders, real payments, real store_subaccounts, the real
 * commission_rates row, real store_refund_recoveries, and the real refund
 * transaction. Paystack is mocked -- the provider's own behaviour was proven
 * separately against its real TEST API (design record §7.1), and what this
 * file is for is what FLASH records, stamps, refuses and recovers.
 *
 *   RECORDED       the split is written to payments.metadata in cents, with
 *                  the subaccount code and nothing else, and the commission is
 *                  FROZEN onto the order at payment time -- so a later rate
 *                  change can never make orders.store_commission disagree with
 *                  the rands Paystack really moved.
 *   CHECKED        what Paystack applied is compared with what Flash sent; a
 *                  mismatch flags the payment and alerts, and NEVER refuses a
 *                  payment that has already taken the customer's money.
 *   FLASH CLOSET   unchanged: no split, no metadata, and the commission still
 *                  left to the completion path.
 *   CEILING        Flash's own refund ceiling holds, including two refunds
 *                  racing each other.
 *   RECOVERED      what Flash is out of pocket for is recorded as 'owed' --
 *                  a record only, never deducted from anybody.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * is not a local database).
 */
const crypto = require('crypto');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/paystackService', () => ({
  refundTransaction: jest.fn().mockResolvedValue({ status: true, data: { id: 424242 } }),
  request: jest.fn(),
  fetchTransactionStatus: jest.fn(),
  // The real one (M8, #94) accepts a charge only if Paystack collected exactly
  // the order total in ZAR; it has its own tests, and the same rule is applied
  // here so this file exercises the real classify() path.
  amountMatchesOrder: (charge, total) => Math.round(parseFloat(total) * 100) === Number(charge.amount)
    && String(charge.currency || 'ZAR').toUpperCase() === 'ZAR',
}));
jest.mock('../../src/services/emailService', () => new Proxy({}, {
  get: () => jest.fn().mockResolvedValue(null),
}));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const CODE = 'ACCT_pr7integration01';

d('Stage 0 PR 7: the split at payment time', () => {
  let pool;
  let applyOrderCharge;
  let RefundService;
  let alertService;
  let raiseSpy;
  const tag = `pr7-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { orders: [] };
  let n = 0;
  let txn = 7700000;

  const money = (c) => (c / 100).toFixed(2);

  async function makeOrder({ storeId, itemsC = 10000, deliveryC = 9000, premiumC = 0, status = 'payment_pending' }) {
    n += 1;
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, premium_discount_applied,
                           total, store_id, status, payment_status, payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 'card')`,
      [id, ids.user, `${tag}-${n}`, money(itemsC), money(deliveryC), money(premiumC),
        money(itemsC + deliveryC - premiumC), storeId, status],
    );
    ids.orders.push(id);
    return id;
  }

  // The charge as the webhook/reconciliation hands it over, carrying only the
  // two fields lifted out of Paystack's payload.
  function charge(orderId, totalC, { feesSplit, subaccountCode } = {}) {
    txn += 1;
    return {
      orderId,
      reference: `flash_${orderId}_${crypto.randomBytes(4).toString('hex')}`,
      transactionId: String(txn),
      amount: totalC,
      currency: 'ZAR',
      feesSplit,
      subaccountCode,
    };
  }

  const appliedSplit = (over = {}) => ({
    paystack: 749, integration: 9251, subaccount: 9000,
    params: { bearer: 'account', transaction_charge: '10000', percentage_charge: '10' },
    ...over,
  });

  const orderRow = async (id) => (await pool.query('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
  const paymentRow = async (id) => (await pool.query(
    "SELECT * FROM payments WHERE order_id = $1 AND status = 'paid' ORDER BY created_at DESC LIMIT 1", [id],
  )).rows[0];
  const recoveries = async (id) => (await pool.query(
    'SELECT * FROM store_refund_recoveries WHERE order_id = $1 ORDER BY created_at', [id],
  )).rows;

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ applyOrderCharge } = require('../../src/services/orderChargeService'));
    RefundService = require('../../src/services/refundService');
    alertService = require('../../src/services/alertService');

    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    );
    ids.user = u.rows[0].id;

    const partner = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, 'approved', true, false, -33.9608, 25.6022) RETURNING id`,
      [`${tag} partner`],
    );
    ids.partner = partner.rows[0].id;

    const flash = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, 'approved', true, true, -33.884221, 25.5853185) RETURNING id`,
      [`${tag} flash closet`],
    );
    ids.flash = flash.rows[0].id;

    // The store's own bank account, as PR 6 records it: last four only.
    await pool.query(
      `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, account_last4, account_name, is_active)
       VALUES ($1, $2, '632005', '7890', 'Partner Store CC', true)`,
      [ids.partner, CODE],
    );
  }, 120000);

  beforeEach(() => {
    raiseSpy = jest.spyOn(alertService, 'raise').mockResolvedValue({ delivered: 1 });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    const o = ids.orders;
    await pool.query('DELETE FROM store_refund_recoveries WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM payments WHERE order_id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [o]).catch(() => {});
    await pool.query('DELETE FROM store_subaccounts WHERE store_id = $1', [ids.partner]).catch(() => {});
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [[ids.partner, ids.flash]]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [ids.user]).catch(() => {});
    await pool.end();
  });

  describe('the commission rate this all depends on', () => {
    test('there is exactly one active global rate, and it is 10%', async () => {
      const r = await pool.query(
        `SELECT rate FROM commission_rates WHERE scope_type = 'global' AND is_active = true`,
      );
      expect(r.rows).toHaveLength(1);
      expect(parseFloat(r.rows[0].rate)).toBe(0.1);
    });
  });

  describe('a partner-store payment', () => {
    let orderId;

    beforeAll(async () => { orderId = await makeOrder({ storeId: ids.partner }); });

    test('is recorded as paid, with the split in payments.metadata in cents', async () => {
      const result = await applyOrderCharge(
        charge(orderId, 19000, { feesSplit: appliedSplit(), subaccountCode: CODE }),
        { source: 'webhook' },
      );
      expect(result.outcome).toBe('paid');

      const payment = await paymentRow(orderId);
      expect(payment.metadata.split).toEqual({
        store_id: ids.partner,
        subaccount_code: CODE,
        items_c: 10000, delivery_c: 9000, premium_c: 0, total_c: 19000,
        commission_c: 1000, commission_rate: 0.1,
        store_share_c: 9000, transaction_charge_c: 10000,
      });
      expect(payment.metadata.split_mismatch).toBe(false);
    });

    test('what Paystack applied is recorded beside what Flash sent', async () => {
      const payment = await paymentRow(orderId);
      expect(payment.metadata.observed).toEqual({
        paystack_c: 749, integration_c: 9251, subaccount_c: 9000,
        sent_transaction_charge_c: 10000, bearer: 'account', subaccount_code: CODE,
      });
    });

    test('THE COMMISSION IS FROZEN AT PAYMENT, so it can never disagree with the rands that moved', async () => {
      const row = await orderRow(orderId);
      expect(parseFloat(row.store_commission)).toBe(10);        // R10.00 = 10% of R100.00
      expect(parseFloat(row.commission_rate_applied)).toBe(0.1);
      expect(row.commission_rate_id).toBeTruthy();
      // And it is the same number the split paid out on.
      const payment = await paymentRow(orderId);
      expect(payment.metadata.split.commission_c).toBe(Math.round(parseFloat(row.store_commission) * 100));
    });

    test('no bank account number, bank name or store name is anywhere on the payment', async () => {
      const payment = await paymentRow(orderId);
      const text = JSON.stringify(payment);
      expect(text).not.toMatch(/account_number|settlement_bank|business_name/);
      expect(text).not.toContain('7890');       // the last four, kept only on store_subaccounts
      expect(text).not.toContain('Partner Store CC');
    });

    test('nobody was alerted: the split matched', async () => {
      expect(raiseSpy).not.toHaveBeenCalled();
    });
  });

  describe('a split that does NOT match what Flash sent', () => {
    test('the payment still succeeds -- the money is already taken', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      const result = await applyOrderCharge(
        // Paystack flipped the fee onto the store: the trap, as measured.
        charge(orderId, 19000, {
          feesSplit: appliedSplit({
            integration: 500, subaccount: 17751,
            params: { bearer: 'subaccount', transaction_charge: '500', percentage_charge: '10' },
          }),
          subaccountCode: CODE,
        }),
        { source: 'webhook' },
      );
      expect(result.outcome).toBe('paid');

      const payment = await paymentRow(orderId);
      expect(payment.metadata.split_mismatch).toBe(true);
      expect(payment.metadata.mismatch_reasons).toEqual(expect.arrayContaining([
        'bearer_not_account', 'store_share_differs',
      ]));

      // Asserted in the same test as the charge that caused it: the spy is
      // restored between tests, so the alert has to be checked where it fires.
      expect(raiseSpy).toHaveBeenCalledTimes(1);
      const [{ event, lines }] = raiseSpy.mock.calls[0];
      expect(event).toBe('split_mismatch');
      const body = lines.join('\n');
      expect(body).toContain(tag);                       // the order number
      expect(body).toMatch(/bearer_not_account/);
      expect(body).not.toMatch(/@|account_number|Partner Store CC/);
    });

    test('a payment with NO split at all is caught too (the not-sticky retry)', async () => {
      const orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(charge(orderId, 19000, { feesSplit: null, subaccountCode: null }), { source: 'webhook' });
      const payment = await paymentRow(orderId);
      expect(payment.metadata.mismatch_reasons).toEqual(['no_split_applied']);
    });
  });

  describe('Flash Closet is untouched', () => {
    test('no split, no metadata, and the commission is still left to completion', async () => {
      const orderId = await makeOrder({ storeId: ids.flash });
      const result = await applyOrderCharge(charge(orderId, 19000), { source: 'webhook' });
      expect(result.outcome).toBe('paid');

      const payment = await paymentRow(orderId);
      expect(payment.metadata).toBeNull();
      const row = await orderRow(orderId);
      expect(row.store_commission).toBeNull();
      expect(raiseSpy).not.toHaveBeenCalled();
    });
  });

  describe('no customer, store-portal or driver read can return the split', () => {
    // Founder condition 5, 2026-12-27. payments.metadata now holds the split
    // and the subaccount code, so it must not be reachable through an app API.
    // Nothing in src/routes or src/controllers selects a payments row into a
    // response -- the only reader is the admin panel (db.table('payments')),
    // which is Flash's own staff and is exactly where this belongs. These
    // tests prove it through the real reads the customer app actually uses.
    let orderId;
    beforeAll(async () => {
      orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(
        charge(orderId, 19000, { feesSplit: appliedSplit(), subaccountCode: CODE }),
        { source: 'webhook' },
      );
    });

    test('the order detail a customer fetches carries no split and no subaccount code', async () => {
      const Order = require('../../src/models/Order');
      const detail = await Order.getByIdWithDetails(orderId, ids.user);
      expect(detail).toBeTruthy();
      const text = JSON.stringify(detail);
      expect(text).not.toContain('ACCT_');
      expect(text).not.toMatch(/transaction_charge|store_share_c|subaccount/);
      expect(detail).not.toHaveProperty('metadata');
    });

    test('the customer\'s order list carries none of it either', async () => {
      const Order = require('../../src/models/Order');
      const list = await Order.getUserOrders(ids.user, 1, 20);
      const text = JSON.stringify(list);
      expect(text).not.toContain('ACCT_');
      expect(text).not.toMatch(/transaction_charge|store_share_c|subaccount/);
    });

    test('but the split IS on the payment row, for Flash\'s own admin panel', async () => {
      const payment = await paymentRow(orderId);
      expect(payment.metadata.split.subaccount_code).toBe(CODE);
    });
  });

  describe('the refund ceiling is ours', () => {
    let orderId;
    beforeEach(async () => {
      orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(
        charge(orderId, 19000, { feesSplit: appliedSplit(), subaccountCode: CODE }),
        { source: 'webhook' },
      );
      await pool.query("UPDATE orders SET status = 'paid', payment_status = 'paid' WHERE id = $1", [orderId]);
    });

    test('a refund larger than what the customer paid is refused', async () => {
      await expect(
        RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation', 200),
      ).rejects.toThrow(/Invalid refund amount/);
    });

    test('TWO REFUNDS AT ONCE: one is taken, the other is not a second refund', async () => {
      const [a, b] = await Promise.allSettled([
        RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation', 100),
        RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation', 100),
      ]);
      expect([a.status, b.status]).toEqual(['fulfilled', 'fulfilled']);

      // Whatever order they ran in, the money that left is counted once.
      const refunds = await pool.query(
        `SELECT amount, status FROM payment_refunds WHERE order_id = $1 AND status IN ('processing', 'completed')`,
        [orderId],
      );
      const total = refunds.rows.reduce((sum, r) => sum + Math.round(parseFloat(r.amount) * 100), 0);
      expect(total).toBeLessThanOrEqual(19000);
      expect(total).toBe(10000);
      expect(refunds.rows).toHaveLength(1);
    });
  });

  describe('what Flash is out of pocket for is RECORDED, never deducted', () => {
    async function paidPartnerOrder() {
      const orderId = await makeOrder({ storeId: ids.partner });
      await applyOrderCharge(
        charge(orderId, 19000, { feesSplit: appliedSplit(), subaccountCode: CODE }),
        { source: 'webhook' },
      );
      await pool.query("UPDATE orders SET status = 'paid', payment_status = 'paid' WHERE id = $1", [orderId]);
      return orderId;
    }

    test('a full refund records the store\'s whole share as owed', async () => {
      const orderId = await paidPartnerOrder();
      await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');

      const rows = await recoveries(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0].store_id).toBe(ids.partner);
      expect(parseFloat(rows[0].amount)).toBe(90);   // items R100 less R10 commission
      expect(rows[0].cause).toBe('refund');
      expect(rows[0].status).toBe('owed');           // never 'recovered' by code
      expect(rows[0].resolved_at).toBeNull();
    });

    test('a pre-pickup cancellation leaves the store the 10% it is entitled to keep', async () => {
      const orderId = await paidPartnerOrder();
      // The customer gets items less 15% plus the delivery fee; the store keeps
      // R10.00 of the item value for the work it had already done.
      await RefundService.refundOrderPayment(
        orderId, ids.user, 'customer_cancellation', 175, { storeKeeps: 10 },
      );
      const rows = await recoveries(orderId);
      expect(parseFloat(rows[0].amount)).toBe(80);   // R90 share less the R10 it keeps
      expect(rows[0].cause).toBe('partial_refund');
    });

    test('a return is recorded as a return', async () => {
      const orderId = await paidPartnerOrder();
      await RefundService.refundOrderPayment(orderId, ids.user, 'return', 50, { returnedGoods: 50 });
      const rows = await recoveries(orderId);
      expect(rows[0].cause).toBe('return');
      expect(parseFloat(rows[0].amount)).toBe(45);   // FI-412: what the store was paid for R50 of goods
    });

    test('a FLASH-OWNED order records nothing: nothing settled anywhere but Flash', async () => {
      const orderId = await makeOrder({ storeId: ids.flash });
      await applyOrderCharge(charge(orderId, 19000), { source: 'webhook' });
      await pool.query("UPDATE orders SET status = 'paid', payment_status = 'paid' WHERE id = $1", [orderId]);
      await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');
      expect(await recoveries(orderId)).toHaveLength(0);
    });

    test('nothing in the recovery row identifies a person or a bank account', async () => {
      const orderId = await paidPartnerOrder();
      await RefundService.refundOrderPayment(orderId, ids.user, 'customer_cancellation');
      const rows = await recoveries(orderId);
      const text = JSON.stringify(rows[0]);
      expect(text).not.toMatch(/@|account_number|7890|Partner Store CC/);
    });
  });
});
