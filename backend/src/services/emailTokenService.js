'use strict';

// Customer email links: email verification and password reset.
//
// One place that reads and spends email_tokens rows, used by both the JSON
// API (authController.verifyEmail / resetPassword, called by the app) and the
// HTML pages the email buttons open (routes/emailLinkPages.js). The pages
// need to tell an expired link from a used or unknown one, so the lookup
// returns a state instead of a yes/no.
//
// Spending a token is a single conditional UPDATE ... WHERE used_at IS NULL
// inside the same transaction as the change it authorises, so two requests
// with the same link can never both succeed.

const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const { clearSignInLock } = require('../middleware/rateLimiter');

const TOKEN_TYPES = Object.freeze({
  EMAIL_VERIFICATION: 'email_verification',
  PASSWORD_RESET: 'password_reset',
});

const TOKEN_STATES = Object.freeze({
  VALID: 'valid',
  EXPIRED: 'expired',
  USED: 'used',
  INVALID: 'invalid',
});

// Same rule as POST /api/auth/user/reset-password and registration.
const MIN_PASSWORD_LENGTH = 10;

// email_tokens.token is VARCHAR(128). Anything else (missing, an array from
// ?token=a&token=b, too long) can't be a real token, so it never reaches SQL.
function isTokenShaped(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= 128;
}

async function getTokenState(token, type) {
  if (!isTokenShaped(token)) return TOKEN_STATES.INVALID;
  const { rows } = await pool.query(
    `SELECT used_at, (expires_at <= NOW()) AS expired
       FROM email_tokens
      WHERE token = $1 AND type = $2
      LIMIT 1`,
    [token, type],
  );
  if (!rows.length) return TOKEN_STATES.INVALID;
  if (rows[0].used_at) return TOKEN_STATES.USED;
  if (rows[0].expired) return TOKEN_STATES.EXPIRED;
  return TOKEN_STATES.VALID;
}

// Marks the token used and runs apply(client, userId) in one transaction.
// Returns { ok: true } or { ok: false, state } when the token could not be
// spent (already used, expired or unknown by the time we got here).
async function spendToken(token, type, apply) {
  if (!isTokenShaped(token)) return { ok: false, state: TOKEN_STATES.INVALID };
  const client = await pool.connect();
  let spent = false;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE email_tokens
          SET used_at = NOW()
        WHERE token = $1 AND type = $2
          AND used_at IS NULL AND expires_at > NOW()
        RETURNING user_id`,
      [token, type],
    );
    if (rows.length) {
      await apply(client, rows[0].user_id);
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
  if (spent) return { ok: true };
  return { ok: false, state: await getTokenState(token, type) };
}

async function verifyEmailWithToken(token) {
  return spendToken(token, TOKEN_TYPES.EMAIL_VERIFICATION, (client, userId) =>
    client.query(
      `UPDATE users SET email_verified = true, email_verified_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [userId],
    ));
}

// Returns '' when the new password is acceptable, else a message for the
// customer. confirmation is only checked when given (the API has no confirm
// field; the page does).
function newPasswordProblem(newPassword, confirmation) {
  if (typeof newPassword !== 'string' || !newPassword) return 'Enter a new password.';
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return `Your password needs at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (confirmation !== undefined && confirmation !== newPassword) {
    return "The two passwords don't match. Type the same password in both boxes.";
  }
  return '';
}

// Checks the token first (cheap), then hashes, then spends the token. The
// hash is done outside the transaction so no row is locked while bcrypt runs.
async function resetPasswordWithToken(token, newPassword) {
  const state = await getTokenState(token, TOKEN_TYPES.PASSWORD_RESET);
  if (state !== TOKEN_STATES.VALID) return { ok: false, state };

  const hash = await bcrypt.hash(newPassword, 12);
  let email = null;
  const result = await spendToken(token, TOKEN_TYPES.PASSWORD_RESET, async (client, userId) => {
    const { rows } = await client.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2 RETURNING email`,
      [hash, userId],
    );
    email = rows[0] ? rows[0].email : null;
    // Sign the customer out on every device.
    await client.query(
      `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
  });
  // C1b (FI-251): after the commit, the new password must not wait out a
  // sign-in lock someone else caused.
  if (result.ok && email) await clearSignInLock('user', email);
  return result;
}

module.exports = {
  TOKEN_TYPES,
  TOKEN_STATES,
  MIN_PASSWORD_LENGTH,
  getTokenState,
  verifyEmailWithToken,
  resetPasswordWithToken,
  newPasswordProblem,
};
