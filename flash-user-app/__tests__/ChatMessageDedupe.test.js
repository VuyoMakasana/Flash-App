/**
 * __tests__/ChatMessageDedupe.test.js
 *
 * FI-340 (T-13), item (g): the backend emits `new_message` TWICE — once to
 * `order:<id>` and once to the recipient's personal room — so a client that
 * is in both rooms receives two copies of the same message. That is harmless
 * today ONLY because ChatScreen de-dupes by `m.id`.
 *
 * FI-340 was recorded with "no fix needed; documented behaviour" precisely so
 * that nobody removes the de-dupe later and reintroduces duplicate bubbles.
 * A comment cannot enforce that; this test can. No production code changes
 * for this FI — the register entry and this test are the whole of it.
 *
 * The duplicate emit itself is deliberately NOT removed: both rooms have a
 * reason to exist (a customer not on the chat screen is in their personal
 * room only), and dropping either would silently lose messages for somebody.
 *
 * Harness copied from ChatFallbackPoll.test.js so both files exercise the
 * same screen the same way.
 */
import React from 'react';
import { render, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useRoute: () => ({ params: { orderId: 'order-1' } }),
  useIsFocused: () => true,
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
      connected: true,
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

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  api.messages.getMessages.mockResolvedValue({ messages: [], closed: false, blocked: false });
});
afterEach(() => jest.useRealTimers());

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

test('the same message delivered twice is shown once', async () => {
  const view = render(<ChatScreen />);
  await settle();

  // Exactly what the backend does: order:<id> and then the personal room.
  const payload = { orderId: 'order-1', message: message('m1', 'At the gate') };
  act(() => {
    mockLive.socket.fire('new_message', payload);
    mockLive.socket.fire('new_message', payload);
  });
  await settle();

  expect(view.getAllByText('At the gate')).toHaveLength(1);
});

test('two genuinely different messages are both shown', async () => {
  const view = render(<ChatScreen />);
  await settle();

  act(() => {
    mockLive.socket.fire('new_message', { orderId: 'order-1', message: message('m1', 'At the gate') });
    mockLive.socket.fire('new_message', { orderId: 'order-1', message: message('m2', 'Coming up now') });
  });
  await settle();

  // The de-dupe keys on id, so it must not swallow a second real message.
  expect(view.getAllByText('At the gate')).toHaveLength(1);
  expect(view.getAllByText('Coming up now')).toHaveLength(1);
});

test('a message for a different order is ignored', async () => {
  const view = render(<ChatScreen />);
  await settle();

  act(() => {
    mockLive.socket.fire('new_message', { orderId: 'order-2', message: message('m9', 'Wrong order') });
  });
  await settle();

  expect(view.queryByText('Wrong order')).toBeNull();
});

test('a duplicate arriving after the history poll is still shown once', async () => {
  // The other way the same id can turn up twice: the FI-332 fallback poller
  // reloads the history while a socket copy is also in flight.
  api.messages.getMessages.mockResolvedValue({
    messages: [message('m1', 'At the gate')], closed: false, blocked: false,
  });
  const view = render(<ChatScreen />);
  await settle();

  act(() => {
    mockLive.socket.fire('new_message', { orderId: 'order-1', message: message('m1', 'At the gate') });
  });
  await settle();

  expect(view.getAllByText('At the gate')).toHaveLength(1);
});
