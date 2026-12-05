'use strict';

// Paths pino-http redacts from every request log line (server.js). The C-1
// fix: credentials never reach the logs. FI-168: a driver's ID / passport
// number (POST /api/drivers/bank/verify) must never be logged either.
// pino-http doesn't log request bodies by default; the body paths are a
// backstop in case a body ever is.
const REQUEST_LOG_REDACT = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-health-token"]',
  'req.body.document_number',
  'req.body.id_number',
  'body.document_number',
  'body.id_number',
  '*.document_number',
  '*.id_number',
];

module.exports = { REQUEST_LOG_REDACT };
