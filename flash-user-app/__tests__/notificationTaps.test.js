/**
 * G-C (G6): a tapped notification opens its screen from a cold start, the
 * background or the foreground; once each; and not before the app is ready
 * (signed in, past the terms, navigation ready).
 */
import { renderHook, act } from '@testing-library/react-native';

const mockNotif = { last: null, listener: null };
jest.mock('expo-notifications', () => ({
  getLastNotificationResponseAsync: jest.fn(async () => mockNotif.last),
  addNotificationResponseReceivedListener: jest.fn((fn) => { mockNotif.listener = fn; return { remove: jest.fn() }; }),
}));

import useNotificationTaps from '../hooks/useNotificationTaps';

const response = (id, data) => ({ notification: { request: { identifier: id, content: { data } } } });
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  mockNotif.last = null;
  mockNotif.listener = null;
});

test('cold start: the tap waits until the app is ready, then opens once', async () => {
  mockNotif.last = response('n1', { type: 'new_message', orderId: 'o1' });
  const open = jest.fn();
  const { rerender } = renderHook(({ ready }) => useNotificationTaps({ ready, open }), { initialProps: { ready: false } });
  await settle();
  expect(open).not.toHaveBeenCalled();

  rerender({ ready: true });
  await settle();
  expect(open).toHaveBeenCalledWith({ type: 'new_message', orderId: 'o1' });

  // The same notification reported again by the listener is ignored.
  act(() => mockNotif.listener(response('n1', { type: 'new_message', orderId: 'o1' })));
  expect(open).toHaveBeenCalledTimes(1);
});

test('a tap while the app is running opens straight away', async () => {
  const open = jest.fn();
  renderHook(() => useNotificationTaps({ ready: true, open }));
  await settle();
  act(() => mockNotif.listener(response('n2', { type: 'new_order', orderId: 'o2' })));
  expect(open).toHaveBeenCalledWith({ type: 'new_order', orderId: 'o2' });
});

test('a failing open() never breaks the app', async () => {
  const open = jest.fn(() => { throw new Error('navigation not ready'); });
  renderHook(() => useNotificationTaps({ ready: true, open }));
  await settle();
  expect(() => act(() => mockNotif.listener(response('n3', {})))).not.toThrow();
});
