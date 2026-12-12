/**
 * flash-user-app/services/notifications.js
 *
 * G-C (G6): push notifications in the customer app, in one place. Same
 * shape as the driver app's services/notifications.js.
 *
 * 1. Foreground display. Without a handler, a push that arrives while Flash
 *    is open showed nothing. Now it shows (banner, sound, list), except when
 *    the screen already shows the same event live:
 *      - the open chat for that order (a chat message);
 *      - the Tracking screen for that order (an order update).
 *    Screens say what they show with showingLive(key); see LIVE below.
 *
 * 2. Registration. One function, called on sign-in, on cold start and on
 *    return to the app (so turning notifications on in Settings works
 *    without a restart). The token is sent only when it or the signed-in
 *    customer changed, or a day has passed. Asking for permission happens
 *    on sign-in and cold start, never on return.
 *
 * 3. Taps. routeForNotification() says where a tapped notification opens,
 *    in the Orders tab: a chat message opens that chat; a return update or
 *    the cash code opens the order; an order update opens Tracking while a
 *    driver has the order, otherwise the order.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';

// ── 1. What's on screen ─────────────────────────────────────────────────────
export const LIVE = {
  tracking: (orderId) => `tracking:${orderId}`,
  chat: (orderId) => `chat:${orderId}`,
};

const onScreen = new Map(); // key -> count

export function showingLive(key) {
  onScreen.set(key, (onScreen.get(key) || 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (onScreen.get(key) || 1) - 1;
    if (n <= 0) onScreen.delete(key); else onScreen.set(key, n);
  };
}

export function isShownLive(data) {
  if (!data || typeof data !== 'object' || !data.orderId) return false;
  if (data.type === 'new_message') return onScreen.has(LIVE.chat(data.orderId));
  if (data.type === 'order_update') return onScreen.has(LIVE.tracking(data.orderId));
  return false;
}

export function installNotificationHandler() {
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const show = !isShownLive(notification?.request?.content?.data);
      return {
        shouldShowBanner: show,
        shouldShowList: show,
        shouldPlaySound: show,
        shouldSetBadge: false,
      };
    },
  });
}

// ── 2. Registration ─────────────────────────────────────────────────────────
const SENT_KEY = 'FLASH_PUSH_SENT';
const RESEND_AFTER_MS = 24 * 60 * 60 * 1000;

async function readSent() {
  try {
    const raw = await AsyncStorage.getItem(SENT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

// The token last registered for this phone (sent with logout, so the server
// clears it from the account only if it is still this phone's).
export async function registeredPushToken() {
  const sent = await readSent();
  return sent?.token || null;
}

export async function forgetRegisteredPushToken() {
  await AsyncStorage.removeItem(SENT_KEY).catch(() => {});
}

// Returns 'granted' | 'denied' | 'undetermined' | 'error'.
export async function registerForPush({ accountId, send, ask = false }) {
  try {
    let { status, canAskAgain } = await Notifications.getPermissionsAsync();
    if (status !== 'granted' && ask && canAskAgain !== false) {
      ({ status } = await Notifications.requestPermissionsAsync());
    }
    if (status !== 'granted') return status || 'denied';

    const projectId = Constants.expoConfig?.extra?.eas?.projectId;
    const { data: token } = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    if (!token) return 'error';

    const sent = await readSent();
    const fresh = sent && sent.token === token && sent.accountId === accountId
      && Date.now() - (sent.at || 0) < RESEND_AFTER_MS;
    if (!fresh) {
      await send(token);
      await AsyncStorage.setItem(SENT_KEY, JSON.stringify({ token, accountId, at: Date.now() }));
    }
    return 'granted';
  } catch (_) {
    return 'error';
  }
}

// ── 3. Taps ─────────────────────────────────────────────────────────────────
const WITH_DRIVER = new Set(['driver_assigned', 'driver_arrived_store', 'picked_up', 'in_transit', 'en_route']);

// A { screen, params } inside the Orders tab, or null (open the app only).
export function routeForNotification(data) {
  if (!data || !data.orderId) return null;
  const params = { orderId: String(data.orderId) };
  if (data.type === 'new_message') return { screen: 'Chat', params };
  if (data.type === 'order_update' && WITH_DRIVER.has(data.status)) return { screen: 'Tracking', params };
  return { screen: 'OrderStatus', params };
}
