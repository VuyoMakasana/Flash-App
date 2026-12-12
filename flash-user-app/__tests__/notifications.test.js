/**
 * G-C (G6), customer app: services/notifications.js.
 *  - A push that arrives while Flash is open is shown, unless the screen in
 *    front already shows it live: that order's open chat (a message) or
 *    that order's Tracking screen (an order update).
 *  - Registration sends the token only when it or the customer changed.
 *  - Taps open the chat, Tracking (while a driver has the order) or the order.
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(async () => ({ status: 'granted', canAskAgain: true })),
  requestPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  getExpoPushTokenAsync: jest.fn(async () => ({ data: 'ExponentPushToken[phone-a]' })),
}));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { eas: { projectId: 'p1' } } } } }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import {
  LIVE, showingLive, installNotificationHandler, registerForPush, registeredPushToken, routeForNotification,
} from '../services/notifications';

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
});

async function decide(data) {
  installNotificationHandler();
  const { handleNotification } = Notifications.setNotificationHandler.mock.calls.at(-1)[0];
  return (await handleNotification({ request: { content: { data } } })).shouldShowBanner;
}

test('shown when nothing on screen shows it', async () => {
  await expect(decide({ type: 'order_update', orderId: 'o1', status: 'picked_up' })).resolves.toBe(true);
  await expect(decide({ type: 'new_message', orderId: 'o1' })).resolves.toBe(true);
});

test("an order update is hidden only on that order's live Tracking screen", async () => {
  const release = showingLive(LIVE.tracking('o1'));
  await expect(decide({ type: 'order_update', orderId: 'o1' })).resolves.toBe(false);
  await expect(decide({ type: 'order_update', orderId: 'o2' })).resolves.toBe(true);
  await expect(decide({ type: 'new_message', orderId: 'o1' })).resolves.toBe(true); // chat still shows
  release();
  await expect(decide({ type: 'order_update', orderId: 'o1' })).resolves.toBe(true);
});

test("a chat message is hidden only in that order's open chat", async () => {
  const release = showingLive(LIVE.chat('o1'));
  await expect(decide({ type: 'new_message', orderId: 'o1' })).resolves.toBe(false);
  await expect(decide({ type: 'new_message', orderId: 'o2' })).resolves.toBe(true);
  release();
});

test('registration: sent once per token and customer', async () => {
  const send = jest.fn().mockResolvedValue();
  await registerForPush({ accountId: 'u1', send });
  await registerForPush({ accountId: 'u1', send });
  await registerForPush({ accountId: 'u2', send });
  expect(send).toHaveBeenCalledTimes(2);
  await expect(registeredPushToken()).resolves.toBe('ExponentPushToken[phone-a]');
});

test.each([
  [{ type: 'new_message', orderId: 'o1' }, { screen: 'Chat', params: { orderId: 'o1' } }],
  [{ type: 'order_update', orderId: 'o1', status: 'in_transit' }, { screen: 'Tracking', params: { orderId: 'o1' } }],
  [{ type: 'order_update', orderId: 'o1', status: 'driver_assigned' }, { screen: 'Tracking', params: { orderId: 'o1' } }],
  [{ type: 'order_update', orderId: 'o1', status: 'delivered' }, { screen: 'OrderStatus', params: { orderId: 'o1' } }],
  [{ type: 'order_update', orderId: 'o1', status: 'cancelled' }, { screen: 'OrderStatus', params: { orderId: 'o1' } }],
  [{ type: 'return_update', orderId: 'o1', status: 'approved' }, { screen: 'OrderStatus', params: { orderId: 'o1' } }],
  [{ type: 'cash_otp_requested', orderId: 'o1' }, { screen: 'OrderStatus', params: { orderId: 'o1' } }],
  [{ type: 'trust_response' }, null],
  [undefined, null],
])('tap %p opens %p', (data, target) => {
  expect(routeForNotification(data)).toEqual(target);
});
