/**
 * FI-257: every jwt.verify pins HS256 (the algorithm every token this app
 * issues is signed with). Uses the REAL jsonwebtoken, unlike auth.test.js /
 * socketServer.test.js, which mock it and so cannot see algorithm checks.
 *
 * Covered: authenticate (user/driver secret and the admin-secret retry),
 * authenticateStore, and the socket handshake. For each: a genuine HS256
 * token is accepted; "alg: none" and an HS512 token signed with the RIGHT
 * secret are refused; an expired HS256 token still answers TOKEN_EXPIRED.
 */
jest.mock('../../src/config/database');

const jwt = require('jsonwebtoken');
const pool = require('../../src/config/database');

const USER_SECRET  = 'test_user_secret_32_chars_minimum__';
const ADMIN_SECRET = 'test_admin_secret_32_chars_minimum_';
const STORE_SECRET = 'test_store_secret_32_chars_minimum_';

process.env.JWT_SECRET       = USER_SECRET;
process.env.ADMIN_JWT_SECRET = ADMIN_SECRET;
process.env.STORE_JWT_SECRET = STORE_SECRET;

const { authenticate, authenticateStore } = require('../../src/middleware/auth');
const setupSocket = require('../../src/socket/socketServer');

// An unsigned token: header {"alg":"none"}, no signature.
function noneToken(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...payload, iat: Math.floor(Date.now() / 1000) })}.`;
}
const hs256 = (payload, secret, opts = {}) => jwt.sign(payload, secret, { expiresIn: '15m', ...opts });
const hs512 = (payload, secret) => jwt.sign(payload, secret, { algorithm: 'HS512', expiresIn: '15m' });
const expiredHs256 = (payload, secret) =>
  jwt.sign({ ...payload, exp: Math.floor(Date.now() / 1000) - 60 }, secret);

function makeRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

async function runAuthenticate(token) {
  const req = { headers: { authorization: `Bearer ${token}` } };
  const res = makeRes();
  const next = jest.fn();
  await authenticate(req, res, next);
  return { req, res, next };
}

beforeEach(() => {
  jest.clearAllMocks();
  pool.query.mockResolvedValue({ rows: [] });
});

describe('authenticate (customer/driver secret)', () => {
  const payload = { id: 'drv-1', role: 'driver', jti: 'jti-1' };

  test('accepts a genuine HS256 token', async () => {
    const { req, next, res } = await runAuthenticate(hs256(payload, USER_SECRET));
    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.userId).toBe('drv-1');
  });

  test('refuses an "alg: none" token', async () => {
    const { next, res } = await runAuthenticate(noneToken(payload));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('refuses an HS512 token signed with the right secret', async () => {
    const { next, res } = await runAuthenticate(hs512(payload, USER_SECRET));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('an expired genuine HS256 token still answers TOKEN_EXPIRED', async () => {
    const { res } = await runAuthenticate(expiredHs256(payload, USER_SECRET));
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ error: 'TOKEN_EXPIRED' });
  });
});

describe('authenticate (admin secret retry)', () => {
  const payload = { id: 'adm-1', role: 'admin', jti: 'jti-a' };

  test('accepts a genuine HS256 admin token', async () => {
    const { req, next } = await runAuthenticate(hs256(payload, ADMIN_SECRET, { expiresIn: '8h' }));
    expect(next).toHaveBeenCalledWith();
    expect(req.userRole).toBe('admin');
  });

  test('refuses an HS512 admin token signed with the admin secret', async () => {
    const { next, res } = await runAuthenticate(hs512(payload, ADMIN_SECRET));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('refuses an "alg: none" admin token', async () => {
    const { next, res } = await runAuthenticate(noneToken(payload));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

describe('authenticateStore', () => {
  const payload = { id: 'su-1', storeId: 'store-1', role: 'owner', jti: 'jti-s' };

  async function runStore(token) {
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = makeRes();
    const next = jest.fn();
    await authenticateStore(req, res, next);
    return { res, next };
  }

  test('a genuine HS256 store token passes verification (reaches the account check)', async () => {
    const { res } = await runStore(hs256(payload, STORE_SECRET, { expiresIn: '8h' }));
    expect(pool.query).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalledWith({ error: 'Invalid token' });
  });

  test('refuses an HS512 store token signed with the store secret', async () => {
    const { res, next } = await runStore(hs512(payload, STORE_SECRET));
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid token' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('refuses an "alg: none" store token', async () => {
    const { res } = await runStore(noneToken(payload));
    expect(res.json).toHaveBeenCalledWith({ error: 'Invalid token' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('an expired genuine store token still answers TOKEN_EXPIRED', async () => {
    const { res } = await runStore(expiredHs256(payload, STORE_SECRET));
    expect(res.json).toHaveBeenCalledWith({ error: 'TOKEN_EXPIRED' });
  });
});

describe('socket handshake', () => {
  function connect(token) {
    const middlewares = [];
    const io = { use: (fn) => middlewares.push(fn), on: jest.fn(), to: jest.fn(() => ({ emit: jest.fn() })) };
    setupSocket(io);
    const socket = {
      id: `sock-${Math.random()}`,
      handshake: { auth: { token } },
      join: jest.fn(), leave: jest.fn(), emit: jest.fn(), disconnect: jest.fn(), on: jest.fn(),
    };
    return new Promise((resolve) => middlewares[0](socket, (err) => resolve({ err, socket })));
  }

  test('accepts a genuine HS256 token', async () => {
    const { err, socket } = await connect(hs256({ id: 'u1', role: 'user', jti: 'j' }, USER_SECRET));
    expect(err).toBeUndefined();
    expect(socket.userId).toBe('u1');
  });

  test('refuses an HS512 token signed with the right secret', async () => {
    const { err } = await connect(hs512({ id: 'u1', role: 'user' }, USER_SECRET));
    expect(err).toBeInstanceOf(Error);
  });

  test('refuses an "alg: none" token', async () => {
    const { err } = await connect(noneToken({ id: 'u1', role: 'user' }));
    expect(err).toBeInstanceOf(Error);
  });
});
