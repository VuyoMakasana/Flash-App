'use strict';
/**
 * tests/unit/rateDriverAlreadyRated.test.js
 *
 * FI-367, the server half of the stuck rating pop-up.
 *
 * OrderController.rateDriver answered EVERY failure with the same shape --
 * 400 and a sentence -- so the app could not tell "you already rated this"
 * apart from "the network died". The pop-up swallowed both and stayed up.
 *
 * The already-rated case now answers 409 with code: 'ALREADY_RATED', which
 * the customer app treats as success and closes on. What matters here, and
 * what these tests pin, is that it is the ONLY case that changed: every
 * other refusal keeps the status and message it answered with before, so no
 * existing client behaviour moves.
 *
 * The code is matched on the message Rating.submitRating throws, so the
 * exact string is part of the contract between the two files. The first
 * test below fails loudly if anyone edits it on either side.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/Rating');

const db = require('../../src/config/database');
const Rating = require('../../src/models/Rating');
const OrderController = require('../../src/controllers/orderController');

const ORDER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DRIVER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function mockReq(body = { rating: 5 }) {
  return { params: { orderId: ORDER_ID }, body, userId: USER_ID };
}

// The order lookup the controller does before calling Rating.
const orderFound = () => db.query.mockResolvedValue({ rows: [{ driver_id: DRIVER_ID }] });

describe('OrderController.rateDriver — the ALREADY_RATED answer (FI-367)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.query = jest.fn();
  });

  test('a second rating answers 409 with code ALREADY_RATED', async () => {
    orderFound();
    // The exact string Rating.submitRating throws (models/Rating.js). If it
    // ever changes, this test and the controller must change together --
    // otherwise the app silently goes back to a stuck pop-up.
    Rating.submitRating.mockRejectedValue(new Error('You have already rated this delivery'));
    const res = mockRes();

    await OrderController.rateDriver(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      error: 'You have already rated this delivery',
      code: 'ALREADY_RATED',
    });
  });

  test('the code is machine-readable, not just a sentence to read', async () => {
    orderFound();
    Rating.submitRating.mockRejectedValue(new Error('You have already rated this delivery'));
    const res = mockRes();

    await OrderController.rateDriver(mockReq(), res);

    // The app branches on e.code, never on the words, because the words are
    // shown to the customer and may be reworded at any time.
    expect(res.json.mock.calls[0][0].code).toBe('ALREADY_RATED');
  });

  test('a successful first rating is unchanged: 201 with the result', async () => {
    orderFound();
    Rating.submitRating.mockResolvedValue({ rating: 5, driverAvgRating: 4.8, driverRatingCount: 12 });
    const res = mockRes();

    await OrderController.rateDriver(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({
      success: true, rating: 5, driverAvgRating: 4.8, driverRatingCount: 12,
    });
  });

  describe('every other refusal keeps exactly the answer it gave before', () => {
    test.each([
      ['You can only rate a delivery after it is completed'],
      ['This driver was not assigned to this order'],
      ['Rating must be an integer between 1 and 5'],
      ['Not your order'],
      ['Order not found'],
    ])('%s -> 400, no code', async (message) => {
      orderFound();
      Rating.submitRating.mockRejectedValue(new Error(message));
      const res = mockRes();

      await OrderController.rateDriver(mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: message });
      // No code at all: the app must keep showing these to the customer
      // rather than treating them as a quiet success.
      expect(res.json.mock.calls[0][0].code).toBeUndefined();
    });

    test('an unexpected failure still answers 400 and keeps the pop-up open', async () => {
      orderFound();
      Rating.submitRating.mockRejectedValue(new Error('connection terminated unexpectedly'));
      const res = mockRes();

      await OrderController.rateDriver(mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].code).toBeUndefined();
    });

    test('an order that is not this customer\'s still answers 404 before Rating runs', async () => {
      db.query.mockResolvedValue({ rows: [] });
      const res = mockRes();

      await OrderController.rateDriver(mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(Rating.submitRating).not.toHaveBeenCalled();
    });

    test('an order with no driver still answers 400 before Rating runs', async () => {
      db.query.mockResolvedValue({ rows: [{ driver_id: null }] });
      const res = mockRes();

      await OrderController.rateDriver(mockReq(), res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].error).toMatch(/no assigned driver/i);
      expect(Rating.submitRating).not.toHaveBeenCalled();
    });
  });

  test('the comment is passed through to the model untouched', async () => {
    // Deliberately longer than the app's maxLength={500}: the route has NO
    // length validator, because Rating.submitRating truncates at 1000 and
    // older app versions send no maxLength at all. Rejecting them would turn
    // today's silent truncation into a 400.
    orderFound();
    Rating.submitRating.mockResolvedValue({ rating: 4 });
    const long = 'x'.repeat(900);
    const res = mockRes();

    await OrderController.rateDriver(mockReq({ rating: 4, comment: long }), res);

    expect(Rating.submitRating).toHaveBeenCalledWith(ORDER_ID, USER_ID, DRIVER_ID, 4, long);
    expect(res.status).toHaveBeenCalledWith(201);
  });
});
