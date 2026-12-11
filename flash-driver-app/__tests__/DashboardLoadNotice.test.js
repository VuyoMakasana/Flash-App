/**
 * G1 (driver app): a dashboard load that gets no answer shows a small
 * "Try again" notice (what is on screen stays) and never an alert; Try again
 * loads again and the notice goes away.
 */
import React from 'react';
import { Alert } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }) }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn(), track: jest.fn() } }));
jest.mock('socket.io-client', () => ({ io: jest.fn(() => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() })) }));
jest.mock('expo-notifications', () => ({
  requestPermissionsAsync: jest.fn().mockResolvedValue({ status: 'denied' }),
  getExpoPushTokenAsync: jest.fn(),
}));
jest.mock('expo-location', () => ({}));
jest.mock('expo-image-picker', () => ({}));

// No token: the socket and push-token effects stay idle in this test.
jest.mock('../context/DriverContext', () => ({
  useDriver: () => ({
    driver: { id: 'd1', name: 'Sipho', status: 'approved' },
    token: null,
    isOnline: false,
    setOnline: jest.fn(),
    logout: jest.fn(),
    activeOrder: null,
    setActiveOrder: jest.fn().mockResolvedValue(undefined),
  }),
}));

jest.mock('../services/api', () => ({
  __esModule: true,
  BASE_URL: 'http://test',
  default: {
    earnings: { getSummary: jest.fn() },
    orders: { getActive: jest.fn(), getAvailable: jest.fn(), getPhotos: jest.fn() },
    trustedDrivers: { getRequests: jest.fn() },
    driver: { savePushToken: jest.fn() },
  },
}));

import driverApi from '../services/api';
import DriverDashboard from '../app/driver/dashboard';

jest.setTimeout(60000);
const WAIT = { timeout: 20000 };
const offline = () => Object.assign(new Error('Network request failed'), { code: 'NETWORK' });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  driverApi.orders.getActive.mockResolvedValue({ order: null });
  driverApi.trustedDrivers.getRequests.mockResolvedValue({ requests: [] });
});

test('offline earnings and orders: a notice, no alert; Try again clears it', async () => {
  driverApi.earnings.getSummary
    .mockRejectedValueOnce(offline())
    .mockResolvedValue({ totalEarnings: '120.00', orders: [], wallet: { wallet_balance: '0.00', pending_balance: '0.00' } });
  driverApi.orders.getAvailable
    .mockRejectedValueOnce(offline())
    .mockResolvedValue({ orders: [] });

  render(<DriverDashboard />);

  expect(await screen.findByTestId('dashboard-notice', undefined, WAIT)).toBeTruthy();
  expect(Alert.alert).not.toHaveBeenCalled();

  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  await act(async () => {});
  expect(screen.queryByTestId('dashboard-notice')).toBeNull();
  expect(driverApi.earnings.getSummary).toHaveBeenCalledTimes(2);
  expect(Alert.alert).not.toHaveBeenCalled();
});

test('a session that expired is not shown as a connection notice', async () => {
  const expired = new Error('SESSION_EXPIRED');
  driverApi.earnings.getSummary.mockRejectedValue(expired);
  driverApi.orders.getAvailable.mockRejectedValue(expired);

  render(<DriverDashboard />);

  // Loading finishes (the online switch appears) without a notice.
  await screen.findByText('You are offline', undefined, WAIT);
  expect(screen.queryByTestId('dashboard-notice')).toBeNull();
});
