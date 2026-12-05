'use strict';

// Keeps single-use link tokens out of request logs and Sentry.
//
// The customer email links are /verify-email?token=… and
// /reset-password?token=…, and pino-http logs every request's URL and query.
// Any query parameter whose name contains "token" (token, refreshToken,
// access_token, …) has its value replaced, on every path, so a future link
// that carries a token in its URL is covered too.

const SENSITIVE_QUERY_KEY = /token/i;
const REDACTED = '[REDACTED]';

function redactUrl(url) {
  if (typeof url !== 'string') return url;
  const q = url.indexOf('?');
  if (q === -1) return url;
  const hashAt = url.indexOf('#', q);
  const query = url.slice(q + 1, hashAt === -1 ? undefined : hashAt);
  const rest = hashAt === -1 ? '' : url.slice(hashAt);
  const redacted = query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      let key = rawKey;
      try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')); } catch (_) { /* keep raw */ }
      return eq !== -1 && SENSITIVE_QUERY_KEY.test(key) ? `${rawKey}=${REDACTED}` : pair;
    })
    .join('&');
  return `${url.slice(0, q + 1)}${redacted}${rest}`;
}

function redactQuery(query) {
  if (!query || typeof query !== 'object') return query;
  const out = {};
  for (const key of Object.keys(query)) {
    out[key] = SENSITIVE_QUERY_KEY.test(key) ? REDACTED : query[key];
  }
  return out;
}

// pino-http `serializers.req`: receives the already-serialized request
// ({ id, method, url, query, params, headers, ... }) and returns a copy with
// tokens removed. Header redaction stays with pino's `redact` option.
function redactRequestForLog(req) {
  if (!req || typeof req !== 'object') return req;
  return { ...req, url: redactUrl(req.url), query: redactQuery(req.query) };
}

module.exports = { redactUrl, redactQuery, redactRequestForLog, REDACTED };
