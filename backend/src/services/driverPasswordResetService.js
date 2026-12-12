'use strict';

// Driver password reset links (G-B, plan G2 / D1).
//
// Drivers have their own table, driver_password_reset_tokens (v48), separate
// from the customers' email_tokens, so a customer link can never reset a
// driver and a driver link can never reset a customer.
//
// Only the sha256 of a token is stored. The raw token exists in the email and
// in the request that spends it, never in the database or the logs. Tokens
// are 48 random bytes, so a plain sha256 can't be reversed.
//
// Spending a token is a single conditional UPDATE ... WHERE used_at IS NULL
// AND expires_at > NOW() inside the same transaction as the password change,
// so two requests with the same link can never both succeed (same pattern as
// emailTokenService.spendToken).

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const { TOKEN_STATES } = require('./emailTokenService');
const { clearSignInLock } = require('../middleware/rateLimiter');

const TOKEN_BYTES = 48;
const TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour, as the customer link

// A real token is exactly 96 lowercase hex characters (48 bytes). Anything
// else (missing, an array from ?token=a&token=b, a customer token of another
// shape, junk) can't be one, so it is refused before any hashing or SQL.
const TOKEN_PATTERN = /^[0-9a-f]{96}$/;

function isTokenShaped(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

// Creates a fresh link for the driver, replacing any older ones (only the
// newest emailed link works). Returns the raw token for the email; it is not
// stored anywhere.
async function issueResetToken(driverId) {
  const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'DELETE FROM driver_password_reset_tokens WHERE driver_id = $1',
      [driverId],
    );
    await client.query(
      `INSERT INTO driver_password_reset_tokens (driver_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [driverId, hashToken(token), expiresAt],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return token;
}

async function getTokenState(token) {
  if (!isTokenShaped(token)) return TOKEN_STATES.INVALID;
  const { rows } = await pool.query(
    `SELECT used_at, (expires_at <= NOW()) AS expired
       FROM driver_password_reset_tokens
      WHERE token_hash = $1
      LIMIT 1`,
    [hashToken(token)],
  );
  if (!rows.length) return TOKEN_STATES.INVALID;
  if (rows[0].used_at) return TOKEN_STATES.USED;
  if (rows[0].expired) return TOKEN_STATES.EXPIRED;
  return TOKEN_STATES.VALID;
}

// Checks the token first (cheap), then hashes the password, then spends the
// token. The bcrypt hash is done outside the transaction so no row is locked
// while it runs. Returns { ok: true } or { ok: false, state }.
async function resetDriverPasswordWithToken(token, newPassword) {
  const state = await getTokenState(token);
  if (state !== TOKEN_STATES.VALID) return { ok: false, state };

  const passwordHash = await bcrypt.hash(newPassword, 12);
  const client = await pool.connect();
  let spent = false;
  let email = null;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE driver_password_reset_tokens
          SET used_at = NOW()
        WHERE token_hash = $1
          AND used_at IS NULL AND expires_at > NOW()
        RETURNING driver_id`,
      [hashToken(token)],
    );
    if (rows.length) {
      const driverId = rows[0].driver_id;
      const updated = await client.query(
        'UPDATE drivers SET password_hash = $1, updated_at = NOW() WHERE id = $2 RETURNING email',
        [passwordHash, driverId],
      );
      email = updated.rows[0] ? updated.rows[0].email : null;
      // Sign the driver out on every device. Only driver sessions: user_id
      // has no foreign key, so the role filter keeps a customer session that
      // happened to share the id untouched.
      await client.query(
        `UPDATE refresh_tokens SET revoked_at = NOW()
          WHERE user_id = $1 AND role = 'driver' AND revoked_at IS NULL`,
        [driverId],
      );
      await client.query('COMMIT');
      spent = true;
    } else {
      await client.query('ROLLBACK');
    }
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  if (spent) {
    // C1b (FI-251): the new password must not wait out a sign-in lock.
    if (email) await clearSignInLock('driver', email);
    return { ok: true };
  }
  return { ok: false, state: await getTokenState(token) };
}

module.exports = {
  TOKEN_TTL_MS,
  isTokenShaped,
  hashToken,
  issueResetToken,
  getTokenState,
  resetDriverPasswordWithToken,
};
