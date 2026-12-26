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
// per-identity, per-event sliding window counter.
//
// FI-338: this was keyed on socket.id, which is regenerated on every
// reconnect -- so anything that wanted past the limit only had to reconnect,
// and the limit reset itself. Keyed on the authenticated identity instead,
// which survives reconnects and is shared across a user's sockets.
// ─────────────────────────────────────────────────────────────────────────────
function createSocketRateLimiter(maxEvents, windowMs) {
  // Map<rateLimitKey, { count, resetAt }>
  const counters = new Map();

  setInterval(() => {
    const now = Date.now();
    for (const [id, state] of counters.entries()) {
      if (now >= state.resetAt) counters.delete(id);
    }
  }, windowMs);

  return function isAllowed(key) {
    const now   = Date.now();
    const state = counters.get(key);

    if (!state || now >= state.resetAt) {
      counters.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }

    if (state.count >= maxEvents) return false;
    state.count += 1;
    return true;
  };
}

// FI-338: the key every handler below limits on.
//
// NOTE: the audit recommended `socket.data.userId`. That property does not
// exist in this codebase -- the auth middleware sets socket.userId and
// socket.userRole directly (see below), and socket.data is never written.
// Using it would have keyed every socket on `undefined:undefined`, i.e. ONE
// shared bucket for every connected client on the instance -- strictly worse
// than the socket.id it replaced. The same mistake as the audit's FI-329
// recommendation; checked in the code rather than copied.
//
// Falls back to socket.id if identity is somehow missing. It cannot be, after
// the auth middleware, but a limiter that throws would take the handler with
// it, and a limiter keyed on `undefined` would pool unrelated clients.
function rateLimitKey(socket) {
  if (!socket.userId || !socket.userRole) return `sock:${socket.id}`;
  return `${socket.userRole}:${socket.userId}`;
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

function setupSocket(io) {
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
      if (!generalRateAllowed(rateLimitKey(socket))) return;
      if (
        socket.userRole === 'user' &&
        (await canAccessOrderRoomCached(socket, orderId))
      ) {
        socket.join(`order:${orderId}`);
        socket.join(`chat:${orderId}`);
      }
    });

    socket.on('stop_tracking', ({ orderId }) => {
      // FI-338: these four had no limit at all.
      if (!generalRateAllowed(rateLimitKey(socket))) return;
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
      if (!locationRateAllowed(rateLimitKey(socket))) return;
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
      if (!generalRateAllowed(rateLimitKey(socket))) return;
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
      // FI-338: the important half. This one runs a database query per
      // event and had no limit, so it was the only unlimited handler that
      // cost anything to serve.
      if (!generalRateAllowed(rateLimitKey(socket))) return;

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
      if (!generalRateAllowed(rateLimitKey(socket))) return;
      socket.leave('driver_pool');
    });

    // ── DRIVER: Join order chat room ──────────────────────────────────────
    socket.on('join_order_chat', async ({ orderId }) => {
      if (!generalRateAllowed(rateLimitKey(socket))) return;
      if (
        (socket.userRole === 'driver' || socket.userRole === 'user') &&
        (await canAccessOrderRoomCached(socket, orderId))
      ) {
        socket.join(`order:${orderId}`);
        socket.join(`chat:${orderId}`);
      }
    });

    socket.on('leave_order_chat', ({ orderId }) => {
      if (!generalRateAllowed(rateLimitKey(socket))) return;
      socket.leave(`chat:${orderId}`);
    });

    // ── FLEET alert acknowledgement ───────────────────────────────────────
    socket.on('ack_fleet_alert', ({ alertId }) => {
      if (socket.userRole !== 'admin')     return;
      if (!generalRateAllowed(rateLimitKey(socket))) return;
      io.to('admin').emit('fleet_alert_acked', {
        alertId,
        ackedBy:   socket.userId,
        timestamp: new Date().toISOString(),
      });
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// FI-329 / FI-335: taking an order away from a driver has to take the order's
// ROOMS away from them too.
//
// Before this, the only four leave calls in the backend were all
// client-initiated (stop_tracking, leave_order_chat, leave_driver_pool), so
// the server never removed anybody from anything. When the reassign cron or a
// driver's own cancellation moved an order on, the previous driver's socket
// stayed in order:<id> and chat:<id> and kept receiving the new driver's live
// position, the customer's chat messages and the order's status events until
// their app happened to close. They could not send -- ownership is re-checked
// on the write paths -- only read. The customer had no way to know.
//
// Both helpers are exported on setupSocket rather than changing the module's
// export shape, so `require('./socket/socketServer')(io)` keeps working
// exactly as before.
// ─────────────────────────────────────────────────────────────────────────────

// Removes ONE driver from one order's rooms, leaving the customer's own
// membership alone.
//
// Targets the driver's personal room rather than filtering sockets, which is
// what makes this correct behind the Redis adapter: socketsLeave() is an
// adapter operation, so it reaches every instance, and nothing about the
// socket has to be serialised. (fetchSockets() would return RemoteSocket
// objects exposing only `.data`, and this codebase sets socket.userId /
// socket.userRole directly, never socket.data -- so a `.data`-based filter
// would silently match nobody.) Every socket joins `${role}:${id}` on
// connection, so `driver:<id>` is exactly this driver's sockets.
//
// Never throws and never logs: it is called from the state machine after a
// commit, where a failure must not break the transition, and an order id or
// driver id in a log line would be exactly the kind of identifier that does
// not belong there.
function evictDriverFromOrderRooms(io, orderId, driverId) {
  if (!io || !orderId || !driverId) return false;
  try {
    io.in(`driver:${driverId}`).socketsLeave([`order:${orderId}`, `chat:${orderId}`]);
    return true;
  } catch (_err) {
    return false;
  }
}

// Drops every cached "may this socket touch this order" answer for one order,
// so the next check re-reads the database. Needed with the eviction above:
// ORDER_ACCESS_CACHE_TTL_MS is 30 seconds, so without this a stale
// `allowed: true` would still let the previous driver through the gate on
// driver_location_update for up to half a minute after losing the order.
//
// This can only ever DELETE entries. It cannot produce a negative answer, so
// it can never lock a driver out of an order they do hold -- including a
// customer's trusted driver, whose stale `allowed: false` from an early join
// attempt this actually clears the moment they are assigned.
//
// The key is `${socketId}:${orderId}`, so this scans for the suffix. The map
// is bounded by live sockets times orders, not by table size.
function invalidateOrderAccess(orderId) {
  if (!orderId) return 0;
  const suffix = `:${orderId}`;
  let removed = 0;
  for (const key of orderAccessCache.keys()) {
    if (key.endsWith(suffix)) {
      orderAccessCache.delete(key);
      removed += 1;
    }
  }
  return removed;
}

module.exports = setupSocket;
module.exports.evictDriverFromOrderRooms = evictDriverFromOrderRooms;
module.exports.invalidateOrderAccess = invalidateOrderAccess;
// Exported for tests only -- the cache is module state with a 30 s TTL, so a
// test that does not clear it between cases is testing the previous case.
module.exports._orderAccessCache = orderAccessCache;
