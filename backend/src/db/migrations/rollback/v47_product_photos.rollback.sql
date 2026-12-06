-- flash-rollback: v47
-- issue: cap-drop
--
-- Undoes v47 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Drops flash_inventory_image_urls_check and public.flash_inventory.image_urls,
-- and removes the v47 ledger row. Refuses unless the ledger records v47 and
-- nothing later.
-- Data loss: every product's extra photos and their order are lost (the
-- files stay in storage). image_url, the cover photo, is kept, so every
-- product still shows its cover.
-- The backend checks for image_urls at runtime and falls back to the single
-- photo (image_url) within a minute once it is gone, so no code change is
-- needed first.
-- Locks: ACCESS EXCLUSIVE on flash_inventory (dropping a column is a catalog
-- change, no rewrite) until COMMIT, milliseconds; lock_timeout 5s.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v47 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v47') THEN
    RAISE EXCEPTION 'v47 rollback: the ledger has no v47 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 47) THEN
    RAISE EXCEPTION 'v47 rollback: the ledger records migrations after v47; refusing';
  END IF;
  ALTER TABLE public.flash_inventory
    DROP CONSTRAINT IF EXISTS flash_inventory_image_urls_check,
    DROP COLUMN IF EXISTS image_urls;
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v47';
END $$;
