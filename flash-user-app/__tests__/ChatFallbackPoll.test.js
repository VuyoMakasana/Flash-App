/**
 * FI-332 (T-04): while the chat's live connection is down there is ONE
 * fallback poller (every 30 s), however many connection attempts fail; it
 * stops when the connection comes back and when the screen closes.
 *
 * Before this, ChatScreen had no poller at all: with the socket down the
 * customer saw nothing new until socket.io reconnected, while still being
 * able to *send* over HTTP — which made it look like the driver was
 * ignoring them.
 *
 * Modelled on TrackingFallbackPoll.test.js, deliberately: the shape of that
 * poller is what FI-023 proved, and these tests pin that this screen cannot
 * repeat FI-023's leak (one poller per failed attempt, never cleared).
 */
import React from 'react';
import { render, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useRoute: () => ({ params: { orderId: 'order-1' } }),
  useIsFocused: () => true,
  // useRetryOnReturn (hooks/useRetryOnReturn.js) reads this.
  useFocusEffect: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../services/notifications', () => ({
  showingLive: jest.fn(() => jest.fn()),
  LIVE: { chat: (id) => `chat:${id}` },
}));
jest.mock('../context/FlashContext', () => ({
  useFlash: () => ({ user: { id: 'user-1' } }),
}));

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
  default: { messages: { getMessages: jest.fn(), sendMessage: jest.fn(), reportUser: jest.fn() } },
}));

import api from '../services/api';
import ChatScreen from '../screens/ChatScreen';

jest.setTimeout(60000);

const message = (id, content) => ({
  id,
  sender_id: 'driver-1',
  sender_role: 'driver',
  content,
  created_at: new Date(Date.parse('2026-12-26T10:00:00Z') + Number(id.replace(/\D/g, '')) * 1000).toISOString(),
});

const history = (...messages) => ({ messages, closed: false, blocked: false });

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  api.messages.getMessages.mockResolvedValue(history(message('m1', 'On my way')));
});
afterEach(() => jest.useRealTimers());

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

test('many failed connection attempts start ONE poller, which brings in new messages', async () => {
  const view = render(<ChatScreen />);
  await settle();
  expect(api.messages.getMessages).toHaveBeenCalledTimes(1); // opening the screen

  act(() => {
    for (let i = 0; i < 5; i += 1) mockLive.socket.fire('connect_error', new Error('websocket error'));
  });
  api.messages.getMessages.mockResolvedValue(history(message('m1', 'On my way'), message('m2', 'At the gate')));

  await act(async () => { jest.advanceTimersByTime(30 * 1000); });
  await settle();

  expect(api.messages.getMessages).toHaveBeenCalledTimes(2); // one poll, not five
  expect(mockLive.reconnectIfIdle).toHaveBeenCalledTimes(1);
  expect(view.getAllByText('At the gate').length).toBeGreaterThan(0);
});

test('the poller stops when the connection comes back', async () => {
  render(<ChatScreen />);
  await settle();
  act(() => mockLive.socket.fire('connect_error', new Error('websocket error')));
  act(() => mockLive.socket.fire('connect'));
  await settle();
  const calls = api.messages.getMessages.mock.calls.length;

  await act(async () => { jest.advanceTimersByTime(5 * 60 * 1000); });
  await settle();
  expect(api.messages.getMessages.mock.calls.length).toBe(calls);
});

test('the poller stops when the screen closes, and the connection is closed', async () => {
  const view = render(<ChatScreen />);
  await settle();
  act(() => mockLive.socket.fire('disconnect'));
  view.unmount();
  const calls = api.messages.getMessages.mock.calls.length;

  await act(async () => { jest.advanceTimersByTime(5 * 60 * 1000); });
  expect(api.messages.getMessages.mock.calls.length).toBe(calls);
  expect(mockLive.close).toHaveBeenCalledTimes(1);
});

test('a poll overlapping a live message neither duplicates nor drops it', async () => {
  const view = render(<ChatScreen />);
  await settle();
  act(() => mockLive.socket.fire('disconnect'));

  // The live message arrives first, then the poll returns history that also
  // contains it. mergeMessages() de-duplicates by id.
  act(() => mockLive.socket.fire('new_message', { orderId: 'order-1', message: message('m2', 'At the gate') }));
  await settle();
  api.messages.getMessages.mockResolvedValue(history(message('m1', 'On my way'), message('m2', 'At the gate')));

  await act(async () => { jest.advanceTimersByTime(30 * 1000); });
  await settle();

  expect(view.getAllByText('At the gate')).toHaveLength(1);
  expect(view.getAllByText('On my way')).toHaveLength(1);
});
