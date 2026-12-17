'use strict';
/**
 * tests/unit/preTestflightPayments.test.js
 *
 * E2: a paid order is answered with 200 { alreadyPaid, paid, awaitingWebhook }
 *     (never an error, which every app build shows as "Payment Failed"), and
 *     Paystack is never called for it. Another user's order is still refused.
 * E6: a saved-card charge Paystack doesn't answer keeps its reference (the
 *     card may have been charged) and alerts admins; a definite refusal
 *     clears it as before.
 * E7: initialize passes saveCard only when it is exactly true.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/paystackService');
jest.mock('../../src/services/cashOtpService');
jest.mock('../../src/services/orderStateMachineService');
jest.mock('../../src/services/notificationService');
jest.mock('../../src/services/operatingHoursService');
jest.mock('../../src/services/driverCommissionService');
jest.mock('../../src/services/emailService', () => ({ sendPaymentAlertEmail: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/models/Payment');
jest.mock('../../src/models/Order');

const db = require('../../src/config/database');
const paystackService = require('../../src/services/paystackService');
const Payment = require('../../src/models/Payment');
const Order = require('../../src/models/Order');
const { sendPaymentAlertEmail } = require('../../src/services/emailService');
const PaymentController = require('../../src/controllers/paymentController');

const ORDER_ID = 'order-001';
const USER_ID = 'user-001';
const ALREADY_PAID = { alreadyPaid: true, paid: true, awaitingWebhook: true, orderId: ORDER_ID };

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

beforeEach(() => {
  jest.clearAllMocks();
  // Coming-soon products: no item in these orders is coming soon unless a
  // test says so (see the last describe).
  Order.comingSoonItemNames.mockResolvedValue([]);
});

describe('E2: initializePayment on a paid order', () => {
  const req = (body = {}) => ({ body: { orderId: ORDER_ID, ...body }, userId: USER_ID });

  test('a paid order gets 200 alreadyPaid and Paystack is never called', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ status: 'pending_store_acceptance', payment_status: 'paid' }] });
    const res = mockRes();
    await PaymentController.initializePayment(req(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(ALREADY_PAID);
    expect(paystackService.initializePayment).not.toHaveBeenCalled();
  });

  test('paid in the moment after the check: the locked refusal also becomes 200 alreadyPaid', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ status: 'payment_pending', payment_status: 'pending' }] });
    paystackService.initializePayment.mockRejectedValueOnce(new Error('Order already paid'));
    const res = mockRes();
    await PaymentController.initializePayment(req(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(ALREADY_PAID);
  });

  test("another user's order is still refused (nothing about it is revealed)", async () => {
    db.query.mockResolvedValueOnce({ rows: [] }); // the check is scoped to this user
    paystackService.initializePayment.mockRejectedValueOnce(new Error('Not your order'));
    const res = mockRes();
    await PaymentController.initializePayment(req(), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to initialize payment' });
  });

  test('a cancelled order is still 409 ORDER_CANCELLED', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ status: 'cancelled', payment_status: 'pending' }] });
    const res = mockRes();
    await PaymentController.initializePayment(req(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(paystackService.initializePayment).not.toHaveBeenCalled();
  });
});

describe('E7: initializePayment passes saveCard only when it is exactly true', () => {
  test.each([
    [true, true],
    [false, false],
    ['true', false],
    [1, false],
    [undefined, false],
  ])('saveCard %p -> %p', async (sent, expected) => {
    db.query.mockResolvedValueOnce({ rows: [{ status: 'payment_pending', payment_status: null }] });
    paystackService.initializePayment.mockResolvedValueOnce({ authorizationUrl: 'https://pay', reference: 'r' });
    const body = { orderId: ORDER_ID };
    if (sent !== undefined) body.saveCard = sent;
    const res = mockRes();
    await PaymentController.initializePayment({ body, userId: USER_ID }, res);
    expect(paystackService.initializePayment).toHaveBeenCalledWith(ORDER_ID, USER_ID, { saveCard: expected });
    expect(res.json).toHaveBeenCalledWith({ authorizationUrl: 'https://pay', reference: 'r' });
  });
});

// ─── chargeSavedCard ──────────────────────────────────────────────────────────

function savedCardSetup(orderRow) {
  Payment.getSavedCardById.mockResolvedValue({ id: 'card-1', authorization_code: 'AUTH_x' });
  db.query.mockImplementation(async (sql) => {
    if (String(sql).includes('SELECT email FROM users')) return { rows: [{ email: 'c@flash.invalid' }] };
    return { rows: [] };
  });
  const client = {
    query: jest.fn(async (sql) => {
      if (String(sql).includes('FOR UPDATE')) return { rows: orderRow ? [orderRow] : [] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  db.connect.mockResolvedValue(client);
  return client;
}

const UNPAID = {
  id: ORDER_ID, order_number: 'FLASH-ABC', total: '310.00', status: 'payment_pending',
  payment_status: null, paystack_reference: null, user_id: USER_ID,
};
const savedReq = () => ({ body: { orderId: ORDER_ID, cardId: 'card-1' }, userId: USER_ID });
const referenceCleared = () => db.query.mock.calls.some(([sql]) => String(sql).includes('paystack_reference = NULL'));

describe('E2: chargeSavedCard on a paid order', () => {
  test('200 alreadyPaid with success: true, and Paystack is never called', async () => {
    savedCardSetup({ ...UNPAID, status: 'pending_store_acceptance', payment_status: 'paid' });
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ ...ALREADY_PAID, success: true });
    expect(paystackService.chargeAuthorization).not.toHaveBeenCalled();
  });
});

describe('E6: chargeSavedCard when Paystack does not answer', () => {
  test('a timeout keeps the reference, answers 202 pending and alerts admins (order number + reference only)', async () => {
    savedCardSetup(UNPAID);
    paystackService.chargeAuthorization.mockRejectedValueOnce(new Error('Paystack request timeout'));
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);

    expect(referenceCleared()).toBe(false);
    expect(res.status).toHaveBeenCalledWith(202);
    const body = res.json.mock.calls[0][0];
    expect(body).toMatchObject({ success: false, status: 'pending', awaitingWebhook: true });
    expect(body.reference).toMatch(new RegExp(`^flash_sc_${ORDER_ID}_[0-9a-f]{16}$`));

    expect(sendPaymentAlertEmail).toHaveBeenCalledTimes(1);
    const alert = sendPaymentAlertEmail.mock.calls[0][0];
    expect(alert.orderId).toBe('FLASH-ABC');
    expect(alert.amount).toBeNull();
    expect(alert.details.join(' ')).toContain(body.reference);
    expect(JSON.stringify(alert)).not.toMatch(/c@flash\.invalid|AUTH_x|card-1/);
  });

  test('a failing alert email never changes the 202', async () => {
    savedCardSetup(UNPAID);
    paystackService.chargeAuthorization.mockRejectedValueOnce(new Error('socket hang up'));
    sendPaymentAlertEmail.mockRejectedValueOnce(new Error('mail down'));
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(res.status).toHaveBeenCalledWith(202);
    expect(referenceCleared()).toBe(false);
  });

  test('a definite refusal from Paystack clears the reference (400) and sends no alert', async () => {
    savedCardSetup(UNPAID);
    paystackService.chargeAuthorization.mockResolvedValueOnce({ status: false, message: 'Declined' });
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(referenceCleared()).toBe(true);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(sendPaymentAlertEmail).not.toHaveBeenCalled();
  });

  // CodeRabbit on #120: a decline Paystack reports inside a successful reply.
  test("Paystack answered and the transaction failed (declined): marked 'failed' for this attempt only (like the webhook), 400 with Paystack's reason, no alert", async () => {
    savedCardSetup(UNPAID);
    paystackService.chargeAuthorization.mockResolvedValueOnce({ status: true, data: { status: 'failed', gateway_response: 'Declined' } });
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: 'Declined' });
    expect(referenceCleared()).toBe(false);
    const mark = db.query.mock.calls.find(([sql]) => String(sql).includes("payment_status = 'failed'"));
    expect(mark).toBeTruthy();
    expect(String(mark[0])).toMatch(/AND paystack_reference = \$2 AND payment_status <> 'paid'/);
    expect(mark[1][0]).toBe(ORDER_ID);
    expect(mark[1][1]).toMatch(new RegExp(`^flash_sc_${ORDER_ID}_[0-9a-f]{16}$`));
    expect(sendPaymentAlertEmail).not.toHaveBeenCalled();
  });

  test.each(['pending', 'send_otp', 'ongoing'])('Paystack answered with status %p: unchanged, reference kept, 202 pending', async (status) => {
    savedCardSetup(UNPAID);
    paystackService.chargeAuthorization.mockResolvedValueOnce({ status: true, data: { status } });
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: false, status, awaitingWebhook: true });
    expect(referenceCleared()).toBe(false);
  });

  test('a charge Paystack accepted is unchanged: 202 success', async () => {
    savedCardSetup(UNPAID);
    paystackService.chargeAuthorization.mockResolvedValueOnce({ status: true, data: { status: 'success' } });
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, awaitingWebhook: true });
    expect(referenceCleared()).toBe(false);
    expect(sendPaymentAlertEmail).not.toHaveBeenCalled();
  });
});

// ─── Coming-soon products: payment start refuses (founder-approved) ──────────

describe('coming-soon items: every payment start answers 409 ITEM_COMING_SOON before Paystack', () => {
  const COMING_SOON = {
    error: '"Linen dress" is coming soon and can\'t be bought yet. Please cancel this order and order again without it.',
    code: 'ITEM_COMING_SOON',
  };

  test('card (initializePayment): 409, Paystack is never called, the check is scoped to this user', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ status: 'payment_pending', payment_status: null }] });
    Order.comingSoonItemNames.mockResolvedValueOnce(['Linen dress']);
    const res = mockRes();
    await PaymentController.initializePayment({ body: { orderId: ORDER_ID }, userId: USER_ID }, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(COMING_SOON);
    expect(Order.comingSoonItemNames).toHaveBeenCalledWith(ORDER_ID, USER_ID);
    expect(paystackService.initializePayment).not.toHaveBeenCalled();
  });

  test('card: two coming-soon items are both named', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ status: 'payment_pending', payment_status: null }] });
    Order.comingSoonItemNames.mockResolvedValueOnce(['Cap', 'Linen dress']);
    const res = mockRes();
    await PaymentController.initializePayment({ body: { orderId: ORDER_ID }, userId: USER_ID }, res);
    expect(res.json).toHaveBeenCalledWith({
      error: '"Cap", "Linen dress" are coming soon and can\'t be bought yet. Please cancel this order and order again without them.',
      code: 'ITEM_COMING_SOON',
    });
    expect(paystackService.initializePayment).not.toHaveBeenCalled();
  });

  test('saved card: 409 under the order lock, no reference written, Paystack never called', async () => {
    const client = savedCardSetup(UNPAID);
    Order.comingSoonItemNames.mockResolvedValueOnce(['Linen dress']);
    const res = mockRes();
    await PaymentController.chargeSavedCard(savedReq(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(COMING_SOON);
    expect(Order.comingSoonItemNames).toHaveBeenCalledWith(ORDER_ID, USER_ID, client);
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes('SET paystack_reference'))).toBe(false);
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(paystackService.chargeAuthorization).not.toHaveBeenCalled();
  });

  test('cash: 409 before anything about the order changes', async () => {
    const client = { query: jest.fn(async () => ({ rows: [] })), release: jest.fn() };
    db.connect.mockResolvedValue(client);
    Order.comingSoonItemNames.mockResolvedValueOnce(['Linen dress']);
    const res = mockRes();
    await PaymentController.cashOnDelivery({ body: { orderId: ORDER_ID }, userId: USER_ID, app: { get: () => null } }, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(COMING_SOON);
    expect(Payment.cashOnDelivery).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalled();
  });
});
