/**
 * FI-359: the stale-location banner used to end "Flash support has been
 * notified". It was not true.
 *
 * The customer sees this banner after CONNECTION_LOST_THRESHOLD_MINUTES = 5
 * minutes of silence. The admin is alerted by the backend's
 * `flag-driver-connection-lost` cron, which:
 *   - fires only after DRIVER_SILENT_MINUTES = 25 minutes
 *     (backend/src/services/driverAvailability.js:20),
 *   - runs every 10 minutes (backend/src/server.js:684), so the alert lands
 *     25-35 minutes in, not 5, and
 *   - selects `o.status IN ('picked_up', 'in_transit')` only
 *     (backend/src/server.js:692) — in driver_assigned and
 *     driver_arrived_store nobody is ever alerted, however long it lasts.
 *
 * These tests pin both halves: the false claim is gone, and the promise is
 * made only in the two statuses where it is kept.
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

// A location fix eight minutes old: past the 5-minute banner threshold,
// nowhere near the backend's 25-minute alert threshold.
const EIGHT_MINUTES_MS = 8 * 60 * 1000;

const orderInStatus = (status) => ({
  order: {
    id: 'order-1',
    status,
    driver_name: 'Sam',
    driver_lat: -33.9,
    driver_lng: 25.6,
    driver_location_updated_at: new Date(Date.now() - EIGHT_MINUTES_MS).toISOString(),
  },
});

beforeEach(() => {
  jest.clearAllMocks();
});

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const renderInStatus = async (status) => {
  api.orders.getOrder.mockResolvedValue(orderInStatus(status));
  const view = render(<TrackingScreen />);
  await settle();
  return view;
};

describe('the stale-location banner', () => {
  it.each(['picked_up', 'in_transit'])(
    'promises an automatic alert in %s, where the cron really does alert',
    async (status) => {
      const view = await renderInStatus(status);
      const banner = view.getByText(/We haven't heard from your driver's app in/);
      expect(banner.props.children.join('')).toContain(
        'if it doesn\u2019t come back soon, Flash support is alerted automatically.',
      );
    },
  );

  it.each(['driver_assigned', 'driver_arrived_store'])(
    'promises nothing in %s, where nobody is ever alerted',
    async (status) => {
      const view = await renderInStatus(status);
      const banner = view.getByText(/We haven't heard from your driver's app in/);
      const text = banner.props.children.join('');
      expect(text).toContain('The map position below may be out of date.');
      expect(text).not.toContain('Flash support');
    },
  );

  it.each(['picked_up', 'in_transit', 'driver_assigned', 'driver_arrived_store'])(
    'never claims support has ALREADY been notified, in %s',
    async (status) => {
      const view = await renderInStatus(status);
      const banner = view.getByText(/We haven't heard from your driver's app in/);
      expect(banner.props.children.join('')).not.toContain('has been notified');
    },
  );
});
