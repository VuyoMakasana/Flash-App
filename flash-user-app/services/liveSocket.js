/**
 * G-C (G4): the customer app's live connection to the server (Tracking and
 * Chat). Same rules as the driver app's services/liveSocket.js.
 *
 * Before, each screen connected with the token it read once when it opened.
 * That token lasts 15 minutes; the server ends a connection whose token has
 * expired ('auth_expired') and refuses to open one with an expired token, and
 * nothing reconnected. Live tracking then stopped without any sign.
 *
 * Now:
 *   - every connection attempt (first and every reconnect) reads the CURRENT
 *     token, so a refresh done anywhere in the app is picked up;
 *   - when the server says the token is no good ('auth_expired', or a refused
 *     handshake), the session is refreshed once through the app's single
 *     shared refresh (services/api.js) and the socket connects again. If the
 *     server has ended the session, the user is signed out the same way as
 *     anywhere else;
 *   - at most one refresh per 30 seconds from here, so a server that keeps
 *     refusing can't cause a loop; the screen's fallback poller (FI-023)
 *     calls reconnectIfIdle() to try again later;
 *   - FI-333: when WebSocket cannot be established at all, the connection
 *     falls back to HTTP long-polling instead of giving up. See the comment
 *     on the transports option below -- the order and tryAllTransports are
 *     both load-bearing.
 */
import { io } from 'socket.io-client';
import { BASE_URL, getToken, refreshSessionQuietly } from './api';

// What the server's handshake check answers (backend socketServer.js).
const AUTH_REFUSALS = new Set(['Authentication required', 'Invalid token', 'Token revoked']);
const MIN_REFRESH_GAP_MS = 30 * 1000;

export function openLiveSocket() {
  let closed = false;
  let lastSentToken = null;
  let lastRefreshAt = 0;

  const socket = io(BASE_URL, {
    // FI-333: WebSocket first, HTTP long-polling as a fallback. A network
    // that blocks or mangles WebSocket upgrades used to get no socket at
    // all: tracking fell back to its 30 s poller and chat got nothing.
    //
    // tryAllTransports is REQUIRED for this to do anything. Verified in the
    // installed engine.io-client 6.6.5 (socket.js `_onError`): it defaults to
    // false, and with it false a failure of the FIRST transport emits 'error'
    // and closes the connection instead of trying the next one in the list.
    // So `transports: ['websocket', 'polling']` on its own would have left
    // this bug exactly as it was.
    //
    // Order matters too: socket.io's own default is ['polling', 'websocket'],
    // which starts every connection on HTTP long-polling and then upgrades.
    // WebSocket-first keeps today's behaviour unchanged on the networks that
    // work (no polling handshake, no upgrade round-trip, and no sticky-session
    // requirement -- see FI-357) and pays the cost only where it is needed.
    transports: ['websocket', 'polling'],
    tryAllTransports: true,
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
    // Signs the user out when the server refuses the session. Never throws.
    const ok = await refreshSessionQuietly(lastSentToken);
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
