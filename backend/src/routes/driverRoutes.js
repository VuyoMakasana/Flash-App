const express = require("express");
const router = express.Router();
const multer = require("multer");
const {
  authenticate,
  requireRole,
  requireApprovedDriver,
} = require("../middleware/auth");
const { locationLimiter } = require("../middleware/rateLimiter");
const { requireFeature } = require("../middleware/requireFeature");
const { body } = require("express-validator");
const { validate, validateId, UUID_RE } = require("../middleware/validation");
const DriverController = require("../controllers/driverController");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ["application/pdf", "image/jpeg", "image/png", "image/jpg"];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only PDF, JPG, and PNG files are allowed"));
    }
  },
});

// Package-protection pickup/drop-off photos — images only, no PDF.
const uploadPhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/jpg"];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG and PNG photos are allowed"));
    }
  },
});

router.get(
  "/me",
  authenticate,
  requireRole("driver"),
  DriverController.getProfile,
);
router.put(
  "/me",
  authenticate,
  requireRole("driver"),
  DriverController.updateProfile,
);
// Legal/compliance: driverApi.driver.updateProfile({ delete_account: true })
// previously called this route with a body field the backend never read —
// a dead no-op. Apple/Google App Store review requires a real in-app
// self-service deletion path, not just an email process.
router.delete(
  "/account",
  authenticate,
  requireRole("driver"),
  DriverController.deleteAccount,
);
router.post(
  "/documents/upload",
  authenticate,
  requireRole("driver"),
  upload.single("document"),
  DriverController.uploadDocument,
);
router.post(
  "/online",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  DriverController.setOnlineStatus,
);
// FI-331: the route had no validation at all, and the controller's only
// check was `if (!lat || !lng)` -- no type check, no range check, and falsy
// for a genuine 0. isFloat accepts a real 0 and numeric strings, and rejects
// NaN, Infinity, non-numeric strings and anything off the globe. The
// controller keeps its own check through isValidCoordinate() so it is still
// correct if it is ever reached another way.
router.post(
  "/location",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  locationLimiter,
  validate([
    body("lat")
      .isFloat({ min: -90, max: 90 })
      .withMessage("lat must be a number between -90 and 90"),
    body("lng")
      .isFloat({ min: -180, max: 180 })
      .withMessage("lng must be a number between -180 and 180"),
    // FI-364: orderId went straight into Driver.updateLocation's
    // `SELECT 1 FROM orders WHERE id=$1` against a uuid column, so a
    // malformed value raised pg 22P02 and answered 500. Same class as
    // FI-355 one layer up, and the same UUID_RE rather than a second copy
    // of the pattern.
    //
    // optional({ values: "null" }) means absent OR explicitly null is fine
    // (verified in the installed express-validator 7.3.2: context.js maps
    // 'null' to `value != null`). Both driver-app callers send
    // `orderId: undefined`, which JSON.stringify drops from the body
    // entirely, so no live client changes behaviour. An empty string is NOT
    // treated as absent and is now refused -- which is correct: '' was one
    // of the values that reached the uuid query.
    body("orderId")
      .optional({ values: "null" })
      .matches(UUID_RE)
      .withMessage("orderId must be a valid order id"),
  ]),
  DriverController.updateLocation,
);
router.get(
  "/available-orders",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  DriverController.getAvailableOrders,
);
router.post(
  "/orders/:orderId/accept",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  validateId,
  DriverController.acceptOrder,
);
router.post(
  "/orders/:orderId/cancel",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  validateId,
  DriverController.cancelAssignedOrder,
);
// Package protection: a photo is required to advance past these two
// points — the upload and the status transition happen together in one
// call, matching a real one-tap driver flow rather than a separate
// "upload, then advance" pair of steps.
router.post(
  "/orders/:orderId/pickup-photo",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  validateId,
  uploadPhoto.single("photo"),
  DriverController.submitPickupPhoto,
);
router.post(
  "/orders/:orderId/dropoff-photo",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  validateId,
  uploadPhoto.single("photo"),
  DriverController.submitDropoffPhoto,
);
router.get(
  "/earnings",
  authenticate,
  requireRole("driver"),
  // FI-025 (#54): onboarding drivers can sign in now; this stays approved-only.
  requireApprovedDriver,
  DriverController.getEarnings,
);
router.get(
  "/wallet",
  authenticate,
  requireRole("driver"),
  // FI-025 (#54): onboarding drivers can sign in now; this stays approved-only.
  requireApprovedDriver,
  DriverController.getWallet,
);
// Driver withdrawals are permanently off for launch (founder decision,
// 2026-11-21; L0.4 #82). This used to create a payout request and
// immediately start a live Paystack transfer. It now refuses before any
// database write or Paystack call. Earnings are paid out automatically by
// L3's nightly transfer, which reuses PayoutService.
router.post(
  "/wallet/payout-request",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  DriverController.refuseWithdrawal,
);
router.get(
  "/active-order",
  authenticate,
  requireRole("driver"),
  // FI-025 (#54): onboarding drivers can sign in now; this stays approved-only.
  requireApprovedDriver,
  DriverController.getActiveOrder,
);
// SECURITY FIX: this had no auth middleware at all — unlike every other
// route in this file — so anyone, unauthenticated, could pull every online
// driver's real name, vehicle plate, and profile photo, plus a live
// distance_km computed against any attacker-supplied lat/lng (real
// haversine, Driver.getNearby). Querying from 3+ points lets an attacker
// triangulate a specific driver's live location with zero login required.
// Only called from CheckoutScreen.js, where the user is already
// authenticated, so this closes the hole with no client-side impact.
router.get(
  "/nearby",
  authenticate,
  requireRole("user"),
  DriverController.getNearbyDrivers,
);

// Real-time checkout-time driver-availability check (audit §2.6) -- a
// boolean-only signal (no names/locations/PII), safe for the checkout
// screen to poll right before payment, unlike /nearby.
router.get(
  "/availability",
  authenticate,
  requireRole("user"),
  DriverController.getAvailability,
);

// ── Bank Account / Payout setup ────────────────────────────────────────────
// Drivers must register a bank account before they can request payouts.
router.get(
  "/bank/supported-banks",
  authenticate,
  requireRole("driver"),
  DriverController.getSupportedBanks,
);
// BOTH OF THESE ARE BEHIND driver_payouts (founder decision, 2026-12-27,
// Stage 0 PR 6), which is OFF in production.
//
// WHY, now. Until this PR, paystackService.getBankList() asked Paystack for
// "south_africa" with an underscore, which answers 200 with an EMPTY list --
// so the driver app's bank dropdown has always been empty and no driver could
// finish bank setup. PR 6 fixes that one character, and fixing it would have
// turned a UI-blocked path into a working one: /bank/save calls
// createTransferRecipient, which on production's LIVE key creates a REAL
// Paystack transfer recipient against a real bank account, while payouts are
// switched off and FI-376 (this table still stores the FULL account number)
// is unfixed. The switch keeps the driver side exactly as it is today.
//
// /bank/verify is gated too, though it has never worked in South Africa:
// /bank/resolve answers "valid currencies: NGN, USD, GHS, KES" for every ZA
// request (FI-377).
router.post(
  "/bank/verify",
  authenticate,
  requireRole("driver"),
  // Review of #110: resolves an account holder's name through Paystack, so
  // approved drivers only (the app offers bank setup only once approved).
  requireApprovedDriver,
  requireFeature("driver_payouts"),
  DriverController.verifyBankAccount,
);
router.post(
  "/bank/save",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  requireFeature("driver_payouts"),
  DriverController.saveBankAccount,
);
router.get(
  "/bank/account",
  authenticate,
  requireRole("driver"),
  requireApprovedDriver,
  DriverController.getBankAccount,
);

// FIX 6: New route to save driver push token. G-C: the validating handler
// (Expo token format; moves the token off any other driver account).
router.post(
  "/push-token",
  authenticate,
  requireRole("driver"),
  DriverController.registerPushToken,
);

module.exports = router;
