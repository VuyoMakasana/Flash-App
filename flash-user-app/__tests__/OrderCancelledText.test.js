/**
 * FI-187: an unpaid order is cancelled after 30 minutes without payment. The
 * order screen must say so plainly ("You haven't been charged"), and say a
 * late payment is being refunded, instead of the general refund-policy text.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

let mockParams = {};
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), replace: jest.fn(), goBack: jest.fn() }),
  useRoute: () => ({ params: mockParams }),
}));

jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    orders: { getOrder: jest.fn(), getPhotos: jest.fn().mockResolvedValue({}), rateDriver: jest.fn() },
    payments: { getCashOtp: jest.fn() },
  },
}));

import api from '../services/api';
import OrderStatusScreen from '../screens/OrderStatusScreen';
import {
  cancelledOrderText,
  UNPAID_CANCELLED_TEXT,
  LATE_PAYMENT_REFUNDED_TEXT,
  GENERAL_CANCELLED_TEXT,
} from '../services/orderCancellation';

const WAIT = { timeout: 15000 };
jest.setTimeout(60000);

const cancelledOrder = (extra) => ({
  id: 'o1', order_number: 'FL-3003', total: '250.00', status: 'cancelled', payment_status: 'pending', ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
});

describe('cancelledOrderText', () => {
  test.each(['payment_never_initiated_timeout', 'payment_not_completed_timeout'])(
    '%s: not charged', (reason) => {
      expect(cancelledOrderText(cancelledOrder({ cancellation_reason: reason }))).toBe(UNPAID_CANCELLED_TEXT);
    },
  );

  test('a payment that arrived after the cancel: being refunded', () => {
    expect(cancelledOrderText(cancelledOrder({
      cancellation_reason: 'payment_not_completed_timeout', late_payment_refunded: true,
    }))).toBe(LATE_PAYMENT_REFUNDED_TEXT);
  });

  test.each([
    ['a customer cancel', { cancellation_reason: 'changed my mind' }],
    ['an older backend (no reason sent)', {}],
  ])('%s: the general text, as before', (_label, extra) => {
    expect(cancelledOrderText(cancelledOrder(extra))).toBe(GENERAL_CANCELLED_TEXT);
  });

  test('the wording', () => {
    expect(UNPAID_CANCELLED_TEXT).toBe("This order was cancelled because payment wasn't completed. You haven't been charged.");
    // True before and after the refund completes (CodeRabbit on #118).
    expect(LATE_PAYMENT_REFUNDED_TEXT).toBe("This order was cancelled because payment wasn't completed in time. A payment for it arrived afterwards, and Flash refunds it to you in full.");
  });
});

describe('OrderStatusScreen: cancelled banner', () => {
  test('an unpaid order cancelled for time shows "You haven\'t been charged" and stops polling', async () => {
    jest.useFakeTimers();
    try {
      mockParams = { order: cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout' }) };
      render(<OrderStatusScreen />);
      expect(screen.getByTestId('order-cancelled-text').props.children).toBe(UNPAID_CANCELLED_TEXT);
      jest.advanceTimersByTime(20000);
      expect(api.orders.getOrder).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a late payment shows the refund wording', async () => {
    mockParams = { order: cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout', late_payment_refunded: true }) };
    render(<OrderStatusScreen />);
    expect((await screen.findByTestId('order-cancelled-text', undefined, WAIT)).props.children).toBe(LATE_PAYMENT_REFUNDED_TEXT);
  });

  test('any other cancellation keeps the general text', async () => {
    mockParams = { order: cancelledOrder({ payment_status: 'paid', cancellation_reason: null }) };
    render(<OrderStatusScreen />);
    expect((await screen.findByTestId('order-cancelled-text', undefined, WAIT)).props.children).toBe(GENERAL_CANCELLED_TEXT);
  });

  test('Refresh fetches the order again: a payment that arrived after the cancel then shows', async () => {
    mockParams = { order: cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout' }) };
    api.orders.getOrder.mockResolvedValueOnce({
      order: cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout', late_payment_refunded: true }),
    });
    render(<OrderStatusScreen />);
    expect(screen.getByTestId('order-cancelled-text').props.children).toBe(UNPAID_CANCELLED_TEXT);
    fireEvent.press(screen.getByTestId('order-cancelled-refresh'));
    await waitFor(() => expect(screen.getByTestId('order-cancelled-text').props.children).toBe(LATE_PAYMENT_REFUNDED_TEXT), WAIT);
    expect(api.orders.getOrder).toHaveBeenCalledWith('o1');
  });

  test('a failed refresh keeps what is on screen, says so, and the retry works', async () => {
    mockParams = { order: cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout' }) };
    api.orders.getOrder
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        order: cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout', late_payment_refunded: true }),
      });
    render(<OrderStatusScreen />);
    fireEvent.press(screen.getByTestId('order-cancelled-refresh'));
    expect(await screen.findByText('Couldn’t refresh. Try again.', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
    expect(screen.getByTestId('order-cancelled-text').props.children).toBe(UNPAID_CANCELLED_TEXT);

    fireEvent.press(screen.getByTestId('order-cancelled-refresh'));
    await waitFor(() => expect(screen.getByTestId('order-cancelled-text').props.children).toBe(LATE_PAYMENT_REFUNDED_TEXT), WAIT);
    expect(screen.queryByTestId('order-cancelled-refresh-error')).toBeNull();
    expect(screen.getByText('Refresh')).toBeTruthy();
  });

  test('a successful refresh that finds nothing new stays quiet', async () => {
    const same = cancelledOrder({ cancellation_reason: 'payment_not_completed_timeout' });
    mockParams = { order: same };
    api.orders.getOrder.mockResolvedValueOnce({ order: { ...same } });
    render(<OrderStatusScreen />);
    fireEvent.press(screen.getByTestId('order-cancelled-refresh'));
    await waitFor(() => expect(api.orders.getOrder).toHaveBeenCalledTimes(1), WAIT);
    await waitFor(() => expect(screen.getByText('Refresh')).toBeTruthy(), WAIT);
    expect(screen.queryByTestId('order-cancelled-refresh-error')).toBeNull();
    expect(screen.getByTestId('order-cancelled-text').props.children).toBe(UNPAID_CANCELLED_TEXT);
  });
});

