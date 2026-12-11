/**
 * C1 (driver app): sign-in answers reach the screen as the server wrote them.
 *  - A wrong password (401 on login / Apple / Google) is shown, never turned
 *    into "SESSION_EXPIRED" or a logout.
 *  - A 429 carries code 'RATE_LIMITED' and says how many minutes are left.
 *  - A 401 on any other call still refreshes or logs out (unchanged here;
 *    the single-flight refresh is G-C, FI-019/FI-209).
 */
const mockStore = {};
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k) => (k in mockStore ? mockStore[k] : null)),
  setItemAsync: jest.fn(async (k, v) => { mockStore[k] = v; }),
  deleteItemAsync: jest.fn(async (k) => { delete mockStore[k]; }),
}));

import api, { setSessionExpiredHandler } from '../services/api';
import { friendlyMessage, rateLimitMessage, rateLimitedError } from '../services/networkError';

function reply(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (h) => headers[h.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

const isRefresh = (url) => String(url).endsWith('/api/auth/refresh');

let onExpired;
beforeEach(() => {
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  onExpired = jest.fn();
  setSessionExpiredHandler(onExpired);
  global.fetch = jest.fn();
});

test('a wrong password shows "Invalid email or password": no refresh, no logout', async () => {
  mockStore.FLASH_DRIVER_REFRESH_TOKEN = 'left-over-refresh';
  global.fetch.mockResolvedValue(reply(401, { error: 'Invalid email or password' }));
  const err = await api.auth.login('driver@example.com', 'wrong').catch((e) => e);
  expect(err.message).toBe('Invalid email or password');
  expect(global.fetch.mock.calls.filter(([u]) => isRefresh(u))).toHaveLength(0);
  expect(onExpired).not.toHaveBeenCalled();
});

test('a locked account says how many minutes are left (code RATE_LIMITED)', async () => {
  global.fetch.mockResolvedValue(reply(429, {
    error: 'Too many attempts. Try again in 9 minutes.', code: 'RATE_LIMITED', retryAfterSeconds: 512,
  }));
  const err = await api.auth.login('driver@example.com', 'wrong').catch((e) => e);
  expect(err.message).toBe('Too many attempts. Try again in 9 minutes.');
  expect(err.code).toBe('RATE_LIMITED');
  expect(err.retryAfterSeconds).toBe(512);
  expect(onExpired).not.toHaveBeenCalled();
});

test('forgot-password limited per email: the same calm message', async () => {
  global.fetch.mockResolvedValue(reply(429, {
    error: 'Too many attempts. Try again in 1 minute.', code: 'RATE_LIMITED', retryAfterSeconds: 40,
  }));
  const err = await api.auth.forgotPassword('driver@example.com').catch((e) => e);
  expect(err.message).toBe('Too many attempts. Try again in 1 minute.');
  expect(friendlyMessage(err)).toBe('Too many attempts. Try again in 1 minute.');
});

test('another limit (general API, Retry-After header only) gets the minutes from the header', async () => {
  global.fetch.mockResolvedValue(reply(429, { error: 'Too many requests, please try again later.' }, { 'retry-after': '125' }));
  const err = await api.auth.forgotPassword('driver@example.com').catch((e) => e);
  expect(err.code).toBe('RATE_LIMITED');
  expect(err.message).toBe('Too many attempts. Try again in 3 minutes.');
});

test('a 401 on a signed-in call still ends the session when there is no refresh token', async () => {
  mockStore.FLASH_DRIVER_TOKEN = 'stale';
  global.fetch.mockResolvedValue(reply(401, { error: 'expired' }));
  await expect(api.auth.acceptTerms()).rejects.toThrow('SESSION_EXPIRED');
  expect(onExpired).toHaveBeenCalledTimes(1);
});

describe('rate-limit helpers', () => {
  test('rateLimitMessage: minutes rounded up, singular, and no-time wording', () => {
    expect(rateLimitMessage(60)).toBe('Too many attempts. Try again in 1 minute.');
    expect(rateLimitMessage(61)).toBe('Too many attempts. Try again in 2 minutes.');
    expect(rateLimitMessage(5)).toBe('Too many attempts. Try again in 1 minute.');
    expect(rateLimitMessage(null)).toBe('Too many attempts. Please wait a few minutes and try again.');
    expect(rateLimitMessage(0)).toBe('Too many attempts. Please wait a few minutes and try again.');
  });

  test('rateLimitedError ignores a non-number Retry-After (an HTTP date)', () => {
    const err = rateLimitedError({}, 'Wed, 21 Oct 2026 07:28:00 GMT');
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.retryAfterSeconds).toBeUndefined();
    expect(err.message).toBe('Too many attempts. Please wait a few minutes and try again.');
  });

  test('friendlyMessage builds the text from retryAfterSeconds when the message is empty', () => {
    const err = Object.assign(new Error(''), { code: 'RATE_LIMITED', retryAfterSeconds: 600 });
    expect(friendlyMessage(err)).toBe('Too many attempts. Try again in 10 minutes.');
  });
});
