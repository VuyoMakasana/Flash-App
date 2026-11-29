-- flash-migration: v46
-- name: returns_policy
-- issue: #108
-- before-schema-sha256: aefbc6affe4dc1b2041aaa318721620f4abf5289810b945dae11d013ce91ccd9
-- after-schema-sha256: 3c793d4b651777b126ab898f6d309bf703ef28dc5900a5ecf906d96b095245bc
--
-- What (PR G2: returns per the live Terms, Part B; founder decision 2026-11-27):
--   public.return_requests gets seven columns, all safe for existing rows:
--     return_type          varchar(20)  NULL: change_of_mind | wrong_item |
--                          damaged | faulty. NULL = a return made before v46
--                          (the old 48-hour / R100 flow), handled as before.
--     resolution           varchar(20)  NULL: what the customer asked for,
--                          refund | replacement | repair (repair only for
--                          faulty items; change of mind is always a refund).
--     photo_keys           jsonb NOT NULL DEFAULT '[]': the evidence photos'
--                          private storage ids, a JSON array.
--     conditions_confirmed boolean NOT NULL DEFAULT false: the customer
--                          confirmed the B2/B3 conditions (change of mind).
--     inspection_notes     text NULL: the admin's notes after inspection.
--     inspected_at         timestamptz NULL, inspected_by uuid NULL: who
--                          decided after inspection, and when (no foreign key,
--                          like approved_by and rejected_by).
--   return_requests_policy_check: the allowed values above, a resolution only
--   on a typed return, repair only for faulty, change of mind only as a
--   refund, photo_keys always an array. (Written so that no part evaluates to
--   NULL for a pre-v46 row: a NULL CHECK result would pass.)
--   Nothing is removed or rewritten: adding nullable columns, and NOT NULL
--   columns with a constant default, is a catalog change (no table rewrite).
--   The one-return-per-order rule (return_requests_order_id_key) is kept;
--   changing it would be a DROP, which is a separate, approved PR (rule 4).
--   Rule 9: no new table. return_requests already has RLS on (v43); this
--   file grants nothing and checks that is still true.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV46 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none):
--   public.return_requests: ACCESS EXCLUSIVE, taken by the one ALTER TABLE
--     in step 2 and held until COMMIT (the rest of this file: milliseconds).
--     The CHECK scans return_requests to validate it (a handful of rows at
--     launch). While it is held, reads and writes of returns wait; nothing
--     else does (return_request_items and store_credits keep their foreign
--     keys; adding columns doesn't touch them). lock_timeout 5s: if
--     return_requests is busy, the file fails cleanly and changes nothing.
--   No other existing table is read or locked (except the ledger row write).
-- Idempotent. A run with a different file hash for v46 fails.
--
-- Deploy order (rule 5): the code that uses these columns (PR G2) checks for
-- them at runtime and keeps the pre-v46 behaviour until they exist, so it is
-- safe to deploy before this file is applied, and picks the columns up within
-- a minute after step E, with no restart.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v46: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v46: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v46: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v46: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v46: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('id', 'uuid'), ('order_id', 'uuid'), ('status', 'character varying(50)'),
              ('fee_amount', 'numeric(10,2)'), ('refund_amount', 'numeric(10,2)'))) <> 5 THEN
    RAISE EXCEPTION 'v46: public.return_requests with id, order_id, status, fee_amount and refund_amount is required; refusing';
  END IF;
END $$;

-- 2. The columns and their CHECK: one ALTER, one lock (see Locks).
DO $$
DECLARE
  n_present integer;
BEGIN
  SELECT count(*) INTO n_present
    FROM pg_attribute a
   WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
     AND a.attname IN ('return_type', 'resolution', 'photo_keys', 'conditions_confirmed',
                       'inspection_notes', 'inspected_at', 'inspected_by');

  IF n_present = 0 THEN
    ALTER TABLE public.return_requests
      ADD COLUMN return_type varchar(20),
      ADD COLUMN resolution varchar(20),
      ADD COLUMN photo_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN conditions_confirmed boolean NOT NULL DEFAULT false,
      ADD COLUMN inspection_notes text,
      ADD COLUMN inspected_at timestamptz,
      ADD COLUMN inspected_by uuid,
      ADD CONSTRAINT return_requests_policy_check CHECK (
        (return_type IS NULL OR return_type IN ('change_of_mind', 'wrong_item', 'damaged', 'faulty'))
        AND (resolution IS NULL OR resolution IN ('refund', 'replacement', 'repair'))
        AND (return_type IS NOT NULL OR resolution IS NULL)
        AND (resolution IS DISTINCT FROM 'repair' OR return_type IS NOT DISTINCT FROM 'faulty')
        AND (return_type IS DISTINCT FROM 'change_of_mind' OR resolution IS NULL OR resolution = 'refund')
        AND jsonb_typeof(photo_keys) = 'array');
  END IF;

  -- Exact shape, whether just added or already there (catalog reads only).
  IF (SELECT count(*) FROM pg_attribute a
       WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
         AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
           ('return_type', 'character varying(20)', false, false),
           ('resolution', 'character varying(20)', false, false),
           ('photo_keys', 'jsonb', true, true),
           ('conditions_confirmed', 'boolean', true, true),
           ('inspection_notes', 'text', false, false),
           ('inspected_at', 'timestamp with time zone', false, false),
           ('inspected_by', 'uuid', false, false))) <> 7
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = 'public.return_requests'::regclass AND c.contype = 'c'
                       AND c.conname = 'return_requests_policy_check' AND c.convalidated) THEN
    RAISE EXCEPTION 'v46: public.return_requests has an unexpected returns-policy column or constraint shape; refusing';
  END IF;
END $$;

-- 3. Rule 9, proven inside the transaction (no new table; return_requests
--    must still have RLS on, no policies, nothing for anon/authenticated).
DO $$
DECLARE
  bad text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.return_requests'::regclass) THEN
    RAISE EXCEPTION 'v46: RLS must be on for return_requests; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.return_requests'::regclass) THEN
    RAISE EXCEPTION 'v46: return_requests must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid = 'public.return_requests'::regclass
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v46: % hold privileges on return_requests (rule 9); refusing', bad;
  END IF;
END $$;

-- 4. Ledger row, with the changed-file refusal (as v42-v45).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v46', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v46';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v46: the ledger already records a different sha256 for v46 (this file changed after it was applied); refusing';
  END IF;
END $$;
