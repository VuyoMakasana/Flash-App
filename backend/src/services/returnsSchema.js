'use strict';

// PR G2 (#108): is migration v46 (returns policy) applied?
//
// Deploy order (docs/PROD_MIGRATIONS.md rule 5): this code ships BEFORE the
// founder applies v46 with steps A–E. Until v46's columns exist, the returns
// code keeps the pre-v46 flow exactly as it was; once they exist, it uses the
// Terms Part B rules. The answer is cached for a minute, so after step E the
// new flow starts within a minute, with no restart (and a rollback switches
// back the same way).
//
// Reads the catalog (pg_attribute), never information_schema. If the check
// itself fails, the answer is "not applied" and the next call tries again;
// readers (the options quote, the admin evidence) can live with that. A
// caller that would WRITE a return passes { throwOnError: true } instead, so
// a failed check is a retryable error, never a return written the old way
// (review of #109).

const pool = require('../config/database');

const CACHE_MS = 60 * 1000;
let cached = null;
let checkedAt = 0;

async function hasReturnsPolicyColumns({ now = Date.now(), throwOnError = false } = {}) {
  if (cached !== null && now - checkedAt < CACHE_MS) return cached;
  try {
    const result = await pool.query(
      `SELECT count(*)::int AS n
       FROM pg_attribute
       WHERE attrelid = to_regclass('public.return_requests')
         AND attname IN ('return_type', 'resolution', 'photo_keys', 'conditions_confirmed',
                         'inspection_notes', 'inspected_at', 'inspected_by')
         AND NOT attisdropped`,
    );
    cached = result.rows[0]?.n === 7;
    checkedAt = now;
  } catch (err) {
    console.warn('[Returns] could not check for the v46 columns; using the pre-v46 flow:', err.message);
    cached = null;
    checkedAt = 0;
    if (throwOnError) throw err;
    return false;
  }
  return cached;
}

function resetReturnsSchemaCache() {
  cached = null;
  checkedAt = 0;
}

module.exports = { hasReturnsPolicyColumns, resetReturnsSchemaCache, CACHE_MS };
