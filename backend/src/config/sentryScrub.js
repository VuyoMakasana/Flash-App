'use strict';

// Sentry beforeSend scrub (server.js). Same standard as the request-log
// redact list (config/logRedaction.js, the C-1 fix): this is the single place
// that owns what Sentry is allowed to keep. Recursive, not just the top level
// of each object: live verification caught that a single-level scrub misses
// a sensitive key nested one level deeper (e.g. contexts.session.cookie).
//
// FI-168: a driver's ID / passport number (bank validation) must never reach
// Sentry, under any of the names it could travel as. A request body Sentry
// kept as a raw string is dropped if it mentions one of those fields.

const SENSITIVE_KEY = /^(authorization|cookie|document_number|documentNumber|id_number|idNumber)$/i;
const SENSITIVE_IN_TEXT = /document_number|documentNumber|id_number|idNumber/i;

function scrub(obj, seen = new WeakSet()) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
  seen.add(obj);
  for (const key of Object.keys(obj)) {
    if (SENSITIVE_KEY.test(key)) {
      delete obj[key];
    } else if (obj[key] && typeof obj[key] === 'object') {
      scrub(obj[key], seen);
    }
  }
}

function scrubSentryEvent(event) {
  if (!event || typeof event !== 'object') return event;
  if (event.request && typeof event.request.data === 'string' && SENSITIVE_IN_TEXT.test(event.request.data)) {
    delete event.request.data;
  }
  scrub(event.request);
  scrub(event.extra);
  scrub(event.contexts);
  return event;
}

module.exports = { scrubSentryEvent };
