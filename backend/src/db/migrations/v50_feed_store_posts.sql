-- flash-migration: v50
-- name: feed_store_posts
-- issue: Flash Feed phase 1 (store posts), PR 1: migration only
-- before-schema-sha256: 3b527319d5af90f1526572a41603b1a8ed0d7b03e1ea4d7b4bb45ec7e012b7ad
-- after-schema-sha256: a34e3f3286ad325991e8535e3d9bd9aca7b885340e2d931a605e1a7a2d4224e0
--
-- What (founder plan approval and decisions 1-11, 2026-12-20):
--   1. public.feature_switches: the key CHECK also allows 'feed' and
--      'driver_free_month' (decision 4, closes FI-269). Seeds feed = false
--      (the Feed stays off until the founder switches it on) and
--      driver_free_month = true (the free month stays on, exactly as today:
--      no row reads as on). ON CONFLICT DO NOTHING: an existing value is
--      never overwritten. Unlike v44, nothing here counts rows, so a later
--      key can't break a re-run of this file.
--   2. public.feed_posts (production: 0 rows, founder's check 2026-12-20):
--        store_id          uuid NULL, FK to stores (no cascade): a store post
--        image_urls        jsonb NOT NULL DEFAULT '[]': up to 5 photos, in
--                          order (image_url stays the cover for old apps)
--        removed_by_admin  boolean NOT NULL DEFAULT false
--        user_id           becomes nullable, with
--        feed_posts_one_author_check: exactly one of user_id / store_id
--        idx_feed_posts_store (store_id, created_at DESC): the portal list
--   3. public.feed_comments: deleted_at timestamptz NULL and deleted_by text
--      NULL ('author' or 'admin'), both set or both empty: a soft delete, so
--      a reported comment keeps its evidence.
--   4. public.feed_post_products: idx_feed_post_products_post (post_id), for
--      the feed query's join.
--   5. New public.feed_reports: a report of a post, or of one comment on it,
--      by a customer. One report per person per post, and per comment.
--      Status pending / reviewed / actioned / dismissed. reason and details
--      are free text with length limits; the API (PR 2) decides the allowed
--      reasons, so changing them needs no migration.
--   Nothing is removed or rewritten. Every new column is NULL or has a
--   constant default (catalog-only, no table rewrite).
--   Rule 9: feed_reports gets RLS on, no policies, nothing for anon or
--   authenticated; the four existing feed tables and feature_switches are
--   checked to still be the same.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3).
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV50 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none), all held until COMMIT
-- (the whole file: milliseconds on production's small tables):
--   feature_switches: ACCESS EXCLUSIVE (the CHECK is replaced; 8 rows are
--     re-checked). The switch reader keeps its last values meanwhile.
--   feed_posts: ACCESS EXCLUSIVE (new columns and constraints; the one-author
--     CHECK and the store FK each read the table, 0 rows on production).
--   stores: SHARE ROW EXCLUSIVE, for the new FK. Store reads carry on;
--     store-row writes (portal settings, admin approval) wait.
--   feed_comments: ACCESS EXCLUSIVE (new columns and CHECK).
--   feed_post_products: SHARE (the index build: blocks writes only).
--   users, admins: SHARE ROW EXCLUSIVE, for feed_reports' FKs (a new table,
--     so no rows are checked). User/admin row writes wait milliseconds.
--   lock_timeout 5s: if any of these is busy, the file fails cleanly and
--   changes nothing. Apply at a quiet time (rule 8).
-- Idempotent. A run with a different file hash for v50 fails.
--
-- Deploy order (rule 5): no code reads or writes any of this until PR 2,
-- which merges only after step E passes. Today's backend ignores switch keys
-- it doesn't know (featureSwitches.js keeps only its own KEYS), so the 'feed'
-- row is harmless; driver_free_month is already in its KEYS and fails open,
-- so seeding it true changes nothing. The admin panel lists the 'feed' row;
-- until PR 2, flipping it only shows "Unknown feature switch: feed".
-- Today's Feed queries name their columns and insert with user_id, so the
-- new columns and the nullable user_id change nothing for them.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v50: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v50: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v50: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v50: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.admin_mfa_recovery_codes') IS NULL THEN
    RAISE EXCEPTION 'v50: v45 (public.admin_mfa_recovery_codes) must be applied first; refusing';
  END IF;
  IF to_regclass('public.return_requests') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.return_requests'::regclass AND NOT a.attisdropped
                       AND a.attname = 'photo_keys') THEN
    RAISE EXCEPTION 'v50: v46 (return_requests.photo_keys) must be applied first; refusing';
  END IF;
  IF to_regclass('public.driver_password_reset_tokens') IS NULL THEN
    RAISE EXCEPTION 'v50: v48 (public.driver_password_reset_tokens) must be applied first; refusing';
  END IF;
  IF to_regclass('public.flash_inventory') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.flash_inventory'::regclass AND NOT a.attisdropped
            AND a.attname IN ('image_urls', 'coming_soon')) <> 2 THEN
    RAISE EXCEPTION 'v50: v47 and v49 (flash_inventory.image_urls, coming_soon) must be applied first; refusing';
  END IF;
  -- The tables this file changes or points at, with the columns it relies on.
  IF to_regclass('public.feed_posts') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.feed_posts'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('id', 'uuid'), ('user_id', 'uuid'), ('image_url', 'text'),
              ('is_active', 'boolean'), ('created_at', 'timestamp with time zone'))) <> 5 THEN
    RAISE EXCEPTION 'v50: public.feed_posts with id, user_id, image_url, is_active and created_at is required; refusing';
  END IF;
  IF to_regclass('public.feed_comments') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.feed_comments'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('id', 'uuid'), ('post_id', 'uuid'), ('user_id', 'uuid'))) <> 3 THEN
    RAISE EXCEPTION 'v50: public.feed_comments with id, post_id and user_id is required; refusing';
  END IF;
  IF to_regclass('public.feed_post_products') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.feed_post_products'::regclass AND NOT a.attisdropped
                       AND a.attname = 'post_id' AND format_type(a.atttypid, a.atttypmod) = 'uuid') THEN
    RAISE EXCEPTION 'v50: public.feed_post_products with post_id is required; refusing';
  END IF;
  IF to_regclass('public.feed_likes') IS NULL THEN
    RAISE EXCEPTION 'v50: public.feed_likes is required; refusing';
  END IF;
  IF (SELECT count(*) FROM pg_constraint c
       WHERE c.contype = 'p' AND c.conrelid IN ('public.stores'::regclass, 'public.users'::regclass, 'public.admins'::regclass)
         AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a
                                WHERE a.attrelid = c.conrelid AND a.attname = 'id'
                                  AND format_type(a.atttypid, a.atttypmod) = 'uuid')]::int2[]) <> 3 THEN
    RAISE EXCEPTION 'v50: public.stores, users and admins with a uuid primary key "id" are required; refusing';
  END IF;
END $$;

-- 2. feature_switches: the CHECK gains two keys; their rows are seeded.
DO $$
DECLARE
  chk text;
  all_keys text[] := ARRAY['card_payments', 'new_orders', 'cash_orders', 'driver_payouts',
                           'store_portal_writes', 'signups', 'premium', 'boosts',
                           'feed', 'driver_free_month'];
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO chk
    FROM pg_constraint c
   WHERE c.conrelid = 'public.feature_switches'::regclass AND c.contype = 'c'
     AND c.conname = 'feature_switches_key_check';
  IF chk IS NULL THEN
    RAISE EXCEPTION 'v50: feature_switches_key_check is missing; refusing';
  END IF;

  IF position('''feed''' IN chk) = 0 OR position('''driver_free_month''' IN chk) = 0 THEN
    ALTER TABLE public.feature_switches
      DROP CONSTRAINT feature_switches_key_check,
      ADD CONSTRAINT feature_switches_key_check CHECK (key IN (
        'card_payments', 'new_orders', 'cash_orders', 'driver_payouts',
        'store_portal_writes', 'signups', 'premium', 'boosts',
        'feed', 'driver_free_month'));
    SELECT pg_get_constraintdef(c.oid) INTO chk
      FROM pg_constraint c
     WHERE c.conrelid = 'public.feature_switches'::regclass AND c.contype = 'c'
       AND c.conname = 'feature_switches_key_check';
  END IF;

  -- Exact shape: one CHECK, and it names all ten keys (a later migration may
  -- add more; that doesn't make this check fail).
  IF (SELECT count(*) FROM unnest(all_keys) k WHERE position('''' || k || '''' IN chk) > 0) <> 10
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = 'public.feature_switches'::regclass AND c.contype = 'c') <> 1 THEN
    RAISE EXCEPTION 'v50: feature_switches_key_check has an unexpected shape; refusing';
  END IF;
END $$;

INSERT INTO public.feature_switches (key, enabled) VALUES
  ('feed',              false),
  ('driver_free_month', true)
ON CONFLICT (key) DO NOTHING;

-- 3. feed_posts: store posts, photos, "removed by Flash", exactly one author.
DO $$
DECLARE
  rel oid := 'public.feed_posts'::regclass;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = rel AND NOT a.attisdropped AND a.attname = 'store_id') THEN
    ALTER TABLE public.feed_posts
      ADD COLUMN store_id uuid,
      ADD COLUMN image_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN removed_by_admin boolean NOT NULL DEFAULT false,
      ALTER COLUMN user_id DROP NOT NULL,
      ADD CONSTRAINT feed_posts_store_id_fkey FOREIGN KEY (store_id)
        REFERENCES public.stores (id),
      ADD CONSTRAINT feed_posts_image_urls_check CHECK (
        CASE WHEN jsonb_typeof(image_urls) = 'array'
             THEN jsonb_array_length(image_urls) <= 5
             ELSE false END),
      ADD CONSTRAINT feed_posts_one_author_check CHECK (
        (user_id IS NOT NULL) <> (store_id IS NOT NULL));
  END IF;

  IF to_regclass('public.idx_feed_posts_store') IS NULL THEN
    CREATE INDEX idx_feed_posts_store ON public.feed_posts (store_id, created_at DESC);
  END IF;

  -- Exact shape, whether just added or already there (catalog reads only).
  IF (SELECT count(*) FROM pg_attribute a
       WHERE a.attrelid = rel AND NOT a.attisdropped
         AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
           ('store_id', 'uuid', false, false),
           ('image_urls', 'jsonb', true, true),
           ('removed_by_admin', 'boolean', true, true),
           ('user_id', 'uuid', false, false))) <> 4
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'f' AND c.conname = 'feed_posts_store_id_fkey'
                       AND c.confrelid = 'public.stores'::regclass AND c.confdeltype = 'a' AND c.convalidated)
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'c' AND c.convalidated
            AND c.conname IN ('feed_posts_image_urls_check', 'feed_posts_one_author_check')) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_index i
                     WHERE i.indrelid = rel
                       AND i.indexrelid = 'public.idx_feed_posts_store'::regclass
                       AND NOT i.indisunique AND i.indnatts = 2
                       AND i.indkey[0] = (SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = rel AND a.attname = 'store_id')
                       AND i.indkey[1] = (SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = rel AND a.attname = 'created_at')) THEN
    RAISE EXCEPTION 'v50: public.feed_posts has an unexpected shape for the store-post columns; refusing';
  END IF;
END $$;

-- 4. feed_comments: soft delete (who removed it, and when).
DO $$
DECLARE
  rel oid := 'public.feed_comments'::regclass;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = rel AND NOT a.attisdropped AND a.attname = 'deleted_at') THEN
    ALTER TABLE public.feed_comments
      ADD COLUMN deleted_at timestamptz,
      ADD COLUMN deleted_by text,
      ADD CONSTRAINT feed_comments_deleted_check CHECK (
        (deleted_at IS NULL AND deleted_by IS NULL)
        OR (deleted_at IS NOT NULL AND deleted_by IN ('author', 'admin')));
  END IF;

  IF (SELECT count(*) FROM pg_attribute a
       WHERE a.attrelid = rel AND NOT a.attisdropped
         AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
           ('deleted_at', 'timestamp with time zone', false, false),
           ('deleted_by', 'text', false, false))) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'c' AND c.convalidated
                       AND c.conname = 'feed_comments_deleted_check') THEN
    RAISE EXCEPTION 'v50: public.feed_comments has an unexpected shape for the soft-delete columns; refusing';
  END IF;
END $$;

-- 5. feed_post_products: an index for the feed query's join.
DO $$
DECLARE
  rel oid := 'public.feed_post_products'::regclass;
BEGIN
  IF to_regclass('public.idx_feed_post_products_post') IS NULL THEN
    CREATE INDEX idx_feed_post_products_post ON public.feed_post_products (post_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indrelid = rel
                    AND i.indexrelid = 'public.idx_feed_post_products_post'::regclass
                    AND NOT i.indisunique AND i.indnatts = 1
                    AND i.indkey[0] = (SELECT a.attnum FROM pg_attribute a WHERE a.attrelid = rel AND a.attname = 'post_id')) THEN
    RAISE EXCEPTION 'v50: idx_feed_post_products_post has an unexpected shape; refusing';
  END IF;
END $$;

-- 6. feed_reports: customers' reports of posts and comments.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.feed_reports') IS NULL THEN
    CREATE TABLE public.feed_reports (
      id           uuid        NOT NULL DEFAULT gen_random_uuid(),
      post_id      uuid        NOT NULL,
      comment_id   uuid,
      reporter_id  uuid        NOT NULL,
      reason       text        NOT NULL,
      details      text,
      status       text        NOT NULL DEFAULT 'pending',
      admin_notes  text,
      reviewed_by  uuid,
      reviewed_at  timestamptz,
      created_at   timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT feed_reports_pkey PRIMARY KEY (id),
      CONSTRAINT feed_reports_post_id_fkey FOREIGN KEY (post_id)
        REFERENCES public.feed_posts (id) ON DELETE CASCADE,
      CONSTRAINT feed_reports_comment_id_fkey FOREIGN KEY (comment_id)
        REFERENCES public.feed_comments (id) ON DELETE CASCADE,
      CONSTRAINT feed_reports_reporter_id_fkey FOREIGN KEY (reporter_id)
        REFERENCES public.users (id) ON DELETE CASCADE,
      CONSTRAINT feed_reports_reviewed_by_fkey FOREIGN KEY (reviewed_by)
        REFERENCES public.admins (id),
      CONSTRAINT feed_reports_reason_check CHECK (char_length(reason) BETWEEN 1 AND 50),
      CONSTRAINT feed_reports_details_check CHECK (details IS NULL OR char_length(details) <= 1000),
      CONSTRAINT feed_reports_status_check CHECK (status IN ('pending', 'reviewed', 'actioned', 'dismissed'))
    );
  END IF;

  -- One report per person per post (comment_id empty), and per comment.
  IF to_regclass('public.feed_reports_one_per_post') IS NULL THEN
    CREATE UNIQUE INDEX feed_reports_one_per_post
      ON public.feed_reports (reporter_id, post_id) WHERE comment_id IS NULL;
  END IF;
  IF to_regclass('public.feed_reports_one_per_comment') IS NULL THEN
    CREATE UNIQUE INDEX feed_reports_one_per_comment
      ON public.feed_reports (reporter_id, comment_id) WHERE comment_id IS NOT NULL;
  END IF;
  -- The admin queue: newest pending first.
  IF to_regclass('public.idx_feed_reports_status') IS NULL THEN
    CREATE INDEX idx_feed_reports_status ON public.feed_reports (status, created_at DESC);
  END IF;

  rel := 'public.feed_reports'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 11
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('id', 'uuid', true, true),
              ('post_id', 'uuid', true, false),
              ('comment_id', 'uuid', false, false),
              ('reporter_id', 'uuid', true, false),
              ('reason', 'text', true, false),
              ('details', 'text', false, false),
              ('status', 'text', true, true),
              ('admin_notes', 'text', false, false),
              ('reviewed_by', 'uuid', false, false),
              ('reviewed_at', 'timestamp with time zone', false, false),
              ('created_at', 'timestamp with time zone', true, true))) <> 11
     OR (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = rel) <> 8
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'f' AND (c.conname, c.confrelid, c.confdeltype) IN (
            ('feed_reports_post_id_fkey', 'public.feed_posts'::regclass, 'c'),
            ('feed_reports_comment_id_fkey', 'public.feed_comments'::regclass, 'c'),
            ('feed_reports_reporter_id_fkey', 'public.users'::regclass, 'c'),
            ('feed_reports_reviewed_by_fkey', 'public.admins'::regclass, 'a'))) <> 4
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'c'
            AND c.conname IN ('feed_reports_reason_check', 'feed_reports_details_check', 'feed_reports_status_check')) <> 3
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'p' AND c.conname = 'feed_reports_pkey')
     OR (SELECT count(*) FROM pg_index i WHERE i.indrelid = rel) <> 4
     OR (SELECT count(*) FROM pg_index i
          WHERE i.indrelid = rel AND i.indisunique AND i.indpred IS NOT NULL
            AND i.indexrelid IN ('public.feed_reports_one_per_post'::regclass,
                                 'public.feed_reports_one_per_comment'::regclass)) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_index i
                     WHERE i.indrelid = rel AND NOT i.indisunique AND i.indnatts = 2
                       AND i.indexrelid = 'public.idx_feed_reports_status'::regclass) THEN
    RAISE EXCEPTION 'v50: public.feed_reports exists with an unexpected shape; refusing';
  END IF;
END $$;

-- 7. Rule 9: RLS on for feed_reports (no FORCE, no policies). Nothing is
--    granted to anyone here. Only when it is off, so a re-run takes no lock.
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.feed_reports'::regclass) THEN
    ALTER TABLE public.feed_reports ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

-- 8. Prove it inside the transaction, for the new table and every table this
--    file touched; any failure rolls everything back.
DO $$
DECLARE
  bad text;
  tabs regclass[] := ARRAY['public.feed_reports'::regclass, 'public.feed_posts'::regclass,
                           'public.feed_comments'::regclass, 'public.feed_post_products'::regclass,
                           'public.feed_likes'::regclass, 'public.feature_switches'::regclass];
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
    FROM pg_class c WHERE c.oid = ANY (tabs) AND NOT c.relrowsecurity;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v50: RLS must be on for %; refusing', bad;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = ANY (tabs)) THEN
    RAISE EXCEPTION 'v50: the feed tables and feature_switches must have no policies; refusing';
  END IF;
  SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
    JOIN pg_roles g ON g.oid = a.grantee
   WHERE c.oid = ANY (tabs)
     AND g.rolname IN ('anon', 'authenticated');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v50: % hold privileges on a feed table or feature_switches (rule 9); refusing', bad;
  END IF;
  IF (SELECT count(*) FROM public.feature_switches WHERE key IN ('feed', 'driver_free_month')) <> 2 THEN
    RAISE EXCEPTION 'v50: the feed and driver_free_month switch rows are missing; refusing';
  END IF;
END $$;

-- 9. Ledger row, with the changed-file refusal (as v42-v49).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v50', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v50';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v50: the ledger already records a different sha256 for v50 (this file changed after it was applied); refusing';
  END IF;
END $$;
