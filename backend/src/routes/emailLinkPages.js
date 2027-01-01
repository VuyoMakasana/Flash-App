'use strict';

// The pages the customer email buttons open, on the API host:
//
//   GET  /verify-email?token=…    "Confirm my email" button (a form)
//   POST /verify-email            confirms the email, shows the result
//   GET  /reset-password?token=…  new password + confirm form
//   POST /reset-password          changes the password, shows the result
//   GET  /driver/reset-password?token=…  the same form for a DRIVER account
//   POST /driver/reset-password          changes the driver's password
//
// Driver links live in their own table (services/driverPasswordResetService,
// v48), so a customer link is unknown on the driver pages and the other way
// round.
//
// Why pages and not deep links: the user app has no URL scheme, and email
// apps such as Gmail drop flash:// links, so the email buttons did nothing
// and these https fallback paths returned 404.
//
// - Nothing is spent on GET. Email link scanners open links, and a GET that
//   verified would use the token up before the customer tapped it. The token
//   is only spent by the form POST.
// - Token logic lives in services/emailTokenService.js (shared with the
//   JSON API the app calls), not here.
// - Plain HTML forms: no JavaScript (helmet's CSP blocks inline scripts),
//   inline CSS only, no external resources. form-action 'self' allows the
//   same-origin POST.
// - Every response: Cache-Control: no-store, noindex, no Referer sent on.
// - The token is only ever echoed inside a hidden form field, and only once
//   the database has confirmed it's a live token. Request logs redact it
//   (utils/redactUrl.js); the POST carries it in the body, which isn't logged.
// - No page says which email address or account a link belongs to.

const express = require('express');
const logger = require('../config/logger');
const { SUPPORT_EMAIL } = require('../config/support');
const {
  TOKEN_TYPES,
  TOKEN_STATES,
  MIN_PASSWORD_LENGTH,
  getTokenState,
  verifyEmailWithToken,
  resetPasswordWithToken,
  newPasswordProblem,
} = require('../services/emailTokenService');
const {
  getTokenState: getDriverTokenState,
  resetDriverPasswordWithToken,
} = require('../services/driverPasswordResetService');

// Page wording key for driver links (not an email_tokens type).
const DRIVER_PASSWORD_RESET = 'driver_password_reset';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Flash black, white and amber. Large text and tap targets for phones.
const STYLE = `
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #0A0A0A; color: #fff; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { width: 100%; max-width: 420px; padding: 32px 20px; }
  .mark { font-size: 30px; font-weight: 900; letter-spacing: 6px; color: #F59E0B; text-align: center; margin-bottom: 24px; }
  .card { background: #fff; color: #111827; border-radius: 20px; padding: 28px 22px; }
  h1 { font-size: 24px; line-height: 1.25; margin: 0 0 12px; }
  p { font-size: 17px; line-height: 1.5; margin: 0 0 14px; color: #374151; }
  label { display: block; font-size: 16px; font-weight: 700; margin: 18px 0 8px; color: #111827; }
  input[type=password] { width: 100%; font-size: 18px; padding: 16px 14px; border: 2px solid #D1D5DB; border-radius: 12px; background: #F9FAFB; color: #111827; }
  input[type=password]:focus { outline: none; border-color: #F59E0B; }
  .hint { font-size: 15px; color: #6B7280; margin: 8px 0 0; }
  .error { background: #FEF2F2; color: #991B1B; border: 1px solid #FECACA; border-radius: 12px; padding: 12px 14px; font-size: 16px; margin: 0 0 14px; }
  button { display: block; width: 100%; min-height: 56px; margin-top: 24px; border: 0; border-radius: 14px;
           background: #0A0A0A; color: #fff; font-size: 18px; font-weight: 800; cursor: pointer; }
  button:focus { outline: 3px solid #F59E0B; outline-offset: 2px; }
  .ok { display: inline-block; background: #F59E0B; color: #0A0A0A; border-radius: 999px; padding: 6px 14px; font-size: 14px; font-weight: 800; margin-bottom: 14px; }
  .foot { color: #9CA3AF; font-size: 14px; text-align: center; margin-top: 20px; line-height: 1.5; }
  .foot a { color: #F59E0B; }
`;

function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} · Flash</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <div class="mark">FLASH</div>
  <div class="card">
${body}
  </div>
  <p class="foot">Need help? Email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
</main>
</body>
</html>`;
}

function sendPage(res, status, html) {
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
  });
  return res.status(status).send(html);
}

// ── Messages for links that can't be used ───────────────────────────────────

const HOW_TO_GET_A_NEW_LINK = {
  [TOKEN_TYPES.EMAIL_VERIFICATION]:
    'To get a new link, open Flash and sign in with your email and password. When it asks you to confirm your email, tap Resend Email.',
  [TOKEN_TYPES.PASSWORD_RESET]:
    'To get a new link, open Flash, tap Forgot password? on the sign-in screen, and enter your email.',
  [DRIVER_PASSWORD_RESET]:
    'To get a new link, open the Flash Driver app, tap Forgot password? on the sign-in screen, and enter your email.',
};

const STATE_PAGES = {
  [TOKEN_STATES.EXPIRED]: {
    status: 410,
    title: 'This link has expired',
    text: {
      [TOKEN_TYPES.EMAIL_VERIFICATION]: 'Email confirmation links work for 24 hours.',
      [TOKEN_TYPES.PASSWORD_RESET]: 'Password reset links work for 1 hour.',
      [DRIVER_PASSWORD_RESET]: 'Password reset links work for 1 hour.',
    },
  },
  [TOKEN_STATES.USED]: {
    status: 410,
    title: 'This link has already been used',
    text: {
      [TOKEN_TYPES.EMAIL_VERIFICATION]: 'Each link works once. If you already confirmed your email, open Flash and sign in.',
      [TOKEN_TYPES.PASSWORD_RESET]: 'Each link works once. If you already changed your password, open Flash and sign in with it.',
      [DRIVER_PASSWORD_RESET]: 'Each link works once. If you already changed your password, open the Flash Driver app and sign in with it.',
    },
  },
  [TOKEN_STATES.INVALID]: {
    status: 400,
    title: "This link doesn't work",
    text: {
      [TOKEN_TYPES.EMAIL_VERIFICATION]: "It may be incomplete, or a newer email from Flash may have replaced it. Use the link in the most recent email.",
      [TOKEN_TYPES.PASSWORD_RESET]: "It may be incomplete, or a newer email from Flash may have replaced it. Use the link in the most recent email.",
      [DRIVER_PASSWORD_RESET]: "It may be incomplete, or a newer email from Flash may have replaced it. Use the link in the most recent email.",
    },
  },
};

function statePage(res, state, type) {
  const page = STATE_PAGES[state] || STATE_PAGES[TOKEN_STATES.INVALID];
  return sendPage(res, page.status, layout(page.title, `
    <h1>${escapeHtml(page.title)}</h1>
    <p>${escapeHtml(page.text[type])}</p>
    <p>${escapeHtml(HOW_TO_GET_A_NEW_LINK[type])}</p>`));
}

function serverErrorPage(res) {
  return sendPage(res, 500, layout('Something went wrong', `
    <h1>Something went wrong on our side</h1>
    <p>Please open the link from your email again in a few minutes.</p>
    <p>If it then says the link has already been used, your change may have gone through: open Flash and sign in.</p>`));
}

// C1: the real time left on this IP's window, as in the apps' message.
function rateLimitedPage(minutes = 15) {
  const wait = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  return layout('Too many attempts', `
    <h1>Too many attempts</h1>
    <p>Try again in ${wait}, then open the link from your email again.</p>`);
}

function minutesLeftOnLimit(req) {
  const resetTime = req.rateLimit && req.rateLimit.resetTime;
  if (!(resetTime instanceof Date)) return 15;
  return Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 60000));
}

// The limiters answer with a JSON body. On these pages the customer is in a
// browser, so a refusal is shown as a page instead. Only the 429 body is
// swapped; the limit, window and counter are the limiter's own.
function withHtmlLimitPage(limiter) {
  return (req, res, next) => {
    const send = res.send;
    res.send = function sendLimitAsPage(body) {
      if (res.statusCode === 429 && typeof body !== 'string') {
        res.send = send;
        return sendPage(res, 429, rateLimitedPage(minutesLeftOnLimit(req)));
      }
      return send.call(this, body);
    };
    limiter(req, res, (err) => {
      res.send = send;
      next(err);
    });
  };
}

// ── Page bodies ─────────────────────────────────────────────────────────────

function verifyFormPage(token) {
  return layout('Confirm your email', `
    <h1>Confirm your email</h1>
    <p>Tap the button to confirm the email address for your Flash account.</p>
    <form method="post" action="/verify-email">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <button type="submit">Confirm my email</button>
    </form>`);
}

function verifiedPage() {
  return layout('Email confirmed', `
    <div class="ok">Done</div>
    <h1>Email confirmed</h1>
    <p>Open Flash and sign in.</p>`);
}

function resetFormPage(token, problem, action = '/reset-password') {
  return layout('Set a new password', `
    <h1>Set a new password</h1>
    ${problem ? `<p class="error" role="alert">${escapeHtml(problem)}</p>` : ''}
    <form method="post" action="${action}">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <label for="password">New password</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
      <p class="hint">At least ${MIN_PASSWORD_LENGTH} characters.</p>
      <label for="confirm">Type it again</label>
      <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="${MIN_PASSWORD_LENGTH}" required>
      <button type="submit">Change my password</button>
    </form>`);
}

function passwordChangedPage(appName = 'Flash') {
  return layout('Password changed', `
    <div class="ok">Done</div>
    <h1>Password changed</h1>
    <p>Open ${escapeHtml(appName)} and sign in with your new password.</p>`);
}

// ── Handlers ────────────────────────────────────────────────────────────────

function logFailure(req, what, err) {
  // Never the token or the request body: only the error message.
  (req.log || logger).error({ err: { message: err.message } }, `[EmailLinkPages] ${what} failed`);
}

async function showVerifyForm(req, res) {
  const token = req.query.token;
  try {
    const state = await getTokenState(token, TOKEN_TYPES.EMAIL_VERIFICATION);
    if (state !== TOKEN_STATES.VALID) return statePage(res, state, TOKEN_TYPES.EMAIL_VERIFICATION);
    return sendPage(res, 200, verifyFormPage(token));
  } catch (err) {
    logFailure(req, 'verify-email GET', err);
    return serverErrorPage(res);
  }
}

async function submitVerify(req, res) {
  const token = req.body && req.body.token;
  try {
    const result = await verifyEmailWithToken(token);
    if (!result.ok) return statePage(res, result.state, TOKEN_TYPES.EMAIL_VERIFICATION);
    return sendPage(res, 200, verifiedPage());
  } catch (err) {
    logFailure(req, 'verify-email POST', err);
    return serverErrorPage(res);
  }
}

async function showResetForm(req, res) {
  const token = req.query.token;
  try {
    const state = await getTokenState(token, TOKEN_TYPES.PASSWORD_RESET);
    if (state !== TOKEN_STATES.VALID) return statePage(res, state, TOKEN_TYPES.PASSWORD_RESET);
    return sendPage(res, 200, resetFormPage(token));
  } catch (err) {
    logFailure(req, 'reset-password GET', err);
    return serverErrorPage(res);
  }
}

async function submitReset(req, res) {
  const body = req.body || {};
  const token = body.token;
  try {
    // A dead link is reported before any complaint about the password.
    const state = await getTokenState(token, TOKEN_TYPES.PASSWORD_RESET);
    if (state !== TOKEN_STATES.VALID) return statePage(res, state, TOKEN_TYPES.PASSWORD_RESET);

    const confirm = typeof body.confirm === 'string' ? body.confirm : '';
    const problem = newPasswordProblem(body.password, confirm);
    if (problem) return sendPage(res, 400, resetFormPage(token, problem));

    const result = await resetPasswordWithToken(token, body.password);
    if (!result.ok) return statePage(res, result.state, TOKEN_TYPES.PASSWORD_RESET);
    return sendPage(res, 200, passwordChangedPage());
  } catch (err) {
    logFailure(req, 'reset-password POST', err);
    return serverErrorPage(res);
  }
}

// Driver pages: the same flow over the driver table. The driver link is only
// checked and spent by driverPasswordResetService, never by emailTokenService.
const DRIVER_RESET_ACTION = '/driver/reset-password';

async function showDriverResetForm(req, res) {
  const token = req.query.token;
  try {
    const state = await getDriverTokenState(token);
    if (state !== TOKEN_STATES.VALID) return statePage(res, state, DRIVER_PASSWORD_RESET);
    return sendPage(res, 200, resetFormPage(token, '', DRIVER_RESET_ACTION));
  } catch (err) {
    logFailure(req, 'driver reset-password GET', err);
    return serverErrorPage(res);
  }
}

async function submitDriverReset(req, res) {
  const body = req.body || {};
  const token = body.token;
  try {
    // A dead link is reported before any complaint about the password.
    const state = await getDriverTokenState(token);
    if (state !== TOKEN_STATES.VALID) return statePage(res, state, DRIVER_PASSWORD_RESET);

    const confirm = typeof body.confirm === 'string' ? body.confirm : '';
    const problem = newPasswordProblem(body.password, confirm);
    if (problem) return sendPage(res, 400, resetFormPage(token, problem, DRIVER_RESET_ACTION));

    const result = await resetDriverPasswordWithToken(token, body.password);
    if (!result.ok) return statePage(res, result.state, DRIVER_PASSWORD_RESET);
    return sendPage(res, 200, passwordChangedPage('the Flash Driver app'));
  } catch (err) {
    logFailure(req, 'driver reset-password POST', err);
    return serverErrorPage(res);
  }
}

// POSTs: `authLimiter` is the email-action limiter passed in by server.js
// (C1: 20 per 15 minutes per IP).
// GETs: the general API limiter (the /api/ counter; C1b: per IP, 600 per 15
// minutes, as these carry no token), so page loads can't drive unbounded
// token lookups.
function createEmailLinkPagesRouter({ authLimiter, generalLimiter }) {
  if (typeof authLimiter !== 'function') throw new Error('createEmailLinkPagesRouter needs authLimiter');
  if (typeof generalLimiter !== 'function') throw new Error('createEmailLinkPagesRouter needs generalLimiter');
  const router = express.Router();
  const limitedPost = withHtmlLimitPage(authLimiter);
  const limitedGet = withHtmlLimitPage(generalLimiter);
  router.get('/verify-email', limitedGet, showVerifyForm);
  router.post('/verify-email', limitedPost, submitVerify);
  router.get('/reset-password', limitedGet, showResetForm);
  router.post('/reset-password', limitedPost, submitReset);
  router.get(DRIVER_RESET_ACTION, limitedGet, showDriverResetForm);
  router.post(DRIVER_RESET_ACTION, limitedPost, submitDriverReset);
  return router;
}

module.exports = { createEmailLinkPagesRouter, escapeHtml };
