/**
 * flash-user-app/services/api.js
 *
 * HIGH-4 FIX: Auth tokens (FLASH_TOKEN, FLASH_REFRESH_TOKEN) are now stored
 *   in expo-secure-store instead of AsyncStorage.
 *
 *   - On Android: encrypted using the Android Keystore system
 *   - On iOS: stored in the Keychain
 *   - AsyncStorage remains for non-sensitive data (cart, preferences)
 *
 *   SecureStore has a value size limit of ~2KB. JWTs are well under this.
 *
 * D8 FIX: every path here was missing the /api prefix (every backend route
 *   is mounted under /api/... in backend/src/server.js), several paths did
 *   not match the real route shape at all (e.g. GET /orders instead of
 *   GET /api/orders/my-orders, GET /products instead of GET /api/inventory),
 *   and register()/appleSignIn() took multiple positional arguments from
 *   their only callers (FlashContext.js) but only ever bound the first one
 *   to a single `payload` parameter — every sign-up and Apple sign-in sent
 *   a bare JSON string as the request body instead of an object. Rewritten
 *   against backend/src/routes/*.js as the source of truth. Two methods
 *   (getStores, getByStore) called a /stores endpoint that has never
 *   existed on the backend and nothing in the app called them — removed.
 */

import * as SecureStore from 'expo-secure-store';
import { resolveApiAddress } from './apiAddress';
import { rateLimitedError } from './networkError';

// C2 (FI-118): a release bundle never falls back to localhost. Without a
// usable address it uses the production one; API_ADDRESS_PROBLEM says why,
// and App.js reports it to Sentry once Sentry is set up.
const API_ADDRESS = resolveApiAddress({
  value: process.env.EXPO_PUBLIC_API_BASE_URL,
  isDev: typeof __DEV__ !== 'undefined' && __DEV__,
});
const BASE_URL = API_ADDRESS.url;
const API_ADDRESS_PROBLEM = API_ADDRESS.problem;

// ── Token helpers (SecureStore — encrypted on device) ──────────────────────
const getToken        = async () => SecureStore.getItemAsync('FLASH_TOKEN');
const getRefreshToken = async () => SecureStore.getItemAsync('FLASH_REFRESH_TOKEN');

const saveTokens = async (token, refreshToken) => {
  await SecureStore.setItemAsync('FLASH_TOKEN', token);
  if (refreshToken) await SecureStore.setItemAsync('FLASH_REFRESH_TOKEN', refreshToken);
};

const clearTokens = async () => {
  await SecureStore.deleteItemAsync('FLASH_TOKEN').catch(() => {});
  await SecureStore.deleteItemAsync('FLASH_REFRESH_TOKEN').catch(() => {});
};

// H-8 FIX: session-expiry recovery previously relied entirely on
// ErrorUtils.setGlobalHandler catching the thrown 'SESSION_EXPIRED' Error in
// App.js — but that only catches truly *uncaught* exceptions, and nearly
// every screen wraps its api calls in a local try/catch, which swallows the
// error before it ever reaches ErrorUtils. FlashContext's isAuthenticated
// state was never actually reset, so a user whose token expired was stuck
// in a dead, authenticated-looking UI until they force-quit. App.js now
// registers a real callback here, invoked directly and unconditionally at
// the moment expiry is detected — independent of whether the caller catches
// the error too. (Same pattern already used in flash-driver-app/services/
// api.js.)
let onSessionExpired = null;
export const setSessionExpiredHandler = (fn) => { onSessionExpired = fn; };

// H-7 FIX: no fetch() call here had a timeout — a dropped connection (common
// on South African cellular networks, this app's actual target) hung
// indefinitely instead of failing, with no way for the caller to know
// whether the request is still in flight. 20s is generous enough for a slow
// mobile connection while still giving the user a clear failure instead of
// a frozen screen.
const REQUEST_TIMEOUT_MS = 20_000;
// PR G2 (#108): uploads (return photos) may pass a longer timeoutMs.
async function fetchWithTimeout(url, options = {}) {
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...fetchOptions, signal: controller.signal });
  } catch (err) {
    // `code` is additive (messages unchanged): 'TIMEOUT' or 'NETWORK' means
    // no answer came back, so the server may or may not have acted.
    if (err.name === 'AbortError') {
      const timeoutErr = new Error('Request timed out. Check your connection and try again.');
      timeoutErr.code = 'TIMEOUT';
      throw timeoutErr;
    }
    if (err && typeof err === 'object' && !err.code) err.code = 'NETWORK';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ── Shared fetch wrapper ────────────────────────────────────────────────────
// An Error carrying the server's answer: `message` from `error`, plus
// `status`, and `code` / `items` when present (checkout's stock answers).
function serverError(res, body) {
  // C1: a 429 says how many minutes are left (code 'RATE_LIMITED').
  if (res.status === 429) {
    const limited = rateLimitedError(body, retryAfterHeader(res));
    limited.status = 429;
    return limited;
  }
  const error = new Error(body.error || 'Request failed');
  error.status = res.status;
  if (body.code) error.code = body.code;
  if (Array.isArray(body.items)) error.items = body.items;
  // A payment for this order is already waiting for Paystack (409).
  if (body.awaitingWebhook === true) error.awaitingWebhook = true;
  return error;
}

function retryAfterHeader(res) {
  return res.headers && typeof res.headers.get === 'function' ? res.headers.get('Retry-After') : null;
}

// ── Session refresh (E4) ───────────────────────────────────────────────────
// The server rotates refresh tokens and treats a reused one as a replay (it
// then revokes every session of the user). So when several requests get a
// 401 together, only ONE refresh may run; the rest wait for it and reuse its
// new token. The user is logged out only when /auth/refresh itself answers
// 401 or 403 (session really gone). A dropped connection, a timeout or a
// 5xx keeps the tokens and throws a "couldn't connect" error instead; a 429
// keeps them too and throws the "Try again in X minutes" error (C1).
let refreshInFlight = null;

function connectionError() {
  const error = new Error("Couldn't connect. Check your connection and try again.");
  error.code = 'NETWORK';
  return error;
}

// Resolves true (new tokens saved) or false (server refused the session).
// Throws connectionError() when there was no usable answer.
async function runRefresh() {
  const refreshToken = await getRefreshToken();
  if (!refreshToken) return false;
  let refreshRes;
  try {
    refreshRes = await fetchWithTimeout(`${BASE_URL}/api/auth/refresh`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ refreshToken }),
    });
  } catch (_networkErr) {
    throw connectionError();
  }
  if (refreshRes.status === 401 || refreshRes.status === 403) return false;
  if (refreshRes.status === 429) {
    const body = await refreshRes.json().catch(() => ({}));
    throw serverError(refreshRes, body || {});
  }
  if (!refreshRes.ok) throw connectionError();
  const data = await refreshRes.json().catch(() => null);
  if (!data || !data.token) throw connectionError();
  await saveTokens(data.token, data.refreshToken);
  return true;
}

function refreshSession() {
  if (!refreshInFlight) {
    refreshInFlight = runRefresh().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

async function expireSession() {
  await clearTokens();
  if (onSessionExpired) onSessionExpired();
  throw new Error('SESSION_EXPIRED');
}

// G-C (G4): for the live connections (services/liveSocket.js). True when
// there is a fresh token to reconnect with, false when the session is gone
// (the user is signed out the same way as anywhere else). Never throws; a
// connection problem keeps the tokens and returns false.
export async function refreshSessionQuietly(staleToken) {
  try {
    const current = await getToken();
    if (current && current !== staleToken) return true; // already refreshed elsewhere
    const refreshed = await refreshSession();
    if (refreshed) return true;
    await clearTokens();
    if (onSessionExpired) onSessionExpired();
    return false;
  } catch (_) {
    return false;
  }
}

// C1: a 401 from a sign-in call is the server's "Invalid email or password",
// not an expired session. Before C1 it went down the refresh/logout path, so
// a wrong password showed nothing (customer app) or "SESSION_EXPIRED" (driver
// app), and people only learned something was wrong at the 5-try lock.
const SIGN_IN_PATH = /^\/auth\/(user|driver)\/(login|apple|google)$/;

async function request(path, options = {}) {
  const token = await getToken();
  // PR G2 (#108): a FormData body (return photos) needs fetch to set its own
  // multipart boundary, so no JSON Content-Type for it (as in the driver app).
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;

  const headers = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  const res = await fetchWithTimeout(`${BASE_URL}/api${path}`, { ...options, headers });

  // Token expired — refresh once (shared by every request that hit 401 at
  // the same time), then retry with the new token.
  if (res.status === 401 && !SIGN_IN_PATH.test(path)) {
    let current;
    if (refreshInFlight) {
      // Another request is already refreshing: share ITS outcome and never
      // start a second refresh. Re-sending a refresh token the server has
      // rotated or refused counts as a replay and revokes every session.
      // A 'NETWORK' rejection propagates as is (tokens kept).
      const refreshed = await refreshInFlight;
      if (!refreshed) return expireSession();
      current = await getToken();
    } else {
      current = await getToken();
      if (!current || current === token) {
        // Throws the 'NETWORK' error (tokens kept) when the refresh could not
        // get a real answer; false only when the server refused the session.
        const refreshed = await refreshSession();
        if (!refreshed) return expireSession();
        current = await getToken();
      }
    }

    const retryRes = await fetchWithTimeout(`${BASE_URL}/api${path}`, {
      ...options,
      headers: { ...headers, Authorization: `Bearer ${current}` },
    });
    if (retryRes.status === 401) return expireSession();
    if (!retryRes.ok) {
      const err = await retryRes.json().catch(() => ({ error: 'Request failed' }));
      throw serverError(retryRes, err);
    }
    const retryText = await retryRes.text();
    return retryText ? JSON.parse(retryText) : {};
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    // Additive: `message` is unchanged for every caller. Checkout reads
    // `code` and `items` (OUT_OF_STOCK / ITEM_UNAVAILABLE) to name each cart
    // line the server refused instead of showing a generic error.
    throw serverError(res, err);
  }

  // Some endpoints return 204 No Content
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

// ── Auth ──────────────────────────────────────────────────────────────────
const auth = {
  login: async (email, password) => {
    const data = await request('/auth/user/login', {
      method: 'POST',
      body:   JSON.stringify({ email, password }),
    });
    await saveTokens(data.token, data.refreshToken);
    return data;
  },

  register: async (name, email, password, phone, dateOfBirth) => {
    const data = await request('/auth/user/register', {
      method: 'POST',
      body:   JSON.stringify({ name, email, password, phone, date_of_birth: dateOfBirth }),
    });
    await saveTokens(data.token, data.refreshToken);
    return data;
  },

  // G-C (E6): pushToken (optional) is this phone's push token; the server
  // clears it from the account only if it is still the account's token.
  logout: async (pushToken) => {
    try {
      const refreshToken = await getRefreshToken();
      if (refreshToken) {
        await request('/auth/logout', {
          method: 'POST',
          body:   JSON.stringify(pushToken ? { refreshToken, pushToken } : { refreshToken }),
        }).catch(() => {});
      }
    } finally {
      await clearTokens();
    }
  },

  googleSignIn: async (idToken) => {
    const data = await request('/auth/user/google', { method: 'POST', body: JSON.stringify({ idToken }) });
    await saveTokens(data.token, data.refreshToken);
    return data;
  },

  appleSignIn: async (identityToken, fullName, email) => {
    const data = await request('/auth/user/apple', {
      method: 'POST',
      body:   JSON.stringify({ identityToken, fullName, email }),
    });
    await saveTokens(data.token, data.refreshToken);
    return data;
  },

  acceptTerms: () => request('/auth/user/accept-terms', { method: 'POST' }),

  resendVerification: (email) =>
    request('/auth/user/resend-verification', { method: 'POST', body: JSON.stringify({ email }) }),

  forgotPassword: (email) =>
    request('/auth/user/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),

  resetPassword: (token, newPassword) =>
    request('/auth/user/reset-password', { method: 'POST', body: JSON.stringify({ token, newPassword }) }),
};

// ── Products / Stores ─────────────────────────────────────────────────────
// Mounted as /api/inventory on the backend — "products" is this app's own
// naming for it, not the real route segment.
const products = {
  getAll:  (params = '') => request(`/inventory${params}`),
  getById: (id)          => request(`/inventory/${id}`),
};

// Stage 0 PR 12: the shop page. GET /api/stores/:id is public, unauthenticated
// and already live (backend/src/routes/storefrontRoutes.js) -- it answers the
// shop's name, description, logo, banner and address, and 404s for a shop a
// customer may not see, under the SAME visibility rule as the catalog. No
// backend endpoint had to be added for this.
//
// (The header above says a /stores endpoint "has never existed". That was
// true when it was written; storefrontRoutes.js has since been built.)
const stores = {
  getById: (id) => request(`/stores/${id}`),
};

// ── Orders ────────────────────────────────────────────────────────────────
const orders = {
  create:      (body)         => request('/orders', { method: 'POST', body: JSON.stringify(body) }),
  getAll:      ()              => request('/orders/my-orders'),
  getOrder:    (id)            => request(`/orders/${id}`),
  cancel:      (id, body)       => request(`/orders/${id}/cancel`, { method: 'POST', body: JSON.stringify(body || {}) }),
  getCancellationPreview: (id)  => request(`/orders/${id}/cancellation-preview`),
  getPhotos:   (id)             => request(`/orders/${id}/photos`),
  return:      (id, body)       => request(`/orders/${id}/return`, { method: 'POST', body: JSON.stringify(body) }),
  // PR G2 (#108): a return under the Terms, Part B, sent as multipart so the
  // evidence photos travel with it (field "photos"; at most 5 JPG/PNG).
  returnWithPhotos: (id, formData) => request(`/orders/${id}/return`, { method: 'POST', body: formData, timeoutMs: 120_000 }),
  selectDriver:(id, driverId)   => request(`/orders/${id}/select-driver`, { method: 'POST', body: JSON.stringify({ driverId }) }),
  rateDriver:  (id, rating, comment) => request(`/orders/${id}/rate-driver`, { method: 'POST', body: JSON.stringify({ rating, comment }) }),
};

// ── Payments ──────────────────────────────────────────────────────────────
const payments = {
  // E7: `saveCard: true` is sent only when the customer ticked "Save this
  // card for next time"; otherwise the body is unchanged ({ orderId }).
  initialize:    (orderId, { saveCard = false } = {}) => request('/payments/initialize', {
    method: 'POST',
    body: JSON.stringify(saveCard === true ? { orderId, saveCard: true } : { orderId }),
  }),
  verify:        (reference)       => request(`/payments/verify/${reference}`),
  cashOnDelivery:(orderId)         => request('/payments/cash-on-delivery', { method: 'POST', body: JSON.stringify({ orderId }) }),
  getStatus:     (orderId)         => request(`/payments/status/${orderId}`),
  getSavedCards: ()                => request('/payments/cards'),
  removeCard:    (cardId)          => request(`/payments/cards/${cardId}`, { method: 'DELETE' }),
  setDefaultCard:(cardId)          => request(`/payments/cards/${cardId}/default`, { method: 'PATCH' }),
  chargeSavedCard:(orderId, cardId)=> request('/payments/charge-saved-card', { method: 'POST', body: JSON.stringify({ orderId, cardId }) }),
  getCashOtp:    (orderId)         => request(`/payments/cash/otp/${orderId}`),
};

// ── Nearby drivers (for "Pick a Driver" checkout mode) ──────────────────────
const drivers = {
  getNearby:      (lat, lng) => request(`/drivers/nearby${lat && lng ? `?lat=${lat}&lng=${lng}` : ''}`),
  getAvailability: ()        => request('/drivers/availability'),
};

// ── User profile ──────────────────────────────────────────────────────────
const user = {
  getProfile:      ()      => request('/users/me'),
  updateProfile:   (body)  => request('/users/me', { method: 'PUT', body: JSON.stringify(body) }),
  registerPushToken: (pushToken) => request('/users/push-token', {
    method: 'POST',
    body:   JSON.stringify({ push_token: pushToken }),
  }),
  rateApp: (rating, comment) => request('/users/app-rating', {
    method: 'POST',
    body:   JSON.stringify({ rating, comment }),
  }),

  // NOTE: none of the four methods below have a real backend route today —
  // there is no addressRoutes.js and no address table wired into the API,
  // and there is no account-deletion endpoint anywhere in the backend (only
  // the path prefix was fixed here for consistency with the rest of this
  // file). AddressScreen and the "Delete Account" button will keep failing
  // until that backend work is done — that's a missing feature, not a
  // client routing bug, and out of scope for this fix pass.
  getAddresses:    ()          => request('/users/addresses'),
  addAddress:      (body)      => request('/users/addresses', { method: 'POST', body: JSON.stringify(body) }),
  updateAddress:   (id, body)  => request(`/users/addresses/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAddress:   (id)        => request(`/users/addresses/${id}`, { method: 'DELETE' }),
  deleteAccount:   ()          => request('/users/account', { method: 'DELETE' }),
};

// ── Trusted Drivers ───────────────────────────────────────────────────────
const trustedDrivers = {
  getAll:         ()          => request('/trusted-drivers'),
  getPending:     ()          => request('/trusted-drivers/pending'),
  sendRequest:    (driverId)  => request(`/trusted-drivers/${driverId}/request`, { method: 'POST' }),
  remove:         (driverId)  => request(`/trusted-drivers/${driverId}`, { method: 'DELETE' }),
  checkStatus:    (driverId)  => request(`/trusted-drivers/${driverId}/status`),
};

// ── Notifications ─────────────────────────────────────────────────────────
// NOTE: no generic notifications list/read-state route exists on the
// backend either — same caveat as the user.* methods above.
const notifications = {
  getAll:      () => request('/notifications'),
  markRead:    (id) => request(`/notifications/${id}/read`, { method: 'PATCH' }),
  markAllRead: () => request('/notifications/read-all', { method: 'POST' }),
};

// ── Feed ──────────────────────────────────────────────────────────────────
const feed = {
  getPosts:    (page = 1)          => request(`/feed?page=${page}`),
  likePost:    (postId)            => request(`/feed/${postId}/like`, { method: 'POST' }),
  getComments: (postId)            => request(`/feed/${postId}/comments`),
  addComment:  (postId, content)   => request(`/feed/${postId}/comments`, { method: 'POST', body: JSON.stringify({ content }) }),
  deletePost:  (postId)            => request(`/feed/${postId}`, { method: 'DELETE' }),
  // Feed phase 1. Report and block need the Feed on (503 FEATURE_OFF
  // otherwise); deleting your own comment and the blocked list always work.
  // The server works out whose comment it is: no user id is ever sent.
  reportPost:    (postId, reason, details)    => request(`/feed/${postId}/report`, { method: 'POST', body: JSON.stringify({ reason, details }) }),
  reportComment: (commentId, reason, details) => request(`/feed/comments/${commentId}/report`, { method: 'POST', body: JSON.stringify({ reason, details }) }),
  blockCommentAuthor: (commentId)            => request(`/feed/comments/${commentId}/block-author`, { method: 'POST' }),
  deleteComment: (commentId)                  => request(`/feed/comments/${commentId}`, { method: 'DELETE' }),
  listBlocks:    ()                           => request('/feed/blocks'),
  unblock:       (blockId)                    => request(`/feed/blocks/${blockId}`, { method: 'DELETE' }),
};

// ── Sizing / AI size match ─────────────────────────────────────────────────
const sizing = {
  getGuide:    ()       => request('/sizing/guide'),
  getProfile:  ()       => request('/sizing/profile'),
  saveProfile: (body)   => request('/sizing/profile', { method: 'POST', body: JSON.stringify(body) }),
};

// ── Returns / Store credit ──────────────────────────────────────────────────
const returns = {
  getCredits: () => request('/returns/credits'),
  // PR G2 (#108): what the customer sees before confirming (reasons open,
  // deadlines, collection fee, remedies, items and their B3 status).
  getOptions: (orderId) => request(`/returns/${orderId}/options`),
};

// ── Messages (chat with driver) ─────────────────────────────────────────────
const messages = {
  getMessages: (orderId)          => request(`/messages/${orderId}`),
  sendMessage: (orderId, content)  => request(`/messages/${orderId}`, { method: 'POST', body: JSON.stringify({ content }) }),
  reportUser: (orderId, reason, messageId) => request(`/messages/${orderId}/report`, { method: 'POST', body: JSON.stringify({ reason, messageId }) }),
  blockUser:  (orderId)            => request(`/messages/${orderId}/block`, { method: 'POST' }),
};

// ── SOS / safety ─────────────────────────────────────────────────────────
const sos = {
  trigger: (orderId, lat, lng) => request(`/sos/${orderId}/trigger`, { method: 'POST', body: JSON.stringify({ lat, lng }) }),
};

// ── Flash Premium ────────────────────────────────────────────────────────
const subscription = {
  getPremiumStatus:      ()               => request('/subscriptions/premium'),
  purchasePremiumWithCard: (cardId)       => request('/subscriptions/premium/purchase-with-card', {
    method: 'POST',
    body:   JSON.stringify({ cardId }),
  }),
  cancelPremium:         ()               => request('/subscriptions/premium/cancel', { method: 'POST' }),
};

export { BASE_URL, API_ADDRESS_PROBLEM, getToken, saveTokens, clearTokens };

export default {
  auth,
  products,
  stores,
  orders,
  payments,
  drivers,
  user,
  trustedDrivers,
  notifications,
  feed,
  sizing,
  returns,
  messages,
  sos,
  subscription,
};
