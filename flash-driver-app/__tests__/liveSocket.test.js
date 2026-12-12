/**
 * G-C (G4, FI-022): the driver app's live connection uses the CURRENT token
 * on every (re)connect and comes back after the server ends it.
 */
const mockSockets = [];
jest.mock('socket.io-client', () => ({
  io: jest.fn((url, opts) => {
    const handlers = {};
    const socket = {
      opts,
      connected: false,
      active: true,
      on: jest.fn((event, fn) => { handlers[event] = fn; }),
      emit: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(() => { socket.connected = false; socket.active = false; }),
      fire: (event, payload) => handlers[event] && handlers[event](payload),
    };
    mockSockets.push(socket);
    return socket;
  }),
}));

const mockApi = { token: 'access-1', refreshResult: true };
jest.mock('../services/api', () => ({
  BASE_URL: 'https://api.example.test',
  getToken: jest.fn(async () => mockApi.token),
  refreshSessionForBackground: jest.fn(async () => mockApi.refreshResult),
}));

import { openLiveSocket } from '../services/liveSocket';
import { refreshSessionForBackground } from '../services/api';

const authPayload = (socket) => new Promise((resolve) => socket.opts.auth(resolve));
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockSockets.length = 0;
  mockApi.token = 'access-1';
  mockApi.refreshResult = true;
  jest.clearAllMocks();
});

test('every connection attempt reads the current token', async () => {
  const { socket } = openLiveSocket();
  await expect(authPayload(socket)).resolves.toEqual({ token: 'access-1' });
  mockApi.token = 'access-2'; // refreshed elsewhere in the app
  await expect(authPayload(socket)).resolves.toEqual({ token: 'access-2' });
});

test("'auth_expired' refreshes the session once and reconnects", async () => {
  const { socket } = openLiveSocket();
  await authPayload(socket);

  socket.fire('auth_expired');
  await flush();

  expect(refreshSessionForBackground).toHaveBeenCalledWith('access-1');
  expect(socket.connect).toHaveBeenCalledTimes(1);
});

test('a handshake refused for the token refreshes and reconnects', async () => {
  const { socket } = openLiveSocket();
  await authPayload(socket);

  socket.fire('connect_error', new Error('Invalid token'));
  await flush();

  expect(refreshSessionForBackground).toHaveBeenCalledTimes(1);
  expect(socket.connect).toHaveBeenCalledTimes(1);
});

test('a network error does not refresh (socket.io retries by itself)', async () => {
  const { socket } = openLiveSocket();
  socket.fire('connect_error', new Error('websocket error'));
  await flush();
  expect(refreshSessionForBackground).not.toHaveBeenCalled();
});

test('a refused session (refresh false) does not reconnect', async () => {
  mockApi.refreshResult = false;
  const { socket } = openLiveSocket();
  socket.fire('auth_expired');
  await flush();
  expect(socket.connect).not.toHaveBeenCalled();
});

test('at most one refresh per 30 seconds, so a refusing server cannot cause a loop', async () => {
  const { socket } = openLiveSocket();
  socket.fire('connect_error', new Error('Invalid token'));
  await flush();
  socket.fire('connect_error', new Error('Invalid token'));
  socket.fire('auth_expired');
  await flush();
  expect(refreshSessionForBackground).toHaveBeenCalledTimes(1);
});

test('reconnectIfIdle reconnects only a connection socket.io has given up on', () => {
  const live = openLiveSocket();
  live.reconnectIfIdle(); // still retrying by itself
  expect(live.socket.connect).not.toHaveBeenCalled();
  live.socket.active = false;
  live.reconnectIfIdle();
  expect(live.socket.connect).toHaveBeenCalledTimes(1);
});

test('after close() nothing reconnects', async () => {
  const live = openLiveSocket();
  live.close();
  live.socket.fire('auth_expired');
  await flush();
  live.reconnectIfIdle();
  expect(refreshSessionForBackground).not.toHaveBeenCalled();
  expect(live.socket.connect).not.toHaveBeenCalled();
});
