// backend/src/routes/authRoutes.js
// FULL REPLACEMENT FILE — adds forgot/reset password and email verify routes.
'use strict';

const express = require('express');
const { requireFeature } = require('../middleware/requireFeature');
const router  = express.Router();
const { body } = require('express-validator');
const AuthController = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');
const {
  signInIpLimiter,
  userSignInAccountLimiter,
  driverSignInAccountLimiter,
  emailActionIpLimiter,
  userEmailActionAccountLimiter,
  driverEmailActionAccountLimiter,
} = require('../middleware/rateLimiter');

// C1 (founder decision E2): each group of routes has its own limits, set
// here and nowhere else (server.js no longer limits all of /api/auth/; see
// rateLimiter.js for the numbers and why). Each limiter is applied once per
// request (FI-087). The per-account limiters come AFTER the route's
// validators, so they key on the email as normalizeEmail() left it.
//   Sign-in:        signInIpLimiter + the role's per-account limiter
//   Apple / Google: signInIpLimiter (no email to key on)
//   Email-sending and sign-up: emailActionIpLimiter (+ per email for
//                   forgot-password and resend)
//   refresh, logout, accept-terms: no auth limit (general API limit only)

// Both live legal pages (Terms & Privacy) claim a minimum age of 18, but
// nothing enforced it at registration on either app. Shared by user and
// driver registration below — server-side is the only enforcement that
// can't be bypassed by editing the app or calling the API directly.
const dateOfBirthValidator = body('date_of_birth')
  .isISO8601().withMessage('A valid date of birth is required')
  .bail()
  .custom((value) => {
    const dob = new Date(value);
    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const monthDiff = today.getMonth() - dob.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) age--;
    if (age < 18) throw new Error('You must be at least 18 years old to register');
    return true;
  });

// ── User Registration & Login ──────────────────────────────────────────────
router.post('/user/register',
  requireFeature('signups'), // kill switch (L0.5b)
  [body('name').trim().notEmpty(), body('email').isEmail().normalizeEmail(), body('password').isLength({ min: 10 }), dateOfBirthValidator],
  emailActionIpLimiter,
  AuthController.registerUser
);
router.post('/user/login',
  [body('email').isEmail().normalizeEmail(), body('password').notEmpty()],
  signInIpLimiter,
  userSignInAccountLimiter,
  AuthController.loginUser
);
router.post('/user/apple',  [body('identityToken').notEmpty()], signInIpLimiter, AuthController.appleSignInUser);
router.post('/user/google', [body('idToken').notEmpty()],       signInIpLimiter, AuthController.googleSignInUser);
router.post('/user/accept-terms', authenticate, AuthController.acceptTerms);

// ── Email Verification ─────────────────────────────────────────────────────
// POST /api/auth/user/verify-email   { token: "..." }
// POST /api/auth/user/resend-verification   { email: "..." }
router.post('/user/verify-email',
  [body('token').notEmpty()],
  emailActionIpLimiter,
  AuthController.verifyEmail
);
router.post('/user/resend-verification',
  [body('email').isEmail().normalizeEmail()],
  emailActionIpLimiter,
  userEmailActionAccountLimiter,
  AuthController.resendVerificationEmail
);

// ── Password Reset ─────────────────────────────────────────────────────────
// POST /api/auth/user/forgot-password   { email: "..." }
// POST /api/auth/user/reset-password    { token: "...", newPassword: "..." }
router.post('/user/forgot-password',
  [body('email').isEmail().normalizeEmail()],
  emailActionIpLimiter,
  userEmailActionAccountLimiter,
  AuthController.forgotPassword
);
router.post('/user/reset-password',
  [body('token').notEmpty(), body('newPassword').isLength({ min: 10 })],
  emailActionIpLimiter,
  AuthController.resetPassword
);

// ── Driver Registration & Login ────────────────────────────────────────────
router.post('/driver/register',
  requireFeature('signups'), // kill switch (L0.5b)
  [body('name').trim().notEmpty(), body('email').isEmail().normalizeEmail(), body('password').isLength({ min: 10 }), body('phone').notEmpty(), dateOfBirthValidator],
  emailActionIpLimiter,
  AuthController.registerDriver
);
router.post('/driver/login',
  [body('email').isEmail().normalizeEmail(), body('password').notEmpty()],
  signInIpLimiter,
  driverSignInAccountLimiter,
  AuthController.loginDriver
);
router.post('/driver/apple',  [body('identityToken').notEmpty()], signInIpLimiter, AuthController.appleSignInDriver);
router.post('/driver/google', [body('idToken').notEmpty()],       signInIpLimiter, AuthController.googleSignInDriver);
router.post('/driver/accept-terms', authenticate, AuthController.acceptTermsDriver);

// Driver password reset (G-B). Same validation as the customer routes above;
// the driver link lives in its own table, so the two can never cross.
// POST /api/auth/driver/forgot-password   { email: "..." }
// POST /api/auth/driver/reset-password    { token: "...", newPassword: "..." }
router.post('/driver/forgot-password',
  [body('email').isEmail().normalizeEmail()],
  emailActionIpLimiter,
  driverEmailActionAccountLimiter,
  AuthController.forgotPasswordDriver
);
router.post('/driver/reset-password',
  [body('token').notEmpty(), body('newPassword').isLength({ min: 10 })],
  emailActionIpLimiter,
  AuthController.resetPasswordDriver
);

// ── Token Management ──────────────────────────────────────────────────────
// No auth limit (C1): every signed-in phone refreshes about every 15 minutes,
// and a refresh token is a long random secret, so there is nothing to guess.
// The general API limit still applies.
router.post('/refresh', [body('refreshToken').notEmpty()], AuthController.refreshToken);
router.post('/logout',  AuthController.logout);

module.exports = router;
