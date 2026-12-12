// G-C (G6, decision E4): push receipt checks, kept in memory.
//
// Expo answers a send with a ticket per message. A ticket "ok" only means
// Expo accepted it; whether Apple/Google took it is in the RECEIPT, which
// Expo recommends reading about 15 minutes later and keeps for 24 hours
// (docs.expo.dev/push-notifications/sending-notifications, "Check push
// receipts for errors").
//
// Tickets live in this process's memory, capped at MAX_TRACKED (oldest
// dropped first). A restart or deploy loses the tickets of the last 15
// minutes or so; their receipts are simply never read. Acceptable: a
// receipt only tells us about a dead token or a credentials problem, and
// the next push to that token produces a new ticket. All crons run in the
// same process that sends (server.js), so the cron sees these tickets.
//
// What a receipt changes:
//   - DeviceNotRegistered: the token is removed from every account.
//   - any other error: reported to Sentry with the error code, notification
//     type, order id and count only. Never the token or the message text.

const Sentry = require("@sentry/node");

const MAX_TRACKED       = 20_000;
const CHECK_AFTER_MS    = 15 * 60 * 1000;
const GIVE_UP_AFTER_MS  = 24 * 60 * 60 * 1000; // Expo clears receipts after 24 h
const RECEIPTS_PER_CALL = 1000;                // Expo's limit per getReceipts request

// ticketId -> { token, type, orderId, sentAt }. A Map keeps insertion
// order, so the first key is always the oldest ticket.
const pending = new Map();

function track(ticketId, { token, type = null, orderId = null, sentAt = Date.now() } = {}) {
  if (!ticketId || !token) return;
  while (pending.size >= MAX_TRACKED) {
    pending.delete(pending.keys().next().value);
  }
  pending.set(ticketId, { token, type, orderId, sentAt });
}

function size() {
  return pending.size;
}

function _resetForTests() {
  pending.clear();
}

// Reads the receipts of every ticket at least CHECK_AFTER_MS old.
// Returns counts for the cron's log line (no ids, no tokens).
async function checkReceipts({ now = Date.now() } = {}) {
  // Lazy require: notificationService requires this file at load time.
  const { postToExpo, clearPushTokenEverywhere } = require("./notificationService");

  const due = [];
  for (const [id, meta] of pending) {
    if (now - meta.sentAt < CHECK_AFTER_MS) break; // insertion order: the rest are newer
    due.push(id);
  }
  const counts = { checked: 0, ok: 0, deviceNotRegistered: 0, otherErrors: 0, missing: 0, expired: 0, requestFailures: 0 };
  if (!due.length) return counts;

  const errorGroups = new Map(); // "code|type" -> { code, type, count, orderIds:Set }

  for (let i = 0; i < due.length; i += RECEIPTS_PER_CALL) {
    const ids = due.slice(i, i + RECEIPTS_PER_CALL);
    let answer;
    try {
      answer = await postToExpo("/--/api/v2/push/getReceipts", { ids });
    } catch (_) {
      counts.requestFailures += 1;
      continue; // keep these tickets for the next run
    }
    if (answer.status !== 200 || !answer.json || typeof answer.json.data !== "object") {
      counts.requestFailures += 1;
      continue;
    }
    const receipts = answer.json.data || {};
    for (const id of ids) {
      const meta = pending.get(id);
      if (!meta) continue;
      const receipt = receipts[id];
      if (!receipt) {
        // Not ready yet, or Expo never made one. Give up after 24 h.
        if (now - meta.sentAt >= GIVE_UP_AFTER_MS) {
          pending.delete(id);
          counts.expired += 1;
        } else {
          counts.missing += 1;
        }
        continue;
      }
      pending.delete(id);
      counts.checked += 1;
      if (receipt.status === "ok") {
        counts.ok += 1;
        continue;
      }
      const code = (receipt.details && receipt.details.error) || "unknown";
      if (code === "DeviceNotRegistered") {
        counts.deviceNotRegistered += 1;
        await clearPushTokenEverywhere(meta.token).catch(() => {});
        continue;
      }
      counts.otherErrors += 1;
      const key = `${code}|${meta.type || "unknown"}`;
      const group = errorGroups.get(key) || { code, type: meta.type || "unknown", count: 0, orderIds: new Set() };
      group.count += 1;
      if (meta.orderId && group.orderIds.size < 10) group.orderIds.add(meta.orderId);
      errorGroups.set(key, group);
    }
  }

  for (const group of errorGroups.values()) {
    Sentry.captureException(new Error(`Push receipt error: ${group.code}`), {
      extra: {
        errorCode: group.code,
        notificationType: group.type,
        count: group.count,
        orderIds: [...group.orderIds],
      },
    });
  }
  return counts;
}

module.exports = {
  track,
  size,
  checkReceipts,
  MAX_TRACKED,
  CHECK_AFTER_MS,
  GIVE_UP_AFTER_MS,
  RECEIPTS_PER_CALL,
  _resetForTests,
};
