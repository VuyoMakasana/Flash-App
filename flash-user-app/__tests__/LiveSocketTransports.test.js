/**
 * __tests__/LiveSocketTransports.test.js
 *
 * FI-333 / T-05: the customer app's socket was WebSocket-only, so a network
 * that blocks or mangles WebSocket upgrades got no socket at all — tracking
 * silently degraded to its 30 s poller and chat got nothing (FI-332).
 *
 * Two things make the fix work, and both are easy to undo by accident, which
 * is why they are pinned here rather than only in a comment:
 *
 *   1. 'polling' is in the transports list at all.
 *   2. tryAllTransports is true. Verified in the installed engine.io-client
 *      6.6.5 (`SocketWithoutUpgrade._onError`, build/cjs/socket.js): it
 *      defaults to FALSE, and while false a failure of the first transport
 *      emits 'error' and closes the connection instead of shifting to the
 *      next transport in the list. Listing 'polling' second without this
 *      option would have left FI-333 exactly as it was.
 *
 * The order is deliberate too: socket.io's own default is
 * ['polling', 'websocket'], which puts EVERY connection on HTTP long-polling
 * first and then upgrades. WebSocket-first leaves the working case unchanged
 * and limits FI-357's sticky-session requirement to the clients that really
 * do fall back.
 */
const mockSockets = [];
jest.mock('socket.io-client', () => ({
  io: jest.fn((url, opts) => {
    const socket = {
      opts,
      connected: false,
      active: true,
      on: jest.fn(),
      emit: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    };
    mockSockets.push(socket);
    return socket;
  }),
}));

jest.mock('../services/api', () => ({
  BASE_URL: 'https://api.example.test',
  getToken: jest.fn(async () => 'access-1'),
  refreshSessionQuietly: jest.fn(async () => true),
}));

import { openLiveSocket } from '../services/liveSocket';
import { io } from 'socket.io-client';

beforeEach(() => {
  mockSockets.length = 0;
  jest.clearAllMocks();
});

test('polling is offered as a fallback, after websocket', () => {
  openLiveSocket();

  expect(mockSockets[0].opts.transports).toEqual(['websocket', 'polling']);
});

test('tryAllTransports is on, or the fallback never happens', () => {
  openLiveSocket();

  // engine.io-client defaults this to false and then ABORTS on the first
  // transport failure. Without it, listing 'polling' above achieves nothing.
  expect(mockSockets[0].opts.tryAllTransports).toBe(true);
});

test('websocket is still tried first, so a working network is unchanged', () => {
  openLiveSocket();

  const { transports } = mockSockets[0].opts;
  expect(transports[0]).toBe('websocket');
  expect(transports).toContain('polling');
  // Not socket.io's polling-first default: that would put every customer on
  // HTTP long-polling for the first part of every connection.
  expect(transports[0]).not.toBe('polling');
});

test('the transport options do not disturb the auth callback (G-C / G4)', async () => {
  const { socket } = openLiveSocket();

  // The same socket carries both: a mistake in the options object could
  // easily drop `auth`, which would break every connection silently.
  expect(typeof socket.opts.auth).toBe('function');
  await expect(new Promise((resolve) => socket.opts.auth(resolve)))
    .resolves.toEqual({ token: 'access-1' });
});

test('one socket is opened against the API base url, with no other options changed', () => {
  openLiveSocket();

  expect(io).toHaveBeenCalledTimes(1);
  const [url, opts] = io.mock.calls[0];
  expect(url).toBe('https://api.example.test');
  // Guards against a future edit bolting on reconnection/timeout settings
  // here without a decision: these four keys are all this call should carry.
  expect(Object.keys(opts).sort()).toEqual(['auth', 'transports', 'tryAllTransports']);
});
