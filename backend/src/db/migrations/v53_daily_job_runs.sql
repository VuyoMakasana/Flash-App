-- flash-migration: v53
-- name: daily_job_runs
-- issue: FI-349 (every daily SAST cron re-runs on each restart), alert centre Stage A PR 3
-- before-schema-sha256: 053c212816a5d9cb2b0cd1f9f221472be1653ac623ea132978d54aba08d2fb75
-- after-schema-sha256: dfca649beb90ffcc8d5d26354df66da08d2c08057fa215d1f057ebc0abe8444a
--
-- What (founder decision 2026-12-25, option A of three):
--   ONE new table, public.daily_job_runs: a per-job, per-SAST-day marker that
--   says "this daily job already ran today". Nothing else.
--
--   public.daily_job_runs (0 rows after this file; each job inserts its own
--   row the first time it runs on a given SAST day):
--     job_name   text        NOT NULL -- cronRunner's job name, e.g.
--                'evening-digest'. Text, not an enum: jobs are registered in
--                code (src/server.js) and a new one must not need a
--                migration. No foreign key exists to point it at.
--     sast_date  date        NOT NULL -- the SAST day the run belongs to
--                (cronRunner.sastDateKey, added in #158). Date, not
--                timestamp, for the same reason as alert_email_budget: a
--                daily marker resets at SAST midnight and a plain date
--                cannot drift with the server's time zone.
--     ran_at     timestamptz NOT NULL DEFAULT now() -- when the claim was
--                taken (founder, 2026-12-25). Not needed by the claim
--                itself; it is there so "did the digest actually go out, and
--                when?" is answerable in production with one read-only
--                SELECT, which is how it will be checked.
--     PRIMARY KEY (job_name, sast_date)
--                The whole mechanism. Claiming a day is
--                  INSERT ... ON CONFLICT (job_name, sast_date) DO NOTHING
--                  RETURNING sast_date
--                in ONE statement: exactly one caller gets a row back, every
--                other gets none, whether the second caller is a restart's
--                catch-up, a second Render instance or the 19:30 tick
--                itself. No read-then-write race, and no lock held across a
--                send.
--   RLS on, no policies, nothing granted to anon or authenticated (rule 9),
--   proved in this transaction.
--
--   Why a table at all (FI-349): cronRunner.dueForCatchUp() returns every
--   daily job whose SAST time has passed, on every start -- it asks "has
--   this time passed today?", never "did this already run today?". The
--   catch-up is deliberate and worth keeping (a job must not be skipped
--   because the process happened to be down at its time), so the missing
--   piece is a durable at-most-once marker. Observed in production on
--   2026-12-24: the 06:56 wallet/refund reconciliation emailed its mismatch
--   alert again at 13:33 and 19:17 SAST after two deploys -- three sends of
--   one daily alert. An in-memory marker cannot fix that by definition, and
--   the 19:30 evening digest (Stage A PR 3) must be at-most-once per SAST
--   day or every evening deploy re-sends it.
--
--   Why not a column on alert_email_budget (option B, not chosen): that row
--   is the email counter; a marker for any daily job does not belong in it,
--   and it would only ever serve the digest. This table fixes FI-349 for
--   every daily job, starting with the digest and the wallet reconciliation.
--
--   Rows accumulate at one per job per SAST day (about 16 jobs today, so
--   ~6k rows a year, a few hundred kB). No pruning is added here: a prune
--   would be the first thing to get the dates wrong, and the table is small
--   enough that it can wait for a decision of its own.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
-- BEFORE is v52's AFTER, which is v51's AFTER unchanged -- v52 was
-- data-only, so it moved no schema. Both were applied to production and
-- verified on 2026-12-24.
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV53 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none), held until COMMIT:
--   daily_job_runs: ACCESS EXCLUSIVE on a table this file creates, so no
--     other session can be holding or waiting for anything on it.
--   Nothing else is touched: no existing table is read, altered or locked
--   (the guards read catalogs only), and the new table has no foreign keys,
--   so no other table is locked for a reference. The only shared lock is the
--   ROW EXCLUSIVE the ledger INSERT takes on schema_migrations_ledger.
--   lock_timeout 5s: nothing here can realistically wait for it.
-- Idempotent. A run with a different file hash for v53 fails.
--
-- Deploy order (rule 5): no code reads or writes this table yet. The digest
-- PR (Stage A PR 3) and the wallet-reconciliation claim merge only after
-- step E passes for this file. So applying it changes nothing about how
-- Flash behaves, and rolling it back before that PR also changes nothing.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v53: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v53: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v53: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v53: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v53: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
                       AND a.attname = 'photo_keys') THEN
    RAISE EXCEPTION 'v53: v46 (return_requests.photo_keys) must be applied first; refusing';
  END IF;
  IF to_regclass('public.flash_inventory') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
            AND a.attname IN ('image_urls', 'coming_soon')) <> 2 THEN
    RAISE EXCEPTION 'v53: v47 and v49 (flash_inventory.image_urls, coming_soon) must be applied first; refusing';
  END IF;
  IF to_regclass('public.driver_password_reset_tokens') IS NULL THEN
    RAISE EXCEPTION 'v53: v48 (public.driver_password_reset_tokens) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feed_reports') IS NULL THEN
    RAISE EXCEPTION 'v53: v50 (public.feed_reports) must be applied first; refusing';
  END IF;
  IF to_regclass('public.alert_email_budget') IS NULL THEN
    RAISE EXCEPTION 'v53: v51 (public.alert_email_budget) must be applied first; refusing';
  END IF;
  -- Deliberately NO v52 guard. v52 was data-only: it moved no schema at all,
  -- so the only trace it leaves is its ledger ROW, and a guard may never
  -- depend on data (PROD_MIGRATIONS.md s4 step 1). Step D's rehearsal
  -- restores a schema-only dump in which the ledger is empty, so a
  -- "the ledger has a v52 row" check fails in every rehearsal -- which is
  -- exactly what the first run of this file did before the check was
  -- removed. v51's table above is the newest schema fact there is to check,
  -- and step D re-reads production's real ledger anyway (check 2) before it
  -- applies anything.
END $$;

-- 2. The per-job, per-day marker table.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.daily_job_runs') IS NULL THEN
    CREATE TABLE public.daily_job_runs (
      job_name   text        NOT NULL,
      sast_date  date        NOT NULL,
      ran_at     timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT daily_job_runs_pkey PRIMARY KEY (job_name, sast_date)
    );
  END IF;

  -- Exact shape, whether just created or already there (catalog reads only).
  -- Constraints are counted by kind, not by a single total: which kinds land
  -- in pg_constraint differs between Postgres versions (NOT NULL does from
  -- 18 on), and this file must assert the same thing on every one of them.
  rel := 'public.daily_job_runs'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 3
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('job_name', 'text', true, false),
              ('sast_date', 'date', true, false),
              ('ran_at', 'timestamp with time zone', true, true))) <> 3
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype IN ('p', 'c', 'f', 'u', 'x')) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'p'
                       AND c.conname = 'daily_job_runs_pkey'
                       AND c.conkey = ARRAY[
                             (SELECT a.attnum FROM pg_attribute a
                               WHERE a.attrelid = rel AND a.attname = 'job_name'),
                             (SELECT a.attnum FROM pg_attribute a
                               WHERE a.attrelid = rel AND a.attname = 'sast_date')]::int2[])
     OR (SELECT count(*) FROM pg_index i WHERE i.indrelid = rel) <> 1 THEN
    RAISE EXCEPTION 'v53: public.daily_job_runs exists with an unexpected shape; refusing';
  END IF;
END $$;

-- 3. Rule 9: RLS on (no FORCE, no policies). Nothing is granted to anyone
--    here. Only when it is off, so a re-run takes no lock.
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.daily_job_runs'::regclass) THEN
    ALTER TABLE public.daily_job_runs ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

-- 4. Prove it inside the transaction; any failure rolls everything back.
DO $$
DECLARE
  bad text;
  rel regclass := 'public.daily_job_runs'::regclass;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
    RAISE EXCEPTION 'v53: RLS must be on for daily_job_runs; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel) THEN
    RAISE EXCEPTION 'v53: daily_job_runs must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid = rel
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v53: % hold privileges on daily_job_runs (rule 9); refusing', bad;
  END IF;
END $$;

-- 5. Ledger row, with the changed-file refusal (as v42-v52).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v53', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v53';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v53: the ledger already records a different sha256 for v53 (this file changed after it was applied); refusing';
  END IF;
END $$;
