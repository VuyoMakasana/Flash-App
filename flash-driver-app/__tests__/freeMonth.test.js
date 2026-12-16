/**
 * Free first month for drivers (2026-12-16): the dashboard line's text, and
 * the profile read after sign-in that brings driver.free_month in.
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
  saveTokens: jest.fn().mockResolvedValue(undefined),
  clearTokens: jest.fn().mockResolvedValue(undefined),
  default: {
    driver: { getProfile: jest.fn() },
    auth: { login: jest.fn(), logout: jest.fn().mockResolvedValue(undefined) },
  },
}));

import driverApi from '../services/api';
import { DriverProvider, useDriver } from '../context/DriverContext';
import { freeMonthText } from '../services/freeMonth';

const DAY = 24 * 60 * 60 * 1000;

describe('freeMonthText', () => {
  // 16 Dec 2026, 20:00 SAST (18:00 UTC).
  const NOW = Date.parse('2026-12-16T18:00:00.000Z');

  test('days left and the end date in SAST', () => {
    // Ends 15 Jan 2027 at 23:30 SAST (21:30 UTC): still the 15th in SAST.
    expect(freeMonthText({ ends_at: '2027-01-15T21:30:00.000Z' }, NOW))
      .toBe('Free month: 31 days left (ends 15 January)');
  });

  test('the SAST date, not the UTC one, near midnight', () => {
    // 22:30 UTC on 14 Jan is 00:30 SAST on 15 Jan.
    expect(freeMonthText({ ends_at: '2027-01-14T22:30:00.000Z' }, NOW)).toMatch(/\(ends 15 January\)$/);
  });

  test('one day left uses "day"', () => {
    expect(freeMonthText({ ends_at: new Date(NOW + 5 * 60 * 60 * 1000).toISOString() }, NOW))
      .toBe('Free month: 1 day left (ends 17 December)');
  });

  test('a part day counts as a day', () => {
    expect(freeMonthText({ ends_at: new Date(NOW + 29 * DAY + 1000).toISOString() }, NOW)).toMatch(/^Free month: 30 days left/);
  });

  test.each([
    ['no free month', null],
    ['ended', { ends_at: new Date(NOW - 1000).toISOString() }],
    ['ends right now', { ends_at: new Date(NOW).toISOString() }],
    ['an unreadable date', { ends_at: 'soon' }],
    ['no date', {}],
  ])('%s: nothing shown', (_label, freeMonth) => {
    expect(freeMonthText(freeMonth, NOW)).toBeNull();
  });
});

describe('after sign-in', () => {
  let ctx;
  function Probe() {
    ctx = useDriver();
    return null;
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
  });

  test('an approved driver: one profile read fills in free_month', async () => {
    const signedIn = { id: 'd1', name: 'Sipho', status: 'approved', terms_accepted: true };
    driverApi.auth.login.mockResolvedValue({ token: 't', refreshToken: 'r', driver: signedIn });
    driverApi.driver.getProfile.mockResolvedValue({ driver: { ...signedIn, free_month: { ends_at: '2027-01-15T18:00:00.000Z' } } });

    render(<DriverProvider><Probe /></DriverProvider>);
    await act(async () => {});
    await act(async () => { await ctx.login('a@b.test', 'pw'); });
    await act(async () => {});

    expect(driverApi.driver.getProfile).toHaveBeenCalledTimes(1);
    expect(ctx.driver.free_month).toEqual({ ends_at: '2027-01-15T18:00:00.000Z' });
    expect(JSON.parse(await AsyncStorage.getItem('FLASH_DRIVER')).free_month)
      .toEqual({ ends_at: '2027-01-15T18:00:00.000Z' });
  });

  test('a driver still in onboarding: no extra read', async () => {
    driverApi.auth.login.mockResolvedValue({ token: 't', refreshToken: 'r', driver: { id: 'd2', status: 'pending_documents' } });
    render(<DriverProvider><Probe /></DriverProvider>);
    await act(async () => {});
    await act(async () => { await ctx.login('a@b.test', 'pw'); });
    expect(driverApi.driver.getProfile).not.toHaveBeenCalled();
  });

  test('signed out before the read returns: nothing comes back', async () => {
    let answer;
    driverApi.auth.login.mockResolvedValue({ token: 't', refreshToken: 'r', driver: { id: 'd1', status: 'approved' } });
    driverApi.driver.getProfile.mockReturnValue(new Promise((r) => { answer = r; }));
    render(<DriverProvider><Probe /></DriverProvider>);
    await act(async () => {});
    await act(async () => { await ctx.login('a@b.test', 'pw'); });
    await act(async () => { await ctx.logout(); });

    await act(async () => { answer({ driver: { id: 'd1', status: 'approved', free_month: { ends_at: '2027-01-15T18:00:00.000Z' } } }); });
    expect(ctx.driver).toBeNull();
    expect(await AsyncStorage.getItem('FLASH_DRIVER')).toBeNull();
  });
});
