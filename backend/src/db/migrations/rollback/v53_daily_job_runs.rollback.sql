-- flash-rollback: v53
-- issue: FI-349 (every daily SAST cron re-runs on each restart), alert centre Stage A PR 3
--
-- Undoes v53 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Refuses unless the ledger records v53 and nothing later.
--
-- It is meant for "v53 caused a problem soon after it was applied", before
-- the digest PR that claims a day in this table has been deployed. At that
-- point the table is empty and nothing reads it, so this rollback loses
-- nothing at all.
--
-- Data loss if it is run later, once that code is live: the markers saying
-- which daily jobs have already run today. Nothing about an order, a
-- payment, a driver or a customer is involved. The consequence is exactly
-- the FI-349 behaviour this table exists to stop: the next restart's
-- catch-up may send the evening digest or the wallet-reconciliation alert a
-- second time that day. It does NOT refuse on those rows, because once the
-- code is live rows always exist and a rollback that can never run is no
-- rollback.
--
-- WARNING: deploy backend code that no longer claims a day in
-- daily_job_runs BEFORE rolling back. With that code live and the table
-- gone, the claim would raise "relation does not exist"; the claim helper
-- treats any claim failure as "do not run", so the evening digest and the
-- wallet-reconciliation alert would simply stop going out (they fail safe,
-- they do not crash the cron), and no other job is affected.
--
-- Locks: ACCESS EXCLUSIVE on daily_job_runs (the DROP) and ROW EXCLUSIVE on
-- schema_migrations_ledger (the DELETE), both until COMMIT, milliseconds;
-- lock_timeout 5s. Nothing else is touched.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v53 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v53') THEN
    RAISE EXCEPTION 'v53 rollback: the ledger has no v53 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 53) THEN
    RAISE EXCEPTION 'v53 rollback: the ledger records migrations after v53; refusing';
  END IF;

  DROP TABLE IF EXISTS public.daily_job_runs;
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v53';
END $$;
