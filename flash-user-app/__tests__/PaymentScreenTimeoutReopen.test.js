/**
 * CodeRabbit on #120: after the 90 s confirmation window ("Still confirming"),
 * Pay is disabled (E2). A customer who closed the Paystack page without
 * paying must still be able to go back to that SAME page, without a new
 * payment being started.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import { Alert, Linking } from 'react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), replace: jest.fn(), goBack: jest.fn() }),
  useRoute: () => ({ params: { orderId: 'order-1', total: 310 } }),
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
    payments: { getSavedCards: jest.fn(), initialize: jest.fn(), chargeSavedCard: jest.fn(), getStatus: jest.fn() },
  },
}));

// The confirmation hook, with a state the test controls.
let mockState = 'idle';
const mockHook = {
  startAfterBrowser: jest.fn(), startNow: jest.fn(), checkNow: jest.fn(), reset: jest.fn(), markPaid: jest.fn(),
};
jest.mock('../hooks/usePaymentConfirmation', () => ({
  __esModule: true,
  default: () => ({ state: mockState, detail: null, ...mockHook }),
}));

import api from '../services/api';
import PaymentScreen from '../screens/PaymentScreen';

const WAIT = { timeout: 15000 };
jest.setTimeout(60000);
const URL = 'https://checkout.paystack.com/abc';

beforeEach(() => {
  jest.clearAllMocks();
  mockState = 'idle';
  api.orders.getOrder.mockResolvedValue({ order: { id: 'order-1', total: '310.00', subtotal: '220.00', delivery_fee: '90.00' } });
  api.payments.getSavedCards.mockResolvedValue({ cards: [] });
  api.payments.initialize.mockResolvedValue({ authorizationUrl: URL });
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
  jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
});

test('"Still confirming": Pay is disabled, and "Reopen payment page" opens the same page without a new payment', async () => {
  const { rerender } = render(<PaymentScreen />);
  fireEvent.press(await screen.findByText('Pay R310.00', undefined, WAIT));
  await waitFor(() => expect(Linking.openURL).toHaveBeenCalledWith(URL), WAIT);
  expect(api.payments.initialize).toHaveBeenCalledTimes(1);

  mockState = 'timeout';
  rerender(<PaymentScreen />);

  expect(screen.getByText('Still confirming your payment')).toBeTruthy();
  // Pay is disabled in this state.
  fireEvent.press(screen.getByText('Pay R310.00'));
  expect(api.payments.initialize).toHaveBeenCalledTimes(1);

  fireEvent.press(screen.getByText('Reopen payment page'));
  await waitFor(() => expect(Linking.openURL).toHaveBeenCalledTimes(2), WAIT);
  expect(Linking.openURL).toHaveBeenLastCalledWith(URL);
  expect(mockHook.startAfterBrowser).toHaveBeenCalledTimes(2);
  expect(api.payments.initialize).toHaveBeenCalledTimes(1); // no new payment
});

test('"Still confirming" after a saved-card charge (no page): no reopen button', async () => {
  mockState = 'timeout';
  render(<PaymentScreen />);
  expect(await screen.findByText('Still confirming your payment', undefined, WAIT)).toBeTruthy();
  expect(screen.queryByText('Reopen payment page')).toBeNull();
});
