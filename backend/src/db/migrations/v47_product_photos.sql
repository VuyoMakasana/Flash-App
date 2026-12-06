-- flash-migration: v47
-- name: product_photos
-- issue: cap-drop
-- before-schema-sha256: 3c793d4b651777b126ab898f6d309bf703ef28dc5900a5ecf906d96b095245bc
-- after-schema-sha256: 4bcf5794ec93f0124699a5731a5339060151737ea5a2a8373bf96c46e66dd43c
--
-- What (founder brief 2026-12-06, "FLASH CORE" cap drop):
--   public.flash_inventory gets one column, safe for every existing row:
--     image_urls  jsonb NOT NULL DEFAULT '[]': the product's photos in order,
--                 at most 5, the first being the cover. Existing rows get
--                 '[]'; the backend then treats image_url as the only photo.
--   flash_inventory_image_urls_check: image_urls is always a JSON array of
--   at most 5 entries. (CASE, so a non-array is refused rather than raising
--   inside jsonb_array_length.)
--   image_url is kept and stays the cover photo, so app versions that only
--   read image_url keep working. Nothing is removed or rewritten: a NOT NULL
--   column with a constant default is a catalog change (no table rewrite).
--   Rule 9: no new table. flash_inventory already has RLS on (v43); this file
--   grants nothing and checks that is still true.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV47 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none):
--   public.flash_inventory: ACCESS EXCLUSIVE, taken by the one ALTER TABLE in
--     step 2 and held until COMMIT (the rest of this file: milliseconds). The
--     CHECK scans flash_inventory to validate it (a handful of rows). While it
--     is held, the product list, product pages, checkout (Order.create locks
--     these rows) and the store portal's inventory wait; nothing else does.
--     lock_timeout 5s: if flash_inventory is busy, the file fails cleanly and
--     changes nothing. Apply at a quiet time (rule 8).
--   No other existing table is read or locked (except the ledger row write).
-- Idempotent. A run with a different file hash for v47 fails.
--
-- Deploy order (rule 5): the backend checks for image_urls at runtime and
-- keeps the single-photo behaviour (image_url only) until it exists, so it is
-- safe to deploy before this file is applied, and picks the column up within
-- a minute after step E, with no restart.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v47: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v47: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v47: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v47: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v47: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
                       AND a.attname = 'photo_keys') THEN
    RAISE EXCEPTION 'v47: v46 (return_requests.photo_keys) must be applied first; refusing';
  END IF;
  IF to_regclass('public.flash_inventory') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('id', 'uuid'), ('image_url', 'text'), ('sizes', 'jsonb'),
              ('stock_by_size', 'jsonb'), ('is_active', 'boolean'))) <> 5 THEN
    RAISE EXCEPTION 'v47: public.flash_inventory with id, image_url, sizes, stock_by_size and is_active is required; refusing';
  END IF;
END $$;

-- 2. The column and its CHECK: one ALTER, one lock (see Locks).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
                    AND a.attname = 'image_urls') THEN
    ALTER TABLE public.flash_inventory
      ADD COLUMN image_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD CONSTRAINT flash_inventory_image_urls_check CHECK (
        CASE WHEN jsonb_typeof(image_urls) = 'array'
             THEN jsonb_array_length(image_urls) <= 5
             ELSE false END);
  END IF;

  -- Exact shape, whether just added or already there (catalog reads only).
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
                    AND a.attname = 'image_urls'
                    AND format_type(a.atttypid, a.atttypmod) = 'jsonb'
                    AND a.attnotnull AND a.atthasdef)
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = 'public.flash_inventory'::regclass AND c.contype = 'c'
                       AND c.conname = 'flash_inventory_image_urls_check' AND c.convalidated) THEN
    RAISE EXCEPTION 'v47: public.flash_inventory has an unexpected image_urls column or constraint shape; refusing';
  END IF;
END $$;

-- 3. Rule 9, proven inside the transaction (no new table; flash_inventory
--    must still have RLS on, no policies, nothing for anon/authenticated).
DO $$
DECLARE
  bad text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.flash_inventory'::regclass) THEN
    RAISE EXCEPTION 'v47: RLS must be on for flash_inventory; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.flash_inventory'::regclass) THEN
    RAISE EXCEPTION 'v47: flash_inventory must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid = 'public.flash_inventory'::regclass
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v47: % hold privileges on flash_inventory (rule 9); refusing', bad;
  END IF;
END $$;

-- 4. Ledger row, with the changed-file refusal (as v42-v46).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v47', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v47';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v47: the ledger already records a different sha256 for v47 (this file changed after it was applied); refusing';
  END IF;
END $$;
