/**
 * G-C (G6), driver app: services/notifications.js.
 *  - A push that arrives while Flash is open is shown, unless the screen in
 *    front already shows that event live (no double alert).
 *  - Registration sends the token only when it or the driver changed, or a
 *    day has passed; asks for permission only when told to.
 *  - A tapped chat message opens that chat; anything else the dashboard.
 */
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
const mockPerm = { status: 'granted', canAskAgain: true, token: 'ExponentPushToken[phone-a]' };
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(async () => ({ status: mockPerm.status, canAskAgain: mockPerm.canAskAgain })),
  requestPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  getExpoPushTokenAsync: jest.fn(async () => ({ data: mockPerm.token })),
}));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { eas: { projectId: 'p1' } } } } }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import {
  LIVE, showingLive, isShownLive, installNotificationHandler,
  registerForPush, registeredPushToken, forgetRegisteredPushToken, routeForNotification,
} from '../services/notifications';

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  mockPerm.status = 'granted';
  mockPerm.canAskAgain = true;
  mockPerm.token = 'ExponentPushToken[phone-a]';
});

describe('foreground display', () => {
  async function decide(data) {
    installNotificationHandler();
    const { handleNotification } = Notifications.setNotificationHandler.mock.calls.at(-1)[0];
    return handleNotification({ request: { content: { data } } });
  }

  test('shown (banner, list, sound) when nothing on screen shows it', async () => {
    await expect(decide({ type: 'new_order', orderId: 'o1' })).resolves.toEqual({
      shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false,
    });
  });

  test('an offer is not shown again while the dashboard is live in front', async () => {
    const release = showingLive(LIVE.dashboard);
    expect((await decide({ type: 'new_order', orderId: 'o1' })).shouldShowBanner).toBe(false);
    expect((await decide({ type: 'driver_assigned', orderId: 'o1' })).shouldShowBanner).toBe(false);
    expect((await decide({ type: 'driver_order_cancelled', orderId: 'o1' })).shouldShowBanner).toBe(false);
    // other types still show
    expect((await decide({ type: 'trust_request' })).shouldShowBanner).toBe(true);
    release();
    expect((await decide({ type: 'new_order', orderId: 'o1' })).shouldShowBanner).toBe(true);
  });

  test("a chat message is hidden only in that order's open chat", async () => {
    const release = showingLive(LIVE.chat('o1'));
    expect(isShownLive({ type: 'new_message', orderId: 'o1' })).toBe(true);
    expect(isShownLive({ type: 'new_message', orderId: 'o2' })).toBe(false);
    release();
    release(); // releasing twice is harmless
    expect(isShownLive({ type: 'new_message', orderId: 'o1' })).toBe(false);
  });

  test('two overlapping marks of the same screen: hidden until both are gone', () => {
    const a = showingLive(LIVE.dashboard);
    const b = showingLive(LIVE.dashboard);
    a();
    expect(isShownLive({ type: 'new_order' })).toBe(true);
    b();
    expect(isShownLive({ type: 'new_order' })).toBe(false);
  });
});

describe('registration', () => {
  test('sends the token once, then not again for the same driver and token', async () => {
    const send = jest.fn().mockResolvedValue();
    await expect(registerForPush({ accountId: 'd1', send })).resolves.toBe('granted');
    await registerForPush({ accountId: 'd1', send });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('ExponentPushToken[phone-a]');
    await expect(registeredPushToken()).resolves.toBe('ExponentPushToken[phone-a]');
  });

  test('a new token, another driver on the phone, or a day later: sent again', async () => {
    const send = jest.fn().mockResolvedValue();
    await registerForPush({ accountId: 'd1', send });
    mockPerm.token = 'ExponentPushToken[phone-b]';
    await registerForPush({ accountId: 'd1', send });
    await registerForPush({ accountId: 'd2', send });
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 25 * 60 * 60 * 1000);
    await registerForPush({ accountId: 'd2', send });
    Date.now.mockRestore();
    expect(send).toHaveBeenCalledTimes(4);
  });

  test('a failed send is retried next time', async () => {
    const send = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue();
    await expect(registerForPush({ accountId: 'd1', send })).resolves.toBe('error');
    await registerForPush({ accountId: 'd1', send });
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('not allowed: nothing sent; asks only when told to and iOS still allows asking', async () => {
    mockPerm.status = 'denied';
    const send = jest.fn();
    await expect(registerForPush({ accountId: 'd1', send })).resolves.toBe('denied');
    expect(Notifications.requestPermissionsAsync).not.toHaveBeenCalled();

    mockPerm.canAskAgain = false;
    await registerForPush({ accountId: 'd1', send, ask: true });
    expect(Notifications.requestPermissionsAsync).not.toHaveBeenCalled();

    mockPerm.status = 'undetermined';
    mockPerm.canAskAgain = true;
    await expect(registerForPush({ accountId: 'd1', send, ask: true })).resolves.toBe('granted');
    expect(Notifications.requestPermissionsAsync).toHaveBeenCalledTimes(1);
  });

  test('forgetting the registration makes the next sign-in send it again', async () => {
    const send = jest.fn().mockResolvedValue();
    await registerForPush({ accountId: 'd1', send });
    await forgetRegisteredPushToken();
    await expect(registeredPushToken()).resolves.toBeNull();
    await registerForPush({ accountId: 'd1', send });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('taps', () => {
  test('a chat message opens that chat', () => {
    expect(routeForNotification({ type: 'new_message', orderId: 'o1' }))
      .toEqual({ pathname: '/driver/chat', params: { orderId: 'o1' } });
  });

  test.each([
    [{ type: 'new_order', orderId: 'o1' }],
    [{ type: 'driver_assigned', orderId: 'o1' }],
    [{ type: 'driver_availability' }],
    [{}],
    [undefined],
  ])('%p opens the dashboard', (data) => {
    expect(routeForNotification(data)).toBe('/driver/dashboard');
  });
});
