/**
 * E4 (pre-TestFlight): one shared session refresh, and logout only when
 * /auth/refresh itself refuses the session (401/403). Network errors,
 * timeouts, 429 and 5xx keep the tokens and throw a "couldn't connect"
 * error (code 'NETWORK'). Also E7: initialize sends saveCard only when true.
 */
const mockStore = {};
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k) => (k in mockStore ? mockStore[k] : null)),
  setItemAsync: jest.fn(async (k, v) => { mockStore[k] = v; }),
  deleteItemAsync: jest.fn(async (k) => { delete mockStore[k]; }),
}));

import api, { setSessionExpiredHandler } from '../services/api';

function reply(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

const isRefresh = (url) => String(url).endsWith('/api/auth/refresh');
const authOf = (init) => init?.headers?.Authorization;

let onExpired;
beforeEach(() => {
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  mockStore.FLASH_TOKEN = 'old-access';
  mockStore.FLASH_REFRESH_TOKEN = 'old-refresh';
  onExpired = jest.fn();
  setSessionExpiredHandler(onExpired);
  global.fetch = jest.fn();
});

// Any API call: the server says 401 to the old token, 200 to the new one.
function serverAcceptingOnly(newToken, refreshReply) {
  global.fetch.mockImplementation(async (url, init) => {
    if (isRefresh(url)) return refreshReply();
    return authOf(init) === `Bearer ${newToken}` ? reply(200, { ok: true }) : reply(401, { error: 'expired' });
  });
}

test('three requests that hit 401 together share ONE refresh, then all succeed', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  serverAcceptingOnly('new-access', async () => { await gate; return reply(200, { token: 'new-access', refreshToken: 'new-refresh' }); });

  const calls = [api.payments.getStatus('o1'), api.payments.getStatus('o2'), api.payments.getSavedCards()];
  // Let all three reach the refresh step before it answers.
  await new Promise((r) => setTimeout(r, 20));
  release();
  const results = await Promise.all(calls);

  expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  expect(global.fetch.mock.calls.filter(([u]) => isRefresh(u))).toHaveLength(1);
  expect(mockStore.FLASH_TOKEN).toBe('new-access');
  expect(mockStore.FLASH_REFRESH_TOKEN).toBe('new-refresh');
  expect(onExpired).not.toHaveBeenCalled();
});

// CodeRabbit #120: requests waiting on a refresh share its OUTCOME, so a
// failed or refused refresh is never followed by a second refresh that would
// re-send a rotated/refused token (the server would revoke every session).
test('a shared refresh that fails (no signal): every waiting request gets NETWORK, ONE refresh only, tokens kept', async () => {
  let fail;
  const gate = new Promise((_r, rej) => { fail = () => rej(new TypeError('Network request failed')); });
  serverAcceptingOnly('never', async () => gate);

  const calls = [api.payments.getStatus('o1'), api.payments.getStatus('o2'), api.payments.getSavedCards()]
    .map((p) => p.catch((e) => e));
  await new Promise((r) => setTimeout(r, 20));
  fail();
  const errors = await Promise.all(calls);

  expect(errors.map((e) => e.code)).toEqual(['NETWORK', 'NETWORK', 'NETWORK']);
  expect(global.fetch.mock.calls.filter(([u]) => isRefresh(u))).toHaveLength(1);
  expect(mockStore.FLASH_TOKEN).toBe('old-access');
  expect(mockStore.FLASH_REFRESH_TOKEN).toBe('old-refresh');
  expect(onExpired).not.toHaveBeenCalled();
});

test('a shared refresh that is refused (401): every waiting request expires, ONE refresh only', async () => {
  let refuse;
  const gate = new Promise((r) => { refuse = () => r(reply(401, { error: 'Session compromised' })); });
  serverAcceptingOnly('never', async () => gate);

  const calls = [api.payments.getStatus('o1'), api.payments.getStatus('o2')].map((p) => p.catch((e) => e));
  await new Promise((r) => setTimeout(r, 20));
  refuse();
  const errors = await Promise.all(calls);

  expect(errors.map((e) => e.message)).toEqual(['SESSION_EXPIRED', 'SESSION_EXPIRED']);
  expect(global.fetch.mock.calls.filter(([u]) => isRefresh(u))).toHaveLength(1);
  expect(mockStore.FLASH_TOKEN).toBeUndefined();
});

test('fetch errors carry code TIMEOUT / NETWORK; a 409 keeps awaitingWebhook (messages unchanged)', async () => {
  global.fetch.mockRejectedValueOnce(new TypeError('Network request failed'));
  const net = await api.payments.getStatus('o1').catch((e) => e);
  expect(net.code).toBe('NETWORK');
  expect(net.message).toBe('Network request failed');

  global.fetch.mockResolvedValueOnce(reply(409, { error: 'Payment already pending confirmation', awaitingWebhook: true, reference: 'r' }));
  const pending = await api.payments.chargeSavedCard('o1', 'c1').catch((e) => e);
  expect(pending.status).toBe(409);
  expect(pending.awaitingWebhook).toBe(true);
  expect(pending.message).toBe('Payment already pending confirmation');
});

test('the stored token already changed (refreshed by another request): retry without refreshing', async () => {
  global.fetch.mockImplementation(async (url, init) => {
    if (isRefresh(url)) throw new Error('must not refresh');
    if (authOf(init) === 'Bearer old-access') {
      mockStore.FLASH_TOKEN = 'newer-access'; // another request refreshed meanwhile
      return reply(401, { error: 'expired' });
    }
    return reply(200, { ok: true });
  });
  await expect(api.payments.getStatus('o1')).resolves.toEqual({ ok: true });
  expect(global.fetch.mock.calls.filter(([u]) => isRefresh(u))).toHaveLength(0);
  expect(authOf(global.fetch.mock.calls[1][1])).toBe('Bearer newer-access');
});

test.each([401, 403])('/auth/refresh answers %i: tokens cleared, session-expired handler called', async (status) => {
  serverAcceptingOnly('never', async () => reply(status, { error: 'nope' }));
  await expect(api.payments.getStatus('o1')).rejects.toThrow('SESSION_EXPIRED');
  expect(mockStore.FLASH_TOKEN).toBeUndefined();
  expect(mockStore.FLASH_REFRESH_TOKEN).toBeUndefined();
  expect(onExpired).toHaveBeenCalledTimes(1);
});

test.each([
  ['a dropped connection', async () => { throw new TypeError('Network request failed'); }],
  ['a 429', async () => reply(429, { error: 'Too many requests' })],
  ['a 500', async () => reply(500, { error: 'Token refresh failed' })],
  ['a 503', async () => reply(503, {})],
  ['a 200 without a token', async () => reply(200, {})],
])('%s on refresh: tokens KEPT, no logout, NETWORK error', async (_label, refreshReply) => {
  serverAcceptingOnly('never', refreshReply);
  const err = await api.payments.getStatus('o1').catch((e) => e);
  expect(err.message).toBe("Couldn't connect. Check your connection and try again.");
  expect(err.code).toBe('NETWORK');
  expect(mockStore.FLASH_TOKEN).toBe('old-access');
  expect(mockStore.FLASH_REFRESH_TOKEN).toBe('old-refresh');
  expect(onExpired).not.toHaveBeenCalled();
});

test('a refresh timeout keeps the tokens', async () => {
  jest.useFakeTimers();
  try {
    global.fetch.mockImplementation((url, init) => {
      if (isRefresh(url)) {
        return new Promise((_res, rej) => {
          init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
        });
      }
      return Promise.resolve(reply(401, { error: 'expired' }));
    });
    const pending = api.payments.getStatus('o1').catch((e) => e);
    await jest.advanceTimersByTimeAsync(21_000);
    const err = await pending;
    expect(err.code).toBe('NETWORK');
    expect(mockStore.FLASH_TOKEN).toBe('old-access');
    // A plain request that times out says TIMEOUT.
    global.fetch.mockImplementation((_url, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
    }));
    const slow = api.payments.getStatus('o1').catch((e) => e);
    await jest.advanceTimersByTimeAsync(21_000);
    const timeoutErr = await slow;
    expect(timeoutErr.code).toBe('TIMEOUT');
    expect(timeoutErr.message).toBe('Request timed out. Check your connection and try again.');
    expect(onExpired).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

test('after a successful refresh, a non-401 error on the retry is shown, NOT a logout', async () => {
  global.fetch.mockImplementation(async (url, init) => {
    if (isRefresh(url)) return reply(200, { token: 'new-access', refreshToken: 'new-refresh' });
    if (authOf(init) === 'Bearer old-access') return reply(401, { error: 'expired' });
    return reply(409, { error: 'Order was cancelled', code: 'ORDER_CANCELLED' });
  });
  const err = await api.payments.getStatus('o1').catch((e) => e);
  expect(err.message).toBe('Order was cancelled');
  expect(err.status).toBe(409);
  expect(err.code).toBe('ORDER_CANCELLED');
  expect(mockStore.FLASH_TOKEN).toBe('new-access');
  expect(onExpired).not.toHaveBeenCalled();
});

test('the retry with the new token is refused too (401): session expired', async () => {
  serverAcceptingOnly('never', async () => reply(200, { token: 'new-access', refreshToken: 'new-refresh' }));
  await expect(api.payments.getStatus('o1')).rejects.toThrow('SESSION_EXPIRED');
  expect(mockStore.FLASH_TOKEN).toBeUndefined();
  expect(onExpired).toHaveBeenCalledTimes(1);
});

test('no refresh token stored: session expired, as before', async () => {
  delete mockStore.FLASH_REFRESH_TOKEN;
  global.fetch.mockResolvedValue(reply(401, { error: 'expired' }));
  await expect(api.payments.getStatus('o1')).rejects.toThrow('SESSION_EXPIRED');
  expect(onExpired).toHaveBeenCalledTimes(1);
});

describe('E7: payments.initialize body', () => {
  const bodyOf = () => JSON.parse(global.fetch.mock.calls[0][1].body);
  beforeEach(() => global.fetch.mockResolvedValue(reply(200, { authorizationUrl: 'https://x' })));

  test('no options: { orderId } only (unchanged)', async () => {
    await api.payments.initialize('o1');
    expect(bodyOf()).toEqual({ orderId: 'o1' });
  });
  test('saveCard false: { orderId } only', async () => {
    await api.payments.initialize('o1', { saveCard: false });
    expect(bodyOf()).toEqual({ orderId: 'o1' });
  });
  test('saveCard true: { orderId, saveCard: true }', async () => {
    await api.payments.initialize('o1', { saveCard: true });
    expect(bodyOf()).toEqual({ orderId: 'o1', saveCard: true });
  });
});
