-- flash-rollback: v48
-- issue: G-B (G2, driver forgot password)
--
-- Undoes v48 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Drops public.driver_password_reset_tokens (every outstanding driver reset
-- link stops working; no driver account, password or session is touched) and
-- removes the v48 ledger row. Refuses unless the ledger records v48 and
-- nothing later.
-- WARNING: deploy backend code that no longer uses this table BEFORE rolling
-- back, or driver "Forgot password?" requests fail (500) until it is
-- re-applied.
-- Locks: ACCESS EXCLUSIVE on the dropped table and SHARE ROW EXCLUSIVE on
-- drivers (its foreign key is dropped with it) until COMMIT, milliseconds;
-- lock_timeout 5s.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v48 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v48') THEN
    RAISE EXCEPTION 'v48 rollback: the ledger has no v48 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 48) THEN
    RAISE EXCEPTION 'v48 rollback: the ledger records migrations after v48; refusing';
  END IF;
  IF to_regclass('public.driver_password_reset_tokens') IS NOT NULL THEN
    DROP TABLE public.driver_password_reset_tokens;
  END IF;
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v48';
END $$;
