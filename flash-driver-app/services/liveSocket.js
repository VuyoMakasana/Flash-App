/**
 * G-C (G4, FI-022): the driver app's live connection to the server.
 *
 * Before, each screen connected with the token it had at login or app start.
 * That token lasts 15 minutes and was never replaced, so:
 *   - after a cold start the saved token was usually already expired and the
 *     server refused the connection, again and again with the same token;
 *   - after a fresh login it worked until the server's 14-minute token check
 *     ended it ('auth_expired'), and the app never reconnected.
 * With the dashboard open, a driver then got no new-order alerts at all.
 *
 * Now:
 *   - every connection attempt (first and every reconnect) reads the CURRENT
 *     token from secure storage, so a refresh done anywhere in the app is
 *     picked up;
 *   - when the server says the token is no good ('auth_expired', or a refused
 *     handshake), the session is refreshed once through the app's single
 *     shared refresh (services/api.js) and the socket connects again. If the
 *     server has ended the session, the driver is signed out the same way as
 *     anywhere else;
 *   - at most one refresh per 30 seconds from here, so a server that keeps
 *     refusing can't cause a loop; the screen's fallback poller (FI-023)
 *     calls reconnectIfIdle() to try again later.
 */
import { io } from 'socket.io-client';
import { BASE_URL, getToken, refreshSessionForBackground } from './api';

// What the server's handshake check answers (backend socketServer.js).
const AUTH_REFUSALS = new Set(['Authentication required', 'Invalid token', 'Token revoked']);
const MIN_REFRESH_GAP_MS = 30 * 1000;

export function openLiveSocket() {
  let closed = false;
  let lastSentToken = null;
  let lastRefreshAt = 0;

  const socket = io(BASE_URL, {
    transports: ['websocket'],
    auth: (cb) => {
      getToken()
        .then((token) => { lastSentToken = token; cb({ token }); })
        .catch(() => { lastSentToken = null; cb({ token: null }); });
    },
  });

  async function refreshAndReconnect() {
    if (closed) return;
    const now = Date.now();
    if (now - lastRefreshAt < MIN_REFRESH_GAP_MS) return; // the poller retries later
    lastRefreshAt = now;
    // Returns true straight away when another part of the app has already
    // refreshed (the stored token is no longer the one this socket sent).
    // Signs the driver out when the server refuses the session. Never throws.
    const ok = await refreshSessionForBackground(lastSentToken);
    if (ok && !closed && !socket.connected) socket.connect();
  }

  socket.on('auth_expired', () => {
    // The server disconnects right after this; reconnecting is up to us.
    refreshAndReconnect();
  });

  socket.on('connect_error', (err) => {
    if (AUTH_REFUSALS.has(err?.message)) refreshAndReconnect();
    // Other errors (no network, server restarting): socket.io keeps retrying
    // on its own, each time with the current token.
  });

  return {
    socket,
    // For the fallback poller: if the connection is down and socket.io isn't
    // retrying by itself (the server ended it, or refused the token), try
    // again now with the current token.
    reconnectIfIdle() {
      if (!closed && !socket.connected && !socket.active) socket.connect();
    },
    close() {
      closed = true;
      socket.disconnect();
    },
  };
}
