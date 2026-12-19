/**
 * FI-278: the payment screen shows only the server's figures for the order
 * (worked out from the confirmed delivery point), never a total passed from
 * checkout. Until they load, no amount is shown and Pay is disabled; if they
 * can't load, the customer can try again.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import { Alert, Linking } from 'react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), replace: jest.fn(), goBack: jest.fn() }),
  // A stale total from an old app build must be ignored.
  useRoute: () => ({ params: { orderId: 'order-1', total: 999 } }),
  useFocusEffect: jest.fn(),
}));

jest.mock('../services/analytics', () => ({
  __esModule: true,
  default: { screenViewed: jest.fn(), paymentMethodSelected: jest.fn() },
}));

jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    orders: { getOrder: jest.fn(), selectDriver: jest.fn() },
    payments: {
      getSavedCards: jest.fn(),
      initialize: jest.fn(),
      chargeSavedCard: jest.fn(),
      getStatus: jest.fn(),
    },
  },
}));

import api from '../services/api';
import PaymentScreen, { TOTAL_TEXT } from '../screens/PaymentScreen';

const WAIT = { timeout: 15000 };
jest.setTimeout(60000);

// R180 fee (beyond 5 km), Premium 25% off it: 220 + 180 - 45 = 355.
const ORDER = {
  id: 'order-1', subtotal: '220.00', delivery_fee: '180.00', premium_discount_applied: '45.00',
  total: '355.00', status: 'payment_pending', payment_status: 'pending',
};

let alertSpy;
beforeEach(() => {
  jest.clearAllMocks();
  api.payments.getSavedCards.mockResolvedValue({ cards: [] });
  api.payments.initialize.mockResolvedValue({ authorizationUrl: 'https://pay.example.test/x' });
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
  jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
});
afterEach(() => alertSpy.mockRestore());

test('while the order loads: no amount, Pay disabled', async () => {
  api.orders.getOrder.mockReturnValue(new Promise(() => {})); // never answers
  render(<PaymentScreen />);

  await screen.findByText(TOTAL_TEXT.loading, undefined, WAIT);
  expect(screen.queryByText(/R999|R\d/)).toBeNull();
  fireEvent.press(screen.getByText(TOTAL_TEXT.payWaiting));
  expect(api.payments.initialize).not.toHaveBeenCalled();
});

test('server figures only, with the Premium discount, never the route total', async () => {
  api.orders.getOrder.mockResolvedValue({ order: ORDER });
  render(<PaymentScreen />);

  await screen.findByText('Pay R355.00', undefined, WAIT);
  expect(screen.getAllByText('R355.00').length).toBeGreaterThan(0);
  expect(screen.getByText('R180.00')).toBeTruthy();
  expect(screen.getByText('Premium discount')).toBeTruthy();
  expect(screen.getByText('-R45.00')).toBeTruthy();
  expect(screen.queryByText(/999/)).toBeNull();
});

test('no Premium discount row when there is none', async () => {
  api.orders.getOrder.mockResolvedValue({ order: { ...ORDER, premium_discount_applied: '0.00', total: '400.00' } });
  render(<PaymentScreen />);

  await screen.findByText('Pay R400.00', undefined, WAIT);
  expect(screen.queryByText('Premium discount')).toBeNull();
});

test('order fails to load: no amount, Pay disabled, Try again loads it', async () => {
  api.orders.getOrder
    .mockRejectedValueOnce(new Error('Network request failed'))
    .mockResolvedValue({ order: ORDER });
  render(<PaymentScreen />);

  await screen.findByText(TOTAL_TEXT.failed, undefined, WAIT);
  expect(screen.queryByText(/R\d/)).toBeNull();
  fireEvent.press(screen.getByText(TOTAL_TEXT.payWaiting));
  expect(api.payments.initialize).not.toHaveBeenCalled();

  fireEvent.press(screen.getByText(TOTAL_TEXT.retry));
  await screen.findByText('Pay R355.00', undefined, WAIT);
  expect(api.orders.getOrder).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(TOTAL_TEXT.failed)).toBeNull();
});

test('an answer without an order counts as failed', async () => {
  api.orders.getOrder.mockResolvedValue({});
  render(<PaymentScreen />);
  await screen.findByText(TOTAL_TEXT.failed, undefined, WAIT);
});

test('an order without a real total counts as failed (no RNaN, no Pay)', async () => {
  api.orders.getOrder.mockResolvedValue({ order: { ...ORDER, total: null } });
  render(<PaymentScreen />);
  await screen.findByText(TOTAL_TEXT.failed, undefined, WAIT);
  expect(screen.queryByText(/NaN/)).toBeNull();
  fireEvent.press(screen.getByText(TOTAL_TEXT.payWaiting));
  expect(api.payments.initialize).not.toHaveBeenCalled();
});

test('Pay once loaded starts the card payment for this order', async () => {
  api.orders.getOrder.mockResolvedValue({ order: ORDER });
  render(<PaymentScreen />);
  fireEvent.press(await screen.findByText('Pay R355.00', undefined, WAIT));
  await waitFor(() => expect(api.payments.initialize).toHaveBeenCalledWith('order-1'), WAIT);
});
