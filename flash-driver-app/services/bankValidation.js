// flash-driver-app/services/bankValidation.js
//
// FI-168: local checks and messages for the payout bank screen
// (app/driver/bank.js). The backend repeats every check; these only let the
// driver fix a typo before anything is sent.

// Standard Luhn check over all digits. A South African ID number's 13th digit
// is a Luhn check digit over the whole number.
export function passesLuhn(digits) {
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

// Returns an error message, or '' when the ID number looks valid.
export function saIdNumberError(value) {
  const digits = String(value || '').replace(/\s+/g, '');
  if (!digits) return 'Enter your ID number.';
  if (!/^\d+$/.test(digits)) return 'An ID number has digits only.';
  if (digits.length !== 13) return 'A South African ID number has 13 digits.';
  if (!passesLuhn(digits)) return "That ID number isn't valid. Check each digit.";
  return '';
}

export function passportNumberError(value) {
  const v = String(value || '').replace(/\s+/g, '');
  if (!v) return 'Enter your passport number.';
  if (!/^[A-Za-z0-9]{6,20}$/.test(v)) return 'A passport number is 6 to 20 letters and numbers.';
  return '';
}

export function accountNumberError(value) {
  const v = String(value || '');
  if (!v) return 'Enter your account number.';
  if (!/^\d{6,20}$/.test(v)) return 'Your account number should be 6 to 20 digits.';
  return '';
}

export function accountNameError(value) {
  const v = String(value || '').trim();
  if (v.length < 2) return 'Enter the name exactly as it appears at your bank.';
  return '';
}

// The account types to offer for a bank: only what it supports, Personal
// first (the default).
export function accountTypesFor(bank) {
  const types = Array.isArray(bank?.supported_types)
    ? bank.supported_types.filter((t) => t === 'personal' || t === 'business')
    : [];
  const list = types.length ? types : ['personal'];
  return ['personal', 'business'].filter((t) => list.includes(t));
}

// Plain-English message for any error thrown by services/api.js request().
// Server messages for this screen are already written for drivers, so they
// are used as-is; anything else gets a safe generic message.
export function bankErrorMessage(err, fallback) {
  if (!err) return fallback;
  if (err.code === 'APP_UPDATE_REQUIRED') {
    return 'Please update the Flash Driver app to add your bank account.';
  }
  if (err.httpStatus) {
    return err.message && err.message !== 'Request failed' ? err.message : fallback;
  }
  // No HTTP response: offline, timed out or the server couldn't be reached.
  return "We couldn't connect. Check your internet connection and try again.";
}
