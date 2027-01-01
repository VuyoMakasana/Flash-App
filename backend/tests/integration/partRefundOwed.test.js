'use strict';
/**
 * tests/integration/partRefundOwed.test.js — FI-412 and FI-414.
 *
 * What a partner shop is recorded as owing after every kind of refund, against
 * a REAL local Postgres: the order, its payment with the split on it, the
 * refund row and the store_refund_recoveries row are all the real thing. One
 * order is used throughout, the one in the approved plan:
 *
 *   goods R348.00, delivery R40.00, commission 10%, so the shop was paid
 *   R313.20 and Flash R74.80.
 *
 * Paystack, email and push are mocked; no network call is made. Every row is
 * removed in afterAll. Skipped without DATABASE_URL (tests/setup/testEnv.js
 * refuses anything that is not a local database).
 */
const crypto = require('crypto');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/paystackService', () => ({
  refundTransaction: jest.fn(),
  request: jest.fn(),
  fetchTransactionStatus: jest.fn(),
  amountMatchesOrder: (charge, total) => Math.round(parseFloat(total) * 100) === Number(charge.amount)
    && String(charge.currency || 'ZAR').toUpperCase() === 'ZAR',
}));
jest.mock('../../src/services/emailService', () => new Proxy({}, {
  get: () => jest.fn().mockResolvedValue(null),
}));
jest.mock('../../src/services/notificationService', () => ({
  notifyUserReturnUpdate: jest.fn().mockResolvedValue(),
  notifyUser: jest.fn().mockResolvedValue(),
}));

const d = process.env.DATABASE_URL ? describe : describe.skip;
const CODE = 'ACCT_fi412partrefund';

d('FI-412: what a shop owes after a refund (real database)', () => {
  let pool;
  let RefundService;
  let Return;
  let retryCancelledOrderRefund;
  let applyOrderCharge;
  let paystackService;
  let refundOrderAction;
  let raiseSpy;

  const tag = `fi412-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = { orders: [], stores: [] };
  let n = 0;
  let txn = 7700000;

  async function makeStore(name, flashOwned) {
    const r = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng)
       VALUES ($1, 'approved', true, $2, -33.9608, 25.6022) RETURNING id`,
      [`${tag} ${name}`, flashOwned],
    );
    ids.stores.push(r.rows[0].id);
    return r.rows[0].id;
  }

  // A delivered order, paid through the real charge path so the split, the
  // stamped rate and the payment row are written by the code that writes them
  // in production.
  async function paidOrder({ storeId = ids.partner, status = 'delivered' } = {}) {
    n += 1;
    const id = crypto.randomUUID();
    ids.orders.push(id);
    await pool.query(
      `INSERT INTO orders (id, user_id, order_number, subtotal, delivery_fee, premium_discount_applied, total,
                           store_id, status, payment_status, payment_method, pickup_address, dropoff_address,
                           pickup_lat, pickup_lng, dropoff_lat, dropoff_lng)
       VALUES ($1, $2, $3, 348.00, 40.00, 0, 388.00, $4, 'payment_pending', 'pending', 'card', 'Shop', 'Home',
               -33.9608, 25.6022, -33.9650, 25.6060)`,
      [id, ids.user, `${tag}-${n}`, storeId],
    );
    txn += 1;
    const split = storeId === ids.partner;
    const out = await applyOrderCharge({
      orderId: id, reference: `flash_${id}_${crypto.randomBytes(4).toString('hex')}`, transactionId: `${txn}${Math.floor(Math.random() * 1000)}`, amount: 38800, currency: 'ZAR',
      feesSplit: split ? {
        paystack: 1409, integration: 6071, subaccount: 31320,
        params: { bearer: 'account', transaction_charge: '7480', percentage_charge: '10' },
      } : null,
      subaccountCode: split ? CODE : null,
    }, { source: 'webhook' });
    expect(out.outcome).toBe('paid');
    await pool.query('UPDATE orders SET status = $2, delivered_at = NOW() - INTERVAL \'1 day\' WHERE id = $1', [id, status]);
    return id;
  }

  const owed = async (id) => (await pool.query(
    `SELECT amount, cause, status, store_id FROM store_refund_recoveries WHERE order_id = $1 ORDER BY created_at, id`, [id],
  )).rows.map((r) => ({ ...r, amount: Number(r.amount) }));
  const amounts = async (id) => (await owed(id)).map((r) => r.amount);
  const refunds = async (id) => (await pool.query(
    'SELECT id, amount, status, reason FROM payment_refunds WHERE order_id = $1 ORDER BY created_at, id', [id],
  )).rows;
  // Paystack confirms every refund still in flight on the order.
  const confirm = (id) => pool.query(
    "UPDATE payment_refunds SET status = 'completed', completed_at = NOW() WHERE order_id = $1 AND status = 'processing'", [id],
  );
  const part = async (id, goods, delivery, goodwill, reason = 'x') => {
    const refund = await RefundService.adminRefund(id, { parts: { goods, delivery, goodwill }, reason, adminId: ids.admin });
    await confirm(id);
    return refund;
  };
  const full = async (id) => { await RefundService.adminRefund(id, { reason: 'x', adminId: ids.admin }); await confirm(id); };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    RefundService = require('../../src/services/refundService');
    Return = require('../../src/models/Return');
    ({ retryCancelledOrderRefund } = require('../../src/services/paymentReconciliationJob'));
    ({ applyOrderCharge } = require('../../src/services/orderChargeService'));
    ({ refundOrderAction } = require('../../src/adminRefundAction'));
    paystackService = require('../../src/services/paystackService');
    ids.user = (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [tag, `${tag}@example.test`],
    )).rows[0].id;
    ids.admin = (await pool.query(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [tag, `${tag}-admin@example.test`],
    )).rows[0].id;
    ids.partner = await makeStore('partner', false);
    ids.flash = await makeStore('flash', true);
    await pool.query(
      `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, account_last4, account_name, is_active)
       VALUES ($1, $2, '632005', '7890', 'Partner Store CC', true)`,
      [ids.partner, CODE],
    );
  }, 120000);

  beforeEach(() => {
    raiseSpy = jest.spyOn(require('../../src/services/alertService'), 'raise').mockResolvedValue({ delivered: 1 });
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    paystackService.refundTransaction.mockReset();
    paystackService.refundTransaction.mockImplementation(async () => (
      { status: true, data: { id: `rf_${crypto.randomBytes(6).toString('hex')}` } }
    ));
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    const children = (await pool.query('SELECT id FROM orders WHERE parent_order_id = ANY($1::uuid[])', [ids.orders])).rows.map((r) => r.id);
    const own = [ids.orders];
    for (const [sql, args] of [
      ['DELETE FROM return_request_items WHERE return_id IN (SELECT id FROM return_requests WHERE order_id = ANY($1::uuid[]))', own],
      ['DELETE FROM return_requests WHERE order_id = ANY($1::uuid[])', own],
      ['DELETE FROM store_refund_recoveries WHERE order_id = ANY($1::uuid[])', own],
      ['DELETE FROM payment_refunds WHERE order_id = ANY($1::uuid[])', own],
      ['DELETE FROM payments WHERE order_id = ANY($1::uuid[])', own],
      ['DELETE FROM order_cancellations WHERE order_id = ANY($1::uuid[])', own],
      ['DELETE FROM order_items WHERE order_id = ANY($1::uuid[])', own],
      ['DELETE FROM orders WHERE id = ANY($1::uuid[])', [children]],
      ['DELETE FROM orders WHERE id = ANY($1::uuid[])', own],
      ['DELETE FROM store_subaccounts WHERE store_id = ANY($1::uuid[])', [ids.stores]],
      ['DELETE FROM stores WHERE id = ANY($1::uuid[])', [ids.stores]],
      ['DELETE FROM admin_actions WHERE admin_id = $1', [ids.admin]],
      ['DELETE FROM admins WHERE id = $1', [ids.admin]],
      ['DELETE FROM users WHERE id = $1', [ids.user]],
    ]) await pool.query(sql, args).catch(() => {});
    await pool.end();
  });

  test('the order really is the one in the plan: the shop was paid R313.20 at a stamped 10%', async () => {
    const id = await paidOrder();
    const o = (await pool.query('SELECT commission_rate_applied, store_commission FROM orders WHERE id = $1', [id])).rows[0];
    expect([Number(o.commission_rate_applied), Number(o.store_commission)]).toEqual([0.1, 34.8]);
    const p = (await pool.query("SELECT metadata FROM payments WHERE order_id = $1 AND status = 'paid'", [id])).rows[0];
    expect(p.metadata).toMatchObject({ split_mismatch: false, split: { store_share_c: 31320 }, observed: { subaccount_c: 31320 } });
  });

  describe('a part refund by an admin', () => {
    //  goods   delivery goodwill   sent    owed
    test.each([
      ['0', '40', '0', 40, []],
      ['100', '0', '0', 100, [90]],
      ['100', '40', '0', 140, [90]],
      ['0', '0', '50', 50, []],
      ['100', '40', '20', 160, [90]],
      ['348', '0', '0', 348, [313.2]],
      ['12.35', '0', '0', 12.35, [11.11]], // commission R1.235 is rounded to R1.24, as at payment
    ])('goods R%s, delivery R%s, goodwill R%s', async (goods, delivery, goodwill, sent, expected) => {
      const id = await paidOrder();
      await part(id, goods, delivery, goodwill, 'One item damaged');
      expect(await amounts(id)).toEqual(expected);
      for (const row of await owed(id)) expect(row).toMatchObject({ cause: 'partial_refund', status: 'owed', store_id: ids.partner });

      // The customer gets all of it, whatever the shop owes, and the order is
      // still a paid one.
      expect(paystackService.refundTransaction.mock.calls.map((c) => c[1])).toEqual([Math.round(sent * 100)]);
      const [row] = await refunds(id);
      expect(Number(row.amount)).toBe(sent);
      const two = (v) => Number(v).toFixed(2);
      expect(row.reason).toBe(`admin_partial:goods=${two(goods)},delivery=${two(delivery)},goodwill=${two(goodwill)}:One item damaged`);
      expect((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [id])).rows[0].payment_status).toBe('paid');
      expect(raiseSpy).not.toHaveBeenCalled();
    });

    test('several part refunds add up, and can never come to more than the shop was paid', async () => {
      const id = await paidOrder();
      await part(id, '100', '0', '0');
      await part(id, '100', '40', '0');
      await part(id, '148', '0', '0');
      expect(await amounts(id)).toEqual([90, 90, 133.2]);
    });

    test('everything left, typed as parts: what was typed still decides, so goodwill stays with Flash', async () => {
      const goodwill = await paidOrder();
      await part(goodwill, '0', '0', '388');
      expect((await refunds(goodwill))[0].reason).toBe('admin_full:goods=0.00,delivery=0.00,goodwill=388.00:x');
      expect((await pool.query('SELECT payment_status FROM orders WHERE id = $1', [goodwill])).rows[0].payment_status).toBe('refund_pending');
      expect(await owed(goodwill)).toEqual([]);

      const everything = await paidOrder();
      await part(everything, '348', '40', '0');
      expect(await owed(everything)).toEqual([{ amount: 313.2, cause: 'refund', status: 'owed', store_id: ids.partner }]);
    });

    test('goods, delivery and goodwill together can not be more than is left', async () => {
      const id = await paidOrder();
      await part(id, '0', '0', '100');
      await expect(part(id, '200', '40', '48.01')).rejects.toThrow(/can't be more than R288\.00 \(what's left of the R388\.00 paid\)/);
      await part(id, '200', '40', '48'); // exactly what is left
      expect(await amounts(id)).toEqual([180]);
    });

    test("no more for goods, or delivery, than was paid for it, even when the last reason looks like a split", async () => {
      const id = await paidOrder();
      await part(id, '300', '0', '0', 'goods=1.00,delivery=40.00,goodwill=0.00: wrong size, she said: "goods=0"');
      await expect(part(id, '48.01', '0', '0')).rejects.toThrow(/goods part can't be more than R48\.00 \(what's left of the R348\.00 paid for goods\)/);
      await expect(part(id, '0', '40.01', '0')).rejects.toThrow(/delivery part can't be more than R40\.00/);
      await part(id, '48', '40', '0');
      expect(await refunds(id)).toHaveLength(2); // a refused refund leaves no row
      expect(await amounts(id)).toEqual([270, 43.2]);
    });

    test('a bare amount is refused, never taken as a full refund', async () => {
      const id = await paidOrder();
      for (const amount of ['50', 50, '']) {
        await expect(RefundService.adminRefund(id, { amount, reason: 'x', adminId: ids.admin })).rejects.toThrow(/how much of the refund is goods/);
      }
      expect(await refunds(id)).toEqual([]);
      expect(paystackService.refundTransaction).not.toHaveBeenCalled();
    });

    test('no stamped rate: the customer is refunded, nothing is guessed, and the founder is told', async () => {
      const id = await paidOrder();
      await pool.query('UPDATE orders SET commission_rate_applied = NULL WHERE id = $1', [id]);
      await part(id, '100', '0', '0');
      expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
      expect(await refunds(id)).toHaveLength(1);
      expect(await owed(id)).toEqual([]);
      const alert = raiseSpy.mock.calls.map(([a]) => a).find((a) => a.event === 'recovery_record_failed');
      expect(alert.lines.join(' ')).toContain('the order has no commission rate stamped on it');
    });
  });

  describe('a full refund is as it was', () => {
    test('of the whole order: the whole share', async () => {
      const id = await paidOrder();
      await full(id);
      expect(await owed(id)).toEqual([{ amount: 313.2, cause: 'refund', status: 'owed', store_id: ids.partner }]);
      expect((await refunds(id))[0].reason).toBe('admin_full:x');
    });

    test('of the rest, after R100 of goods: R223.20 more, R313.20 in all', async () => {
      const id = await paidOrder();
      await part(id, '100', '0', '0');
      await full(id);
      expect(await amounts(id)).toEqual([90, 223.2]);
    });
  });

  test("Flash's own shop: the same form, and nothing is ever recorded as owed", async () => {
    const id = await paidOrder({ storeId: ids.flash });
    await part(id, '100', '40', '20');
    await full(id);
    expect(await refunds(id)).toHaveLength(2);
    expect(await owed(id)).toEqual([]);
    expect(raiseSpy).not.toHaveBeenCalled();
  });

  // The Terms let the shop keep 10% of the items (R34.80) when a customer
  // cancels after it has prepared the order; a driver was assigned, so 5% more
  // is held back. R295.80 of goods and the R40.00 delivery go back.
  describe('a cancellation with a charge (FI-414)', () => {
    async function cancelledOrder() {
      const id = await paidOrder({ status: 'cancelled' });
      await pool.query(
        `INSERT INTO order_cancellations (order_id, cancelled_by_role, cancelled_by_id, refund_mode, item_value_at_cancellation,
                                          store_amount, driver_amount, customer_item_refund, delivery_fee_refunded)
         VALUES ($1, 'user', $2, 'pre_pickup_split', 348.00, 34.80, 17.40, 295.80, 40.00)`,
        [id, ids.user],
      );
      return id;
    }
    const firstTry = (id) => RefundService.refundOrderPayment(id, ids.user, 'customer_cancellation', 335.8, { storeKeeps: 34.8 });
    const retry = async (id) => {
      const plan = (await pool.query(
        `SELECT o.id, o.user_id, oc.refund_mode, oc.customer_item_refund, oc.delivery_fee_refunded, oc.store_amount
           FROM orders o JOIN order_cancellations oc ON oc.order_id = o.id WHERE o.id = $1`, [id],
      )).rows[0];
      return retryCancelledOrderRefund(plan);
    };

    test('the shop keeps its R34.80', async () => {
      const id = await cancelledOrder();
      await firstTry(id);
      expect(await amounts(id)).toEqual([278.4]);
    });

    test('Paystack refuses the first try and the automatic retry goes through: still only R278.40', async () => {
      const id = await cancelledOrder();
      paystackService.refundTransaction.mockRejectedValueOnce(new Error('Paystack down'));
      await expect(firstTry(id)).rejects.toThrow('Paystack down');
      await retry(id);
      expect((await refunds(id)).map((r) => [r.status, Number(r.amount)])).toEqual([['failed', 335.8], ['processing', 335.8]]);
      expect(await amounts(id)).toEqual([278.4]);
    });

    test('the retry is the first to record anything: R278.40, not the whole share', async () => {
      const id = await cancelledOrder();
      await retry(id);
      expect(await amounts(id)).toEqual([278.4]);
    });

    test("the job's own query and the admin's Retry refund button carry what the shop keeps", async () => {
      const { manualRetryOrderRefund, reconcileMissingRefunds } = require('../../src/services/paymentReconciliationJob');
      const byButton = await cancelledOrder();
      await manualRetryOrderRefund(byButton);
      expect(await amounts(byButton)).toEqual([278.4]);

      const byJob = await cancelledOrder();
      await pool.query("UPDATE orders SET updated_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [byJob]);
      const real = RefundService.refundOrderPayment;
      // Only this test's order: the job sweeps the whole table.
      jest.spyOn(RefundService, 'refundOrderPayment').mockImplementation((orderId, ...rest) => (
        orderId === byJob ? real.call(RefundService, orderId, ...rest) : Promise.resolve(null)
      ));
      await reconcileMissingRefunds();
      expect(await amounts(byJob)).toEqual([278.4]);
    });
  });

  describe('a return approved after inspection', () => {
    // Two lines: R100.00 and R248.00.
    async function returned(type, lines, { notes } = {}) {
      const id = await paidOrder();
      const items = [];
      for (const price of [100, 248]) {
        items.push((await pool.query(
          `INSERT INTO order_items (order_id, product_id, product_name, size, quantity, unit_price, total_price)
           VALUES ($1, $2, 'Linen dress', 'M', 1, $3, $3) RETURNING id`, [id, crypto.randomUUID(), price],
        )).rows[0].id);
      }
      const ret = await Return.requestReturnV46(id, ids.user, {
        return_type: type, resolution: 'refund', conditions_confirmed: true,
        items: lines.map((i) => ({ order_item_id: items[i], quantity_returned: 1 })),
      }, type === 'change_of_mind' ? [] : [{ publicId: `${tag}/p`, resourceType: 'image' }]);
      const approved = await Return.approveReturn(ret.id, ids.admin);
      await pool.query("UPDATE orders SET status = 'completed' WHERE id = $1", [approved.returnOrder.id]);
      const decide = () => Return.decideAfterInspection(ret.id, { decision: 'approve', notes, adminId: ids.admin });
      return { id, ret, decide };
    }

    test('a change of mind, all the goods: the whole R313.20, though the customer paid for the collection', async () => {
      const { id, ret, decide } = await returned('change_of_mind', [0, 1]);
      const fee = Number(ret.fee_amount);
      expect(fee).toBeGreaterThan(0);
      await decide();
      const [row] = await refunds(id);
      expect(Number(row.amount)).toBe(348 - fee);
      expect(row.reason).toMatch(new RegExp(`^admin_partial:goods=${(348 - fee).toFixed(2)},delivery=0\\.00,goodwill=0\\.00:Return \\(change_of_mind\\)`));
      expect(await owed(id)).toEqual([{ amount: 313.2, cause: 'return', status: 'owed', store_id: ids.partner }]);
    });

    test('a change of mind, the R248 item only: its share of that item, R223.20', async () => {
      const { id, decide } = await returned('change_of_mind', [1]);
      await decide();
      expect(await owed(id)).toEqual([{ amount: 223.2, cause: 'return', status: 'owed', store_id: ids.partner }]);
    });

    test('the wrong item, R100 plus the delivery fee: R90, nothing for the delivery', async () => {
      const { id, decide } = await returned('wrong_item', [0]);
      await decide();
      const [row] = await refunds(id);
      expect(Number(row.amount)).toBe(140);
      expect(row.reason).toMatch(/^admin_partial:goods=100\.00,delivery=40\.00,goodwill=0\.00:Return \(wrong_item\)/);
      expect(await owed(id)).toEqual([{ amount: 90, cause: 'return', status: 'owed', store_id: ids.partner }]);
    });

    test('everything was wrong: a full refund, the whole share, still recorded as a return', async () => {
      const { id, decide } = await returned('wrong_item', [0, 1]);
      await decide();
      expect((await refunds(id))[0].reason).toMatch(/^admin_full:goods=348\.00,delivery=40\.00,goodwill=0\.00:Return/);
      expect(await owed(id)).toEqual([{ amount: 313.2, cause: 'return', status: 'owed', store_id: ids.partner }]);
    });

    test('a return made before the new returns policy: its flat fee is not taken off what the shop owes either', async () => {
      const { id, ret } = await returned('change_of_mind', [0, 1]);
      // What such a return looks like: no type, and the old R100.00 fee.
      await pool.query(
        `UPDATE return_requests SET return_type = NULL, resolution = NULL, fee_amount = 100.00, refund_amount = 248.00 WHERE id = $1`,
        [ret.id],
      );
      await Return.finalizeRefund(ret.id);
      expect((await refunds(id)).map((r) => Number(r.amount))).toEqual([248]);
      expect(await owed(id)).toEqual([{ amount: 313.2, cause: 'return', status: 'owed', store_id: ids.partner }]);
      expect(raiseSpy).not.toHaveBeenCalled();
    });

    test('interrupted after the refund was sent: it finds its own refund, whatever the notes say, and never refunds twice', async () => {
      const { id, ret, decide } = await returned('damaged', [0], { notes: 'Seam torn: twice, photo 2: goods=0.00,delivery=0.00,goodwill=0.00:ok' });
      await decide();
      await pool.query("UPDATE return_requests SET status = 'refunding', inspected_at = NOW() - INTERVAL '3 minutes' WHERE id = $1", [ret.id]);
      await pool.query("UPDATE payment_refunds SET created_at = NOW() - INTERVAL '2 minutes' WHERE order_id = $1", [id]);
      expect(await decide()).toMatchObject({ status: 'refunded', recovered: true });
      expect(await refunds(id)).toHaveLength(1);
      expect(await amounts(id)).toEqual([90]);
      expect(paystackService.refundTransaction).toHaveBeenCalledTimes(1);
    });
  });

  test('from the admin page: the refund, what the shop owes and the audit entry all agree', async () => {
    const id = await paidOrder();
    const record = { id: () => id, param: () => null, toJSON: () => ({}) };
    const post = (payload) => refundOrderAction(null).handler({ method: 'post', payload }, {}, { record, currentAdmin: { id: ids.admin } });
    const reason = 'Driver was late: customer said "goods=ok", fine';

    const missing = await post({ kind: 'part', goods: '100', delivery: '40', goodwill: '', reason });
    expect(missing.notice).toMatchObject({ type: 'error', message: 'Refund not sent: Fill in the Flash goodwill part (type 0 if none)' });
    const sent = await post({ kind: 'part', goods: '100', delivery: '40', goodwill: '20', reason });
    expect(sent.notice.type).toBe('success');
    expect(sent.notice.message).toContain('R160.00 (partial) sent to Paystack: goods R100.00, delivery R40.00, Flash goodwill R20.00');

    const audit = (await pool.query(
      'SELECT action_type, metadata FROM admin_actions WHERE target_id = $1 ORDER BY created_at, id', [id],
    )).rows;
    expect(audit).toEqual([
      { action_type: 'order_refund_admin_failed', metadata: { kind: 'part', goods: '100', delivery: '40', goodwill: '', reason, error: 'Fill in the Flash goodwill part (type 0 if none)' } },
      { action_type: 'order_refund_admin', metadata: { refundId: (await refunds(id))[0].id, amount: '160.00', kind: 'partial', reason, goods: '100.00', delivery: '40.00', goodwill: '20.00' } },
    ]);
    expect(await amounts(id)).toEqual([90]);
  });
});
