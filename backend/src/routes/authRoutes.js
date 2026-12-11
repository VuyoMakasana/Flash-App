// backend/src/routes/authRoutes.js
// FULL REPLACEMENT FILE — adds forgot/reset password and email verify routes.
'use strict';

const express = require('express');
const { requireFeature } = require('../middleware/requireFeature');
const router  = express.Router();
const { body } = require('express-validator');
const AuthController = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');

// All auth routes get the strict rate limiter (10 per 15 min) from ONE place:
// server.js's app.use("/api/auth/", authLimiter). It used to be mounted here
// as well, so every request counted twice and customers got 5 attempts, not
// 10 (FI-087, #89).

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
  AuthController.registerUser
);
router.post('/user/login',
  [body('email').isEmail().normalizeEmail(), body('password').notEmpty()],
  AuthController.loginUser
);
router.post('/user/apple',  [body('identityToken').notEmpty()], AuthController.appleSignInUser);
router.post('/user/google', [body('idToken').notEmpty()],       AuthController.googleSignInUser);
router.post('/user/accept-terms', authenticate, AuthController.acceptTerms);

// ── Email Verification ─────────────────────────────────────────────────────
// POST /api/auth/user/verify-email   { token: "..." }
// POST /api/auth/user/resend-verification   { email: "..." }
router.post('/user/verify-email',
  [body('token').notEmpty()],
  AuthController.verifyEmail
);
router.post('/user/resend-verification',
  [body('email').isEmail().normalizeEmail()],
  AuthController.resendVerificationEmail
);

// ── Password Reset ─────────────────────────────────────────────────────────
// POST /api/auth/user/forgot-password   { email: "..." }
// POST /api/auth/user/reset-password    { token: "...", newPassword: "..." }
router.post('/user/forgot-password',
  [body('email').isEmail().normalizeEmail()],
  AuthController.forgotPassword
);
router.post('/user/reset-password',
  [body('token').notEmpty(), body('newPassword').isLength({ min: 10 })],
  AuthController.resetPassword
);

// ── Driver Registration & Login ────────────────────────────────────────────
router.post('/driver/register',
  requireFeature('signups'), // kill switch (L0.5b)
  [body('name').trim().notEmpty(), body('email').isEmail().normalizeEmail(), body('password').isLength({ min: 10 }), body('phone').notEmpty(), dateOfBirthValidator],
  AuthController.registerDriver
);
router.post('/driver/login',
  [body('email').isEmail().normalizeEmail(), body('password').notEmpty()],
  AuthController.loginDriver
);
router.post('/driver/apple',  [body('identityToken').notEmpty()], AuthController.appleSignInDriver);
router.post('/driver/google', [body('idToken').notEmpty()],       AuthController.googleSignInDriver);
router.post('/driver/accept-terms', authenticate, AuthController.acceptTermsDriver);

// Driver password reset (G-B). Same validation as the customer routes above;
// the driver link lives in its own table, so the two can never cross.
// POST /api/auth/driver/forgot-password   { email: "..." }
// POST /api/auth/driver/reset-password    { token: "...", newPassword: "..." }
router.post('/driver/forgot-password',
  [body('email').isEmail().normalizeEmail()],
  AuthController.forgotPasswordDriver
);
router.post('/driver/reset-password',
  [body('token').notEmpty(), body('newPassword').isLength({ min: 10 })],
  AuthController.resetPasswordDriver
);

// ── Token Management ──────────────────────────────────────────────────────
router.post('/refresh', [body('refreshToken').notEmpty()], AuthController.refreshToken);
router.post('/logout',  AuthController.logout);

module.exports = router;
