-- flash-migration: v48
-- name: driver_password_reset_tokens
-- issue: G-B (G2, driver forgot password)
-- before-schema-sha256: 4bcf5794ec93f0124699a5731a5339060151737ea5a2a8373bf96c46e66dd43c
-- after-schema-sha256: f199d6f337e355f4e713dbc55d32aaa15041a56537f14ce84b31398c9b520ed2
--
-- What (approved launch plan G2 / D1, 2026-12-11):
--   public.driver_password_reset_tokens: one row per driver password-reset
--   link. Drivers get their own table (not email_tokens, which belongs to
--   customers), so a customer link can never reset a driver and a driver
--   link can never reset a customer.
--     id uuid PK; driver_id uuid NOT NULL -> drivers(id) ON DELETE CASCADE;
--     token_hash text NOT NULL, lowercase hex sha256 of the emailed token
--     (the token is 48 random bytes, so a plain sha256 can't be reversed;
--     the raw token is never stored); expires_at timestamptz NOT NULL;
--     used_at (NULL until spent; a link is spent by one
--     UPDATE ... WHERE used_at IS NULL AND expires_at > now(), so it works
--     once); created_at.
--   UNIQUE (token_hash) is the lookup index. A separate index on driver_id
--   backs the foreign key and the "delete this driver's older links" step.
--   Rule 9: RLS on the new table, no policies, nothing granted to
--   anon/authenticated. (drivers already has RLS on, since v43.)
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV48 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none):
--   public.drivers: SHARE ROW EXCLUSIVE, taken by the foreign key in the
--     CREATE TABLE (step 2) and held until COMMIT (the rest of this file:
--     milliseconds). No drivers row is read or rewritten. While it is held,
--     writes to drivers (status, location, earnings updates) wait; reads do
--     not. lock_timeout 5s: if drivers is busy, the file fails cleanly and
--     changes nothing.
--   The new table: created here, so nobody else can be waiting on it.
--   No other existing table is read or locked (except the ledger row write).
-- Idempotent. A run with a different file hash for v48 fails.
--
-- Deploy order (rule 5): apply BEFORE the backend that uses it is deployed.
-- If the backend were deployed first, only the two new driver reset
-- endpoints and the /driver/reset-password page would fail (500 / an error
-- page); nothing that exists today touches this table.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v48: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v48: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v48: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v48: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v48: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
                       AND a.attname = 'photo_keys') THEN
    RAISE EXCEPTION 'v48: v46 (return_requests.photo_keys) must be applied first; refusing';
  END IF;
  IF to_regclass('public.flash_inventory') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
                       AND a.attname = 'image_urls') THEN
    RAISE EXCEPTION 'v48: v47 (flash_inventory.image_urls) must be applied first; refusing';
  END IF;
  IF to_regclass('public.drivers') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.drivers'::regclass AND a.attname = 'id'
                       AND NOT a.attisdropped AND format_type(a.atttypid, a.atttypmod) = 'uuid')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = 'public.drivers'::regclass AND c.contype = 'p') THEN
    RAISE EXCEPTION 'v48: public.drivers with a uuid primary key "id" is required; refusing';
  END IF;
END $$;

-- 2. The reset-token table and its driver_id index.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.driver_password_reset_tokens') IS NULL THEN
    CREATE TABLE public.driver_password_reset_tokens (
      id          uuid        NOT NULL DEFAULT gen_random_uuid(),
      driver_id   uuid        NOT NULL,
      token_hash  text        NOT NULL,
      expires_at  timestamptz NOT NULL,
      used_at     timestamptz,
      created_at  timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT driver_password_reset_tokens_pkey PRIMARY KEY (id),
      CONSTRAINT driver_password_reset_tokens_driver_id_fkey FOREIGN KEY (driver_id)
        REFERENCES public.drivers (id) ON DELETE CASCADE,
      CONSTRAINT driver_password_reset_tokens_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
      CONSTRAINT driver_password_reset_tokens_token_hash_key UNIQUE (token_hash)
    );
  END IF;

  IF to_regclass('public.driver_password_reset_tokens_driver_id_idx') IS NULL THEN
    CREATE INDEX driver_password_reset_tokens_driver_id_idx
      ON public.driver_password_reset_tokens (driver_id);
  END IF;

  -- Exact shape, whether just created or already there (catalog reads only).
  rel := 'public.driver_password_reset_tokens'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 6
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('id', 'uuid', true, true),
              ('driver_id', 'uuid', true, false),
              ('token_hash', 'text', true, false),
              ('expires_at', 'timestamp with time zone', true, false),
              ('used_at', 'timestamp with time zone', false, false),
              ('created_at', 'timestamp with time zone', true, true))) <> 6
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = rel) <> 4
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'f'
                       AND c.conname = 'driver_password_reset_tokens_driver_id_fkey'
                       AND c.confrelid = 'public.drivers'::regclass AND c.confdeltype = 'c')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'u'
                       AND c.conname = 'driver_password_reset_tokens_token_hash_key')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'c'
                       AND c.conname = 'driver_password_reset_tokens_token_hash_check')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'p'
                       AND c.conname = 'driver_password_reset_tokens_pkey')
     OR (SELECT count(*) FROM pg_index i WHERE i.indrelid = rel) <> 3
     OR NOT EXISTS (SELECT 1 FROM pg_index i
                     WHERE i.indrelid = rel
                       AND i.indexrelid = 'public.driver_password_reset_tokens_driver_id_idx'::regclass
                       AND NOT i.indisunique AND i.indnatts = 1
                       AND i.indkey[0] = (SELECT a.attnum FROM pg_attribute a
                                           WHERE a.attrelid = rel AND a.attname = 'driver_id')) THEN
    RAISE EXCEPTION 'v48: public.driver_password_reset_tokens exists with an unexpected shape; refusing';
  END IF;
END $$;

-- 3. Rule 9: RLS on (no FORCE, no policies). Nothing is granted to anyone here.
--    Only when it is off, so a re-run takes no lock on the table.
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.driver_password_reset_tokens'::regclass) THEN
    ALTER TABLE public.driver_password_reset_tokens ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

-- 4. Prove it inside the transaction; any failure rolls everything back.
DO $$
DECLARE
  bad text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.driver_password_reset_tokens'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.drivers'::regclass) THEN
    RAISE EXCEPTION 'v48: RLS must be on for drivers and driver_password_reset_tokens; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.driver_password_reset_tokens'::regclass) THEN
    RAISE EXCEPTION 'v48: driver_password_reset_tokens must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid IN ('public.driver_password_reset_tokens'::regclass, 'public.drivers'::regclass)
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v48: % hold privileges on drivers or driver_password_reset_tokens (rule 9); refusing', bad;
  END IF;
END $$;

-- 5. Ledger row, with the changed-file refusal (as v42-v47).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v48', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v48';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v48: the ledger already records a different sha256 for v48 (this file changed after it was applied); refusing';
  END IF;
END $$;
