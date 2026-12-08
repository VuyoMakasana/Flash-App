/**
 * E2 (pre-TestFlight): when the backend answers "already paid", the payment
 * screen goes straight to the order (never "Payment Failed"), for both the
 * new-card (initialize) and saved-card paths.
 * E7: "Save this card for next time" is off by default, shown only for a new
 * card, and sends saveCard: true only when ticked.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import { Alert, Linking } from 'react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

const mockReplace = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), replace: mockReplace, goBack: jest.fn() }),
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
    payments: {
      getSavedCards: jest.fn(),
      initialize: jest.fn(),
      chargeSavedCard: jest.fn(),
      getStatus: jest.fn(),
    },
  },
}));

import api from '../services/api';
import PaymentScreen from '../screens/PaymentScreen';

const WAIT = { timeout: 15000 };
jest.setTimeout(60000);

const ORDER = { id: 'order-1', total: '310.00', subtotal: '220.00', delivery_fee: '90.00', status: 'payment_pending', payment_status: 'pending' };
const CARD = { id: 'card-1', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, is_default: true };

let alertSpy;
beforeEach(() => {
  jest.clearAllMocks();
  api.orders.getOrder.mockResolvedValue({ order: ORDER });
  api.payments.getSavedCards.mockResolvedValue({ cards: [] });
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(Linking, 'canOpenURL').mockResolvedValue(true);
  jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
});
afterEach(() => alertSpy.mockRestore());

const payButton = () => screen.findByText('Pay R310.00', undefined, WAIT);

test('new card, initialize answers alreadyPaid: goes to the order, no alert, no browser', async () => {
  api.payments.initialize.mockResolvedValue({ alreadyPaid: true, paid: true, awaitingWebhook: true, orderId: 'order-1' });
  render(<PaymentScreen />);
  fireEvent.press(await payButton());

  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('OrderStatus', { order: ORDER }), WAIT);
  expect(alertSpy).not.toHaveBeenCalled();
  expect(Linking.openURL).not.toHaveBeenCalled();
  expect(api.payments.getStatus).not.toHaveBeenCalled();
});

test('saved card, chargeSavedCard answers alreadyPaid: goes to the order, no alert', async () => {
  api.payments.getSavedCards.mockResolvedValue({ cards: [CARD] });
  api.payments.chargeSavedCard.mockResolvedValue({ alreadyPaid: true, paid: true, success: true, awaitingWebhook: true, orderId: 'order-1' });
  render(<PaymentScreen />);
  await screen.findByText('VISA •••• 4242', undefined, WAIT);
  fireEvent.press(await payButton());

  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('OrderStatus', { order: ORDER }), WAIT);
  expect(api.payments.chargeSavedCard).toHaveBeenCalledWith('order-1', 'card-1');
  expect(alertSpy).not.toHaveBeenCalled();
});

test('save-card box: off by default, shown for a new card, sends saveCard only when ticked', async () => {
  api.payments.initialize.mockResolvedValue({ authorizationUrl: 'https://checkout.paystack.com/x' });
  render(<PaymentScreen />);
  const box = await screen.findByTestId('save-card-checkbox', undefined, WAIT);
  expect(box.props.accessibilityState).toEqual({ checked: false });

  fireEvent.press(await payButton());
  await waitFor(() => expect(api.payments.initialize).toHaveBeenCalledWith('order-1', { saveCard: false }), WAIT);
});

test('ticked: initialize is called with saveCard true', async () => {
  api.payments.initialize.mockResolvedValue({ authorizationUrl: 'https://checkout.paystack.com/x' });
  render(<PaymentScreen />);
  fireEvent.press(await screen.findByTestId('save-card-checkbox', undefined, WAIT));
  expect(screen.getByTestId('save-card-checkbox').props.accessibilityState).toEqual({ checked: true });

  fireEvent.press(await payButton());
  await waitFor(() => expect(api.payments.initialize).toHaveBeenCalledWith('order-1', { saveCard: true }), WAIT);
});

test('a saved card is selected: no save-card box', async () => {
  api.payments.getSavedCards.mockResolvedValue({ cards: [CARD] });
  render(<PaymentScreen />);
  await screen.findByText('VISA •••• 4242', undefined, WAIT);
  expect(screen.queryByTestId('save-card-checkbox')).toBeNull();

  // Switching to "Pay With New Card" shows it.
  fireEvent.press(screen.getByText('Pay With New Card'));
  expect(screen.getByTestId('save-card-checkbox')).toBeTruthy();
});
