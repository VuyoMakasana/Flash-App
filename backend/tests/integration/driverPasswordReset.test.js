'use strict';
/**
 * tests/integration/driverPasswordReset.test.js — G-B (plan G2 / D1)
 *
 * Against a REAL local Postgres with v48 applied (npm run test:db:migrate):
 *   - the table's shape: RLS on, token_hash must be 64 lowercase hex,
 *     unique, rows go with their driver (ON DELETE CASCADE);
 *   - the full flow through the controllers: forgot-password (generic
 *     answer, one hashed row) -> reset -> the driver's bcrypt hash changes,
 *     driver refresh tokens are revoked, a customer refresh token with the
 *     same id is not;
 *   - an unknown email: generic answer, no row, no email;
 *   - expired and used links are refused;
 *   - cross-account-type: a customer password_reset token is refused by the
 *     driver reset, and a driver token by the customer reset;
 *   - two resets racing with one link: exactly one wins.
 * The rate limit is covered on the real Express app in
 * tests/unit/driverPasswordReset.test.js.
 *
 * Email is a stub that counts calls. Every row is tagged and deleted in
 * afterAll. Skipped when DATABASE_URL is not set (tests/setup/testEnv.js
 * refuses anything that is not a local database).
 */
const crypto = require('crypto');

function mockStubModule() {
  const fns = {};
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then' || prop === '__esModule') return undefined;
      if (!fns[prop]) fns[prop] = jest.fn().mockResolvedValue();
      return fns[prop];
    },
  });
}
jest.mock('../../src/services/emailService', () => mockStubModule());

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('driver password reset (real database)', () => {
  let pool;
  let bcrypt;
  let AuthController;
  let service;
  let emailService;

  const tag = `gb-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const driverEmail = `${tag}-driver@example.test`;
  const userEmail = `${tag}-user@example.test`;
  let driverId;
  let userId;
  const NEW_PW = 'brand-new-driver-pw';

  const sha = (v) => crypto.createHash('sha256').update(v, 'utf8').digest('hex');

  function call(handler, body) {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (b) => { res.body = b; return res; };
    return handler({ body }, res).then(() => res);
  }

  const driverHash = async () =>
    (await pool.query('SELECT password_hash FROM drivers WHERE id = $1', [driverId])).rows[0].password_hash;
  const userHash = async () =>
    (await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId])).rows[0].password_hash;
  const tokenRows = async () =>
    (await pool.query('SELECT * FROM driver_password_reset_tokens WHERE driver_id = $1', [driverId])).rows;

  async function insertDriverToken({ expiresInSec = 3600, used = false } = {}) {
    const token = crypto.randomBytes(48).toString('hex');
    await pool.query(
      `INSERT INTO driver_password_reset_tokens (driver_id, token_hash, expires_at, used_at)
       VALUES ($1, $2, NOW() + make_interval(secs => $3), CASE WHEN $4 THEN NOW() END)`,
      [driverId, sha(token), expiresInSec, used],
    );
    return token;
  }

  async function seedSessions() {
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])', [[driverId, userId]]);
    await pool.query(
      `INSERT INTO refresh_tokens (user_id, role, token, expires_at) VALUES
         ($1, 'driver', $3, NOW() + interval '7 days'),
         ($1, 'driver', $4, NOW() + interval '7 days'),
         ($1, 'user',   $5, NOW() + interval '7 days'),
         ($2, 'user',   $6, NOW() + interval '7 days')`,
      [driverId, userId, `${tag}-r1`, `${tag}-r2`, `${tag}-r3`, `${tag}-r4`],
    );
  }
  const liveSessions = async (id, role) =>
    Number((await pool.query(
      'SELECT count(*) FROM refresh_tokens WHERE user_id = $1 AND role = $2 AND revoked_at IS NULL',
      [id, role],
    )).rows[0].count);

  beforeAll(async () => {
    pool = require('../../src/config/database');
    bcrypt = require('bcryptjs');
    AuthController = require('../../src/controllers/authController');
    service = require('../../src/services/driverPasswordResetService');
    emailService = require('../../src/services/emailService');

    driverId = (await pool.query(
      `INSERT INTO drivers (name, email, password_hash) VALUES ($1, $2, 'old-driver-hash') RETURNING id`,
      [`${tag} driver`, driverEmail],
    )).rows[0].id;
    userId = (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'old-user-hash') RETURNING id`,
      [`${tag} user`, userEmail],
    )).rows[0].id;
  });

  beforeEach(async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    emailService.sendDriverPasswordResetEmail.mockClear();
    emailService.sendPasswordResetEmail.mockClear();
    await pool.query('DELETE FROM driver_password_reset_tokens WHERE driver_id = $1', [driverId]);
    await pool.query('DELETE FROM email_tokens WHERE user_id = $1', [userId]);
    await pool.query(`UPDATE drivers SET password_hash = 'old-driver-hash' WHERE id = $1`, [driverId]);
    await pool.query(`UPDATE users SET password_hash = 'old-user-hash' WHERE id = $1`, [userId]);
    await seedSessions();
  });
  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])', [[driverId, userId].filter(Boolean)]);
    await pool.query('DELETE FROM email_tokens WHERE user_id = $1', [userId]);
    if (driverId) await pool.query('DELETE FROM drivers WHERE id = $1', [driverId]); // cascades the tokens
    if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });

  // ── The table (v48) ───────────────────────────────────────────────────────

  test('v48 is applied: RLS on, no policies, ledger row present', async () => {
    const { rows } = await pool.query(
      `SELECT c.relrowsecurity,
              (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies
         FROM pg_class c WHERE c.oid = 'public.driver_password_reset_tokens'::regclass`,
    );
    expect(rows[0]).toEqual({ relrowsecurity: true, policies: 0 });
    const ledger = await pool.query(`SELECT sha256 FROM schema_migrations_ledger WHERE version = 'v48'`);
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('token_hash must be 64 lowercase hex characters, and unique', async () => {
    await expect(pool.query(
      `INSERT INTO driver_password_reset_tokens (driver_id, token_hash, expires_at) VALUES ($1, $2, NOW())`,
      [driverId, crypto.randomBytes(48).toString('hex')], // a raw token, not a hash
    )).rejects.toThrow(/driver_password_reset_tokens_token_hash_check/);
    const h = sha('x');
    await pool.query(`INSERT INTO driver_password_reset_tokens (driver_id, token_hash, expires_at) VALUES ($1, $2, NOW())`, [driverId, h]);
    await expect(pool.query(
      `INSERT INTO driver_password_reset_tokens (driver_id, token_hash, expires_at) VALUES ($1, $2, NOW())`,
      [driverId, h],
    )).rejects.toThrow(/driver_password_reset_tokens_token_hash_key/);
  });

  test('a token row goes when its driver is deleted', async () => {
    const otherId = (await pool.query(
      `INSERT INTO drivers (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [`${tag} other`, `${tag}-other@example.test`],
    )).rows[0].id;
    await pool.query(`INSERT INTO driver_password_reset_tokens (driver_id, token_hash, expires_at) VALUES ($1, $2, NOW())`, [otherId, sha(tag)]);
    await pool.query('DELETE FROM drivers WHERE id = $1', [otherId]);
    const left = await pool.query('SELECT 1 FROM driver_password_reset_tokens WHERE driver_id = $1', [otherId]);
    expect(left.rows).toHaveLength(0);
  });

  // ── The flow ──────────────────────────────────────────────────────────────

  test('full flow: forgot -> one hashed link -> reset -> new password, driver sessions revoked', async () => {
    const f = await call(AuthController.forgotPasswordDriver, { email: driverEmail });
    expect(f.statusCode).toBe(200);
    expect(f.body).toEqual({ success: true });
    expect(emailService.sendDriverPasswordResetEmail).toHaveBeenCalledTimes(1);
    const [to, token] = emailService.sendDriverPasswordResetEmail.mock.calls[0];
    expect(to).toBe(driverEmail);
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(sha(token));
    expect(JSON.stringify(rows)).not.toContain(token);

    const r = await call(AuthController.resetPasswordDriver, { token, newPassword: NEW_PW });
    expect(r.statusCode).toBe(200);
    expect(r.body).toEqual({ success: true, message: 'Password updated. Please log in with your new password.' });
    expect(await bcrypt.compare(NEW_PW, await driverHash())).toBe(true);
    expect(await liveSessions(driverId, 'driver')).toBe(0);
    expect(await liveSessions(driverId, 'user')).toBe(1); // role filter
    expect(await liveSessions(userId, 'user')).toBe(1);
    expect((await tokenRows())[0].used_at).not.toBeNull();

    // The same link again: refused, nothing changes.
    const again = await call(AuthController.resetPasswordDriver, { token, newPassword: 'another-new-password' });
    expect(again.statusCode).toBe(400);
    expect(await bcrypt.compare(NEW_PW, await driverHash())).toBe(true);
  }, 30000);

  test('an unknown email: the same answer, no row, no email', async () => {
    const f = await call(AuthController.forgotPasswordDriver, { email: `${tag}-nobody@example.test` });
    expect(f.statusCode).toBe(200);
    expect(f.body).toEqual({ success: true });
    expect(emailService.sendDriverPasswordResetEmail).not.toHaveBeenCalled();
    const n = await pool.query(`SELECT count(*)::int AS n FROM driver_password_reset_tokens WHERE created_at > NOW() - interval '1 minute' AND driver_id = $1`, [driverId]);
    expect(n.rows[0].n).toBe(0);
  });

  test('a customer email is unknown to the driver route', async () => {
    const f = await call(AuthController.forgotPasswordDriver, { email: userEmail });
    expect(f.body).toEqual({ success: true });
    expect(emailService.sendDriverPasswordResetEmail).not.toHaveBeenCalled();
    expect(emailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    const e = await pool.query('SELECT count(*)::int AS n FROM email_tokens WHERE user_id = $1', [userId]);
    expect(e.rows[0].n).toBe(0);
  });

  test('a second request replaces the first link', async () => {
    await call(AuthController.forgotPasswordDriver, { email: driverEmail });
    await call(AuthController.forgotPasswordDriver, { email: driverEmail });
    const [first, second] = emailService.sendDriverPasswordResetEmail.mock.calls.map((c) => c[1]);
    expect(await tokenRows()).toHaveLength(1);
    expect(await service.getTokenState(first)).toBe('invalid');
    expect(await service.getTokenState(second)).toBe('valid');
  });

  test('an expired link is refused', async () => {
    const token = await insertDriverToken({ expiresInSec: -5 });
    expect(await service.getTokenState(token)).toBe('expired');
    const r = await call(AuthController.resetPasswordDriver, { token, newPassword: NEW_PW });
    expect(r.statusCode).toBe(400);
    expect(await driverHash()).toBe('old-driver-hash');
    expect(await liveSessions(driverId, 'driver')).toBe(2);
  });

  test('a used link is refused', async () => {
    const token = await insertDriverToken({ used: true });
    expect(await service.getTokenState(token)).toBe('used');
    const r = await call(AuthController.resetPasswordDriver, { token, newPassword: NEW_PW });
    expect(r.statusCode).toBe(400);
    expect(await driverHash()).toBe('old-driver-hash');
  });

  // ── Cross-account-type ────────────────────────────────────────────────────

  test('a customer reset token is refused by the driver reset; the customer link stays unused', async () => {
    const customerToken = crypto.randomBytes(48).toString('hex');
    await pool.query(
      `INSERT INTO email_tokens (user_id, token, type, expires_at) VALUES ($1, $2, 'password_reset', NOW() + interval '1 hour')`,
      [userId, customerToken],
    );
    const r = await call(AuthController.resetPasswordDriver, { token: customerToken, newPassword: NEW_PW });
    expect(r.statusCode).toBe(400);
    expect(await driverHash()).toBe('old-driver-hash');
    expect(await userHash()).toBe('old-user-hash');
    const t = await pool.query('SELECT used_at FROM email_tokens WHERE token = $1', [customerToken]);
    expect(t.rows[0].used_at).toBeNull();
  });

  test('a driver reset token is refused by the customer reset; the driver link stays unused', async () => {
    const token = await insertDriverToken();
    const r = await call(AuthController.resetPassword, { token, newPassword: NEW_PW });
    expect(r.statusCode).toBe(400);
    expect(await userHash()).toBe('old-user-hash');
    expect(await driverHash()).toBe('old-driver-hash');
    expect(await service.getTokenState(token)).toBe('valid');
  });

  // ── Race ──────────────────────────────────────────────────────────────────

  test('two resets racing with one link: exactly one succeeds', async () => {
    const token = await insertDriverToken();
    const results = await Promise.all([
      service.resetDriverPasswordWithToken(token, 'racer-one-password'),
      service.resetDriverPasswordWithToken(token, 'racer-two-password'),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.filter((x) => !x.ok)[0].state).toBe('used');
    const h = await driverHash();
    const winner = results[0].ok ? 'racer-one-password' : 'racer-two-password';
    expect(await bcrypt.compare(winner, h)).toBe(true);
  }, 30000);
});
