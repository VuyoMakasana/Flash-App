/**
 * G1 (driver app): a dashboard load that gets no answer shows a small
 * "Try again" notice (what is on screen stays) and never an alert; Try again
 * loads again and the notice goes away.
 */
import React from 'react';
import { Alert, Linking, RefreshControl } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }) }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn(), useIsFocused: () => true }));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn(), track: jest.fn(), orderAccepted: jest.fn() } }));
jest.mock('socket.io-client', () => ({ io: jest.fn(() => ({ on: jest.fn(), emit: jest.fn(), disconnect: jest.fn() })) }));
jest.mock('expo-notifications', () => ({
  requestPermissionsAsync: jest.fn().mockResolvedValue({ status: 'denied' }),
  getExpoPushTokenAsync: jest.fn(),
}));
jest.mock('expo-location', () => ({}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('expo-image-picker', () => ({}));

// No token: the socket and push-token effects stay idle in this test.
const mockSetActiveOrder = jest.fn().mockResolvedValue(undefined);
let mockIsOnline = false;
let mockNotificationsOff = false;
let mockDriver = { id: 'd1', name: 'Sipho', status: 'approved' };
jest.mock('../context/DriverContext', () => ({
  useDriver: () => ({
    driver: mockDriver,
    token: null,
    isOnline: mockIsOnline,
    setOnline: jest.fn(),
    logout: jest.fn(),
    activeOrder: null,
    setActiveOrder: mockSetActiveOrder,
    notificationsOff: mockNotificationsOff,
  }),
}));

jest.mock('../services/api', () => ({
  __esModule: true,
  BASE_URL: 'http://test',
  default: {
    earnings: { getSummary: jest.fn() },
    orders: { getActive: jest.fn(), getAvailable: jest.fn(), getPhotos: jest.fn(), accept: jest.fn() },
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
  mockIsOnline = false;
  mockNotificationsOff = false;
  mockDriver = { id: 'd1', name: 'Sipho', status: 'approved' };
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

test('a slow reload cannot clear an order the driver has just accepted', async () => {
  mockIsOnline = true;
  const offer = {
    id: 'o1', pickup_address: 'Store A', dropoff_address: 'Street B',
    driver_payout: '45.00', item_count: '1', status: 'waiting_for_driver',
  };
  const accepted = { ...offer, status: 'driver_assigned' };
  driverApi.earnings.getSummary
    .mockRejectedValueOnce(offline())
    .mockResolvedValue({ totalEarnings: '0.00', orders: [] });
  driverApi.orders.getAvailable.mockResolvedValue({ orders: [offer] });
  driverApi.orders.accept.mockResolvedValue({ order: accepted });

  render(<DriverDashboard />);
  await screen.findByTestId('dashboard-notice', undefined, WAIT);
  expect(mockSetActiveOrder).toHaveBeenLastCalledWith(null); // first load: no order

  // A reload starts; its active-order answer ("none") arrives late.
  let answerLate;
  driverApi.orders.getActive.mockReturnValueOnce(new Promise((r) => { answerLate = r; }));
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  // Meanwhile the driver accepts the order.
  await act(async () => { fireEvent.press(screen.getByText('Accept Delivery')); });
  expect(mockSetActiveOrder).toHaveBeenLastCalledWith(accepted);

  // The stale "no active order" answer must not replace it.
  await act(async () => { answerLate({ order: null }); });
  await act(async () => {});
  expect(mockSetActiveOrder).toHaveBeenLastCalledWith(accepted);
});

const OFFER = {
  id: 'o1', pickup_address: 'Store A', dropoff_address: 'Street B',
  driver_payout: '45.00', item_count: '1', status: 'waiting_for_driver',
};

// First load: earnings fail (so the notice and its retry show), no order.
async function renderWithNotice() {
  driverApi.earnings.getSummary
    .mockRejectedValueOnce(offline())
    .mockResolvedValue({ totalEarnings: '0.00', orders: [] });
  driverApi.orders.getAvailable.mockResolvedValue({ orders: [OFFER] });
  const view = render(<DriverDashboard />);
  await screen.findByTestId('dashboard-notice', undefined, WAIT);
  mockSetActiveOrder.mockClear();
  return view;
}

function deferActiveOrder() {
  let answer;
  driverApi.orders.getActive.mockReturnValueOnce(new Promise((r) => { answer = r; }));
  return (value) => act(async () => { answer(value); });
}

test('an older, slower reload cannot overwrite a newer one (accept with no reply)', async () => {
  mockIsOnline = true;
  const accepted = { ...OFFER, status: 'driver_assigned' };
  await renderWithNotice();

  // Reload A (the retry) starts; its "no order" answer will arrive last.
  const answerA = deferActiveOrder();
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  // Accept gets no reply (it was committed); its recovery reload B finds the order.
  driverApi.orders.accept.mockRejectedValueOnce(offline());
  driverApi.orders.getActive.mockResolvedValueOnce({ order: accepted });
  await act(async () => { fireEvent.press(screen.getByText('Accept Delivery')); });
  await act(async () => {});
  expect(mockSetActiveOrder).toHaveBeenLastCalledWith(accepted);

  await answerA({ order: null });
  await act(async () => {});
  expect(mockSetActiveOrder).toHaveBeenLastCalledWith(accepted);
  expect(mockSetActiveOrder).not.toHaveBeenCalledWith(null);
});

test('a reload that finishes after sign-out never writes that order in', async () => {
  const { rerender } = await renderWithNotice();
  const answer = deferActiveOrder();
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  // Signed out (a different, or no, driver) before the answer arrives.
  mockDriver = null;
  rerender(<DriverDashboard />);
  await answer({ order: { ...OFFER, status: 'driver_assigned' } });
  await act(async () => {});
  expect(mockSetActiveOrder).not.toHaveBeenCalled();
});

test('a reload that finishes after the dashboard closed never writes that order in', async () => {
  const { unmount } = await renderWithNotice();
  const answer = deferActiveOrder();
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  unmount();
  await answer({ order: { ...OFFER, status: 'driver_assigned' } });
  expect(mockSetActiveOrder).not.toHaveBeenCalled();
});

test('a superseded reload does not clear the notice the newer reload set', async () => {
  await renderWithNotice();

  // Reload A starts; its answer (an order) will arrive late.
  const answerA = deferActiveOrder();
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  // Reload B starts later and fails to get the active order.
  driverApi.orders.getActive.mockRejectedValueOnce(offline());
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });
  await act(async () => {});
  expect(screen.getByTestId('dashboard-notice')).toBeTruthy();

  // A's answer is stale: not applied, and the notice (and its retry) stays.
  await answerA({ order: { ...OFFER, status: 'driver_assigned' } });
  await act(async () => {});
  expect(mockSetActiveOrder).not.toHaveBeenCalled();
  expect(screen.getByTestId('dashboard-notice')).toBeTruthy();
});

test('an older reload paused on available orders cannot clear a newer failure', async () => {
  await renderWithNotice();

  // Reload A: its available-orders answer (success) arrives last.
  let answerAvailableA;
  driverApi.orders.getAvailable.mockReturnValueOnce(new Promise((r) => { answerAvailableA = r; }));
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });

  // Reload B (pull to refresh): available orders fail.
  driverApi.orders.getAvailable.mockRejectedValueOnce(offline());
  await act(async () => { screen.UNSAFE_getByType(RefreshControl).props.onRefresh(); });
  await act(async () => {});
  expect(screen.getByTestId('dashboard-notice')).toBeTruthy();

  await act(async () => { answerAvailableA({ orders: [OFFER] }); });
  await act(async () => {});
  expect(screen.getByTestId('dashboard-notice')).toBeTruthy();
});

test('an older reload paused while saving the active order cannot clear a newer failure', async () => {
  await renderWithNotice();

  // Reload A pauses while its (empty) active order is being saved.
  let finishSaveA;
  mockSetActiveOrder.mockImplementationOnce(() => new Promise((r) => { finishSaveA = r; }));
  await act(async () => { fireEvent.press(screen.getByTestId('dashboard-notice-retry')); });
  await act(async () => {});

  // Reload B (pull to refresh): earnings fail, so the notice must stay.
  driverApi.earnings.getSummary.mockRejectedValueOnce(offline());
  await act(async () => { screen.UNSAFE_getByType(RefreshControl).props.onRefresh(); });
  await act(async () => {});
  expect(screen.getByTestId('dashboard-notice')).toBeTruthy();

  await act(async () => { finishSaveA(); });
  await act(async () => {});
  expect(screen.getByTestId('dashboard-notice')).toBeTruthy();
});

// G-C (E7): a driver with notifications switched off is told what they miss.
describe('notifications-off banner (E7)', () => {
  beforeEach(() => {
    driverApi.earnings.getSummary.mockResolvedValue({ totalEarnings: '0.00', orders: [], wallet: { wallet_balance: '0.00', pending_balance: '0.00' } });
    driverApi.orders.getAvailable.mockResolvedValue({ orders: [] });
  });

  test('notifications off: the banner and its Open Settings button', async () => {
    mockNotificationsOff = true;
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    render(<DriverDashboard />);

    expect(await screen.findByTestId('notifications-off-banner', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText("Notifications are off. You'll miss new orders when Flash is closed.")).toBeTruthy();
    fireEvent.press(screen.getByTestId('notifications-open-settings'));
    expect(openSettings).toHaveBeenCalledTimes(1);
  });

  test('notifications on: no banner', async () => {
    render(<DriverDashboard />);
    await act(async () => {});
    expect(screen.queryByTestId('notifications-off-banner')).toBeNull();
  });
});

// Free first month (2026-12-16): one line on the dashboard while it runs.
describe('free month line', () => {
  beforeEach(() => {
    driverApi.earnings.getSummary.mockResolvedValue({ totalEarnings: '0.00', orders: [], wallet: { wallet_balance: '0.00', pending_balance: '0.00' } });
    driverApi.orders.getAvailable.mockResolvedValue({ orders: [] });
  });

  test('a free month running: "Free month: X days left (ends ...)"', async () => {
    mockDriver = { ...mockDriver, free_month: { ends_at: new Date(Date.now() + 12 * 24 * 60 * 60 * 1000 - 60000).toISOString() } };
    render(<DriverDashboard />);
    const line = await screen.findByTestId('free-month-line', undefined, WAIT);
    expect(line).toBeTruthy();
    expect(screen.getByText(/^Free month: 12 days left \(ends \d{1,2} [A-Z][a-z]+\)$/)).toBeTruthy();
  });

  test('no free month: no line', async () => {
    render(<DriverDashboard />);
    await act(async () => {});
    expect(screen.queryByTestId('free-month-line')).toBeNull();
  });
});
