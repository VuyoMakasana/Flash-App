/**
 * flash-driver-app/services/notifications.js
 *
 * G-C (G6): push notifications in the driver app, in one place.
 *
 * 1. Foreground display. Without a handler, a push that arrives while Flash
 *    is open showed nothing. Now it shows (banner, sound, list), except when
 *    the screen already shows the same event live, so the driver is never
 *    alerted twice:
 *      - the open chat for that order (a chat message);
 *      - the dashboard while its live connection is up (offers, an
 *        assignment, a cancelled order: it vibrates and refreshes itself).
 *    Screens say what they show with showingLive(key); see LIVE below.
 *
 * 2. Registration. One function, called on sign-in, on cold start and on
 *    return to the app (so turning notifications on in Settings works
 *    without a restart). It sends the token to the server only when the
 *    token or the signed-in driver changed, or a day has passed. Asking for
 *    permission happens only on sign-in and cold start, never on return.
 *
 * 3. Taps. routeForNotification() says where a tapped notification opens:
 *    a chat message opens that chat, anything else the dashboard.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';

// ── 1. What's on screen ─────────────────────────────────────────────────────
export const LIVE = {
  dashboard: 'dashboard',                  // the dashboard's live connection is up
  chat: (orderId) => `chat:${orderId}`,    // the chat for this order is open
};
const DASHBOARD_TYPES = new Set(['new_order', 'driver_assigned', 'driver_order_cancelled']);

const onScreen = new Map(); // key -> count (two mounts of one screen can overlap)

// Marks `key` as shown live; returns the function that unmarks it.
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
  if (!data || typeof data !== 'object') return false;
  if (data.type === 'new_message' && data.orderId) return onScreen.has(LIVE.chat(data.orderId));
  if (DASHBOARD_TYPES.has(data.type)) return onScreen.has(LIVE.dashboard);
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
const SENT_KEY = 'FLASH_DRIVER_PUSH_SENT';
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
// accountId: the signed-in driver's id. send(token): saves it on the server.
export async function registerForPush({ accountId, send, ask = false }) {
  try {
    let { status, canAskAgain } = await Notifications.getPermissionsAsync();
    if (status !== 'granted' && ask && canAskAgain !== false) {
      ({ status } = await Notifications.requestPermissionsAsync());
    }
    if (status !== 'granted') return status || 'denied';

    // getExpoPushTokenAsync() needs the EAS projectId.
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

export async function notificationsAllowed() {
  try {
    const { status } = await Notifications.getPermissionsAsync();
    return status === 'granted';
  } catch (_) {
    return true; // unknown: don't nag
  }
}

// ── 3. Taps ─────────────────────────────────────────────────────────────────
export function routeForNotification(data) {
  if (data && data.type === 'new_message' && data.orderId) {
    return { pathname: '/driver/chat', params: { orderId: String(data.orderId) } };
  }
  return '/driver/dashboard';
}
