-- flash-rollback: v49
-- issue: coming-soon products (PR A, migration only)
--
-- Undoes v49 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Drops public.flash_inventory.coming_soon and removes the v49 ledger row.
-- Refuses unless the ledger records v49 and nothing later.
--
-- Refuses while any ACTIVE product is marked coming soon: dropping the column
-- would make those items buyable at once, with whatever stock they hold.
-- Deactivate them in the store portal first (a deactivated product stays
-- hidden), then run this again. On step D's schema-only rehearsal every table
-- is empty, so this check passes there.
-- Data loss: which inactive products were marked coming soon (they stay
-- deactivated, so nothing becomes buyable).
-- WARNING: deploy backend code that no longer uses coming_soon BEFORE rolling
-- back, unless that code tolerates the column being absent (the feature PR's
-- reads are written to).
-- Locks: ACCESS EXCLUSIVE on flash_inventory (dropping a column is a catalog
-- change, no rewrite) until COMMIT, milliseconds; lock_timeout 5s.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n integer;
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v49 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v49') THEN
    RAISE EXCEPTION 'v49 rollback: the ledger has no v49 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 49) THEN
    RAISE EXCEPTION 'v49 rollback: the ledger records migrations after v49; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
                AND a.attname = 'coming_soon') THEN
    EXECUTE 'SELECT count(*)::int FROM public.flash_inventory WHERE coming_soon AND is_active' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'v49 rollback: % active product(s) are marked coming soon and would become buyable; deactivate them first; refusing', n;
    END IF;
  END IF;
  ALTER TABLE public.flash_inventory
    DROP COLUMN IF EXISTS coming_soon;
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v49';
END $$;
