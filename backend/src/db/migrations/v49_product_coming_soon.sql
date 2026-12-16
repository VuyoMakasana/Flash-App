-- flash-migration: v49
-- name: product_coming_soon
-- issue: coming-soon products (PR A, migration only)
-- before-schema-sha256: f199d6f337e355f4e713dbc55d32aaa15041a56537f14ce84b31398c9b520ed2
-- after-schema-sha256: 3b527319d5af90f1526572a41603b1a8ed0d7b03e1ea4d7b4bb45ec7e012b7ad
--
-- What (founder plan approval, 2026-12-17, "Coming soon" products):
--   public.flash_inventory gets one column, safe for every existing row:
--     coming_soon  boolean NOT NULL DEFAULT false: true while a store shows
--                  an upcoming item that customers can see but not buy yet.
--   Every existing product reads false (available), so nothing changes for
--   existing products, orders, payments or stock. No CHECK and no index: a
--   boolean needs no CHECK, and the table is small (a later contract PR can
--   index it if the catalog grows).
--   A NOT NULL column with a constant default is a catalog change (no table
--   rewrite, no scan). Nothing is removed or rewritten.
--   Rule 9: no new table. flash_inventory already has RLS on (v43); this file
--   grants nothing and checks that is still true.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV49 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none):
--   public.flash_inventory: ACCESS EXCLUSIVE, taken by the one ALTER TABLE in
--     step 2 and held until COMMIT (the rest of this file: milliseconds). No
--     row is read or rewritten. While it is held, the product list, product
--     pages, checkout (Order.create locks these rows) and the store portal's
--     inventory wait; nothing else does. lock_timeout 5s: if flash_inventory
--     is busy, the file fails cleanly and changes nothing. Apply at a quiet
--     time (rule 8).
--   No other existing table is read or locked (except the ledger row write).
-- Idempotent. A run with a different file hash for v49 fails.
--
-- Deploy order (rule 5): no code reads or writes coming_soon until the
-- feature PR (PR B), which merges only after step E passes. So this file is
-- safe to apply with today's backend: the column just sits at false.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v49: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v49: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v49: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v49: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v49: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
                       AND a.attname = 'photo_keys') THEN
    RAISE EXCEPTION 'v49: v46 (return_requests.photo_keys) must be applied first; refusing';
  END IF;
  IF to_regclass('public.driver_password_reset_tokens') IS NULL THEN
    RAISE EXCEPTION 'v49: v48 (public.driver_password_reset_tokens) must be applied first; refusing';
  END IF;
  IF to_regclass('public.flash_inventory') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('id', 'uuid'), ('is_active', 'boolean'), ('image_urls', 'jsonb'))) <> 3 THEN
    RAISE EXCEPTION 'v49: public.flash_inventory with id, is_active and image_urls (v47) is required; refusing';
  END IF;
END $$;

-- 2. The column: one ALTER, one lock (see Locks).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
                    AND a.attname = 'coming_soon') THEN
    ALTER TABLE public.flash_inventory
      ADD COLUMN coming_soon boolean NOT NULL DEFAULT false;
  END IF;

  -- Exact shape, whether just added or already there (catalog reads only).
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
                    AND a.attname = 'coming_soon'
                    AND format_type(a.atttypid, a.atttypmod) = 'boolean'
                    AND a.attnotnull AND a.atthasdef) THEN
    RAISE EXCEPTION 'v49: public.flash_inventory has an unexpected coming_soon column shape; refusing';
  END IF;
END $$;

-- 3. Rule 9, proven inside the transaction (no new table; flash_inventory
--    must still have RLS on, no policies, nothing for anon/authenticated).
DO $$
DECLARE
  bad text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.flash_inventory'::regclass) THEN
    RAISE EXCEPTION 'v49: RLS must be on for flash_inventory; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.flash_inventory'::regclass) THEN
    RAISE EXCEPTION 'v49: flash_inventory must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid = 'public.flash_inventory'::regclass
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v49: % hold privileges on flash_inventory (rule 9); refusing', bad;
  END IF;
END $$;

-- 4. Ledger row, with the changed-file refusal (as v42-v48).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v49', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v49';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v49: the ledger already records a different sha256 for v49 (this file changed after it was applied); refusing';
  END IF;
END $$;
