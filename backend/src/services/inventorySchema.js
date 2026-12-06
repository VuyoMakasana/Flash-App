'use strict';

// Cap drop: is migration v47 (flash_inventory.image_urls) applied?
//
// Deploy order (docs/PROD_MIGRATIONS.md rule 5): this code ships BEFORE the
// founder applies v47 with steps A–E. Until the column exists, products keep
// their single photo (image_url) and the store portal can't add more; once it
// exists, up to 5 ordered photos work. The answer is cached for a minute, so
// after step E the photos start working within a minute, with no restart (and
// a rollback switches back the same way). Same pattern as returnsSchema.js.
//
// Reads the catalog (pg_attribute), never information_schema. If the check
// itself fails, the answer is "not applied" for readers. A caller that would
// WRITE photos passes { throwOnError: true }, so a failed check is a retryable
// error, never a photo silently dropped.

const pool = require('../config/database');

const CACHE_MS = 60 * 1000;
let cached = null;
let checkedAt = 0;

// `fresh: true` skips the cached answer (still refreshing it). Used by the
// cover write, which must pick the right write path even in the minute
// after v47 is applied or rolled back.
async function hasProductPhotosColumn({ now = Date.now(), throwOnError = false, fresh = false } = {}) {
  if (!fresh && cached !== null && now - checkedAt < CACHE_MS) return cached;
  try {
    const result = await pool.query(
      `SELECT count(*)::int AS n
       FROM pg_attribute
       WHERE attrelid = to_regclass('public.flash_inventory')
         AND attname = 'image_urls'
         AND NOT attisdropped`,
    );
    cached = result.rows[0]?.n === 1;
    checkedAt = now;
  } catch (err) {
    console.warn('[Inventory] could not check for the v47 image_urls column; using image_url only:', err.message);
    cached = null;
    checkedAt = 0;
    if (throwOnError) throw err;
    return false;
  }
  return cached;
}

function resetInventorySchemaCache() {
  cached = null;
  checkedAt = 0;
}

module.exports = { hasProductPhotosColumn, resetInventorySchemaCache, CACHE_MS };
