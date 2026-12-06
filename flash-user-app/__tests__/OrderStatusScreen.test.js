/**
 * FI-024 (#53): right after paying, PaymentScreen.goToOrderStatus opens this
 * screen with only { orderId } when getOrder fails (e.g. the server waking
 * up). The screen read order.status before its loading / no-order checks and
 * crashed, after the customer had paid. It must render, offer a retry, and
 * show the order once the retry works.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';

// Icons load fonts through native-only modules; they are only glyphs here.
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

const mockNavigate = jest.fn();
let mockParams = {};
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, replace: jest.fn(), goBack: jest.fn() }),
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

// The first run transforms React Native and is slow on a busy machine; wait
// generously so this never fails for timing reasons.
const WAIT = { timeout: 15000 };
jest.setTimeout(60000);

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
});

test('opened with only { orderId } and a failing getOrder: no crash, a message and a retry', async () => {
  mockParams = { orderId: 'order-123' };
  api.orders.getOrder.mockRejectedValueOnce(new Error('Request timed out'));

  render(<OrderStatusScreen />);

  expect(await screen.findByText('We couldn’t load your order', undefined, WAIT)).toBeTruthy();
  expect(screen.getByText('Your payment is safe. Check your connection and try again.')).toBeTruthy();
  expect(screen.getByTestId('order-retry')).toBeTruthy();
  expect(api.orders.getOrder).toHaveBeenCalledWith('order-123');
});

test('the retry loads the order and shows it', async () => {
  mockParams = { orderId: 'order-123' };
  api.orders.getOrder
    .mockRejectedValueOnce(new Error('Request timed out'))
    .mockResolvedValueOnce({
      order: { id: 'order-123', order_number: 'FL-1001', total: '250.00', status: 'paid', payment_status: 'paid' },
    });

  render(<OrderStatusScreen />);
  fireEvent.press(await screen.findByTestId('order-retry', undefined, WAIT));

  expect(await screen.findByText('Order #FL-1001', undefined, WAIT)).toBeTruthy();
  expect(api.orders.getOrder).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId('order-retry')).toBeNull();
});

test('getOrder answers without an order: the same retry screen, no crash', async () => {
  mockParams = { orderId: 'order-123' };
  api.orders.getOrder.mockResolvedValueOnce({});

  render(<OrderStatusScreen />);

  expect(await screen.findByText('We couldn’t load your order', undefined, WAIT)).toBeTruthy();
});

test('opened with a full order (the normal path): shown straight away, no fetch', async () => {
  mockParams = { order: { id: 'o2', order_number: 'FL-2002', total: '99.00', status: 'driver_assigned', payment_status: 'paid' } };

  render(<OrderStatusScreen />);

  expect(screen.getByText('Order #FL-2002')).toBeTruthy();
  await waitFor(() => expect(api.orders.getOrder).not.toHaveBeenCalled());
});

test('opened with no order and no id: "Order not found", no retry button', () => {
  render(<OrderStatusScreen />);
  expect(screen.getByText('Order not found')).toBeTruthy();
  expect(screen.queryByTestId('order-retry')).toBeNull();
});

test('UI skeletons PR: while the order loads, a placeholder of the status card, no spinner', async () => {
  mockParams = { orderId: 'order-123' };
  let finish;
  api.orders.getOrder.mockReturnValueOnce(new Promise(r => { finish = r; }));

  render(<OrderStatusScreen />);

  expect(screen.getByTestId('order-status-loading')).toBeTruthy();
  expect(screen.queryByText('We couldn’t load your order')).toBeNull();

  finish({ order: { id: 'order-123', order_number: 'FL-3003', total: '10.00', status: 'paid', payment_status: 'paid' } });
  expect(await screen.findByText('Order #FL-3003', undefined, WAIT)).toBeTruthy();
  expect(screen.queryByTestId('order-status-loading')).toBeNull();
});
