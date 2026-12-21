-- flash-rollback: v50
-- issue: Flash Feed phase 1 (store posts), PR 1: migration only
--
-- Undoes v50 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Refuses unless the ledger records v50 and nothing later.
--
-- It is meant for "v50 caused a problem soon after it was applied", before
-- the Feed code (PR 2) has used it. So it refuses, and changes nothing, while
-- any of these exist, because undoing v50 would lose or undo them:
--   - a store post (feed_posts.user_id can't become NOT NULL again without
--     deleting it);
--   - a soft-deleted comment (dropping deleted_at would show a removed
--     comment again);
--   - a report (feed_reports would be dropped with it);
--   - the driver_free_month switch set to off (deleting its row would turn
--     the free month back on: no row reads as on). Turn it on in the admin
--     panel first, or set FEATURE_DRIVER_FREE_MONTH=off in Render.
-- On step D's schema-only rehearsal every table is empty, so these pass.
-- Data loss otherwise: the feed and driver_free_month switch rows (the Feed
-- code fails closed without its row; the free month reads as on), photo
-- lists and "removed by Flash" flags on customer posts.
-- WARNING: deploy backend code that no longer uses v50 BEFORE rolling back.
-- Locks: ACCESS EXCLUSIVE on feature_switches, feed_posts, feed_comments,
-- feed_post_products and feed_reports; SHARE ROW EXCLUSIVE on stores, users,
-- admins (dropping FKs); restoring user_id NOT NULL reads feed_posts. All
-- until COMMIT, milliseconds; lock_timeout 5s.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n integer;
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v50 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v50') THEN
    RAISE EXCEPTION 'v50 rollback: the ledger has no v50 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 50) THEN
    RAISE EXCEPTION 'v50 rollback: the ledger records migrations after v50; refusing';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = 'public.feed_posts'::regclass AND NOT a.attisdropped
                AND a.attname = 'store_id') THEN
    EXECUTE 'SELECT count(*)::int FROM public.feed_posts WHERE user_id IS NULL OR store_id IS NOT NULL' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'v50 rollback: % store post(s) exist; user_id cannot be NOT NULL again without deleting them; refusing', n;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = 'public.feed_comments'::regclass AND NOT a.attisdropped
                AND a.attname = 'deleted_at') THEN
    EXECUTE 'SELECT count(*)::int FROM public.feed_comments WHERE deleted_at IS NOT NULL' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'v50 rollback: % removed comment(s) would be shown again; refusing', n;
    END IF;
  END IF;
  IF to_regclass('public.feed_reports') IS NOT NULL THEN
    EXECUTE 'SELECT count(*)::int FROM public.feed_reports' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'v50 rollback: % Feed report(s) would be lost; refusing', n;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.feature_switches WHERE key = 'driver_free_month' AND NOT enabled) THEN
    RAISE EXCEPTION 'v50 rollback: driver_free_month is switched off, and removing its row would turn it on; switch it on first, or set FEATURE_DRIVER_FREE_MONTH=off in Render; refusing';
  END IF;

  -- 6, 5, 4, 3 and 2 of v50, in reverse.
  DROP TABLE IF EXISTS public.feed_reports;
  DROP INDEX IF EXISTS public.idx_feed_post_products_post;
  ALTER TABLE public.feed_comments
    DROP CONSTRAINT IF EXISTS feed_comments_deleted_check,
    DROP COLUMN IF EXISTS deleted_by,
    DROP COLUMN IF EXISTS deleted_at;
  DROP INDEX IF EXISTS public.idx_feed_posts_store;
  ALTER TABLE public.feed_posts
    DROP CONSTRAINT IF EXISTS feed_posts_one_author_check,
    DROP CONSTRAINT IF EXISTS feed_posts_image_urls_check,
    DROP CONSTRAINT IF EXISTS feed_posts_store_id_fkey,
    DROP COLUMN IF EXISTS removed_by_admin,
    DROP COLUMN IF EXISTS image_urls,
    DROP COLUMN IF EXISTS store_id,
    ALTER COLUMN user_id SET NOT NULL;
  DELETE FROM public.feature_switches WHERE key IN ('feed', 'driver_free_month');
  ALTER TABLE public.feature_switches
    DROP CONSTRAINT feature_switches_key_check,
    ADD CONSTRAINT feature_switches_key_check CHECK (key IN (
      'card_payments', 'new_orders', 'cash_orders', 'driver_payouts',
      'store_portal_writes', 'signups', 'premium', 'boosts'));
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v50';
END $$;
