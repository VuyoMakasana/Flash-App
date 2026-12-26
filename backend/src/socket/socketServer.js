'use strict';

/**
 * socketServer.js
 *
 * HIGH-9 FIX: JWT tokens are re-verified every 14 minutes. If the token has
 *   expired, the socket emits 'auth_expired' and disconnects. This prevents
 *   stale 15-minute access tokens from remaining valid indefinitely on a
 *   long-lived socket connection.
 *
 * HIGH-10 FIX: join_driver_pool now checks drivers.status = 'approved' before
 *   allowing the driver to join the pool. Unapproved drivers can no longer see
 *   new_order_available events.
 */

const jwt  = require('jsonwebtoken');
const { getRequired } = require('../config/env');
// FI-257: accept only HS256, the algorithm every access token is signed with.
const { ACCESS_TOKEN_ALGORITHMS, isValidCoordinate } = require('../utils/helpers');
// FI-355: the same UUID shape the REST routes check, reused rather than
// re-expressed -- orderId goes straight into a `WHERE id = $1` against a uuid
// column below.
const { UUID_RE } = require('../middleware/validation');
const VERIFY_OPTIONS = Object.freeze({ algorithms: [...ACCESS_TOKEN_ALGORITHMS] });
const pool = require('../config/database');

// ─────────────────────────────────────────────────────────────────────────────
// In-memory rate limiter for Socket.IO events.
// Express rate-limit doesn't cover socket events, so we maintain a simple
// per-socket, per-event sliding window counter.
// ─────────────────────────────────────────────────────────────────────────────
function createSocketRateLimiter(maxEvents, windowMs) {
  // Map<socketId, { count, resetAt }>
  const counters = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [id, state] of counters.entries()) {
      if (now >= state.resetAt) counters.delete(id);
    }
  }, windowMs);

  return function isAllowed(socketId) {
    const now   = Date.now();
    const state = counters.get(socketId);

    if (!state || now >= state.resetAt) {
      counters.set(socketId, { count: 1, resetAt: now + windowMs });
      return true;
    }

    if (state.count >= maxEvents) return false;
    state.count += 1;
    return true;
  };
}

// driver_location_update: max 60 events per minute (≈1/second)
const locationRateAllowed = createSocketRateLimiter(60, 60_000);

// General socket events: max 120 per minute
const generalRateAllowed  = createSocketRateLimiter(120, 60_000);

// ─────────────────────────────────────────────────────────────────────────────

async function canAccessOrderRoom(orderId, userId, userRole) {
  if (!orderId || !userId || !userRole) return false;
  const result = await pool.query(
    `SELECT user_id, driver_id FROM orders WHERE id = $1`,
    [orderId],
  );
  if (!result.rows.length) return false;
  if (userRole === 'admin')  return true;
  if (userRole === 'user')   return String(result.rows[0].user_id)   === String(userId);
  if (userRole === 'driver') return String(result.rows[0].driver_id) === String(userId);
  return false;
}

// canAccessOrderRoom was re-run on every single driver_location_update event
// — for an active delivery pinging every few seconds, that's a DB read per
// ping to re-verify a fact (which user/driver the order belongs to) that
// essentially never changes for the life of the delivery. Cached per
// socket+order for a short window: long enough to remove nearly all of the
// redundant reads, short enough that a mid-flight reassignment (rare, but
// possible via the stuck-order requeue cron) is reflected within seconds.
const ORDER_ACCESS_CACHE_TTL_MS = 30_000;
const orderAccessCache = new Map(); // `${socketId}:${orderId}` -> { allowed, expiresAt }

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of orderAccessCache.entries()) {
    if (now >= entry.expiresAt) orderAccessCache.delete(key);
  }
}, ORDER_ACCESS_CACHE_TTL_MS);

async function canAccessOrderRoomCached(socket, orderId) {
  const key = `${socket.id}:${orderId}`;
  const cached = orderAccessCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.allowed;

  const allowed = await canAccessOrderRoom(orderId, socket.userId, socket.userRole);
  orderAccessCache.set(key, { allowed, expiresAt: Date.now() + ORDER_ACCESS_CACHE_TTL_MS });
  return allowed;
}

module.exports = function setupSocket(io) {
  const jwtSecret = getRequired('JWT_SECRET', 'socket');

  // ── AUTH MIDDLEWARE ────────────────────────────────────────────────────────
  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));

    try {
      const decoded = jwt.verify(token, jwtSecret, VERIFY_OPTIONS);

      if (decoded.jti) {
        const { rows } = await pool.query(
          `SELECT 1 FROM revoked_tokens WHERE jti = $1`,
          [decoded.jti],
        );
        if (rows.length) return next(new Error('Token revoked'));
      }

      socket.userId     = decoded.id;
      socket.userRole   = decoded.role;
      socket.userStatus = decoded.status || null;

      next();
    } catch (err) {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    socket.join(`${socket.userRole}:${socket.userId}`);
    // Bare 'admin' broadcast room — every io.to('admin').emit(...) call site
    // (driver_location, driver_status_change, fleet_alert_acked,
    // driver_application_ready, and fleet_alert below) targets this room, but
    // nothing ever joined it before now: only the per-id `admin:${userId}`
    // room existed, so every admin broadcast was reaching zero sockets.
    if (socket.userRole === 'admin') socket.join('admin');

    // HIGH-9 FIX: Periodically re-verify the JWT so a token that has expired
    // since connection time is detected and the socket is cleanly terminated.
    // Runs every 14 minutes — just before the 15-minute access token expiry.
    const tokenCheckInterval = setInterval(async () => {
      try {
        const token = socket.handshake.auth?.token;
        if (!token) {
          socket.emit('auth_expired');
          socket.disconnect(true);
          clearInterval(tokenCheckInterval);
          return;
        }
        jwt.verify(token, jwtSecret, VERIFY_OPTIONS);
      } catch {
        socket.emit('auth_expired');
        socket.disconnect(true);
        clearInterval(tokenCheckInterval);
      }
    }, 14 * 60 * 1000);

    socket.on('disconnect', () => {
      clearInterval(tokenCheckInterval);
    });

    // ── USER: Track an order ────────────────────────────────────────────────
    socket.on('track_order', async ({ orderId }) => {
      if (!generalRateAllowed(socket.id)) return;
      if (
        socket.userRole === 'user' &&
        (await canAccessOrderRoomCached(socket, orderId))
      ) {
        socket.join(`order:${orderId}`);
        socket.join(`chat:${orderId}`);
      }
    });

    socket.on('stop_tracking', ({ orderId }) => {
      socket.leave(`order:${orderId}`);
      socket.leave(`chat:${orderId}`);
    });

    // ── DRIVER: Live location update ──────────────────────────────────────
    // NOTE (FI-339, checked 2026-12-26): no client emits this today. The
    // driver app posts its position over HTTP (POST /api/drivers/location),
    // and a grep across both apps finds no emitter. Kept deliberately rather
    // than removed -- it is the intended path for a lower-latency ping, and
    // three authorization tests already cover it (socketServer.test.js) --
    // but kept VALIDATED, which is the part that was missing.
    socket.on('driver_location_update', async ({ lat, lng, orderId }) => {
      if (socket.userRole !== 'driver')     return;
      if (!locationRateAllowed(socket.id)) return;
      // FI-331: relayed to the customer's map and the admin room with no
      // check at all before this.
      if (!isValidCoordinate(lat, lng)) return;
      // FI-355: a malformed orderId reached `WHERE id = $1` on a uuid column,
      // so pg raised 22P02 inside an async handler -- an unhandled rejection,
      // logged and sent to Sentry by server.js's handler, on every bad value.
      if (orderId !== undefined && orderId !== null && !UUID_RE.test(String(orderId))) return;
      if (orderId && !(await canAccessOrderRoomCached(socket, orderId))) return;

      const payload = { driverId: socket.userId, lat, lng, timestamp: new Date().toISOString() };
      if (orderId) io.to(`order:${orderId}`).emit('driver_location', payload);
      io.to('admin').emit('driver_location', { ...payload, orderId });
    });

    // ── DRIVER: Online / offline status ──────────────────────────────────
    socket.on('driver_status', ({ online }) => {
      if (socket.userRole !== 'driver')    return;
      if (!generalRateAllowed(socket.id)) return;
      io.to('admin').emit('driver_status_change', {
        driverId:  socket.userId,
        online,
        timestamp: new Date().toISOString(),
      });
    });

    // ── DRIVER: Join / leave the order pool ──────────────────────────────
    // HIGH-10 FIX: Only approved drivers may join the pool.
    socket.on('join_driver_pool', async () => {
      if (socket.userRole !== 'driver') return;

      try {
        const { rows } = await pool.query(
          `SELECT 1 FROM drivers WHERE id = $1 AND status = 'approved'`,
          [socket.userId],
        );
        if (!rows.length) {
          socket.emit('join_driver_pool_denied', {
            reason: 'Your account is not yet approved. Please wait for admin review.',
          });
          return;
        }
        socket.join('driver_pool');
        socket.join(`driver:${socket.userId}`);
      } catch (err) {
        console.error('[Socket] join_driver_pool DB error:', err.message);
      }
    });

    socket.on('leave_driver_pool', () => {
      socket.leave('driver_pool');
    });

    // ── DRIVER: Join order chat room ──────────────────────────────────────
    socket.on('join_order_chat', async ({ orderId }) => {
      if (!generalRateAllowed(socket.id)) return;
      if (
        (socket.userRole === 'driver' || socket.userRole === 'user') &&
        (await canAccessOrderRoomCached(socket, orderId))
      ) {
        socket.join(`order:${orderId}`);
        socket.join(`chat:${orderId}`);
      }
    });

    socket.on('leave_order_chat', ({ orderId }) => {
      socket.leave(`chat:${orderId}`);
    });

    // ── FLEET alert acknowledgement ───────────────────────────────────────
    socket.on('ack_fleet_alert', ({ alertId }) => {
      if (socket.userRole !== 'admin')     return;
      if (!generalRateAllowed(socket.id)) return;
      io.to('admin').emit('fleet_alert_acked', {
        alertId,
        ackedBy:   socket.userId,
        timestamp: new Date().toISOString(),
      });
    });
  });
};
