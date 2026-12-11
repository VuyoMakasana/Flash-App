/**
 * flash-driver-app/services/networkError.js
 *
 * G1 (launch readiness): one place that decides how a failed request is
 * shown, so a bad connection never produces a raw "Network request failed"
 * popup or a stack of them.
 *
 *  - isConnectionError(e): the request never got an answer (no internet,
 *    timeout). services/api.js (fetchWithTimeout) tags these with code 'NETWORK' or 'TIMEOUT'.
 *  - friendlyMessage(e, fallback): the text to show for a failed user
 *    action. A connection problem gets one calm sentence; an answer from the
 *    server keeps its own message (the server's messages are written for
 *    people); anything else gets the fallback.
 *  - alertOnce(title, message, buttons): Alert.alert, but never a second
 *    one while the first is still on screen.
 *
 * Screen data loads must not use alerts at all: they show an in-screen
 * state (components/LoadError.js).
 */
import { Alert } from 'react-native';

export const CONNECTION_MESSAGE = "Couldn't connect. Check your connection and try again.";

// fetch's own wording for "no answer", on iOS and Android, for an error that
// somehow reaches a screen without the api.js code.
const RAW_CONNECTION_TEXT = /network request failed|request timed out|aborted|failed to fetch/i;

export function isConnectionError(e) {
  if (!e) return false;
  if (e.code === 'NETWORK' || e.code === 'TIMEOUT') return true;
  return RAW_CONNECTION_TEXT.test(String(e.message || ''));
}

export function friendlyMessage(e, fallback = 'Something went wrong. Please try again.') {
  if (isConnectionError(e)) return CONNECTION_MESSAGE;
  const text = e && typeof e.message === 'string' ? e.message.trim() : '';
  // 'SESSION_EXPIRED' is handled by the app (back to sign in), never shown.
  if (!text || text === 'SESSION_EXPIRED') return fallback;
  return text;
}

let alertShowing = false;

// Exported for tests only.
export function __resetAlertOnce() {
  alertShowing = false;
}

export function alertOnce(title, message, buttons) {
  if (alertShowing) return false;
  alertShowing = true;
  const release = () => { alertShowing = false; };
  const list = (buttons && buttons.length ? buttons : [{ text: 'OK' }]).map((b) => ({
    ...b,
    onPress: (...args) => {
      release();
      if (b.onPress) b.onPress(...args);
    },
  }));
  // onDismiss: Android, tapping outside the alert.
  Alert.alert(title, message, list, { cancelable: true, onDismiss: release });
  return true;
}

// A failed user action: one friendly alert, never stacked, never shown for
// an expired session (the app is already taking the driver to sign in).
export function alertActionFailed(e, title = "Couldn't do that", fallback) {
  if (e && e.message === 'SESSION_EXPIRED') return false;
  const connection = isConnectionError(e);
  return alertOnce(connection ? "Couldn't connect" : title, friendlyMessage(e, fallback));
}
