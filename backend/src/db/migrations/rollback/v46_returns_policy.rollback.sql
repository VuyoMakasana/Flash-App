-- flash-rollback: v46
-- issue: #108
--
-- Undoes v46 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Drops return_requests_policy_check and the seven returns-policy columns on
-- public.return_requests (return_type, resolution, photo_keys,
-- conditions_confirmed, inspection_notes, inspected_at, inspected_by), and
-- removes the v46 ledger row. Refuses unless the ledger records v46 and
-- nothing later.
-- Data loss: the type, chosen remedy, evidence photo ids and inspection
-- notes of every return made after v46 are lost (the photos themselves stay
-- in storage). The return rows, their items and amounts are kept.
-- The backend (PR G2) checks for these columns at runtime and falls back to
-- the pre-v46 returns flow within a minute once they are gone, so no code
-- change is needed first; returns made after v46 then show without a type.
-- Locks: ACCESS EXCLUSIVE on return_requests (dropping columns is a catalog
-- change, no rewrite) until COMMIT, milliseconds; lock_timeout 5s.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v46 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v46') THEN
    RAISE EXCEPTION 'v46 rollback: the ledger has no v46 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 46) THEN
    RAISE EXCEPTION 'v46 rollback: the ledger records migrations after v46; refusing';
  END IF;
  ALTER TABLE public.return_requests
    DROP CONSTRAINT IF EXISTS return_requests_policy_check,
    DROP COLUMN IF EXISTS return_type,
    DROP COLUMN IF EXISTS resolution,
    DROP COLUMN IF EXISTS photo_keys,
    DROP COLUMN IF EXISTS conditions_confirmed,
    DROP COLUMN IF EXISTS inspection_notes,
    DROP COLUMN IF EXISTS inspected_at,
    DROP COLUMN IF EXISTS inspected_by;
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v46';
END $$;
