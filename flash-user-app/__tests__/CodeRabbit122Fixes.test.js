/**
 * CodeRabbit on #122:
 *   - Cancel order: an expired session while loading the preview must not
 *     crash the screen (it read preview.fullRefund on an empty preview).
 *   - Sizing: a retry after a failed load must not replace measurements the
 *     customer has typed in meanwhile; untouched fields still fill in.
 */
import React from 'react';
import { Alert } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), replace: jest.fn() }),
  useRoute: () => ({ params: { order: { id: 'order-1', order_number: 'FL-1' } } }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn() }) }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    orders: { getCancellationPreview: jest.fn(), cancelOrder: jest.fn() },
    sizing: { getProfile: jest.fn(), getGuide: jest.fn(), saveProfile: jest.fn() },
  },
}));

import api from '../services/api';
import CancelOrderScreen from '../screens/CancelOrderScreen';
import SizingScreen from '../screens/SizingScreen';

jest.setTimeout(30000);
const WAIT = { timeout: 15000 };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

test('cancel order: an expired session while loading shows no error and does not crash', async () => {
  api.orders.getCancellationPreview.mockRejectedValueOnce(new Error('SESSION_EXPIRED'));

  render(<CancelOrderScreen />);
  await act(async () => {});

  expect(api.orders.getCancellationPreview).toHaveBeenCalledWith('order-1');
  expect(screen.queryByText(/SESSION_EXPIRED/)).toBeNull();
  expect(screen.queryByTestId('cancel-preview-error')).toBeNull();
  expect(Alert.alert).not.toHaveBeenCalled();
});

test('sizing: a retry keeps typed measurements and fills in the rest', async () => {
  api.sizing.getProfile
    .mockRejectedValueOnce(Object.assign(new Error('Network request failed'), { code: 'NETWORK' }))
    .mockResolvedValueOnce({ profile: { height_cm: 170, weight_kg: 65 } });
  api.sizing.getGuide.mockResolvedValue({ guide: null });

  render(<SizingScreen />);
  expect(await screen.findByTestId('sizing-notice', undefined, WAIT)).toBeTruthy();

  fireEvent.changeText(screen.getByPlaceholderText('e.g. 175'), '180');

  await act(async () => { fireEvent.press(screen.getByTestId('sizing-notice-retry')); });
  await act(async () => {});

  expect(screen.getByPlaceholderText('e.g. 175').props.value).toBe('180'); // kept
  expect(screen.getByPlaceholderText('e.g. 72').props.value).toBe('65');   // filled in
  expect(screen.queryByTestId('sizing-notice')).toBeNull();
});
