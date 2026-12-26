'use strict';
/**
 * tests/unit/socketServer.test.js
 *
 * Unit coverage for socket/socketServer.js — flagged by the audit at 0%
 * statement coverage despite being the entire authorization boundary for
 * every real-time channel in the app (order tracking, chat, driver
 * location broadcast, the driver pool). setupSocket(io) registers its
 * middleware/handlers via io.use()/io.on()/socket.on() against whatever
 * io/socket objects it's given, so this drives the real exported function
 * against a minimal mock io/socket harness that captures those handlers
 * and invokes them directly - not a reimplementation of the auth logic.
 */

jest.mock('../../src/config/database');
jest.mock('jsonwebtoken');

const pool = require('../../src/config/database');
const jwt = require('jsonwebtoken');
const setupSocket = require('../../src/socket/socketServer');

process.env.JWT_SECRET = 'test_secret_32_chars_minimum_here';

function createMockIo() {
  const middlewares = [];
  let connectionHandler = null;
  const rooms = {}; // roomName -> { emit }
  const io = {
    use: (fn) => middlewares.push(fn),
    on: (event, handler) => { if (event === 'connection') connectionHandler = handler; },
    to: jest.fn((room) => {
      if (!rooms[room]) rooms[room] = { emit: jest.fn() };
      return rooms[room];
    }),
    _middlewares: middlewares,
    _connect: async (socket) => {
      for (const mw of middlewares) {
        let err;
        await new Promise((resolve) => mw(socket, (e) => { err = e; resolve(); }));
        if (err) return err;
      }
      connectionHandler(socket);
      return null;
    },
    _rooms: rooms,
  };
  return io;
}

let _socketIdCounter = 0;
function createMockSocket({ token = 'valid-token', id } = {}) {
  // Unique per call by default - canAccessOrderRoomCached() caches
  // authorization decisions keyed by `${socket.id}:${orderId}` inside the
  // real module for 30s. Reusing the same socket id across tests that use
  // the same orderId but expect different authorization outcomes would
  // silently reuse an earlier test's cached result instead of exercising
  // the pool.query mock each test configures.
  const socketId = id || `sock-${++_socketIdCounter}`;
  const handlers = {};
  return {
    id: socketId,
    handshake: { auth: { token } },
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
    on: (event, handler) => { handlers[event] = handler; },
    _handlers: handlers,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

// ─── Auth middleware ────────────────────────────────────────────────────────

describe('socket auth middleware', () => {
  test('rejects a connection with no token', async () => {
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket({ token: undefined });
    socket.handshake = { auth: {} };

    const err = await io._connect(socket);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('Authentication required');
  });

  test('rejects an invalid/unverifiable token', async () => {
    jwt.verify.mockImplementation(() => { throw new Error('bad signature'); });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket({ token: 'garbage' });

    const err = await io._connect(socket);
    expect(err.message).toBe('Invalid token');
  });

  test('rejects a token whose jti has been revoked', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user', jti: 'revoked-jti-1' });
    pool.query.mockResolvedValue({ rows: [{ '?column?': 1 }] }); // revoked_tokens hit
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket({ token: 'a-revoked-token' });

    const err = await io._connect(socket);
    expect(err.message).toBe('Token revoked');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('revoked_tokens'),
      ['revoked-jti-1'],
    );
  });

  test('accepts a valid, non-revoked token and attaches user identity to the socket', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user', jti: 'live-jti' });
    pool.query.mockResolvedValue({ rows: [] }); // not revoked
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket({ token: 'a-live-token' });

    const err = await io._connect(socket);
    expect(err).toBeNull();
    expect(socket.userId).toBe('u1');
    expect(socket.userRole).toBe('user');
  });

  test('skips the revocation check entirely when the token has no jti (e.g. legacy tokens)', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user' }); // no jti
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket({ token: 'no-jti-token' });

    const err = await io._connect(socket);
    expect(err).toBeNull();
    expect(pool.query).not.toHaveBeenCalled();
  });
});

// ─── Connection-time room joins ─────────────────────────────────────────────

describe('connection-time room joins', () => {
  test('every socket auto-joins its own role:id room', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();

    await io._connect(socket);
    expect(socket.join).toHaveBeenCalledWith('user:u1');
  });

  test('admins additionally join the shared admin broadcast room', async () => {
    jwt.verify.mockReturnValue({ id: 'admin1', role: 'admin' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();

    await io._connect(socket);
    expect(socket.join).toHaveBeenCalledWith('admin');
  });

  test('non-admins do not join the shared admin room', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();

    await io._connect(socket);
    expect(socket.join).not.toHaveBeenCalledWith('admin');
  });
});

// ─── track_order authorization (customer live tracking) ────────────────────

describe('track_order authorization', () => {
  async function connectAs(role, userId) {
    jwt.verify.mockReturnValue({ id: userId, role });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);
    return { io, socket };
  }

  test('a user who owns the order can join its tracking room', async () => {
    const { socket } = await connectAs('user', 'u1');
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: 'd1' }] });

    await socket._handlers['track_order']({ orderId: 'o1' });
    expect(socket.join).toHaveBeenCalledWith('order:o1');
    expect(socket.join).toHaveBeenCalledWith('chat:o1');
  });

  test('a user who does NOT own the order cannot join its tracking room', async () => {
    const { socket } = await connectAs('user', 'attacker-u2');
    pool.query.mockResolvedValue({ rows: [{ user_id: 'real-owner-u1', driver_id: 'd1' }] });

    await socket._handlers['track_order']({ orderId: 'o1' });
    expect(socket.join).not.toHaveBeenCalledWith('order:o1');
    expect(socket.join).not.toHaveBeenCalledWith('chat:o1');
  });

  test('a driver role cannot use track_order at all, even for their own assigned order', async () => {
    const { socket } = await connectAs('driver', 'd1');
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: 'd1' }] });

    await socket._handlers['track_order']({ orderId: 'o1' });
    // track_order's role gate is `socket.userRole === 'user'` only -
    // drivers use join_order_chat instead, never this event.
    expect(socket.join).not.toHaveBeenCalledWith('order:o1');
  });
});

// ─── driver_location_update authorization (mirrors the C-4 REST-layer fix,
//     at the socket-event layer specifically) ────────────────────────────

describe('driver_location_update authorization', () => {
  // FI-355: orderId now has to be a real UUID before the handler will touch
  // the database with it, so these tests use one. 'o1' was never a valid
  // order id -- it only worked because nothing checked.
  const ORDER_ID = '11111111-1111-4111-8111-111111111111';

  async function connectAsDriver(driverId) {
    jwt.verify.mockReturnValue({ id: driverId, role: 'driver' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);
    return { io, socket };
  }

  test('a driver cannot broadcast a location tagged with an order they do not own', async () => {
    const { io, socket } = await connectAsDriver('driver-B');
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: 'driver-A' }] }); // owned by A, not B

    await socket._handlers['driver_location_update']({ lat: -33.9, lng: 25.6, orderId: ORDER_ID });
    expect(io._rooms[`order:${ORDER_ID}`]).toBeUndefined(); // never even opened the room to emit into it
  });

  test('a driver CAN broadcast a location for an order they own', async () => {
    const { io, socket } = await connectAsDriver('driver-A');
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: 'driver-A' }] });

    await socket._handlers['driver_location_update']({ lat: -33.9, lng: 25.6, orderId: ORDER_ID });
    expect(io._rooms[`order:${ORDER_ID}`].emit).toHaveBeenCalledWith(
      'driver_location',
      expect.objectContaining({ driverId: 'driver-A', lat: -33.9, lng: 25.6 }),
    );
    // Also always mirrored to the admin fleet view.
    expect(io._rooms['admin'].emit).toHaveBeenCalledWith(
      'driver_location',
      expect.objectContaining({ driverId: 'driver-A', orderId: ORDER_ID }),
    );
  });

  test('a non-driver role cannot trigger driver_location_update', async () => {
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);

    await socket._handlers['driver_location_update']({ lat: -33.9, lng: 25.6, orderId: ORDER_ID });
    expect(pool.query).not.toHaveBeenCalled(); // returned before ever checking ownership
  });
});

// ─── driver_location_update input validation (FI-331, FI-355) ─────────────

describe('driver_location_update input validation', () => {
  const ORDER_ID = '22222222-2222-4222-8222-222222222222';

  async function connectAsDriver() {
    jwt.verify.mockReturnValue({ id: 'driver-A', role: 'driver' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: 'driver-A' }] });
    return { io, socket };
  }

  // FI-331: these were relayed to the customer's map and the admin fleet
  // view with no check at all.
  test.each([
    ['a non-numeric string', { lat: 'abc', lng: 'def' }],
    ['NaN', { lat: NaN, lng: 25.6 }],
    ['a latitude off the globe', { lat: 999, lng: 25.6 }],
    ['a longitude off the globe', { lat: -33.9, lng: 999 }],
    ['nothing at all', {}],
    ['null', { lat: null, lng: null }],
  ])('drops %s without touching the database or emitting', async (_label, coords) => {
    const { io, socket } = await connectAsDriver();
    pool.query.mockClear();

    await socket._handlers['driver_location_update']({ ...coords, orderId: ORDER_ID });

    expect(pool.query).not.toHaveBeenCalled();
    expect(io._rooms[`order:${ORDER_ID}`]).toBeUndefined();
    expect(io._rooms['admin']).toBeUndefined();
  });

  // A real 0 must still get through — the same T-10 bug as the REST path.
  test('relays a genuine 0', async () => {
    const { io, socket } = await connectAsDriver();

    await socket._handlers['driver_location_update']({ lat: 0, lng: 0, orderId: ORDER_ID });

    expect(io._rooms[`order:${ORDER_ID}`].emit).toHaveBeenCalledWith(
      'driver_location',
      expect.objectContaining({ lat: 0, lng: 0 }),
    );
  });

  // FI-355: a malformed orderId reached `WHERE id = $1` on a uuid column, so
  // pg raised 22P02 inside an async handler — an unhandled rejection, logged
  // and sent to Sentry, on every bad value.
  test.each(['o1', 'not-a-uuid', '11111111-1111-4111-8111', '; DROP TABLE orders;'])(
    'drops the malformed orderId %p before any database query',
    async (badId) => {
      const { socket } = await connectAsDriver();
      pool.query.mockClear();

      await socket._handlers['driver_location_update']({ lat: -33.9, lng: 25.6, orderId: badId });

      expect(pool.query).not.toHaveBeenCalled();
    },
  );

  // orderId is optional: a driver pinging with no order still reaches the
  // admin fleet view, and must not be caught by the UUID guard.
  test('still relays to the admin room when no orderId is given', async () => {
    const { io, socket } = await connectAsDriver();
    pool.query.mockClear();

    await socket._handlers['driver_location_update']({ lat: -33.9, lng: 25.6 });

    expect(pool.query).not.toHaveBeenCalled(); // no order to check ownership of
    expect(io._rooms['admin'].emit).toHaveBeenCalledWith(
      'driver_location',
      expect.objectContaining({ driverId: 'driver-A', orderId: undefined }),
    );
  });
});

// ─── join_driver_pool (HIGH-10: only approved drivers may join) ────────────

describe('join_driver_pool', () => {
  async function connectAsDriver(driverId) {
    jwt.verify.mockReturnValue({ id: driverId, role: 'driver' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);
    return socket;
  }

  test('an unapproved driver is denied and never joins the pool', async () => {
    const socket = await connectAsDriver('d1');
    pool.query.mockResolvedValue({ rows: [] }); // not approved

    await socket._handlers['join_driver_pool']();
    expect(socket.emit).toHaveBeenCalledWith(
      'join_driver_pool_denied',
      expect.objectContaining({ reason: expect.stringMatching(/not yet approved/i) }),
    );
    expect(socket.join).not.toHaveBeenCalledWith('driver_pool');
  });

  test('an approved driver joins the pool and their own driver room', async () => {
    const socket = await connectAsDriver('d1');
    pool.query.mockResolvedValue({ rows: [{ '?column?': 1 }] }); // approved

    await socket._handlers['join_driver_pool']();
    expect(socket.join).toHaveBeenCalledWith('driver_pool');
    expect(socket.join).toHaveBeenCalledWith('driver:d1');
  });
});

// ─── Periodic re-verification (HIGH-9: a token that expires mid-connection
//     must terminate the socket, not stay valid until the client reconnects) ─

describe('periodic token re-verification', () => {
  test('disconnects the socket and emits auth_expired once the token can no longer be verified', async () => {
    jest.useFakeTimers();
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user' }); // valid at connect time
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);

    // Token has since expired - the periodic check re-verifies from
    // socket.handshake.auth.token every 14 minutes, so a later jwt.verify
    // failure must be caught even though the connection itself succeeded.
    jwt.verify.mockImplementation(() => { throw new Error('jwt expired'); });

    await jest.advanceTimersByTimeAsync(14 * 60 * 1000);

    expect(socket.emit).toHaveBeenCalledWith('auth_expired');
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    jest.useRealTimers();
  });

  test('does not disconnect a socket whose token is still valid at the 14-minute check', async () => {
    jest.useFakeTimers();
    jwt.verify.mockReturnValue({ id: 'u1', role: 'user' });
    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);

    await jest.advanceTimersByTimeAsync(14 * 60 * 1000);

    expect(socket.emit).not.toHaveBeenCalledWith('auth_expired');
    expect(socket.disconnect).not.toHaveBeenCalled();
    jest.useRealTimers();
  });
});

// ─── FI-329 / FI-335: server-side room eviction + access-cache invalidation ──
//
// These drive the two helpers the order state machine calls after a commit,
// plus the backwards-compatibility of the module's export shape (it used to be
// a bare function; it is now that same function with two properties on it).

describe('evictDriverFromOrderRooms', () => {
  function ioWithIn() {
    const socketsLeave = jest.fn();
    const io = { in: jest.fn(() => ({ socketsLeave })) };
    return { io, socketsLeave };
  }

  test('removes the driver from the order room and the chat room, and nothing else', () => {
    const { io, socketsLeave } = ioWithIn();

    const result = setupSocket.evictDriverFromOrderRooms(io, 'order-9', 'driver-A');

    expect(result).toBe(true);
    // Targets the driver's own room, so the customer's membership of
    // order:order-9 is untouched. This is also what makes it correct behind
    // the Redis adapter (socketsLeave is an adapter operation).
    expect(io.in).toHaveBeenCalledWith('driver:driver-A');
    expect(io.in).toHaveBeenCalledTimes(1);
    expect(socketsLeave).toHaveBeenCalledWith(['order:order-9', 'chat:order-9']);
  });

  test('does nothing when there is no io, no order or no driver', () => {
    const { io, socketsLeave } = ioWithIn();

    expect(setupSocket.evictDriverFromOrderRooms(null, 'order-9', 'driver-A')).toBe(false);
    expect(setupSocket.evictDriverFromOrderRooms(io, null, 'driver-A')).toBe(false);
    // The requeue path passes driverId = null when the order had no driver.
    expect(setupSocket.evictDriverFromOrderRooms(io, 'order-9', null)).toBe(false);

    expect(io.in).not.toHaveBeenCalled();
    expect(socketsLeave).not.toHaveBeenCalled();
  });

  test('never throws when the adapter call fails', () => {
    const io = { in: jest.fn(() => ({ socketsLeave: () => { throw new Error('adapter down'); } })) };

    // Called after a COMMIT - a throw here would surface as a failed
    // transition for an order that has already changed hands.
    expect(() => setupSocket.evictDriverFromOrderRooms(io, 'order-9', 'driver-A')).not.toThrow();
    expect(setupSocket.evictDriverFromOrderRooms(io, 'order-9', 'driver-A')).toBe(false);
  });
});

describe('invalidateOrderAccess', () => {
  const cache = setupSocket._orderAccessCache;

  beforeEach(() => cache.clear());

  test('removes every cached answer for that order and leaves other orders alone', () => {
    const future = Date.now() + 30_000;
    cache.set('sock-a:order-9', { allowed: true,  expiresAt: future });
    cache.set('sock-b:order-9', { allowed: true,  expiresAt: future });
    cache.set('sock-a:order-7', { allowed: true,  expiresAt: future });

    const removed = setupSocket.invalidateOrderAccess('order-9');

    expect(removed).toBe(2);
    expect(cache.has('sock-a:order-9')).toBe(false);
    expect(cache.has('sock-b:order-9')).toBe(false);
    expect(cache.has('sock-a:order-7')).toBe(true);
  });

  test('matches on the whole order id, not a prefix of a longer one', () => {
    const future = Date.now() + 30_000;
    cache.set('sock-a:order-9',  { allowed: true, expiresAt: future });
    cache.set('sock-a:order-99', { allowed: true, expiresAt: future });

    expect(setupSocket.invalidateOrderAccess('order-9')).toBe(1);
    expect(cache.has('sock-a:order-99')).toBe(true);
  });

  test('does nothing for a falsy order id', () => {
    cache.set('sock-a:order-9', { allowed: true, expiresAt: Date.now() + 30_000 });

    expect(setupSocket.invalidateOrderAccess(null)).toBe(0);
    expect(setupSocket.invalidateOrderAccess(undefined)).toBe(0);
    expect(cache.size).toBe(1);
  });

  test('can only delete entries - it never writes an allowed: false', () => {
    // The property that makes this safe for a customer's trusted driver: the
    // helper cannot manufacture a negative answer, so it cannot lock anybody
    // out of an order they genuinely hold.
    setupSocket.invalidateOrderAccess('order-never-seen');
    expect(setupSocket._orderAccessCache.size).toBe(0);
  });
});

describe('the access cache after invalidation (the behaviour the helpers exist for)', () => {
  const EVICT_ORDER_ID = '22222222-2222-4222-8222-222222222222';

  test('a driver who held the order is refused on the next check instead of riding a stale allow', async () => {
    setupSocket._orderAccessCache.clear();
    jwt.verify.mockReturnValue({ id: 'driver-A', role: 'driver' });
    pool.query.mockResolvedValue({ rows: [] }); // auth middleware: jti not revoked

    const io = createMockIo();
    setupSocket(io);
    const socket = createMockSocket();
    await io._connect(socket);

    // 1st check: the order is still theirs -> cached allow.
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: 'driver-A' }] });
    await socket._handlers.join_order_chat({ orderId: EVICT_ORDER_ID });
    expect(socket.join).toHaveBeenCalledWith(`chat:${EVICT_ORDER_ID}`);

    // The order is requeued: driver_id is now NULL in the database.
    pool.query.mockResolvedValue({ rows: [{ user_id: 'u1', driver_id: null }] });

    // Without invalidation the 30 s cached allow would still let them in --
    // this is FI-335 exactly, pinned here so the fix cannot regress silently.
    socket.join.mockClear();
    await socket._handlers.join_order_chat({ orderId: EVICT_ORDER_ID });
    expect(socket.join).toHaveBeenCalledWith(`chat:${EVICT_ORDER_ID}`); // stale allow

    // With it, the next check re-reads and refuses.
    setupSocket.invalidateOrderAccess(EVICT_ORDER_ID);
    socket.join.mockClear();
    await socket._handlers.join_order_chat({ orderId: EVICT_ORDER_ID });
    expect(socket.join).not.toHaveBeenCalled();
  });
});

describe('module export shape (backwards compatibility)', () => {
  test('is still directly callable as setupSocket(io)', () => {
    expect(typeof setupSocket).toBe('function');
    const io = createMockIo();
    expect(() => setupSocket(io)).not.toThrow();
    // The auth middleware and the connection handler were still registered.
    expect(io._middlewares.length).toBeGreaterThan(0);
  });
});
