/**
 * G5 (driver app): the active order's navigation button.
 *  - falls back to the address text when the leg has no coordinates;
 *  - a return order is labelled the right way round (customer first,
 *    then the store);
 *  - the drop-off address is shown in full once the order is collected.
 */
import React from 'react';
import { Alert, Linking, Platform } from 'react-native';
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

let mockActiveOrder = null;
jest.mock('../context/DriverContext', () => ({
  useDriver: () => ({
    driver: { id: 'd1', name: 'Sipho', status: 'approved' },
    token: null,
    isOnline: true,
    setOnline: jest.fn(),
    logout: jest.fn(),
    activeOrder: mockActiveOrder,
    setActiveOrder: jest.fn().mockResolvedValue(undefined),
    notificationsOff: false,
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

const BASE = {
  id: 'o1', order_number: 'FL-1', driver_payout: '45.00',
  pickup_address: '12B Mkele Street, Kwazakhele, 6205',
  dropoff_address: '7 Long Road, Walmer, Gqeberha, 6070, gate code at the side entrance',
  pickup_lat: -33.88, pickup_lng: 25.58, dropoff_lat: -33.98, dropoff_lng: 25.59,
};

let openURL;
beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = 'ios';
  openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  driverApi.earnings.getSummary.mockResolvedValue({ totalEarnings: '0.00', orders: [] });
  driverApi.orders.getAvailable.mockResolvedValue({ orders: [] });
  driverApi.orders.getActive.mockImplementation(async () => ({ order: mockActiveOrder }));
  driverApi.orders.getPhotos.mockResolvedValue({ photos: [] });
  driverApi.trustedDrivers.getRequests.mockResolvedValue({ requests: [] });
});

async function renderWith(order) {
  mockActiveOrder = order;
  render(<DriverDashboard />);
  await act(async () => {});
}

test('a normal order: "Navigate to Store" to the pickup pin, then "Navigate to Customer"', async () => {
  await renderWith({ ...BASE, status: 'driver_assigned' });
  await act(async () => { fireEvent.press(await screen.findByLabelText('Navigate to Store', undefined, WAIT)); });
  expect(openURL).toHaveBeenCalledWith('maps:0,0?daddr=-33.88,25.58');
});

test('after collection the button goes to the drop-off pin', async () => {
  await renderWith({ ...BASE, status: 'picked_up' });
  await act(async () => { fireEvent.press(await screen.findByLabelText('Navigate to Customer', undefined, WAIT)); });
  expect(openURL).toHaveBeenCalledWith('maps:0,0?daddr=-33.98,25.59');
});

test('a return is labelled the other way round: customer first, then the store', async () => {
  await renderWith({ ...BASE, is_return_order: true, status: 'driver_assigned' });
  expect(await screen.findByLabelText('Navigate to Customer', undefined, WAIT)).toBeTruthy();
  expect(screen.queryByLabelText('Navigate to Store')).toBeNull();
});

test('a collected return says "Navigate to Store"', async () => {
  await renderWith({ ...BASE, is_return_order: true, status: 'in_transit' });
  expect(await screen.findByLabelText('Navigate to Store', undefined, WAIT)).toBeTruthy();
});

test('no coordinates: the button uses the address text instead of disappearing', async () => {
  await renderWith({ ...BASE, status: 'in_transit', dropoff_lat: null, dropoff_lng: null });
  await act(async () => { fireEvent.press(await screen.findByLabelText('Navigate to Customer', undefined, WAIT)); });
  expect(openURL).toHaveBeenCalledWith(`maps:0,0?daddr=${encodeURIComponent(BASE.dropoff_address)}`);
});

test('no coordinates and no address: no button', async () => {
  await renderWith({ ...BASE, status: 'in_transit', dropoff_lat: null, dropoff_lng: null, dropoff_address: null });
  await screen.findByText('FL-1', undefined, WAIT);
  expect(screen.queryByLabelText('Navigate to Customer')).toBeNull();
});

test('the drop-off address is cut to two lines before collection and shown in full after', async () => {
  await renderWith({ ...BASE, status: 'driver_arrived_store' });
  expect((await screen.findByTestId('active-dropoff-address', undefined, WAIT)).props.numberOfLines).toBe(2);
  screen.unmount();

  await renderWith({ ...BASE, status: 'picked_up' });
  expect((await screen.findByTestId('active-dropoff-address', undefined, WAIT)).props.numberOfLines).toBeUndefined();
});
