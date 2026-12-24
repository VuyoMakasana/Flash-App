-- flash-migration: v51
-- name: alert_email_budget
-- issue: alert centre Stage A, the de-duplication-flag SQL plan (FI-347)
-- before-schema-sha256: a34e3f3286ad325991e8535e3d9bd9aca7b885340e2d931a605e1a7a2d4224e0
-- after-schema-sha256: 053c212816a5d9cb2b0cd1f9f221472be1653ac623ea132978d54aba08d2fb75
--
-- What (founder plan approval 2026-12-24, decision 1, and PR 1 decision 1):
--   ONE new table, public.alert_email_budget: the day's alert-email counter,
--   so it survives a restart. Nothing else. The plan's de-duplication flag
--   columns for events #7, #11, #19 and #21 are deliberately NOT here: the
--   evidence that none of those events can alert twice is written in
--   alertService.js and orderStateMachineService.js (a state transition
--   leaves the scan's status set and refreshes updated_at; #19 and #21 are
--   one-off inline user actions; return_requests already has
--   UNIQUE(order_id)), so a flag column would be dead weight.
--
--   public.alert_email_budget (0 rows after this file; the service inserts
--   the row the first time it sends):
--     id          boolean     PRIMARY KEY DEFAULT true, CHECK (id)
--                 One row, forever: a second row can only use id = false,
--                 which the CHECK refuses. No "pick the right row" logic,
--                 and no way for two instances to keep separate counters.
--     sast_date   date        NOT NULL -- the SAST day the counts belong to
--                 (cronRunner.sastDateKey, added in #158). Date, not
--                 timestamp: the budget resets at SAST midnight, and a plain
--                 date can't drift with the server's time zone.
--     sent        integer     NOT NULL DEFAULT 0, CHECK (sent >= 0)
--     suppressed  integer     NOT NULL DEFAULT 0, CHECK (suppressed >= 0)
--     updated_at  timestamptz NOT NULL DEFAULT now()
--   RLS on, no policies, nothing granted to anon or authenticated (rule 9),
--   proved in this transaction.
--
--   Why a table at all (founder decision 1 on PR 1, 2026-12-24): the limit
--   (ALERT_EMAIL_DAILY_LIMIT, default 60) protects the 40 Resend sends a day
--   that customer and store transactional email needs. The counter it guards
--   lives in one process's memory today, so a restart or a second Render
--   instance hands out the whole 60 again and the protection can be spent
--   twice in a day (FI-347). A one-row table is the smallest fix: one
--   UPDATE ... RETURNING per alert send, already inside the send path.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
-- BEFORE is v50's AFTER, i.e. production as it stands after v50 was applied
-- on 2026-12-21.
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV51 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none), held until COMMIT:
--   alert_email_budget: ACCESS EXCLUSIVE on a table this file creates, so no
--     other session can be holding or waiting for anything on it.
--   Nothing else is touched: no existing table is read, altered or locked
--   (the guards read catalogs only), and the new table has no foreign keys,
--   so no other table is locked for a reference. The only shared lock is the
--   ROW EXCLUSIVE the ledger INSERT takes on schema_migrations_ledger.
--   lock_timeout 5s: nothing here can realistically wait for it.
-- Idempotent. A run with a different file hash for v51 fails.
--
-- Deploy order (rule 5): no code reads or writes this table yet. The budget
-- guard added in #158 keeps its in-memory counter until a later Stage A PR
-- moves it here, and that PR merges only after step E passes. So applying
-- this file changes nothing about how Flash behaves; rolling it back before
-- that PR also changes nothing.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v51: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v51: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v51: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v51: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v51: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
                       AND a.attname = 'photo_keys') THEN
    RAISE EXCEPTION 'v51: v46 (return_requests.photo_keys) must be applied first; refusing';
  END IF;
  IF to_regclass('public.flash_inventory') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
            AND a.attname IN ('image_urls', 'coming_soon')) <> 2 THEN
    RAISE EXCEPTION 'v51: v47 and v49 (flash_inventory.image_urls, coming_soon) must be applied first; refusing';
  END IF;
  IF to_regclass('public.driver_password_reset_tokens') IS NULL THEN
    RAISE EXCEPTION 'v51: v48 (public.driver_password_reset_tokens) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feed_reports') IS NULL THEN
    RAISE EXCEPTION 'v51: v50 (public.feed_reports) must be applied first; refusing';
  END IF;
END $$;

-- 2. The one-row counter table.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.alert_email_budget') IS NULL THEN
    CREATE TABLE public.alert_email_budget (
      id          boolean     NOT NULL DEFAULT true,
      sast_date   date        NOT NULL,
      sent        integer     NOT NULL DEFAULT 0,
      suppressed  integer     NOT NULL DEFAULT 0,
      updated_at  timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT alert_email_budget_pkey PRIMARY KEY (id),
      CONSTRAINT alert_email_budget_one_row_check CHECK (id),
      CONSTRAINT alert_email_budget_sent_check CHECK (sent >= 0),
      CONSTRAINT alert_email_budget_suppressed_check CHECK (suppressed >= 0)
    );
  END IF;

  -- Exact shape, whether just created or already there (catalog reads only).
  -- Constraints are counted by kind, not by a single total: which kinds land
  -- in pg_constraint differs between Postgres versions (NOT NULL does from
  -- 18 on), and this file must assert the same thing on every one of them.
  rel := 'public.alert_email_budget'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 5
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('id', 'boolean', true, true),
              ('sast_date', 'date', true, false),
              ('sent', 'integer', true, true),
              ('suppressed', 'integer', true, true),
              ('updated_at', 'timestamp with time zone', true, true))) <> 5
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype IN ('p', 'c', 'f', 'u', 'x')) <> 4
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'p'
                       AND c.conname = 'alert_email_budget_pkey'
                       AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a
                                              WHERE a.attrelid = rel AND a.attname = 'id')]::int2[])
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'c' AND c.convalidated
            AND c.conname IN ('alert_email_budget_one_row_check',
                              'alert_email_budget_sent_check',
                              'alert_email_budget_suppressed_check')) <> 3
     OR (SELECT count(*) FROM pg_index i WHERE i.indrelid = rel) <> 1 THEN
    RAISE EXCEPTION 'v51: public.alert_email_budget exists with an unexpected shape; refusing';
  END IF;
END $$;

-- 3. Rule 9: RLS on (no FORCE, no policies). Nothing is granted to anyone
--    here. Only when it is off, so a re-run takes no lock.
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.alert_email_budget'::regclass) THEN
    ALTER TABLE public.alert_email_budget ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

-- 4. Prove it inside the transaction; any failure rolls everything back.
DO $$
DECLARE
  bad text;
  rel regclass := 'public.alert_email_budget'::regclass;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
    RAISE EXCEPTION 'v51: RLS must be on for alert_email_budget; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel) THEN
    RAISE EXCEPTION 'v51: alert_email_budget must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid = rel
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v51: % hold privileges on alert_email_budget (rule 9); refusing', bad;
  END IF;
END $$;

-- 5. Ledger row, with the changed-file refusal (as v42-v50).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v51', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v51';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v51: the ledger already records a different sha256 for v51 (this file changed after it was applied); refusing';
  END IF;
END $$;
