'use strict';
/**
 * tests/unit/socketRateLimitKey.test.js
 *
 * FI-338, item (g): the socket rate limiters were keyed on `socket.id`, which
 * socket.io regenerates on every reconnect. Anything that wanted past a limit
 * only had to reconnect, and the limit reset itself — the limiter counted
 * connections, not callers. Four handlers had no limit at all, one of which
 * (`join_driver_pool`) runs a database query per event.
 *
 * The audit recommended keying on `socket.data.userId`. That property does
 * not exist in this codebase: the auth middleware sets `socket.userId` and
 * `socket.userRole` directly and never writes `socket.data`. Keying on it
 * would have put every connected client into ONE bucket keyed
 * `undefined:undefined` — strictly worse than the `socket.id` it replaced.
 * These tests pin the real key so that recommendation cannot be "restored".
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
  const rooms = {};
  return {
    use: (fn) => middlewares.push(fn),
    on: (event, handler) => { if (event === 'connection') connectionHandler = handler; },
    to: jest.fn((room) => {
      if (!rooms[room]) rooms[room] = { emit: jest.fn() };
      return rooms[room];
    }),
    _rooms: rooms,
    _connect: async (socket) => {
      for (const mw of middlewares) {
        let err;
        await new Promise((resolve) => mw(socket, (e) => { err = e; resolve(); }));
        if (err) return err;
      }
      connectionHandler(socket);
      return null;
    },
  };
}

let _n = 0;
function createMockSocket({ id } = {}) {
  const handlers = {};
  return {
    id: id || `sock-${++_n}`,
    handshake: { auth: { token: 'valid-token' } },
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
    on: (event, handler) => { handlers[event] = handler; },
    _handlers: handlers,
  };
}

// Connects one socket for a given identity. A fresh socket id each time is
// exactly what a reconnect looks like to the server.
async function connect(io, { id, userId, role }) {
  jwt.verify.mockReturnValue({ id: userId, role });
  pool.query.mockResolvedValue({ rows: [] }); // jti not revoked
  const socket = createMockSocket({ id });
  await io._connect(socket);
  return socket;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe('FI-338 — the limit survives a reconnect', () => {
  // generalRateAllowed is 120 per minute. The counters are module state
  // shared across this file, so each test uses its own identity.
  const spend = async (socket, n) => {
    for (let i = 0; i < n; i += 1) await socket._handlers.stop_tracking({ orderId: 'o' });
  };

  test('a reconnecting driver does NOT get a fresh budget', async () => {
    const io = createMockIo();
    setupSocket(io);
    const who = { userId: 'driver-reconnect-1', role: 'driver' };

    // Spend the whole general budget on one socket...
    const first = await connect(io, { ...who, id: 'sock-a' });
    await spend(first, 120);
    first.leave.mockClear();
    await first._handlers.stop_tracking({ orderId: 'o' });
    expect(first.leave).not.toHaveBeenCalled(); // limit reached

    // ...then reconnect with a brand-new socket id, as socket.io would.
    const second = await connect(io, { ...who, id: 'sock-b' });
    await second._handlers.stop_tracking({ orderId: 'o' });

    // Before FI-338 this was the bypass: a new socket.id meant a new bucket.
    expect(second.leave).not.toHaveBeenCalled();
  });

  test('a different user is unaffected by that budget', async () => {
    const io = createMockIo();
    setupSocket(io);

    const other = await connect(io, { userId: 'driver-unaffected-1', role: 'driver' });
    await other._handlers.stop_tracking({ orderId: 'o' });

    expect(other.leave).toHaveBeenCalledWith('order:o');
  });

  test('the same id under a different role is a different bucket', async () => {
    // Keyed `${role}:${id}`, so a user and a driver that happen to share an
    // id string cannot spend each other's budget.
    const io = createMockIo();
    setupSocket(io);
    const shared = 'same-uuid-both-roles';

    const asDriver = await connect(io, { userId: shared, role: 'driver' });
    await spend(asDriver, 120);
    asDriver.leave.mockClear();
    await asDriver._handlers.stop_tracking({ orderId: 'o' });
    expect(asDriver.leave).not.toHaveBeenCalled();

    const asUser = await connect(io, { userId: shared, role: 'user' });
    await asUser._handlers.stop_tracking({ orderId: 'o' });
    expect(asUser.leave).toHaveBeenCalledWith('order:o');
  });
});

describe('FI-338 — the handlers that had no limit at all', () => {
  test('join_driver_pool is limited, and stops querying the database once it is', async () => {
    const io = createMockIo();
    setupSocket(io);
    const socket = await connect(io, { userId: 'driver-pool-spam-1', role: 'driver' });

    // Approved, so each allowed call does reach the database.
    pool.query.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    for (let i = 0; i < 130; i += 1) await socket._handlers.join_driver_pool();

    // This is the half that matters: it costs a query per event and had no
    // limit, so it was the only unlimited handler that cost anything to serve.
    expect(pool.query.mock.calls.length).toBeLessThanOrEqual(120);
    expect(pool.query.mock.calls.length).toBeGreaterThan(0);
  });

  test('stop_tracking, leave_order_chat and leave_driver_pool are limited', async () => {
    const io = createMockIo();
    setupSocket(io);
    const socket = await connect(io, { userId: 'driver-leave-spam-1', role: 'driver' });

    for (let i = 0; i < 120; i += 1) await socket._handlers.stop_tracking({ orderId: 'o' });
    socket.leave.mockClear();

    await socket._handlers.stop_tracking({ orderId: 'o' });
    await socket._handlers.leave_order_chat({ orderId: 'o' });
    await socket._handlers.leave_driver_pool();

    // One shared general budget, already spent.
    expect(socket.leave).not.toHaveBeenCalled();
  });
});

describe('FI-338 — normal use is nowhere near the limit', () => {
  test('opening tracking and chat, then closing both, costs 4 of 120', async () => {
    const io = createMockIo();
    setupSocket(io);
    const socket = await connect(io, { userId: 'user-normal-1', role: 'user' });
    const ORDER = '33333333-3333-4333-8333-333333333333';
    pool.query.mockResolvedValue({ rows: [{ user_id: 'user-normal-1', driver_id: null }] });

    await socket._handlers.track_order({ orderId: ORDER });
    await socket._handlers.join_order_chat({ orderId: ORDER });
    await socket._handlers.stop_tracking({ orderId: ORDER });
    await socket._handlers.leave_order_chat({ orderId: ORDER });

    // All four were served: a customer switching screens repeatedly, or a
    // flaky connection reconnecting, has plenty of headroom.
    expect(socket.join).toHaveBeenCalledWith(`order:${ORDER}`);
    expect(socket.leave).toHaveBeenCalledWith(`chat:${ORDER}`);
  });
});
