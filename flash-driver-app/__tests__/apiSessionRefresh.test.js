/**
 * G-C D3 (FI-019, FI-209, FI-260, decision F3): the driver app's expired-
 * token handling.
 *  - Only /auth/refresh answering 401/403 signs the driver out.
 *  - After a successful refresh the request is repeated with the new token;
 *    if that repeat fails with anything but 401 (409, 429, 5xx) the driver
 *    STAYS signed in, keeps the new tokens and sees that request's own error.
 *  - A 401 on the repeat (the new token refused: revoked or suspended)
 *    signs out (F3).
 *  - A refresh that can't be reached (network, timeout, 5xx, 429) keeps the
 *    driver signed in with the old tokens.
 *  - Several requests (and the background task) hitting 401 together share
 *    ONE refresh: the server treats a reused refresh token as a replay.
 */
const mockStore = {};
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k) => (k in mockStore ? mockStore[k] : null)),
  setItemAsync: jest.fn(async (k, v) => { mockStore[k] = v; }),
  deleteItemAsync: jest.fn(async (k) => { delete mockStore[k]; }),
}));

import api, { setSessionExpiredHandler, refreshSessionForBackground } from '../services/api';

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
const refreshCalls = () => global.fetch.mock.calls.filter(([u]) => isRefresh(u));
const bearer = (options) => options?.headers?.Authorization;

// The old token gets 401; the new one gets `retryAnswer`. /refresh answers
// `refreshAnswer` (a reply, or an Error to simulate a dropped connection).
function server({ refreshAnswer, retryAnswer }) {
  global.fetch.mockImplementation(async (url, options) => {
    if (isRefresh(url)) {
      if (refreshAnswer instanceof Error) throw refreshAnswer;
      return refreshAnswer;
    }
    if (bearer(options) === 'Bearer old-access') return reply(401, { error: 'Token expired', code: 'TOKEN_EXPIRED' });
    return typeof retryAnswer === 'function' ? retryAnswer(url, options) : retryAnswer;
  });
}

const refreshed = () => reply(200, { token: 'new-access', refreshToken: 'new-refresh' });

let onExpired;
beforeEach(() => {
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  mockStore.FLASH_DRIVER_TOKEN = 'old-access';
  mockStore.FLASH_DRIVER_REFRESH_TOKEN = 'old-refresh';
  onExpired = jest.fn();
  setSessionExpiredHandler(onExpired);
  global.fetch = jest.fn();
});

test('refresh OK, then the repeat answers 409: still signed in, new tokens kept, the 409 message shown', async () => {
  server({ refreshAnswer: refreshed(), retryAnswer: reply(409, { error: 'This order has already been taken by another driver.' }) });

  const err = await api.orders.getActive().catch((e) => e);

  expect(err.message).toBe('This order has already been taken by another driver.');
  expect(err.httpStatus).toBe(409);
  expect(onExpired).not.toHaveBeenCalled();
  expect(mockStore.FLASH_DRIVER_TOKEN).toBe('new-access');
  expect(mockStore.FLASH_DRIVER_REFRESH_TOKEN).toBe('new-refresh');
});

test.each([
  [429, { error: 'Too many requests, please try again later.' }],
  [500, { error: 'Internal server error' }],
  [503, { error: 'Service unavailable' }],
])('refresh OK, then the repeat answers %s: still signed in, new tokens kept', async (status, body) => {
  server({ refreshAnswer: refreshed(), retryAnswer: reply(status, body, { 'retry-after': '60' }) });

  const err = await api.orders.getActive().catch((e) => e);

  expect(err).toBeInstanceOf(Error);
  expect(err.message).not.toBe('SESSION_EXPIRED');
  expect(err.httpStatus).toBe(status);
  expect(onExpired).not.toHaveBeenCalled();
  expect(mockStore.FLASH_DRIVER_TOKEN).toBe('new-access');
});

test('refresh OK, then the repeat succeeds: the answer is returned', async () => {
  server({ refreshAnswer: refreshed(), retryAnswer: reply(200, { order: { id: 'o1' } }) });
  await expect(api.orders.getActive()).resolves.toEqual({ order: { id: 'o1' } });
  expect(onExpired).not.toHaveBeenCalled();
});

test('F3: refresh OK, then the repeat answers 401 with the new token: signed out', async () => {
  server({ refreshAnswer: refreshed(), retryAnswer: reply(401, { error: 'Token revoked' }) });

  const err = await api.orders.getActive().catch((e) => e);

  expect(err.message).toBe('SESSION_EXPIRED');
  expect(onExpired).toHaveBeenCalledTimes(1);
  expect(mockStore.FLASH_DRIVER_TOKEN).toBeUndefined();
});

test.each([401, 403])('/auth/refresh answering %s signs the driver out', async (status) => {
  server({ refreshAnswer: reply(status, { error: 'Invalid refresh token' }) });

  const err = await api.orders.getActive().catch((e) => e);

  expect(err.message).toBe('SESSION_EXPIRED');
  expect(onExpired).toHaveBeenCalledTimes(1);
  expect(mockStore.FLASH_DRIVER_TOKEN).toBeUndefined();
  expect(mockStore.FLASH_DRIVER_REFRESH_TOKEN).toBeUndefined();
});

test.each([
  ['a dropped connection', new TypeError('Network request failed')],
  ['a 500 from /refresh', reply(500, { error: 'Internal server error' })],
  ['a 502 from /refresh', reply(502, undefined)],
])('%s on refresh: still signed in, old tokens kept, a connection error', async (_label, answer) => {
  server({ refreshAnswer: answer });

  const err = await api.orders.getActive().catch((e) => e);

  expect(err.code).toBe('NETWORK');
  expect(onExpired).not.toHaveBeenCalled();
  expect(mockStore.FLASH_DRIVER_TOKEN).toBe('old-access');
  expect(mockStore.FLASH_DRIVER_REFRESH_TOKEN).toBe('old-refresh');
});

test('a 429 on /refresh: still signed in, old tokens kept, a "try again" error', async () => {
  server({ refreshAnswer: reply(429, { error: 'Too many attempts. Try again in 2 minutes.', code: 'RATE_LIMITED', retryAfterSeconds: 100 }) });

  const err = await api.orders.getActive().catch((e) => e);

  expect(err.code).toBe('RATE_LIMITED');
  expect(onExpired).not.toHaveBeenCalled();
  expect(mockStore.FLASH_DRIVER_REFRESH_TOKEN).toBe('old-refresh');
});

test('two requests hitting 401 together share ONE refresh', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  global.fetch.mockImplementation(async (url, options) => {
    if (isRefresh(url)) { await gate; return refreshed(); }
    if (bearer(options) === 'Bearer old-access') return reply(401, { error: 'Token expired' });
    return reply(200, { ok: true });
  });

  const a = api.orders.getActive();
  const b = api.orders.getAvailable();
  await new Promise((r) => setTimeout(r, 0));
  release();

  await expect(Promise.all([a, b])).resolves.toEqual([{ ok: true }, { ok: true }]);
  expect(refreshCalls()).toHaveLength(1);
  expect(onExpired).not.toHaveBeenCalled();
});

test('the background task and an app request together: ONE refresh', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  global.fetch.mockImplementation(async (url, options) => {
    if (isRefresh(url)) { await gate; return refreshed(); }
    if (bearer(options) === 'Bearer old-access') return reply(401, { error: 'Token expired' });
    return reply(200, { ok: true });
  });

  const fromApp = api.orders.getActive();
  await new Promise((r) => setTimeout(r, 0));
  const fromBackground = refreshSessionForBackground('old-access');
  release();

  await expect(fromApp).resolves.toEqual({ ok: true });
  await expect(fromBackground).resolves.toBe(true);
  expect(refreshCalls()).toHaveLength(1);
});

test('background refresh: a dropped connection keeps the tokens and never throws', async () => {
  global.fetch.mockRejectedValue(new TypeError('Network request failed'));
  await expect(refreshSessionForBackground('old-access')).resolves.toBe(false);
  expect(onExpired).not.toHaveBeenCalled();
  expect(mockStore.FLASH_DRIVER_REFRESH_TOKEN).toBe('old-refresh');
});

test('background refresh: /refresh 401 signs out the same way as the app', async () => {
  global.fetch.mockResolvedValue(reply(401, { error: 'Invalid refresh token' }));
  await expect(refreshSessionForBackground('old-access')).resolves.toBe(false);
  expect(onExpired).toHaveBeenCalledTimes(1);
  expect(mockStore.FLASH_DRIVER_TOKEN).toBeUndefined();
});
