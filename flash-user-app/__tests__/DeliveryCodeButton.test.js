/**
 * FI-291: the driver completes every order with a one-time code the customer
 * reads out. The "view code" button used to exist only for cash orders, so a
 * customer who paid by card got the "open Flash to view your code" push but
 * had nothing to tap, and no card order could ever be completed (first seen on
 * a real order, 20 Dec 2026).
 */
import React from 'react';
import { Alert } from 'react-native';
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
import OrderStatusScreen, { deliveryCodeKind, DELIVERY_CODE_TEXT } from '../screens/OrderStatusScreen';

const WAIT = { timeout: 15000 };
jest.setTimeout(60000);

const base = { id: 'o1', order_number: 'FL-4004', total: '400.00' };
const card = (over = {}) => ({ ...base, is_cash_delivery: false, payment_method: 'card', payment_status: 'paid', status: 'delivered', ...over });
const cash = (over = {}) => ({ ...base, is_cash_delivery: true, payment_method: 'cash', payment_status: 'pending_cash', status: 'delivered', ...over });

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
});

describe('deliveryCodeKind', () => {
  test('card, paid, in transit or delivered: card', () => {
    expect(deliveryCodeKind(card())).toBe('card');
    expect(deliveryCodeKind(card({ status: 'in_transit' }))).toBe('card');
  });

  test('cash, still to collect, in transit or delivered: cash (unchanged)', () => {
    expect(deliveryCodeKind(cash())).toBe('cash');
    expect(deliveryCodeKind(cash({ status: 'in_transit' }))).toBe('cash');
  });

  test('no button before the driver is on the way, or once completed', () => {
    for (const status of ['payment_pending', 'paid', 'waiting_for_driver', 'driver_assigned', 'picked_up', 'completed', 'cancelled']) {
      expect(deliveryCodeKind(card({ status }))).toBeNull();
      expect(deliveryCodeKind(cash({ status }))).toBeNull();
    }
  });

  test('no button when the payment is not in the right state', () => {
    expect(deliveryCodeKind(card({ payment_status: 'pending' }))).toBeNull();
    expect(deliveryCodeKind(card({ payment_status: 'refunded' }))).toBeNull();
    expect(deliveryCodeKind(cash({ payment_status: 'paid' }))).toBeNull(); // cash already collected
  });

  test('no button for a return order, or no order', () => {
    expect(deliveryCodeKind(card({ is_return_order: true }))).toBeNull();
    expect(deliveryCodeKind(null)).toBeNull();
    expect(deliveryCodeKind(undefined)).toBeNull();
  });
});

describe('OrderStatusScreen code button', () => {
  test('card order, delivered: "View Delivery Code" shows the code', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    api.payments.getCashOtp.mockResolvedValueOnce({ otp: '482913', expiresAt: '2026-12-20T06:00:00Z' });
    mockParams = { order: card() };

    render(<OrderStatusScreen />);

    expect(screen.getByText(DELIVERY_CODE_TEXT.card.button)).toBeTruthy();
    expect(screen.queryByText(DELIVERY_CODE_TEXT.cash.button)).toBeNull();
    fireEvent.press(screen.getByTestId('view-delivery-code'));

    await waitFor(() => expect(alertSpy).toHaveBeenCalled(), WAIT);
    expect(api.payments.getCashOtp).toHaveBeenCalledWith('o1');
    expect(alertSpy.mock.calls[0][0]).toBe('Your Delivery Code');
    expect(alertSpy.mock.calls[0][1]).toMatch(/^482913/);
    alertSpy.mockRestore();
  });

  test('cash order: still "View My Cash Code" / "Your Cash Code"', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    api.payments.getCashOtp.mockResolvedValueOnce({ otp: '111222', expiresAt: '2026-12-20T06:00:00Z' });
    mockParams = { order: cash({ status: 'in_transit' }) };

    render(<OrderStatusScreen />);

    fireEvent.press(screen.getByText(DELIVERY_CODE_TEXT.cash.button));

    await waitFor(() => expect(alertSpy).toHaveBeenCalled(), WAIT);
    expect(alertSpy.mock.calls[0][0]).toBe('Your Cash Code');
    alertSpy.mockRestore();
  });

  test('card order before delivery starts: no code button', () => {
    mockParams = { order: card({ status: 'driver_assigned' }) };
    render(<OrderStatusScreen />);
    expect(screen.queryByTestId('view-delivery-code')).toBeNull();
  });
});
