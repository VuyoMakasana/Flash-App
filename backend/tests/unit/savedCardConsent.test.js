'use strict';
/**
 * tests/unit/savedCardConsent.test.js
 *
 * E7 (pre-TestFlight, founder decision): a card is saved only when the
 * customer ticked "Save this card for next time". The tick travels as
 * metadata.saveCard === true on the Paystack transaction; the charge.success
 * webhook saves the card only then. Recording the payment is unaffected.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/models/Payment', () => ({ saveCard: jest.fn().mockResolvedValue() }));
jest.mock('../../src/services/orderChargeService', () => ({
  applyOrderCharge: jest.fn().mockResolvedValue({ outcome: 'duplicate' }),
  finishCardPayment: jest.fn(),
}));

const pool = require('../../src/config/database');
const Payment = require('../../src/models/Payment');
const { applyOrderCharge } = require('../../src/services/orderChargeService');
const WebhookController = require('../../src/controllers/webhookController');
const paystackService = require('../../src/services/paystackService');

beforeEach(() => jest.clearAllMocks());

function chargeEvent(metadataExtra) {
  return {
    id: 991,
    event: 'charge.success',
    data: {
      id: 555,
      reference: 'flash_order-1_abc',
      amount: 31000,
      currency: 'ZAR',
      authorization: { authorization_code: 'AUTH_x', reusable: true, last4: '4081' },
      metadata: { orderId: 'order-1', userId: 'user-1', ...metadataExtra },
    },
  };
}

describe('E7: the webhook saves the card only with metadata.saveCard === true', () => {
  test('saveCard true: saved, and the payment is still recorded', async () => {
    await WebhookController.handleChargeSuccess(chargeEvent({ saveCard: true }), null);
    expect(Payment.saveCard).toHaveBeenCalledTimes(1);
    expect(Payment.saveCard).toHaveBeenCalledWith('user-1', expect.objectContaining({ authorization_code: 'AUTH_x' }));
    expect(applyOrderCharge).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['missing (older app builds)', {}],
    ['false', { saveCard: false }],
    ['the string "true"', { saveCard: 'true' }],
    ['1', { saveCard: 1 }],
  ])('saveCard %s: not saved, and the payment is still recorded', async (_label, extra) => {
    await WebhookController.handleChargeSuccess(chargeEvent(extra), null);
    expect(Payment.saveCard).not.toHaveBeenCalled();
    expect(applyOrderCharge).toHaveBeenCalledTimes(1);
    expect(applyOrderCharge.mock.calls[0][0]).toMatchObject({ orderId: 'order-1', reference: 'flash_order-1_abc', amount: 31000 });
  });

  test('a card Paystack marks not reusable is never saved, even when ticked', async () => {
    const event = chargeEvent({ saveCard: true });
    event.data.authorization.reusable = false;
    await WebhookController.handleChargeSuccess(event, null);
    expect(Payment.saveCard).not.toHaveBeenCalled();
  });
});

describe('E7: initializePayment puts saveCard in the metadata only when true', () => {
  let requestSpy;
  beforeEach(() => {
    requestSpy = jest.spyOn(paystackService, 'request').mockResolvedValue({
      status: true, data: { authorization_url: 'https://paystack.com/pay/x', reference: 'flash_order-1_abc' },
    });
    const client = {
      query: jest.fn(async (sql) => (/FOR UPDATE/.test(sql)
        ? { rows: [{ id: 'order-1', total: '310.00', subtotal: '220.00', user_id: 'user-1', payment_status: null, paystack_reference: null, updated_at: new Date() }] }
        : { rows: [] })),
      release: jest.fn(),
    };
    pool.connect.mockResolvedValue(client);
    pool.query.mockResolvedValue({ rows: [{ email: 'c@flash.invalid' }] });
  });
  afterEach(() => requestSpy.mockRestore());

  const metadataSent = () => requestSpy.mock.calls.find((c) => c[1] === '/transaction/initialize')[2].metadata;

  test('saveCard true: metadata.saveCard is true', async () => {
    await paystackService.initializePayment('order-1', 'user-1', { saveCard: true });
    expect(metadataSent()).toEqual({ orderId: 'order-1', userId: 'user-1', platform: 'flash', saveCard: true });
  });

  test.each([
    ['no options (every existing caller)', undefined],
    ['saveCard false', { saveCard: false }],
    ['saveCard "true"', { saveCard: 'true' }],
  ])('%s: no saveCard in the metadata', async (_label, options) => {
    await paystackService.initializePayment('order-1', 'user-1', options);
    expect(metadataSent()).toEqual({ orderId: 'order-1', userId: 'user-1', platform: 'flash' });
  });
});
