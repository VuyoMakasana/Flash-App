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

// Coming-soon products: is migration v49 (flash_inventory.coming_soon)
// applied? Same rules as the v47 check above, with its own cache. Only WRITES
// of the flag need the column (they pass { throwOnError: true, fresh: true }
// and refuse with 409 when it is missing); every READ uses comingSoonSql
// below, which works whether or not the column exists.
let comingSoonCached = null;
let comingSoonCheckedAt = 0;

async function hasComingSoonColumn({ now = Date.now(), throwOnError = false, fresh = false } = {}) {
  if (!fresh && comingSoonCached !== null && now - comingSoonCheckedAt < CACHE_MS) return comingSoonCached;
  try {
    const result = await pool.query(
      `SELECT count(*)::int AS n
       FROM pg_attribute
       WHERE attrelid = to_regclass('public.flash_inventory')
         AND attname = 'coming_soon'
         AND NOT attisdropped`,
    );
    comingSoonCached = result.rows[0]?.n === 1;
    comingSoonCheckedAt = now;
  } catch (err) {
    console.warn('[Inventory] could not check for the v49 coming_soon column:', err.message);
    comingSoonCached = null;
    comingSoonCheckedAt = 0;
    if (throwOnError) throw err;
    return false;
  }
  return comingSoonCached;
}

// SQL for "this product row is coming soon", given a whole-row reference
// (the table name or its alias). It reads the row as JSON, so the query is
// valid whether or not v49's column exists: before v49 (or after its
// rollback) every product is simply not coming soon. That keeps checkout and
// the catalog safe from deploy order, with no cache and no retry. A later
// contract PR can switch to the plain column once v49 is permanent.
function comingSoonSql(rowRef) {
  return `COALESCE((to_jsonb(${rowRef}) ->> 'coming_soon')::boolean, false)`;
}

function resetInventorySchemaCache() {
  cached = null;
  checkedAt = 0;
  comingSoonCached = null;
  comingSoonCheckedAt = 0;
}

module.exports = {
  hasProductPhotosColumn, hasComingSoonColumn, comingSoonSql, resetInventorySchemaCache, CACHE_MS,
};
