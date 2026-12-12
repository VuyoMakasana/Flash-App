/**
 * G-C (G4): the live connections' refresh (refreshSessionQuietly) uses the
 * app's single shared refresh: it signs out only when /auth/refresh answers
 * 401/403, keeps the tokens on a dropped connection, never throws, and does
 * nothing when another part of the app has already refreshed.
 */
const mockStore = {};
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k) => (k in mockStore ? mockStore[k] : null)),
  setItemAsync: jest.fn(async (k, v) => { mockStore[k] = v; }),
  deleteItemAsync: jest.fn(async (k) => { delete mockStore[k]; }),
}));

import { setSessionExpiredHandler, refreshSessionQuietly } from '../services/api';

const reply = (status, body) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

let onExpired;
beforeEach(() => {
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  mockStore.FLASH_TOKEN = 'old-access';
  mockStore.FLASH_REFRESH_TOKEN = 'old-refresh';
  onExpired = jest.fn();
  setSessionExpiredHandler(onExpired);
  global.fetch = jest.fn();
});

test('refreshes and reports a fresh token', async () => {
  global.fetch.mockResolvedValue(reply(200, { token: 'new-access', refreshToken: 'new-refresh' }));
  await expect(refreshSessionQuietly('old-access')).resolves.toBe(true);
  expect(mockStore.FLASH_TOKEN).toBe('new-access');
});

test('already refreshed elsewhere: no second refresh', async () => {
  mockStore.FLASH_TOKEN = 'newer-access';
  await expect(refreshSessionQuietly('old-access')).resolves.toBe(true);
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each([401, 403])('/auth/refresh %s: signed out', async (status) => {
  global.fetch.mockResolvedValue(reply(status, { error: 'Invalid refresh token' }));
  await expect(refreshSessionQuietly('old-access')).resolves.toBe(false);
  expect(onExpired).toHaveBeenCalledTimes(1);
  expect(mockStore.FLASH_TOKEN).toBeUndefined();
});

test.each([
  ['a dropped connection', () => Promise.reject(new TypeError('Network request failed'))],
  ['a 503', () => Promise.resolve(reply(503, {}))],
  ['a 429', () => Promise.resolve(reply(429, { error: 'Too many attempts. Try again in 2 minutes.', code: 'RATE_LIMITED' }))],
])('%s: tokens kept, not signed out, no throw', async (_label, answer) => {
  global.fetch.mockImplementation(answer);
  await expect(refreshSessionQuietly('old-access')).resolves.toBe(false);
  expect(onExpired).not.toHaveBeenCalled();
  expect(mockStore.FLASH_REFRESH_TOKEN).toBe('old-refresh');
});
