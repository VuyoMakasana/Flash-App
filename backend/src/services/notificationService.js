const https = require("https");
const Sentry = require("@sentry/node");
const db = require("../config/database");
const logger = require("../config/logger");
const pushReceipts = require("./pushReceipts");
const { DRIVER_SILENT_MINUTES, recentlyHeardFromSql } = require("./driverAvailability");

// ─────────────────────────────────────────────────────────────────────────────
// Expo push sender (G-C / G6).
//
// Rules (docs.expo.dev/push-notifications/sending-notifications):
//   - at most 100 messages per request, all for the same Expo project;
//   - retry with backoff only on no answer, 429 or 5xx;
//   - read receipts ~15 min later (services/pushReceipts.js);
//   - DeviceNotRegistered means: stop sending to that token.
//
// Every helper below returns at once (a resolved promise) and sends in the
// background, so a slow or unreachable Expo never holds up an HTTP
// response, a webhook answer, a socket emit or driver matching. Sends that
// are still running when the process stops are awaited by the graceful
// shutdown (waitForInFlightPushes, server.js).
// ─────────────────────────────────────────────────────────────────────────────

const EXPO_HOST          = "exp.host";
const SEND_PATH          = "/--/api/v2/push/send";
const MESSAGES_PER_CALL  = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_TRIES          = 3;
const RETRY_BASE_MS      = 1_000; // 1 s, then 3 s (plus up to 250 ms jitter)
// Expo tokens are about 40 characters; the cap keeps junk out of the column.
const EXPO_TOKEN_RE      = /^(ExponentPushToken|ExpoPushToken)\[[^\]]{1,180}\]$/;

// Decision E1: how long Expo/Apple may hold an undelivered push. A phone
// that was off must not get "New order available" hours later.
const PUSH_TTL_SECONDS = Object.freeze({
  new_order:                    5 * 60,  // offers: first come, first served
  driver_assigned:              30 * 60,
  driver_order_cancelled:       30 * 60,
  order_update:                 60 * 60,
  new_message:                  60 * 60,
  cash_otp_requested:           60 * 60, // the code itself expires after 10 min
  return_update:                24 * 60 * 60,
  trust_request:                24 * 60 * 60,
  trust_response:               24 * 60 * 60,
  payout_destination_changed:   24 * 60 * 60,
  driver_availability:          10 * 60, // replaced by the next one anyway
});
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

// Founder addition: collapseId only for order updates and offers (a newer
// one replaces the older on the lock screen), never for chat.
function collapseIdFor(type, orderId) {
  // FI-262: one reminder on the lock screen at most, a newer one replaces it.
  if (type === "driver_availability") return "driver-availability";
  if (!orderId) return undefined;
  if (type === "order_update") return `order-${orderId}`;
  if (type === "new_order") return `offer-${orderId}`;
  if (type === "driver_assigned" || type === "driver_order_cancelled") return `driver-order-${orderId}`;
  return undefined;
}

// ── Background work, awaited on shutdown ─────────────────────────────────────
const inFlight = new Set();

function runInBackground(label, work) {
  let tracked;
  tracked = Promise.resolve()
    .then(work)
    .catch((err) => {
      console.error(`[PushNotification] ${label} error:`, err && err.message);
    })
    .finally(() => inFlight.delete(tracked));
  inFlight.add(tracked);
  return Promise.resolve();
}

// Graceful shutdown: wait (up to timeoutMs) for pushes already being sent.
async function waitForInFlightPushes(timeoutMs = 8_000) {
  const pendingCount = inFlight.size;
  if (!pendingCount) return { pending: 0, finished: true };
  let timer;
  const finished = await Promise.race([
    Promise.allSettled([...inFlight]).then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]);
  clearTimeout(timer);
  return { pending: pendingCount, finished };
}

function inFlightCount() {
  return inFlight.size;
}

// ── Transport ────────────────────────────────────────────────────────────────
let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One POST to Expo. Resolves { status, json }; rejects on no answer
// (network error or the 10 s timeout).
function postToExpo(path, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const req = https.request(
      {
        hostname: EXPO_HOST,
        path,
        method: "POST",
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(raw); } catch (_) { json = null; }
          done(resolve, { status: res.statusCode || 200, json });
        });
        if (typeof res.on === "function") res.on("error", (err) => done(reject, err));
      },
    );
    req.on("timeout", () => {
      const err = new Error("timeout");
      if (typeof req.destroy === "function") req.destroy(err);
      done(reject, err);
    });
    req.on("error", (err) => done(reject, err));
    req.write(payload);
    req.end();
  });
}

const isRetryableStatus = (status) => status === 429 || status >= 500;

// POST with up to MAX_TRIES attempts. Never retries an answer Expo gave
// with tickets (a 200), so an accepted push is never sent twice by us.
// After a timeout we can't know whether Expo got the request, so a retry
// can rarely duplicate; collapseId makes such a repeat replace the first
// on iOS for order updates and offers.
async function postWithRetry(path, body) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt += 1) {
    try {
      const answer = await postToExpo(path, body);
      if (!isRetryableStatus(answer.status) || attempt === MAX_TRIES) {
        return { ...answer, tries: attempt };
      }
      lastError = new Error(`HTTP ${answer.status}`);
    } catch (err) {
      lastError = err;
      if (attempt === MAX_TRIES) break;
    }
    await sleep(RETRY_BASE_MS * 3 ** (attempt - 1) + Math.floor(Math.random() * 250));
  }
  const err = lastError || new Error("push request failed");
  err.tries = MAX_TRIES;
  throw err;
}

// ── Sending ──────────────────────────────────────────────────────────────────
function buildMessages(tokens, { title, body, data, ttl, collapseId, threadId }) {
  return tokens.map((to) => {
    const message = { to, title, body, data, sound: "default", priority: "high", ttl };
    if (collapseId) message.collapseId = collapseId;
    if (threadId) message.threadId = threadId;
    return message;
  });
}

// Sends one group of at most 100 messages (one Expo project).
// `allowProjectSplit`: on PUSH_TOO_MANY_EXPERIENCE_IDS, re-send once per
// project using the token lists Expo returns (e.g. one driver signed in
// on a development build).
async function sendChunk(messages, outcome, { allowProjectSplit = true } = {}) {
  let answer;
  try {
    answer = await postWithRetry(SEND_PATH, messages);
  } catch (err) {
    outcome.tries = Math.max(outcome.tries, err.tries || MAX_TRIES);
    outcome.failed += messages.length;
    outcome.transportErrors.push(err.message);
    return;
  }
  outcome.tries = Math.max(outcome.tries, answer.tries);

  const json = answer.json || {};
  const requestErrors = Array.isArray(json.errors) ? json.errors : [];
  const splitError = requestErrors.find((e) => e && e.code === "PUSH_TOO_MANY_EXPERIENCE_IDS");
  if (splitError && allowProjectSplit && splitError.details && typeof splitError.details === "object") {
    const byToken = new Map(messages.map((m) => [m.to, m]));
    for (const tokens of Object.values(splitError.details)) {
      if (!Array.isArray(tokens)) continue;
      const group = tokens.map((t) => byToken.get(t)).filter(Boolean);
      if (group.length) await sendChunk(group, outcome, { allowProjectSplit: false });
    }
    return;
  }
  if (answer.status !== 200 || requestErrors.length) {
    outcome.failed += messages.length;
    for (const e of requestErrors) outcome.requestErrorCodes.push((e && e.code) || `HTTP_${answer.status}`);
    if (!requestErrors.length) outcome.requestErrorCodes.push(`HTTP_${answer.status}`);
    return;
  }

  const tickets = Array.isArray(json.data) ? json.data : [json.data].filter(Boolean);
  tickets.forEach((ticket, i) => {
    outcome.tickets.push(ticket);
    const token = messages[i] && messages[i].to;
    if (ticket && ticket.status === "ok") {
      outcome.accepted += 1;
      if (ticket.id) pushReceipts.track(ticket.id, { token, type: outcome.type, orderId: outcome.orderId });
      return;
    }
    outcome.failed += 1;
    const code = (ticket && ticket.details && ticket.details.error) || "unknown";
    outcome.ticketErrorCodes.push(code);
    if (code === "DeviceNotRegistered" && token) {
      // Not awaited: clearing a dead token must not hold up the next chunk.
      clearPushTokenEverywhere(token).catch(() => {});
    }
  });
}

// Sends one notification to one or more tokens. Awaitable (used by the
// helpers below inside their background work, and by tests).
//
// Returns { sent:false, reason:'no_valid_tokens' } when there is nobody to
// send to, otherwise { sent, accepted, failed, tries, response:{data:tickets},
// requestErrorCodes, ticketErrorCodes, transportErrors }. `sent` is true when
// Expo answered at least one request with tickets.
async function sendPushNotification({
  tokens, title, body, data = {}, ttl, collapseId, threadId, eventAt = Date.now(),
}) {
  const tokenArray = Array.isArray(tokens) ? tokens : [tokens];
  const validTokens = [...new Set(tokenArray.filter((t) => typeof t === "string" && EXPO_TOKEN_RE.test(t)))];
  if (!validTokens.length) return { sent: false, reason: "no_valid_tokens" };

  const type = data.type || "unknown";
  const orderId = data.orderId || null;
  const messageOptions = {
    title,
    body,
    data,
    ttl: Number.isInteger(ttl) ? ttl : (PUSH_TTL_SECONDS[type] || DEFAULT_TTL_SECONDS),
    collapseId: collapseId === undefined ? collapseIdFor(type, orderId) : collapseId,
    threadId: threadId === undefined ? (orderId ? `order-${orderId}` : undefined) : threadId,
  };

  const outcome = {
    type, orderId, accepted: 0, failed: 0, tries: 0, tickets: [],
    requestErrorCodes: [], ticketErrorCodes: [], transportErrors: [],
  };
  const messages = buildMessages(validTokens, messageOptions);
  for (let i = 0; i < messages.length; i += MESSAGES_PER_CALL) {
    await sendChunk(messages.slice(i, i + MESSAGES_PER_CALL), outcome);
  }

  // Timing log: no tokens, no text, no personal data.
  logger.info(
    {
      push: true, type, orderId, recipients: validTokens.length, accepted: outcome.accepted,
      failed: outcome.failed, tries: outcome.tries, eventToAcceptedMs: Date.now() - eventAt,
    },
    `[Push] type=${type} order=${orderId || "-"} recipients=${validTokens.length} accepted=${outcome.accepted} failed=${outcome.failed} tries=${outcome.tries} eventToAcceptedMs=${Date.now() - eventAt}`,
  );

  const answered = outcome.tickets.length > 0 || outcome.requestErrorCodes.length > 0;
  if (!answered && outcome.transportErrors.length) {
    return {
      sent: false, reason: "transport_error", error: outcome.transportErrors[0],
      accepted: 0, failed: outcome.failed, tries: outcome.tries,
    };
  }
  return {
    sent: outcome.tickets.length > 0,
    accepted: outcome.accepted,
    failed: outcome.failed,
    tries: outcome.tries,
    response: { data: outcome.tickets },
    requestErrorCodes: outcome.requestErrorCodes,
    ticketErrorCodes: outcome.ticketErrorCodes,
    transportErrors: outcome.transportErrors,
  };
}

// Reports a failed send to Sentry with the caller's ids and the error
// CODES only. Never the token or the message text: Expo's ticket messages
// quote the token, so they are not forwarded.
function reportPushFailure(result, context) {
  if (!result) return;

  if (!result.sent && result.reason === "no_valid_tokens") return;
  if (!result.sent && result.reason === "transport_error") {
    Sentry.captureException(new Error(`Push notification transport failure: ${result.reason}`), {
      extra: { ...context, error: result.error, tries: result.tries },
    });
    return;
  }

  const requestErrorCodes = result.requestErrorCodes || [];
  if (requestErrorCodes.length) {
    Sentry.captureException(new Error("Push notification request rejected by Expo"), {
      extra: { ...context, errorCodes: requestErrorCodes, failed: result.failed },
    });
  }

  const tickets = Array.isArray(result.response?.data) ? result.response.data : [];
  const errorCodes = tickets
    .filter((t) => t?.status === "error")
    .map((t) => (t.details && t.details.error) || "unknown");
  if (errorCodes.length) {
    Sentry.captureException(new Error("Push notification ticket error(s) from Expo"), {
      extra: { ...context, errorCodes, count: errorCodes.length },
    });
  }
}

// Fire-and-forget send + report, for callers that only have a message.
function pushInBackground(message, context = {}) {
  const eventAt = message.eventAt || Date.now();
  return runInBackground(context.notificationType || "push", async () => {
    const result = await sendPushNotification({ ...message, eventAt });
    reportPushFailure(result, context);
  });
}

// ── Tokens ───────────────────────────────────────────────────────────────────
async function tokenFor(table, id) {
  const result = await db.query(`SELECT push_token FROM ${table} WHERE id = $1 AND push_token IS NOT NULL`, [id]);
  return result.rows.length ? result.rows[0].push_token : null;
}

// DeviceNotRegistered: remove the token from every account that has it.
// Does not touch drivers.updated_at (FI-262 uses it as "last heard from").
async function clearPushTokenEverywhere(token) {
  if (!token) return;
  await db.query(`UPDATE users SET push_token = NULL WHERE push_token = $1`, [token]);
  await db.query(`UPDATE drivers SET push_token = NULL WHERE push_token = $1`, [token]);
}

// Logout (decision E6): clear the account's token only when it is this
// phone's token, so signing out on an old phone never removes the new
// phone's registration.
async function clearPushToken(id, role, deviceToken) {
  if (!id || typeof deviceToken !== "string" || !EXPO_TOKEN_RE.test(deviceToken)) return false;
  const table = role === "driver" ? "drivers" : role === "user" ? "users" : null;
  if (!table) return false;
  const result = await db.query(
    `UPDATE ${table} SET push_token = NULL WHERE id = $1 AND push_token = $2`,
    [id, deviceToken],
  );
  return result.rowCount > 0;
}

// Saving a token moves it: any other account in the same table that still
// has this phone's token loses it, in the same statement, so one phone
// never receives two accounts' pushes.
async function saveUserPushToken(userId, pushToken) {
  await db.query(
    `WITH released AS (
       UPDATE users SET push_token = NULL WHERE push_token = $1 AND id <> $2
     )
     UPDATE users SET push_token = $1, updated_at = NOW() WHERE id = $2`,
    [pushToken, userId],
  );
}

async function saveDriverPushToken(driverId, pushToken) {
  await db.query(
    `WITH released AS (
       UPDATE drivers SET push_token = NULL WHERE push_token = $1 AND id <> $2
     )
     UPDATE drivers SET push_token = $1, updated_at = NOW() WHERE id = $2`,
    [pushToken, driverId],
  );
}

const isValidPushToken = (token) => typeof token === "string" && EXPO_TOKEN_RE.test(token);

// ── Helpers used by the order flow ───────────────────────────────────────────

// The offer push skips drivers who already have an active order (they
// can't accept another) and drivers who have gone silent (FI-262). The preferred (trusted) driver path is not
// filtered: the customer chose that driver and the exclusive window is short.
function notifyDriversNewOrder(orderId, isCashDelivery = false, preferredDriverId = null, preferredDriverExpiresAt = null) {
  const eventAt = Date.now();
  return runInBackground("notifyDriversNewOrder", async () => {
    const hasUnexpiredPreference =
      preferredDriverId &&
      preferredDriverExpiresAt &&
      new Date(preferredDriverExpiresAt).getTime() > Date.now();

    let result;
    if (hasUnexpiredPreference) {
      result = await db.query(
        `SELECT push_token FROM drivers
         WHERE id = $1
           AND status = 'approved'
           AND push_token IS NOT NULL`,
        [preferredDriverId],
      );
    } else {
      // FI-262: and drivers we haven't heard from recently (the same cutoff
      // as auto-match and the connection-lost cron).
      result = await db.query(
        `SELECT d.push_token FROM drivers d
         WHERE d.is_online = true
           AND d.status = 'approved'
           AND d.push_token IS NOT NULL
           AND ${recentlyHeardFromSql(1)}
           AND NOT EXISTS (
             SELECT 1 FROM orders o
             WHERE o.driver_id = d.id
               AND o.status IN ('driver_assigned', 'driver_arrived_store', 'picked_up', 'in_transit')
           )`,
        [DRIVER_SILENT_MINUTES],
      );
    }

    const tokens = result.rows.map((r) => r.push_token);
    if (!tokens.length) return;

    const pushResult = await sendPushNotification({
      tokens,
      title: isCashDelivery ? "New Cash Order Available!" : "New Order Available!",
      body: hasUnexpiredPreference
        ? "A customer has requested you for a delivery. Tap to view and accept."
        : "Tap to view and accept the delivery.",
      data: { orderId, type: "new_order" },
      eventAt,
    });
    reportPushFailure(pushResult, { orderId, notificationType: "new_order", recipientCount: tokens.length });
  });
}

// Auto-match assigned this driver: tell them directly (G-C finding #6c).
function notifyDriverAssigned(driverId, orderId) {
  const eventAt = Date.now();
  return runInBackground("notifyDriverAssigned", async () => {
    const token = await tokenFor("drivers", driverId);
    if (!token) return;
    const pushResult = await sendPushNotification({
      tokens: [token],
      title: "You've been assigned an order",
      body: "Open Flash to see the pickup.",
      data: { orderId, type: "driver_assigned" },
      eventAt,
    });
    reportPushFailure(pushResult, { orderId, driverId, notificationType: "driver_assigned" });
  });
}

// FI-262 (decision F2): an online, idle driver we haven't heard from in 25
// minutes (on iPhone, usually parked with Flash in the background) is asked
// to open Flash, which puts them back into matching. Sent once per silent
// spell; see driverAvailability.remindSilentDrivers.
function notifyDriverAvailabilityReminder(driverId) {
  const eventAt = Date.now();
  return runInBackground("notifyDriverAvailabilityReminder", async () => {
    const token = await tokenFor("drivers", driverId);
    if (!token) return;
    const pushResult = await sendPushNotification({
      tokens: [token],
      title: "Still taking orders?",
      body: "Open Flash so we can send you new orders. If you're done for now, go offline.",
      data: { type: "driver_availability" },
      eventAt,
    });
    reportPushFailure(pushResult, { driverId, notificationType: "driver_availability" });
  });
}

// The customer cancelled an order this driver was assigned to.
function notifyDriverOrderCancelled(driverId, orderId) {
  const eventAt = Date.now();
  return runInBackground("notifyDriverOrderCancelled", async () => {
    const token = await tokenFor("drivers", driverId);
    if (!token) return;
    const pushResult = await sendPushNotification({
      tokens: [token],
      title: "Order cancelled",
      body: "The customer cancelled this order. You don't need to collect it.",
      data: { orderId, type: "driver_order_cancelled" },
      eventAt,
    });
    reportPushFailure(pushResult, { orderId, driverId, notificationType: "driver_order_cancelled" });
  });
}

// Notify a specific user about their order status update. `bodyOverride`
// (optional, FI-187) replaces the standard text for that status, e.g. an
// unpaid order cancelled for running out of time.
function notifyUserOrderUpdate(userId, orderId, status, bodyOverride = null) {
  const eventAt = Date.now();
  return runInBackground("notifyUserOrderUpdate", async () => {
    const token = await tokenFor("users", userId);
    if (!token) return;

    const statusMessages = {
      // Store accept/reject/preparing gate (docs/audits/FLASH_STORE_ADMIN_DESIGN.md
      // §0) -- none of these three existed as real, specific messages
      // before (pending_store_acceptance/preparing are brand new;
      // waiting_for_driver previously fell through to the generic
      // fallback below, same as these two would without an entry here).
      pending_store_acceptance: "We've received your order — the store is reviewing it now.",
      preparing:                "Your order is being prepared!",
      waiting_for_driver:       "Your order is ready — looking for a nearby driver.",
      driver_assigned:      "Your driver has been assigned!",
      driver_arrived_store: "Your driver is at the store.",
      picked_up:            "Your order has been picked up.",
      in_transit:           "Your order is on the way to you!",
      delivered:            "Your order has been delivered.",
      completed:            "Delivery complete. Thanks for using Flash!",
      cancelled:            "Your order has been cancelled.",
    };

    const body = bodyOverride || statusMessages[status] || `Order status updated: ${status}`;

    const pushResult = await sendPushNotification({
      tokens: [token],
      title: "Flash Order Update",
      body,
      data: { orderId, status, type: "order_update" },
      eventAt,
    });
    reportPushFailure(pushResult, { orderId, userId, status, notificationType: "order_update" });
  });
}

// Notify the other party in an order chat about a new message. The message
// is already saved and emitted over the socket by the time this runs.
// No collapseId: every chat message stays on the lock screen.
function notifyNewMessage(recipientId, recipientRole, orderId, senderRole, content) {
  const eventAt = Date.now();
  return runInBackground("notifyNewMessage", async () => {
    const token = await tokenFor(recipientRole === "driver" ? "drivers" : "users", recipientId);
    if (!token) return;

    const senderLabel = senderRole === "driver" ? "driver" : "customer";
    const preview = content.length > 100 ? `${content.slice(0, 100)}…` : content;

    const pushResult = await sendPushNotification({
      tokens: [token],
      title: `New message from your ${senderLabel}`,
      body: preview,
      data: { orderId, type: "new_message" },
      eventAt,
    });
    reportPushFailure(pushResult, { orderId, recipientId, recipientRole, notificationType: "new_message" });
  });
}

// PR G2 (#108), Terms B5 step 5: the customer hears the outcome of their
// return in the app.
function notifyUserReturnUpdate(userId, orderId, status, body) {
  const eventAt = Date.now();
  return runInBackground("notifyUserReturnUpdate", async () => {
    const token = await tokenFor("users", userId);
    if (!token) return;
    const pushResult = await sendPushNotification({
      tokens: [token],
      title: "Flash Return Update",
      body,
      data: { orderId, status, type: "return_update" },
      eventAt,
    });
    reportPushFailure(pushResult, { orderId, userId, status, notificationType: "return_update" });
  });
}

module.exports = {
  sendPushNotification,
  reportPushFailure,
  pushInBackground,
  notifyDriversNewOrder,
  notifyDriverAssigned,
  notifyDriverOrderCancelled,
  notifyDriverAvailabilityReminder,
  notifyUserOrderUpdate,
  notifyUserReturnUpdate,
  notifyNewMessage,
  saveUserPushToken,
  saveDriverPushToken,
  clearPushToken,
  clearPushTokenEverywhere,
  isValidPushToken,
  postToExpo,
  waitForInFlightPushes,
  inFlightCount,
  PUSH_TTL_SECONDS,
  MESSAGES_PER_CALL,
  REQUEST_TIMEOUT_MS,
  MAX_TRIES,
  collapseIdFor,
  _setSleepForTests: (fn) => { sleep = fn; },
};
