/**
 * CodeRabbit on #122 (privacy): an expired session clears the cached active
 * order (state and its stored id), like logout() already did, so the next
 * driver to sign in on the phone can never see the previous order.
 */
import React from 'react';
import { render, act } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn().mockResolvedValue(null) }));
jest.mock('expo-notifications', () => ({}));
jest.mock('expo-location', () => ({}));
jest.mock('expo-constants', () => ({ __esModule: true, default: {} }));
jest.mock('../services/analytics', () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn() }) }));
jest.mock('../tasks/backgroundLocationTask', () => ({
  BACKGROUND_LOCATION_TASK: 'bg',
  startBackgroundLocation: jest.fn(),
  stopBackgroundLocation: jest.fn().mockResolvedValue(undefined),
  isExpoGoRuntime: () => true,
}));
jest.mock('../services/api', () => ({
  __esModule: true,
  saveTokens: jest.fn(),
  clearTokens: jest.fn().mockResolvedValue(undefined),
  default: { driver: {}, auth: {} },
}));

import { DriverProvider, useDriver } from '../context/DriverContext';

let ctx;
function Probe() {
  ctx = useDriver();
  return null;
}

test('an expired session clears the active order and its stored id', async () => {
  render(<DriverProvider><Probe /></DriverProvider>);
  await act(async () => {});

  await act(async () => { await ctx.setActiveOrder({ id: 'o1', pickup_address: 'Store A' }); });
  expect(ctx.activeOrder).toEqual({ id: 'o1', pickup_address: 'Store A' });
  expect(await AsyncStorage.getItem('FLASH_DRIVER_ACTIVE_ORDER_ID')).toBe('o1');

  await act(async () => { await ctx.handleSessionExpired(); });

  expect(ctx.activeOrder).toBeNull();
  expect(await AsyncStorage.getItem('FLASH_DRIVER_ACTIVE_ORDER_ID')).toBeNull();
});
