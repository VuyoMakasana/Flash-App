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
import PaymentScreen, { SAVE_CARD_ENABLED, paymentScreenFlags } from '../screens/PaymentScreen';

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

// CodeRabbit #120: the app gives up after 20 s, Paystack after 30 s.
test('saved card, no answer (timeout): no "Payment Failed"; tells the customer it is safe to press Pay again', async () => {
  api.payments.getSavedCards.mockResolvedValue({ cards: [CARD] });
  api.payments.chargeSavedCard.mockRejectedValue(Object.assign(new Error('Request timed out. Check your connection and try again.'), { code: 'TIMEOUT' }));
  render(<PaymentScreen />);
  await screen.findByText('VISA •••• 4242', undefined, WAIT);
  fireEvent.press(await payButton());

  await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1), WAIT);
  expect(alertSpy.mock.calls[0][0]).toBe("We couldn't confirm your payment");
  expect(alertSpy.mock.calls[0][1]).toMatch(/won't be charged twice/);
  expect(alertSpy.mock.calls.some(([title]) => title === 'Payment Failed')).toBe(false);
  // Pay really works again (a retry is guarded by the server): pressing it
  // makes a second charge request, which here answers "already paid".
  api.payments.chargeSavedCard.mockResolvedValueOnce({ alreadyPaid: true, paid: true, success: true, awaitingWebhook: true });
  fireEvent.press(await payButton());
  await waitFor(() => expect(api.payments.chargeSavedCard).toHaveBeenCalledTimes(2), WAIT);
  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('OrderStatus', { order: ORDER }), WAIT);
});

test('saved card, Pay again while the first charge is still pending (409 awaitingWebhook): waits for confirmation', async () => {
  api.payments.getSavedCards.mockResolvedValue({ cards: [CARD] });
  api.payments.chargeSavedCard.mockRejectedValue(Object.assign(new Error('Payment already pending confirmation'), { status: 409, awaitingWebhook: true }));
  render(<PaymentScreen />);
  await screen.findByText('VISA •••• 4242', undefined, WAIT);
  fireEvent.press(await payButton());

  // The confirmation wait starts (same as after a normal saved-card charge);
  // the hook's polling itself is covered elsewhere and needs a foreground app.
  expect(await screen.findByText('Confirming your payment…', undefined, WAIT)).toBeTruthy();
  expect(alertSpy).not.toHaveBeenCalled();
});

test('saved card, a real error is still shown as "Payment Failed"', async () => {
  api.payments.getSavedCards.mockResolvedValue({ cards: [CARD] });
  api.payments.chargeSavedCard.mockRejectedValue(Object.assign(new Error('Card charge failed'), { status: 400 }));
  render(<PaymentScreen />);
  await screen.findByText('VISA •••• 4242', undefined, WAIT);
  fireEvent.press(await payButton());
  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Payment Failed', 'Card charge failed'), WAIT);
});

// FI-219: saved cards are switched off for TestFlight (the shipped setting).
describe('saved cards OFF (SAVE_CARD_ENABLED = false, the shipped setting)', () => {
  test('the shipped constant is false', () => {
    expect(SAVE_CARD_ENABLED).toBe(false);
    expect(paymentScreenFlags.saveCardEnabled).toBe(false);
  });

  test('no save-card box, and initialize is called with the order id only (body stays { orderId })', async () => {
    api.payments.initialize.mockResolvedValue({ authorizationUrl: 'https://checkout.paystack.com/x' });
    render(<PaymentScreen />);
    fireEvent.press(await payButton());
    await waitFor(() => expect(api.payments.initialize).toHaveBeenCalledTimes(1), WAIT);
    expect(api.payments.initialize.mock.calls[0]).toEqual(['order-1']);
    expect(screen.queryByTestId('save-card-checkbox')).toBeNull();
    expect(screen.queryByText('Save this card for next time')).toBeNull();
  });

  test('no save-card box after switching to "Pay With New Card" either', async () => {
    api.payments.getSavedCards.mockResolvedValue({ cards: [CARD] });
    render(<PaymentScreen />);
    await screen.findByText('VISA •••• 4242', undefined, WAIT);
    fireEvent.press(screen.getByText('Pay With New Card'));
    expect(screen.queryByTestId('save-card-checkbox')).toBeNull();
  });
});

// The E7 behaviour, for when FI-219 option (a) is done and the flag is on.
describe('saved cards ON (flag switched on in the test only)', () => {
  beforeEach(() => { paymentScreenFlags.saveCardEnabled = true; });
  afterEach(() => { paymentScreenFlags.saveCardEnabled = SAVE_CARD_ENABLED; });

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
});
