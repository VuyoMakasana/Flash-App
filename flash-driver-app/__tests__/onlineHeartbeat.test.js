/**
 * FI-262 (G-C): an online driver with Flash open sends their position on
 * coming to the foreground and every 5 minutes, so the server keeps
 * offering them orders. Offline, in the background, or without location
 * permission: nothing is sent, and permission is never requested.
 */
import { renderHook, act } from '@testing-library/react-native';
import { AppState } from 'react-native';

const mockLocation = { permission: 'granted', lastKnown: null };
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: mockLocation.permission })),
  requestForegroundPermissionsAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(async () => mockLocation.lastKnown),
  getCurrentPositionAsync: jest.fn(async () => ({ coords: { latitude: -33.9, longitude: 25.6 } })),
}));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { driver: { updateLocation: jest.fn().mockResolvedValue({ success: true }) } },
}));

import * as Location from 'expo-location';
import driverApi from '../services/api';
import useOnlineHeartbeat, { HEARTBEAT_MS, sendHeartbeat } from '../hooks/useOnlineHeartbeat';

let appStateListener;
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockLocation.permission = 'granted';
  mockLocation.lastKnown = null;
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_e, fn) => {
    appStateListener = fn;
    return { remove: jest.fn() };
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

test('online and in the foreground: a beat now and every 5 minutes', async () => {
  renderHook(() => useOnlineHeartbeat({ isOnline: true, activeOrderId: 'o1' }));
  await settle();
  expect(driverApi.driver.updateLocation).toHaveBeenCalledTimes(1);
  expect(driverApi.driver.updateLocation).toHaveBeenCalledWith(-33.9, 25.6, 'o1');

  await act(async () => { jest.advanceTimersByTime(HEARTBEAT_MS); });
  await settle();
  expect(driverApi.driver.updateLocation).toHaveBeenCalledTimes(2);
});

test('offline: nothing is sent', async () => {
  renderHook(() => useOnlineHeartbeat({ isOnline: false }));
  await settle();
  await act(async () => { jest.advanceTimersByTime(HEARTBEAT_MS * 3); });
  expect(driverApi.driver.updateLocation).not.toHaveBeenCalled();
});

test('in the background: stops; back to the foreground: beats at once', async () => {
  renderHook(() => useOnlineHeartbeat({ isOnline: true }));
  await settle();
  expect(driverApi.driver.updateLocation).toHaveBeenCalledTimes(1);

  act(() => appStateListener('background'));
  await act(async () => { jest.advanceTimersByTime(HEARTBEAT_MS * 2); });
  await settle();
  expect(driverApi.driver.updateLocation).toHaveBeenCalledTimes(1);

  act(() => appStateListener('active'));
  await settle();
  expect(driverApi.driver.updateLocation).toHaveBeenCalledTimes(2);
});

test('without location permission: nothing is sent and permission is not requested', async () => {
  mockLocation.permission = 'denied';
  await expect(sendHeartbeat()).resolves.toBe(false);
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  expect(driverApi.driver.updateLocation).not.toHaveBeenCalled();
});

test('a recent last-known position is used instead of waking the GPS', async () => {
  mockLocation.lastKnown = { coords: { latitude: -33.8, longitude: 25.5 } };
  await expect(sendHeartbeat()).resolves.toBe(true);
  expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();
  expect(driverApi.driver.updateLocation).toHaveBeenCalledWith(-33.8, 25.5, undefined);
});

test('a failed send is ignored', async () => {
  driverApi.driver.updateLocation.mockRejectedValueOnce(new Error('offline'));
  await expect(sendHeartbeat()).resolves.toBe(false);
});
