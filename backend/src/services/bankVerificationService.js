'use strict';

// Driver payout bank-account verification for South Africa (FI-168).
//
// Paystack's GET /bank/resolve (what this used before) only works for Nigeria
// and Ghana. South Africa uses POST /bank/validate, which checks the name,
// account number, account type and the holder's ID / passport number with the
// bank. It does NOT return the account holder's name: it confirms whether the
// name we send matches (data.accountHolderMatch).
//
// This module holds the pieces the controller needs, so the controller stays
// thin and the rules are unit-testable on their own:
//   - input checks (SA ID number with its Luhn check digit, passport, account
//     number, name, codes);
//   - the pass rule for Paystack's answer (fail closed);
//   - a short-lived signed token that ties POST /bank/save to one successful
//     check, so save uses the name and account Paystack actually confirmed;
//   - a scrubber that removes an ID / passport number from any text before it
//     is logged.
//
// The ID / passport number is used once, for the Paystack call. It is never
// stored, never put in the token, never logged and never sent back.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ACCOUNT_TYPES = ['personal', 'business'];
// Founder's decision (2026-12-05, FI-172): drivers are paid into personal
// accounts only for now. Business is deferred (it may need a business
// registration number rather than an ID).
const DRIVER_ACCOUNT_TYPES = ['personal'];
// businessRegistrationNumber is a valid Paystack document type, but drivers
// sign up as individuals, so only these two are accepted here.
const DOCUMENT_TYPES = ['identityNumber', 'passportNumber'];

const TOKEN_TTL_SECONDS = 15 * 60;
const TOKEN_TYPE = 'driver_bank_verification';
const TOKEN_AUDIENCE = 'flash:driver-bank-save';

// Error codes the app branches on. Messages are plain English and never
// contain the ID / passport number.
const CODES = {
  APP_UPDATE_REQUIRED: 'APP_UPDATE_REQUIRED',
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_VERIFIED: 'NOT_VERIFIED',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  VERIFICATION_EXPIRED: 'VERIFICATION_EXPIRED',
};

const APP_UPDATE_MESSAGE =
  'Please update the Flash Driver app to add your bank account. ' +
  'The new version checks your account with your bank first.';

// Standard Luhn check over all digits (a South African ID number's 13th digit
// is a Luhn check digit over the whole number).
function passesLuhn(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function isValidSaIdNumber(value) {
  return typeof value === 'string' && /^\d{13}$/.test(value) && passesLuhn(value);
}

function isValidPassportNumber(value) {
  return typeof value === 'string' && /^[A-Z0-9]{6,20}$/.test(value);
}

// True when the request looks like it came from an app version that predates
// SA validation: it sends account_number + bank_code but none of the new
// fields. Those get a friendly "please update" 400, never a 500.
function isOldAppVerifyRequest(body) {
  const b = body || {};
  const hasNew = ['account_type', 'document_type', 'document_number', 'account_name']
    .some((k) => b[k] !== undefined && b[k] !== null && b[k] !== '');
  return !hasNew;
}

function asTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Validates and normalises the verify request body. Returns
// { ok: true, value } or { ok: false, error } (error never includes the
// document number).
function validateVerifyInput(body) {
  const b = body || {};
  const bankCode = asTrimmedString(b.bank_code);
  const accountNumber = asTrimmedString(b.account_number);
  const accountType = asTrimmedString(b.account_type);
  const accountName = asTrimmedString(b.account_name).replace(/\s+/g, ' ');
  const documentType = asTrimmedString(b.document_type);
  const rawDocument = asTrimmedString(b.document_number);

  if (!/^[A-Za-z0-9-]{2,20}$/.test(bankCode)) {
    return { ok: false, error: 'Please choose your bank.' };
  }
  if (!/^\d{6,20}$/.test(accountNumber)) {
    return { ok: false, error: 'Your account number should be 6 to 20 digits, with no spaces or letters.' };
  }
  if (accountType === 'business') {
    return { ok: false, error: 'Flash pays drivers into personal bank accounts only for now. Please use a personal account in your own name.' };
  }
  if (!DRIVER_ACCOUNT_TYPES.includes(accountType)) {
    return { ok: false, error: 'Please use a personal bank account in your own name.' };
  }
  if (
    accountName.length < 2 || accountName.length > 100 ||
    !/\p{L}/u.test(accountName) ||
    !/^[\p{L}\p{M}0-9 .,'&()-]+$/u.test(accountName)
  ) {
    return { ok: false, error: 'Please enter the name exactly as it appears at your bank.' };
  }
  if (!DOCUMENT_TYPES.includes(documentType)) {
    return { ok: false, error: 'Please choose ID number or passport.' };
  }

  let documentNumber;
  if (documentType === 'identityNumber') {
    documentNumber = rawDocument.replace(/\s+/g, '');
    if (!isValidSaIdNumber(documentNumber)) {
      return { ok: false, error: "That ID number isn't valid. A South African ID number has 13 digits." };
    }
  } else {
    documentNumber = rawDocument.replace(/\s+/g, '').toUpperCase();
    if (!isValidPassportNumber(documentNumber)) {
      return { ok: false, error: 'A passport number should be 6 to 20 letters and numbers.' };
    }
  }

  return {
    ok: true,
    value: { bankCode, accountNumber, accountType, accountName, documentType, documentNumber },
  };
}

// Fail closed: only an explicit, complete pass counts. status:true on its own
// only means Paystack attempted the check ("Verification attempted").
// Founder's rule (2026-12-05): verified, accountHolderMatch, accountOpen and
// accountAcceptsCredits must all be exactly true. Debits and account age are
// not required: payouts are credits, and new drivers may have new accounts.
function isPassingValidation(result) {
  if (!result || typeof result !== 'object' || result.status !== true) return false;
  const d = result.data;
  if (!d || typeof d !== 'object') return false;
  return d.verified === true &&
    d.accountHolderMatch === true &&
    d.accountOpen === true &&
    d.accountAcceptsCredits === true;
}

// True when Paystack answered with a well-formed verification result (so a
// failure is a real "no match", not a provider problem).
function isWellFormedValidation(result) {
  return !!result && typeof result === 'object' && result.status === true &&
    !!result.data && typeof result.data === 'object' &&
    typeof result.data.verified === 'boolean';
}

// The token is signed with a key derived from JWT_SECRET, not JWT_SECRET
// itself, so it can never verify as a login token in middleware/auth.js
// (which checks signatures with JWT_SECRET / ADMIN_JWT_SECRET). No new
// environment variable is needed.
function signingKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return crypto.createHmac('sha256', secret).update('flash:driver-bank-verification:v1').digest();
}

function signVerificationToken({ driverId, bankCode, accountNumber, accountName, accountType }) {
  return jwt.sign(
    {
      typ: TOKEN_TYPE,
      bank_code: bankCode,
      account_number: accountNumber,
      account_name: accountName,
      account_type: accountType,
    },
    signingKey(),
    {
      algorithm: 'HS256',
      audience: TOKEN_AUDIENCE,
      subject: String(driverId),
      expiresIn: TOKEN_TTL_SECONDS,
    },
  );
}

// Returns the verified account details, or null if the token is missing,
// expired, tampered with or belongs to another driver.
function readVerificationToken(token, driverId) {
  if (typeof token !== 'string' || !token) return null;
  try {
    const payload = jwt.verify(token, signingKey(), {
      algorithms: ['HS256'],
      audience: TOKEN_AUDIENCE,
      subject: String(driverId),
    });
    if (payload.typ !== TOKEN_TYPE) return null;
    const { bank_code, account_number, account_name, account_type } = payload;
    if (![bank_code, account_number, account_name, account_type].every((v) => typeof v === 'string' && v)) {
      return null;
    }
    return {
      bankCode: bank_code,
      accountNumber: account_number,
      accountName: account_name,
      accountType: account_type,
    };
  } catch (_) {
    return null;
  }
}

// Removes a document number (and, as a backstop, any 13-digit run, the shape
// of an SA ID number) from text before it is logged.
function scrubDocument(text, documentNumber) {
  let out = String(text == null ? '' : text);
  if (documentNumber) out = out.split(documentNumber).join('[REDACTED]');
  return out.replace(/\d{13}/g, '[REDACTED]');
}

module.exports = {
  ACCOUNT_TYPES,
  DRIVER_ACCOUNT_TYPES,
  DOCUMENT_TYPES,
  CODES,
  APP_UPDATE_MESSAGE,
  TOKEN_TTL_SECONDS,
  passesLuhn,
  isValidSaIdNumber,
  isValidPassportNumber,
  isOldAppVerifyRequest,
  validateVerifyInput,
  isPassingValidation,
  isWellFormedValidation,
  signVerificationToken,
  readVerificationToken,
  scrubDocument,
};
