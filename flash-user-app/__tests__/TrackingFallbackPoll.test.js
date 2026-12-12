/**
 * FI-023 (G-C, G4): while Tracking's live connection is down there is ONE
 * fallback poller (every 30 s), however many connection attempts fail; it
 * stops when the connection comes back and when the screen closes, and it
 * moves the driver on the map. Before, every failed attempt started another
 * 10 s poller that was never stopped.
 */
import React from 'react';
import { render, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn() }),
  useRoute: () => ({ params: { orderId: 'order-1' } }),
  useFocusEffect: jest.fn(),
  useIsFocused: () => true,
}));
jest.mock('expo-location', () => ({}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('../services/analytics', () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn() }) }));
jest.mock('react-native-maps', () => {
  const ReactLib = require('react');
  const { Text: RNText, View } = require('react-native');
  const MapView = ReactLib.forwardRef(({ children }, _ref) => ReactLib.createElement(View, null, children));
  const Marker = ({ coordinate, testID }) => ReactLib.createElement(RNText, { testID: testID || 'marker' }, `${coordinate.latitude},${coordinate.longitude}`);
  return { __esModule: true, default: MapView, Marker, PROVIDER_GOOGLE: 'google' };
});

const mockLive = {};
jest.mock('../services/liveSocket', () => ({
  openLiveSocket: jest.fn(() => {
    const handlers = {};
    mockLive.socket = {
      connected: false,
      on: jest.fn((event, fn) => { handlers[event] = fn; }),
      emit: jest.fn(),
      fire: (event, payload) => handlers[event] && handlers[event](payload),
    };
    mockLive.reconnectIfIdle = jest.fn();
    mockLive.close = jest.fn();
    return { socket: mockLive.socket, reconnectIfIdle: mockLive.reconnectIfIdle, close: mockLive.close };
  }),
}));

jest.mock('../services/api', () => ({
  __esModule: true,
  default: { orders: { getOrder: jest.fn() } },
}));

import api from '../services/api';
import TrackingScreen from '../screens/TrackingScreen';

jest.setTimeout(60000);

const orderAt = (lat, lng) => ({
  order: {
    id: 'order-1', status: 'in_transit', driver_name: 'Sam',
    driver_lat: lat, driver_lng: lng, driver_location_updated_at: new Date().toISOString(),
  },
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  api.orders.getOrder.mockResolvedValue(orderAt(-33.9, 25.6));
});
afterEach(() => jest.useRealTimers());

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

test('many failed connection attempts start ONE poller, which moves the driver on the map', async () => {
  const view = render(<TrackingScreen />);
  await settle();
  expect(api.orders.getOrder).toHaveBeenCalledTimes(1); // opening the screen

  act(() => {
    for (let i = 0; i < 5; i += 1) mockLive.socket.fire('connect_error', new Error('websocket error'));
  });
  api.orders.getOrder.mockResolvedValue(orderAt(-33.8, 25.5));

  await act(async () => { jest.advanceTimersByTime(30 * 1000); });
  await settle();

  expect(api.orders.getOrder).toHaveBeenCalledTimes(2); // one poll, not five
  expect(mockLive.reconnectIfIdle).toHaveBeenCalledTimes(1);
  expect(view.getAllByText('-33.8,25.5').length).toBeGreaterThan(0);
});

test('the poller stops when the connection comes back', async () => {
  render(<TrackingScreen />);
  await settle();
  act(() => mockLive.socket.fire('connect_error', new Error('websocket error')));
  act(() => mockLive.socket.fire('connect'));
  await settle();
  const calls = api.orders.getOrder.mock.calls.length;

  await act(async () => { jest.advanceTimersByTime(5 * 60 * 1000); });
  await settle();
  expect(api.orders.getOrder.mock.calls.length).toBe(calls);
});

test('the poller stops when the screen closes, and the connection is closed', async () => {
  const view = render(<TrackingScreen />);
  await settle();
  act(() => mockLive.socket.fire('disconnect'));
  view.unmount();
  const calls = api.orders.getOrder.mock.calls.length;

  await act(async () => { jest.advanceTimersByTime(5 * 60 * 1000); });
  expect(api.orders.getOrder.mock.calls.length).toBe(calls);
  expect(mockLive.close).toHaveBeenCalledTimes(1);
});

test('after a gap, reconnecting catches up once', async () => {
  render(<TrackingScreen />);
  await settle();
  act(() => mockLive.socket.fire('connect'));
  act(() => mockLive.socket.fire('disconnect'));
  const before = api.orders.getOrder.mock.calls.length;
  act(() => mockLive.socket.fire('connect'));
  await settle();
  expect(api.orders.getOrder.mock.calls.length).toBe(before + 1);
});

