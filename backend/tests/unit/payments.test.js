'use strict';
/**
 * tests/unit/payments.test.js
 *
 * Tests for PaymentController: initializePayment, confirmCashReceived (with
 * commission), chargeSavedCard, cash OTP, row-lock idempotency.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/paystackService');
jest.mock('../../src/services/cashOtpService');
jest.mock('../../src/services/orderStateMachineService');
jest.mock('../../src/services/fleetIntelligenceService');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/operatingHoursService');
jest.mock('../../src/services/driverCommissionService');
jest.mock('../../src/models/Payment');
jest.mock('../../src/models/Order');

const db                 = require('../../src/config/database');
const cashOtpService     = require('../../src/services/cashOtpService');
const commissionService  = require('../../src/services/driverCommissionService');
const { updateOrderStatus, releaseOrderRooms } = require('../../src/services/orderStateMachineService');
const PaymentController  = require('../../src/controllers/paymentController');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function mockClient(queryImpl) {
  const client = {
    query: jest.fn().mockImplementation(queryImpl || (() => Promise.resolve({ rows: [] }))),
    release: jest.fn(),
  };
  return client;
}

// ─── confirmCashReceived ──────────────────────────────────────────────────────

describe('PaymentController.confirmCashReceived', () => {
  beforeEach(() => jest.clearAllMocks());

  // FI-292: confirm refuses an orderId that isn't a UUID and a code that
  // isn't 6 digits before touching the database.
  const ORDER_ID = '0d3c1a2b-1111-4222-8333-444455556666';
  const cashRow = (over = {}) => ({
    id: ORDER_ID, order_number: 'FLASH-T1', driver_id: 'driver-001', payment_method: 'cash',
    payment_status: 'pending_cash', status: 'delivered', user_id: 'user-001', ...over,
  });
  const reqFor = (body) => ({ body, userId: 'driver-001', app: { get: () => null } });
  const sqlOf = (client) => client.query.mock.calls.map((c) => c[0]);

  test('returns 400 when orderId missing', async () => {
    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({}), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toMatchObject({ error: /orderId/ });
  });

  test('returns 400 when orderId is not a UUID, before any database work', async () => {
    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: 'order-001', otp: '123456' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('returns 400 when OTP missing', async () => {
    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('a code that is not 6 digits is refused without being checked or counted', async () => {
    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID, otp: '1234' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toMatchObject({ code: 'DELIVERY_CODE_FORMAT' });
    expect(cashOtpService.checkOtpInTransaction).not.toHaveBeenCalled();
    expect(db.connect).not.toHaveBeenCalled();
  });

  test('returns 403 when driver is not order owner, and never looks at the code (FI-292)', async () => {
    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })                                  // BEGIN
      .mockResolvedValueOnce({ rows: [cashRow({ driver_id: 'other-driver' })] }); // SELECT FOR UPDATE
    db.connect.mockResolvedValue(client);

    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID, otp: '123456' }), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(cashOtpService.checkOtpInTransaction).not.toHaveBeenCalled();
    expect(sqlOf(client)).toContain('ROLLBACK');
    expect(sqlOf(client)).not.toContain('COMMIT');
  });

  test('an order not yet delivered is refused before the code is checked (FI-294)', async () => {
    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [cashRow({ status: 'in_transit' })] });
    db.connect.mockResolvedValue(client);

    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID, otp: '123456' }), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(cashOtpService.checkOtpInTransaction).not.toHaveBeenCalled();
  });

  test('records commission on successful cash confirmation, completing inside the same transaction', async () => {
    cashOtpService.checkOtpInTransaction.mockResolvedValue({ status: 'valid' });
    commissionService.checkCommissionBlock.mockResolvedValue({ blocked: false, debtAmount: 0, unpaidDeliveries: 0 });
    commissionService.recordCashCommission.mockResolvedValue(20);
    updateOrderStatus.mockResolvedValue({ id: ORDER_ID, user_id: 'user-001', status: 'completed' });

    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })          // BEGIN
      .mockResolvedValueOnce({ rows: [cashRow()] }); // SELECT FOR UPDATE; the rest default to { rows: [] }
    db.connect.mockResolvedValue(client);

    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID, otp: '123456' }), res);

    expect(cashOtpService.checkOtpInTransaction).toHaveBeenCalledWith(client, ORDER_ID, '123456');
    expect(commissionService.recordCashCommission).toHaveBeenCalledWith(client, 'driver-001', ORDER_ID);
    expect(updateOrderStatus).toHaveBeenCalledWith(ORDER_ID, 'completed', expect.objectContaining({
      actorId: 'driver-001', actorRole: 'driver', externalClient: client,
    }));
    // COMMIT only after the completion step joined the transaction.
    const sql = sqlOf(client);
    expect(sql.filter((q) => q === 'COMMIT')).toHaveLength(1);
    expect(client.query.mock.invocationCallOrder[sql.indexOf('COMMIT')])
      .toBeGreaterThan(updateOrderStatus.mock.invocationCallOrder[0]);
    expect(res.json).toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.commission.recorded).toBe(true);
    // The controller reports back whatever recordCashCommission actually
    // computed and recorded for this order, not a hardcoded value.
    expect(body.commission.amount).toBe(20);
  });

  // ─── FI-329, from the founder's review of PR #169 ───────────────────────
  //
  // confirmCashReceived reaches 'completed' through updateOrderStatus with
  // its own externalClient, so updateOrderStatus's terminal-state release
  // does NOT run -- it belongs to this caller, exactly like the
  // emitOrderUpdate beside it. Without this the driver stayed in the
  // completed order's rooms until their app closed.

  test('a completed cash order releases the driver from its rooms, after COMMIT', async () => {
    cashOtpService.checkOtpInTransaction.mockResolvedValue({ status: 'valid' });
    commissionService.checkCommissionBlock.mockResolvedValue({ blocked: false, debtAmount: 0, unpaidDeliveries: 0 });
    commissionService.recordCashCommission.mockResolvedValue(20);
    updateOrderStatus.mockResolvedValue({
      id: ORDER_ID, user_id: 'user-001', driver_id: 'driver-001', status: 'completed',
    });

    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [cashRow()] });
    db.connect.mockResolvedValue(client);
    const io = { to: jest.fn(() => ({ emit: jest.fn() })), in: jest.fn(() => ({ socketsLeave: jest.fn() })) };

    await PaymentController.confirmCashReceived(
      { body: { orderId: ORDER_ID, otp: '123456' }, userId: 'driver-001', app: { get: () => io } },
      mockRes(),
    );

    expect(releaseOrderRooms).toHaveBeenCalledTimes(1);
    expect(releaseOrderRooms).toHaveBeenCalledWith(io, ORDER_ID, 'driver-001');
    // After the COMMIT, never inside the transaction.
    const sql = sqlOf(client);
    expect(releaseOrderRooms.mock.invocationCallOrder[0])
      .toBeGreaterThan(client.query.mock.invocationCallOrder[sql.indexOf('COMMIT')]);
  });

  test('a rolled-back cash confirmation releases nothing', async () => {
    cashOtpService.checkOtpInTransaction.mockResolvedValue({ status: 'valid' });
    commissionService.recordCashCommission.mockResolvedValue(20);
    updateOrderStatus.mockRejectedValue(new Error('injected failure before COMMIT'));

    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [cashRow()] });
    db.connect.mockResolvedValue(client);
    const io = { to: jest.fn(() => ({ emit: jest.fn() })), in: jest.fn(() => ({ socketsLeave: jest.fn() })) };

    await PaymentController.confirmCashReceived(
      { body: { orderId: ORDER_ID, otp: '123456' }, userId: 'driver-001', app: { get: () => io } },
      mockRes(),
    );

    // The order is not completed, so the driver still owns it.
    expect(releaseOrderRooms).not.toHaveBeenCalled();
    expect(sqlOf(client)).toContain('ROLLBACK');
  });

  test('a wrong code is COMMITTED (counted), never rolled back (FI-292)', async () => {
    cashOtpService.checkOtpInTransaction.mockResolvedValue({ status: 'wrong', triesLeft: 4, cancelled: false });
    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [cashRow()] });
    db.connect.mockResolvedValue(client);

    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID, otp: '654321' }), res);

    expect(sqlOf(client)).toContain('COMMIT');
    expect(sqlOf(client)).not.toContain('ROLLBACK');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0]).toEqual({ error: 'That code is wrong. 4 tries left.', code: 'DELIVERY_CODE_WRONG', triesLeft: 4 });
    expect(commissionService.recordCashCommission).not.toHaveBeenCalled();
    expect(updateOrderStatus).not.toHaveBeenCalled();
  });

  test('if the completion step fails, everything rolls back and the answer is a calm 500', async () => {
    cashOtpService.checkOtpInTransaction.mockResolvedValue({ status: 'valid' });
    commissionService.recordCashCommission.mockResolvedValue(20);
    updateOrderStatus.mockRejectedValue(new Error('boom'));
    const client = mockClient();
    client.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [cashRow()] });
    db.connect.mockResolvedValue(client);
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = mockRes();
    await PaymentController.confirmCashReceived(reqFor({ orderId: ORDER_ID, otp: '123456' }), res);

    expect(sqlOf(client)).toContain('ROLLBACK');
    expect(sqlOf(client)).not.toContain('COMMIT');
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json.mock.calls[0][0].error).not.toMatch(/boom/);
    expect(client.release).toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ─── initializePayment ────────────────────────────────────────────────────────

describe('PaymentController.initializePayment', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns 400 when orderId missing', async () => {
    const req = { body: {}, userId: 'user-001', app: { get: () => null } };
    const res = mockRes();
    await PaymentController.initializePayment(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('returns payment URL on success', async () => {
    const paystackService = require('../../src/services/paystackService');
    paystackService.initializePayment = jest.fn().mockResolvedValue({
      authorization_url: 'https://paystack.com/pay/test',
      reference: 'flash_123',
    });

    const req = { body: { orderId: 'order-001' }, userId: 'user-001', app: { get: () => null } };
    const res = mockRes();
    await PaymentController.initializePayment(req, res);
    expect(res.json).toHaveBeenCalled();
  });
});

// ─── sendCashOtp ──────────────────────────────────────────────────────────────

describe('PaymentController.sendCashOtp', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns 403 when driver is not the assigned driver', async () => {
    db.query.mockResolvedValue({
      rows: [{
        id: 'order-001', user_id: 'user-001', driver_id: 'other-driver',
        payment_method: 'cash', payment_status: 'pending_cash', status: 'in_transit',
      }],
    });

    const req = { body: { orderId: 'order-001' }, userId: 'driver-hacker', app: { get: () => null } };
    const res = mockRes();
    await PaymentController.sendCashOtp(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('returns 409 when order not in correct state', async () => {
    db.query.mockResolvedValue({
      rows: [{
        id: 'order-001', user_id: 'user-001', driver_id: 'driver-001',
        payment_method: 'cash', payment_status: 'pending_cash', status: 'created',
      }],
    });

    const req = { body: { orderId: 'order-001' }, userId: 'driver-001', app: { get: () => null } };
    const res = mockRes();
    await PaymentController.sendCashOtp(req, res);
    expect(res.status).toHaveBeenCalledWith(409);
  });

  // FI-291: card orders are completed with the same code. Their customer must
  // be told about a delivery code, not a "cash" one, and the push must still
  // go out (it is the customer's cue to open the order and read the code).
  describe('wording by payment type', () => {
    const { pushInBackground } = require('../../src/services/notificationService');

    function setup(order) {
      db.query
        .mockResolvedValueOnce({ rows: [order] })                       // the order
        .mockResolvedValueOnce({ rows: [{ push_token: 'ExponentPushToken[x]' }] }); // the customer's token
      cashOtpService.generateOtp.mockResolvedValue({
        otp: '123456', order: { cash_otp_expires_at: '2026-12-20T06:00:00Z' },
      });
      const emit = jest.fn();
      const io = { to: jest.fn(() => ({ emit })) };
      return { io, emit };
    }

    test('card order (paid, delivered): sent, with "delivery code" wording', async () => {
      const { io, emit } = setup({
        id: 'order-002', user_id: 'user-002', driver_id: 'driver-001',
        payment_method: 'card', payment_status: 'paid', status: 'delivered',
      });
      const req = { body: { orderId: 'order-002' }, userId: 'driver-001', app: { get: () => io } };
      const res = mockRes();

      await PaymentController.sendCashOtp(req, res);

      expect(res.status).not.toHaveBeenCalled();
      expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, orderId: 'order-002' });
      expect(emit.mock.calls[0][1].message).toBe('Your Flash driver asked for your delivery code.');
      const push = pushInBackground.mock.calls[0][0];
      expect(push.title).toBe('Your Delivery Code');
      expect(push.body).toMatch(/View Delivery Code/);
      expect(JSON.stringify(push)).not.toMatch(/123456/); // the code itself never goes in a push
      expect(push.title).not.toMatch(/cash/i);
    });

    test('cash order (pending_cash, in transit): unchanged cash wording', async () => {
      const { io, emit } = setup({
        id: 'order-003', user_id: 'user-003', driver_id: 'driver-001',
        payment_method: 'cash', payment_status: 'pending_cash', status: 'in_transit',
      });
      const req = { body: { orderId: 'order-003' }, userId: 'driver-001', app: { get: () => io } };
      const res = mockRes();

      await PaymentController.sendCashOtp(req, res);

      expect(res.status).not.toHaveBeenCalled();
      expect(emit.mock.calls[0][1].message).toBe('Your Flash driver requested a cash confirmation OTP.');
      const push = pushInBackground.mock.calls[0][0];
      expect(push.title).toBe('Cash Confirmation Code');
      expect(JSON.stringify(push)).not.toMatch(/123456/);
    });
  });
});
