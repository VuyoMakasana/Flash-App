const crypto = require("crypto");
const db = require("../config/database");

const OTP_LENGTH = 6;
const OTP_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;

// H13 FIX: previously fell back to JWT_SECRET (coupling two independent
// security domains — rotating JWT_SECRET after a compromise would silently
// change cash-OTP verification too) or, worse, a hardcoded string literal
// visible to anyone who reads this file, which would let them forge valid
// cash-collection OTPs. Mirrors paymentCrypto.js's PAYMENT_METHOD_ENCRYPTION_KEY
// pattern: required independently in production, dev-only fallback with a
// loud warning.
function otpSecret() {
  const secret = process.env.CASH_OTP_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "CASH_OTP_SECRET environment variable is required in production. " +
        "Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
      );
    }
    console.warn(
      "[cashOtpService] CASH_OTP_SECRET not set — using insecure dev fallback. " +
      "Set this variable before going to production.",
    );
    return "flash-cash-otp-dev-only-fallback";
  }
  return secret;
}

function createOtpCode() {
  const min = 10 ** (OTP_LENGTH - 1);
  const max = (10 ** OTP_LENGTH) - 1;
  return String(crypto.randomInt(min, max + 1));
}

function hashOtp(orderId, otp) {
  return crypto
    .createHmac("sha256", otpSecret())
    .update(`${orderId}:${otp}`)
    .digest("hex");
}

async function generateOtp(orderId) {
  const otp = createOtpCode();
  const otpHash = hashOtp(orderId, otp);

  // cash_otp_plain is stored alongside the hash, time-boxed by the same
  // cash_otp_expires_at and cleared on verification/expiry, so the customer
  // can fetch and view their code on demand — the hash alone is one-way and
  // can't be turned back into the original digits for display.
  const result = await db.query(
    `UPDATE orders
     SET cash_otp_hash = $2,
         cash_otp_plain = $3,
         cash_otp_expires_at = NOW() + INTERVAL '${OTP_TTL_MINUTES} minutes',
         cash_otp_sent_at = NOW(),
         cash_otp_verified_at = NULL,
         cash_otp_attempts = 0,
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, user_id, status, payment_method, payment_status, driver_id, cash_otp_expires_at`,
    [orderId, otpHash, otp],
  );

  if (!result.rows.length) {
    throw new Error("Order not found");
  }

  return {
    otp,
    order: result.rows[0],
  };
}

// Fetch the plaintext code for the customer-facing "view your code" screen.
// Mirrors checkOtpInTransaction's own expiry check so a stale row is never served even
// if it hasn't been cleared yet.
async function getPlainOtp(orderId) {
  const result = await db.query(
    `SELECT cash_otp_plain, cash_otp_expires_at FROM orders WHERE id = $1`,
    [orderId],
  );

  if (!result.rows.length) {
    throw new Error("Order not found");
  }

  const row = result.rows[0];
  if (!row.cash_otp_plain || !row.cash_otp_expires_at) {
    throw new Error("Your driver hasn't asked for your code yet");
  }

  if (new Date(row.cash_otp_expires_at).getTime() < Date.now()) {
    throw new Error("Your code has expired. Ask your driver to send a new one.");
  }

  return { otp: row.cash_otp_plain, expiresAt: row.cash_otp_expires_at };
}

// FI-292: checks a delivery code INSIDE the caller's transaction, which must
// already hold the order row (SELECT ... FOR UPDATE) and must already have
// checked that the caller is the order's driver and that the order is ready
// to complete (paymentController.confirmCashReceived does both first, so a
// stranger can't use up or lock someone else's code, FI-292, and a code is
// never used up on an order that isn't delivered yet, FI-294).
//
// It never throws for a code problem. It returns what happened, and the
// caller decides to COMMIT or ROLLBACK:
//   { status: 'valid' }                        code cleared (one use); the
//                                              caller completes the order in
//                                              the same transaction
//   { status: 'wrong', triesLeft, cancelled }  one wrong try is counted. On the
//                                              MAX_ATTEMPTS-th wrong try the
//                                              code is cancelled (cleared), so
//                                              the driver must send a new one.
//                                              The caller must COMMIT, or the
//                                              count is lost (the old bug: it
//                                              threw and rolled back, so the
//                                              count was always 0).
//   { status: 'missing' }                      no live code (never sent, used,
//                                              or cancelled)
//   { status: 'expired' }                      past cash_otp_expires_at
// 'missing' and 'expired' change nothing.
async function checkOtpInTransaction(client, orderId, otp) {
  const result = await client.query(
    `SELECT cash_otp_hash, cash_otp_expires_at, cash_otp_attempts
     FROM orders
     WHERE id = $1`,
    [orderId],
  );
  const row = result.rows[0];
  if (!row || !row.cash_otp_hash || !row.cash_otp_expires_at) {
    return { status: "missing" };
  }
  // A row locked out before this fix can't exist (the count never persisted),
  // but treat one like a cancelled code rather than letting it be guessed.
  if ((row.cash_otp_attempts || 0) >= MAX_ATTEMPTS) {
    return { status: "missing" };
  }
  if (new Date(row.cash_otp_expires_at).getTime() < Date.now()) {
    return { status: "expired" };
  }

  const candidateHash = hashOtp(orderId, otp);
  const valid = crypto.timingSafeEqual(
    Buffer.from(row.cash_otp_hash, "hex"),
    Buffer.from(candidateHash, "hex"),
  );

  if (!valid) {
    const attempts = (row.cash_otp_attempts || 0) + 1;
    const cancelled = attempts >= MAX_ATTEMPTS;
    await client.query(
      cancelled
        ? `UPDATE orders
           SET cash_otp_attempts = $2,
               cash_otp_hash = NULL,
               cash_otp_plain = NULL,
               cash_otp_expires_at = NULL,
               updated_at = NOW()
           WHERE id = $1`
        : `UPDATE orders
           SET cash_otp_attempts = $2,
               updated_at = NOW()
           WHERE id = $1`,
      [orderId, attempts],
    );
    return { status: "wrong", triesLeft: Math.max(0, MAX_ATTEMPTS - attempts), cancelled };
  }

  await client.query(
    `UPDATE orders
     SET cash_otp_verified_at = NOW(),
         cash_otp_hash = NULL,
         cash_otp_plain = NULL,
         cash_otp_expires_at = NULL,
         cash_otp_attempts = 0,
         updated_at = NOW()
     WHERE id = $1`,
    [orderId],
  );
  return { status: "valid" };
}

module.exports = {
  MAX_ATTEMPTS,
  generateOtp,
  getPlainOtp,
  checkOtpInTransaction,
};
