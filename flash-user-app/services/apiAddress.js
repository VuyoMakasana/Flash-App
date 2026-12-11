/**
 * flash-user-app/services/apiAddress.js
 *
 * C2 (FI-118): the backend address, decided in one place.
 *
 * On 2026-12-11 a driver-app update was published without
 * EXPO_PUBLIC_API_BASE_URL. `eas update` does not read eas.json's build
 * profiles, so api.js fell back to http://localhost:3000 and every login
 * failed. Two guards stop that from happening again:
 *
 *  1. Publishing: app.config.js calls assertPublishableApiAddress(). Any
 *     release export (`eas update`, `npx expo export`, `eas build`) stops
 *     with a clear message unless the address is the production one.
 *     `expo start` (NODE_ENV=development) and jest (NODE_ENV=test) are not
 *     affected, so a local or LAN address still works for development.
 *  2. Running: resolveApiAddress() never gives a release bundle localhost.
 *     If a release bundle somehow has no usable address, it uses the
 *     production address and reports the problem (founder decision E3).
 *
 * Plain CommonJS with no React Native imports on purpose: app.config.js
 * loads this file in Node, and the app bundle loads the same file, so both
 * follow the same rules.
 */

const PRODUCTION_API_BASE_URL = 'https://api.flashdelivery.co.za';
const DEV_FALLBACK_API_BASE_URL = 'http://localhost:3000';

// Set to "true" only to publish a release that deliberately talks to a
// different https server (none exists today).
const ALLOW_OTHER_ADDRESS_ENV = 'FLASH_ALLOW_NON_PRODUCTION_API';

function normalizeAddress(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\/+$/, '');
}

// No URL() here: React Native's URL support is incomplete.
const ADDRESS_SHAPE = /^(https?):\/\/(\[[^\]]+\]|[^/:?#]+)(?::\d+)?(?:[/?#].*)?$/i;

function isLocalHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost'
    || h.endsWith('.localhost')
    || h.endsWith('.local')
    || h === '0.0.0.0'
    || h === '::1'
    || /^127\./.test(h)
    || /^10\./.test(h)
    || /^192\.168\./.test(h)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    || /^169\.254\./.test(h)
  );
}

// null when the address can be used by a release, otherwise why not:
// 'missing' | 'invalid' | 'not_https' | 'local'.
function addressProblem(value) {
  const address = normalizeAddress(value);
  if (!address) return 'missing';
  const match = ADDRESS_SHAPE.exec(address);
  if (!match) return 'invalid';
  if (match[1].toLowerCase() !== 'https') return 'not_https';
  if (isLocalHost(match[2])) return 'local';
  return null;
}

// The address the app talks to. `value` must be passed in by the caller as
// the literal process.env.EXPO_PUBLIC_API_BASE_URL, so the bundler inlines it.
function resolveApiAddress({ value, isDev }) {
  const address = normalizeAddress(value);
  if (isDev) {
    return { url: address || DEV_FALLBACK_API_BASE_URL, problem: null };
  }
  const problem = addressProblem(address);
  if (problem) return { url: PRODUCTION_API_BASE_URL, problem };
  return { url: address, problem: null };
}

const HOW_TO_FIX = [
  'Set it in this terminal, then run the command again:',
  `  PowerShell:  $env:EXPO_PUBLIC_API_BASE_URL = "${PRODUCTION_API_BASE_URL}"`,
  `  bash:        export EXPO_PUBLIC_API_BASE_URL="${PRODUCTION_API_BASE_URL}"`,
  "Also check this app folder's .env file: Expo reads it too, and the terminal value wins over it.",
].join('\n');

const PROBLEM_TEXT = {
  missing: 'EXPO_PUBLIC_API_BASE_URL is not set',
  invalid: 'EXPO_PUBLIC_API_BASE_URL is not a valid web address',
  not_https: 'EXPO_PUBLIC_API_BASE_URL does not start with https://',
  local: 'EXPO_PUBLIC_API_BASE_URL points at this computer or a local network',
};

// Called by app.config.js. Throws (which stops the export, update or build)
// unless this is a dev server / test run or the address is publishable.
function assertPublishableApiAddress(env = process.env) {
  const mode = env.NODE_ENV;
  if (mode === 'development' || mode === 'test') return;

  const address = normalizeAddress(env.EXPO_PUBLIC_API_BASE_URL);
  const problem = addressProblem(address);
  if (problem) {
    throw new Error(
      `[Flash] Stopped: ${PROBLEM_TEXT[problem]}.\n`
      + 'A release build or update without the real server address cannot sign anyone in (FI-118).\n'
      + HOW_TO_FIX,
    );
  }
  if (address !== PRODUCTION_API_BASE_URL && env[ALLOW_OTHER_ADDRESS_ENV] !== 'true') {
    throw new Error(
      `[Flash] Stopped: EXPO_PUBLIC_API_BASE_URL is not the production address (${PRODUCTION_API_BASE_URL}).\n`
      + `If you really mean to publish against another server, also set ${ALLOW_OTHER_ADDRESS_ENV}=true.\n`
      + HOW_TO_FIX,
    );
  }
}

// Founder decision E3: a release bundle that had to fall back to the
// production address says so in Sentry (once per launch; no address or
// personal data is sent, only the kind of problem).
function reportApiAddressProblem(problem, sentry) {
  if (!problem || !sentry || typeof sentry.captureMessage !== 'function') return false;
  try {
    sentry.captureMessage(
      `API address problem in a release bundle (${problem}); using the production address`,
      { level: 'error', tags: { api_address_problem: problem } },
    );
  } catch (_) {
    return false;
  }
  return true;
}

module.exports = {
  PRODUCTION_API_BASE_URL,
  DEV_FALLBACK_API_BASE_URL,
  ALLOW_OTHER_ADDRESS_ENV,
  normalizeAddress,
  addressProblem,
  resolveApiAddress,
  assertPublishableApiAddress,
  reportApiAddressProblem,
};
