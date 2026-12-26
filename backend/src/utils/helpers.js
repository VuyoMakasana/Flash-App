const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { getRequired } = require("../config/env");

// ─── TOKEN GENERATION ────────────────────────────────────────────────────────
// Access tokens: 15 minutes. Short-lived so a stolen token expires quickly.
// Refresh tokens: 7 days. Stored in DB, revocable at any time.
const ACCESS_TOKEN_EXPIRY  = "15m";
const REFRESH_TOKEN_EXPIRY = "7d";



const { v4: uuidv4 } = require('uuid');

const generateToken = (id, role, status = null) => {
  const jwtSecret = getRequired('JWT_SECRET', 'auth');

  const payload = {
    id,
    role,
    jti: uuidv4(),
  };

  if (status) {
    payload.status = status;
  }

  return jwt.sign(payload, jwtSecret, {
    expiresIn: ACCESS_TOKEN_EXPIRY,
  });
};



// FI-256: the algorithm customer and driver access tokens are signed with
// (jwt.sign's default for a string secret, used by generateToken above).
// Pinned wherever such a token is checked outside middleware/auth.js, so an
// "alg: none" or other-algorithm token is never accepted there.
const ACCESS_TOKEN_ALGORITHMS = Object.freeze(['HS256']);

// The token's claims when its signature is genuine (JWT_SECRET, HS256),
// otherwise null. Expiry is NOT checked here: callers that care about it
// look at `exp` themselves (logout must still work for a lapsed token).
const verifyAccessTokenSignature = (token) => {
  if (typeof token !== 'string' || !token) return null;
  try {
    const decoded = jwt.verify(token, getRequired('JWT_SECRET', 'auth'), {
      algorithms: [...ACCESS_TOKEN_ALGORITHMS],
      ignoreExpiration: true,
    });
    return decoded && typeof decoded === 'object' ? decoded : null;
  } catch (_) {
    return null;
  }
};

const generateRefreshToken = () => {
  // 48 random bytes = 384 bits of entropy. Impossible to guess.
  return crypto.randomBytes(48).toString("hex");
};

// ─── COMMISSION MATH ─────────────────────────────────────────────────────────
// Flash earns minimum R10, driver earns 75% of delivery fee.
// This is called ONLY server-side. Frontend values are never trusted.
const computeCommission = (deliveryFee) => {
  const fee = parseFloat(deliveryFee) || 0;
  const flashCommission = Math.max(10, Math.round(fee * 0.25 * 100) / 100);
  const driverPayout    = Math.round((fee - flashCommission) * 100) / 100;
  return { flashCommission, driverPayout };
};

// ─── PRODUCT PRICE VALIDATION ────────────────────────────────────────────────
// OPEN_FOLLOWUPS #21. `flash_inventory.price` feeds subtotal → total →
// store_commission, and checkout does NOT re-validate it: for a Flash
// inventory item, Order.create reads the row and trusts it
// (`serverPrice = parseFloat(invRow.rows[0].price)`, Order.js:174-176), which
// is correct because the value is server-owned. validateExternalItemPrice
// guards only the external/partner paths. So the WRITE path is the only place
// a bound can be enforced, and this is it.
//
// Lives here rather than in a controller because three separate write paths
// need it: the store portal's addProduct and updateProduct, and the legacy
// admin REST addProduct. A fourth path — AdminJS's generic new/edit form on
// flash_inventory — writes columns directly and cannot be reached by any
// application validator; that one is covered by migration v40's
// CHECK (price > 0) instead.
//
// Bounds match validateExternalItemPrice's (> 0, <= 100_000) so one business
// rule is applied consistently at every entry point. Deliberately NOT the same
// as v40's constraint: > 0 is an invariant and belongs in the schema, while
// 100_000 is policy and stays here, where changing it is a deploy rather than
// a migration (founder-confirmed).
const MAX_PRODUCT_PRICE = 100000;

// Returns { ok: true, value } or { ok: false, msg }. Callers decide the
// response shape — the store portal answers { errors: [{ path, msg }] }, the
// legacy admin route a single { error }.
const validateProductPrice = (raw) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= MAX_PRODUCT_PRICE
    ? { ok: true, value: Math.round(n * 100) / 100 }
    : { ok: false, msg: `price must be a number greater than 0 and at most ${MAX_PRODUCT_PRICE}` };
};

// cost_price is optional, and >= 0 rather than > 0: genuinely zero-cost stock
// (donated, gifted, promotional) is real, and unlike price it is never charged
// to anyone. null and '' both mean "not recorded".
//
// The distinction matters and was a live bug: addProduct used `cost_price ||
// null`, so a submitted 0 became NULL because 0 is falsy. NULL reads as "cost
// unknown" and 0 as "free to us" — different inputs to any margin figure.
const validateProductCostPrice = (raw) => {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= MAX_PRODUCT_PRICE
    ? { ok: true, value: Math.round(n * 100) / 100 }
    : { ok: false, msg: `cost_price must be a number between 0 and ${MAX_PRODUCT_PRICE}, or empty` };
};

// ─── CURRENCY ────────────────────────────────────────────────────────────────
const formatCurrency = (amount) =>
  new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR", minimumFractionDigits: 2 }).format(amount);

// ─── GEO MATH ────────────────────────────────────────────────────────────────

// FI-331 / FI-355: one coordinate check, shared by the two paths that write a
// driver's position — the REST route (through express-validator) and the
// Socket.IO handler, which cannot use Express middleware at all. That is the
// whole reason this lives here rather than only as a validation chain.
//
// Deliberately NOT geoBoundary's isWithinNelsonMandelaBay(): that is the
// service-area polygon, which a driver legitimately sits outside while in
// transit or at the edge of the area. This is the weaker, always-true check:
// is this a real point on earth at all.
//
// Accepts a genuine 0 (the equator and the prime meridian) and numeric
// strings, which both clients send. Rejects null, undefined, '', NaN,
// Infinity, non-numeric strings and anything out of range. Number(null) and
// Number('') are 0, so those are excluded explicitly before the range test.
const isValidCoordinate = (lat, lng) => {
  const missing = (v) => v === null || v === undefined || v === '';
  if (missing(lat) || missing(lng)) return false;

  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return false;

  return latNum >= -90 && latNum <= 90 && lngNum >= -180 && lngNum <= 180;
};

const calculateDistance = (lat1, lng1, lat2, lng2) => {
  if (!lat1 || !lng1 || !lat2 || !lng2) return null;
  const R    = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a    =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const estimateDeliveryTime = (distanceKm) =>
  Math.max(1, Math.round((distanceKm / 25) * 60));

// ─── ORDER NUMBERS ───────────────────────────────────────────────────────────
const generateOrderNumber = () =>
  `FLASH-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

// ─── UTILS ───────────────────────────────────────────────────────────────────
const sanitizePhoneNumber = (phone) => {
  if (!phone) return null;
  let c = phone.replace(/\D/g, "");
  if (c.startsWith("0")) c = "+27" + c.substring(1);
  return c;
};

const isValidEmail = (email) => /^[^\s@]+@([^\s@]+\.)+[^\s@]+$/.test(email);

const maskData = (data, visibleChars = 4) => {
  if (!data) return null;
  if (data.length <= visibleChars) return "*".repeat(data.length);
  return "*".repeat(data.length - visibleChars) + data.slice(-visibleChars);
};

const deepClone = (obj) => JSON.parse(JSON.stringify(obj));
const sleep     = (ms)  => new Promise((r) => setTimeout(r, ms));

const retry = async (fn, maxRetries = 3, delay = 1000) => {
  let lastError;
  for (let i = 0; i < maxRetries; i++) {
    try { return await fn(); }
    catch (e) { lastError = e; if (i < maxRetries - 1) await sleep(delay * (i + 1)); }
  }
  throw lastError;
};

module.exports = {
  generateToken, generateRefreshToken,
  ACCESS_TOKEN_ALGORITHMS, verifyAccessTokenSignature,
  computeCommission,
  validateProductPrice, validateProductCostPrice, MAX_PRODUCT_PRICE,
  formatCurrency, isValidCoordinate, calculateDistance, estimateDeliveryTime,
  generateOrderNumber, sanitizePhoneNumber, isValidEmail,
  maskData, deepClone, sleep, retry,
  ACCESS_TOKEN_EXPIRY, REFRESH_TOKEN_EXPIRY,
};
