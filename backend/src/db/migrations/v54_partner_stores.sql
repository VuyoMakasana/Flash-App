-- flash-migration: v54
-- name: partner_stores
-- issue: partner stores Stage 0 PR 3 (FI-093, FI-312, FI-326, the approval gates)
-- before-schema-sha256: dfca649beb90ffcc8d5d26354df66da08d2c08057fa215d1f057ebc0abe8444a
-- after-schema-sha256: 0dcf30ea52cd47ecb10c9828789fcfc2b4fc0069b5f1c0894f95a4567ef7d811
--
-- What (the Stage 0 design record, docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md,
-- approved by the founder 2026-12-27). Everything here is ADDITIVE: one new
-- column with a constant default, three new tables, one widened CHECK, two
-- seeded rows. Nothing is removed, renamed or rewritten.
--
--   1. public.stores.is_flash_owned boolean NOT NULL DEFAULT false
--      How Flash tells its OWN stock from a partner store's, and the single
--      source of truth for it (design record S2). Seeded true for Flash
--      Closet, 91fff27c-c2bb-4f06-8147-c72cb9f8db7a -- the only store
--      production has that is Flash's own (founder-verified 2026-12-27; the
--      only other rows are a suspended test store and a rejected one).
--      Chosen over hard-coding that UUID in the cash guard, the split builder
--      and the approval gate, and over deriving it from "has a subaccount"
--      (which conflates two facts, so a subaccount wrongly attached to Flash
--      Closet would silently route Flash's own takings into it).
--      NOT NULL with a constant default is catalog-only on Postgres 11+: no
--      table rewrite, no long lock, whatever the row count.
--
--   2. public.store_subaccounts (0 rows after this file)
--      A store's Paystack SUBACCOUNT, so a customer's card payment splits at
--      the moment it is made and the store's share settles straight to the
--      store's own bank. THE NON-NEGOTIABLE RULE: Flash never receives, holds
--      or pays out a partner store's money. This table REPLACES the design in
--      store_transfer_recipients (a transfer recipient is a destination Flash
--      SENDS money to, which is the wrong shape); that table and its rows are
--      kept, never deleted, so "where was this store's money sent in March"
--      stays answerable, and nothing new is ever written to it (design
--      record S6).
--        subaccount_code   Paystack's ACCT_xxx. A payment credential: like
--                          recipient_code it is never exposed by a model's
--                          PUBLIC_COLUMNS and never browsable in the admin
--                          panel (src/config/adminCoverage.js).
--        account_last4     FOUR DIGITS ONLY. The full bank account number is
--                          deliberately not stored, exactly as v38 decided
--                          for recipients; bank_name + account_last4 +
--                          account_name answer the only real support question.
--        is_active         with a PARTIAL UNIQUE INDEX: a store has AT MOST
--                          ONE active subaccount, enforced by the database,
--                          not by controller discipline -- two concurrent
--                          "change my bank account" requests cannot both
--                          succeed and leave a later split picking whichever
--                          row it read first. Superseded rows are kept.
--        created_by        the store user who registered it (NULL allowed, as
--                          store_transfer_recipients.created_by).
--
--   3. public.store_agreement_acceptances (0 rows after this file)
--      Who accepted which version of the store agreement, and when
--      (docs/STORE_AGREEMENT_PLACEHOLDER.md clause 11). UNIQUE (store_id,
--      version), so a store accepts a version once and a NEW version is a new
--      row -- publishing v1 therefore does not silently inherit anyone's
--      draft-0 acceptance, it asks again. That is the whole point of recording
--      a version string rather than a boolean.
--        accepted_by       NOT NULL, no ON DELETE action: the person who
--                          accepted can never be deleted out from under the
--                          record. Nothing in the backend deletes store_users
--                          rows, and stores are never deleted either (the
--                          admin panel's delete and bulkDelete are both
--                          inaccessible, and store_transfer_recipients
--                          already blocks a store delete the same way).
--      NO ip address and NO user agent, deliberately: the clause needs the
--      time, the store and the person, and POPIA makes anything more a
--      liability rather than evidence.
--
--   4. public.store_refund_recoveries (0 rows after this file)
--      What Flash is left out of pocket for when a refund lands after the
--      store's share has already settled, or when a chargeback is debited
--      from Flash -- RECORDED, NEVER AUTO-DEDUCTED (founder decision 8,
--      option (i), 2026-12-27). One row per event: the order, the store, the
--      amount, the cause and a status of owed / recovered / written_off.
--      Recovery happens by invoice under the agreement.
--      The two rejected alternatives both put Flash back in the money path:
--      netting it off a later order's split makes one customer's order pay
--      for another's refund, and debiting a transfer recipient is the very
--      design S6 retires. Nothing in this table moves money; it is a record.
--        paystack_refund_id  NULL for a chargeback, which has no refund id.
--        resolved_at         when it stopped being owed. No CHECK couples it
--                            to status: PR 7 owns that logic, and a coupled
--                            CHECK written before the code exists is a guess.
--
--   5. public.feature_switches: the key CHECK gains 'partner_stores' and the
--      row is seeded FALSE. The switch is FAIL-CLOSED in code (PR 4 adds it
--      to featureSwitches.js FAIL_CLOSED), so no row, a cold start and a
--      failed read all mean off. It is NOT a route guard -- a 503 would break
--      the whole catalog -- it filters partner-store products out of
--      /api/inventory and /api/storefront exactly as a suspended store's
--      products already drop out. ON CONFLICT DO NOTHING: an existing value
--      is never overwritten. Nothing here counts switch rows, so a later key
--      cannot break a re-run of this file.
--
--   Rule 9: the three new tables get RLS on (no FORCE, no policies) and
--   nothing is granted to anon or authenticated; stores and feature_switches
--   are checked to still have RLS on. All proved inside this transaction.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3). BEFORE is
-- v53's AFTER, applied to production and verified 2026-12-26.
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV54 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Locks (first apply only; a re-run takes none), all held until COMMIT:
--   stores: ACCESS EXCLUSIVE for the new column (catalog-only, no rewrite)
--     and ROW EXCLUSIVE for the one-row seed UPDATE; then SHARE ROW EXCLUSIVE
--     as the three new tables' foreign keys are added. Store reads carry on;
--     store-row writes (the portal's settings, an admin approval) wait
--     milliseconds on production's 3 rows.
--   feature_switches: ACCESS EXCLUSIVE (the CHECK is replaced, so its 10 rows
--     are re-checked) and ROW EXCLUSIVE for the seed INSERT. The switch
--     reader keeps its last cached values meanwhile.
--   store_users, orders: SHARE ROW EXCLUSIVE, for the new tables' foreign
--     keys. No row of either is read: the referencing tables are new and
--     empty. Order writes wait milliseconds.
--   store_subaccounts, store_agreement_acceptances, store_refund_recoveries:
--     ACCESS EXCLUSIVE on tables this file creates, so nothing else can hold
--     or wait on them.
--   lock_timeout 5s: if anything is busy the file fails cleanly and changes
--   nothing. Apply at a quiet time (rule 8).
-- Idempotent. A run with a different file hash for v54 fails.
--
-- Deploy order (rule 5): NO CODE READS OR WRITES ANY OF THIS YET. PR 4 is the
-- first that does, and it merges only after step E passes for this file.
-- Today's backend ignores switch keys it does not know (featureSwitches.js
-- keeps only its own KEYS), so the partner_stores row is inert -- the admin
-- panel lists it, and flipping it before PR 4 only prints "Unknown feature
-- switch: partner_stores". Today's store queries name their columns, so the
-- new stores column changes nothing for them. Applying this file therefore
-- changes nothing about how Flash behaves, and rolling it back before PR 4
-- also changes nothing.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v54: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v54: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v54: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.feature_switches') IS NULL THEN
    RAISE EXCEPTION 'v54: v44 (public.feature_switches) must be applied first; refusing';
  END IF;
  IF to_regclass('public.daily_job_runs') IS NULL THEN
    RAISE EXCEPTION 'v54: v53 (public.daily_job_runs) must be applied first; refusing';
  END IF;
  -- The three tables this file points at. stores and store_users arrive with
  -- the base schema; orders is the oldest table there is.
  IF to_regclass('public.stores') IS NULL
     OR to_regclass('public.store_users') IS NULL
     OR to_regclass('public.orders') IS NULL THEN
    RAISE EXCEPTION 'v54: stores, store_users and orders must all exist; refusing';
  END IF;
  -- orders.store_id became uuid in v27 and gained its FK in v41. The new
  -- tables key off orders(id), but a stores-shaped orders table is the thing
  -- that makes this migration meaningful at all, so it is checked.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.orders'::regclass AND NOT a.attisdropped
                    AND a.attname = 'store_id'
                    AND format_type(a.atttypid, a.atttypmod) = 'uuid') THEN
    RAISE EXCEPTION 'v54: orders.store_id must be uuid (v27/v41); refusing';
  END IF;
  -- v36's status column: the approval gates in PR 8 hang off it.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.stores'::regclass AND NOT a.attisdropped
                    AND a.attname = 'status') THEN
    RAISE EXCEPTION 'v54: v36 (stores.status) must be applied first; refusing';
  END IF;
END $$;

-- 2. stores.is_flash_owned, and Flash Closet seeded true.
DO $$
DECLARE
  rel oid := 'public.stores'::regclass;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = rel AND NOT a.attisdropped AND a.attname = 'is_flash_owned') THEN
    ALTER TABLE public.stores
      ADD COLUMN is_flash_owned boolean NOT NULL DEFAULT false;
  END IF;

  -- Exact shape, whether just added or already there (catalog reads only).
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = rel AND NOT a.attisdropped
                    AND a.attname = 'is_flash_owned'
                    AND format_type(a.atttypid, a.atttypmod) = 'boolean'
                    AND a.attnotnull
                    AND a.atthasdef) THEN
    RAISE EXCEPTION 'v54: stores.is_flash_owned exists with an unexpected shape; refusing';
  END IF;
  -- The default's exact VALUE is deliberately not read here: pg_get_expr()
  -- locks the table and PROD_MIGRATIONS.md s4 step 1 forbids it in a guard.
  -- Same reasoning as v41's S1 (SCHEMA_BASELINE.md s9): "boolean, NOT NULL,
  -- has a default" is checked from pg_attribute, and the default being
  -- exactly false is enforced by step E's fingerprint comparison -- a
  -- DEFAULT true would not match the committed AFTER baseline.
END $$;

-- Flash Closet, and nothing else. Idempotent: the second run matches no row.
-- In step D's rehearsal (a schema-only dump) this matches no row either,
-- which is why it is a plain UPDATE and not a guard.
UPDATE public.stores
   SET is_flash_owned = true
 WHERE id = '91fff27c-c2bb-4f06-8147-c72cb9f8db7a'::uuid
   AND is_flash_owned = false;

-- 3. store_subaccounts: the store's own Paystack subaccount.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.store_subaccounts') IS NULL THEN
    CREATE TABLE public.store_subaccounts (
      id              uuid        NOT NULL DEFAULT gen_random_uuid(),
      store_id        uuid        NOT NULL,
      subaccount_code text        NOT NULL,
      bank_code       text        NOT NULL,
      bank_name       text,
      account_last4   text        NOT NULL,
      account_name    text        NOT NULL,
      is_active       boolean     NOT NULL DEFAULT true,
      created_by      uuid,
      created_at      timestamptz NOT NULL DEFAULT now(),
      updated_at      timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_subaccounts_pkey PRIMARY KEY (id),
      CONSTRAINT store_subaccounts_store_id_fkey FOREIGN KEY (store_id) REFERENCES public.stores(id),
      CONSTRAINT store_subaccounts_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.store_users(id),
      CONSTRAINT store_subaccounts_subaccount_code_check CHECK (char_length(subaccount_code) BETWEEN 1 AND 100),
      CONSTRAINT store_subaccounts_account_last4_check CHECK (account_last4 ~ '^[0-9]{4}$'),
      CONSTRAINT store_subaccounts_account_name_check CHECK (char_length(account_name) BETWEEN 1 AND 255)
    );
  END IF;

  rel := 'public.store_subaccounts'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 11
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('id', 'uuid', true, true),
              ('store_id', 'uuid', true, false),
              ('subaccount_code', 'text', true, false),
              ('bank_code', 'text', true, false),
              ('bank_name', 'text', false, false),
              ('account_last4', 'text', true, false),
              ('account_name', 'text', true, false),
              ('is_active', 'boolean', true, true),
              ('created_by', 'uuid', false, false),
              ('created_at', 'timestamp with time zone', true, true),
              ('updated_at', 'timestamp with time zone', true, true))) <> 11
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'p') <> 1
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'f') <> 2
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'c') <> 3
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype IN ('u', 'x')) <> 0 THEN
    RAISE EXCEPTION 'v54: public.store_subaccounts exists with an unexpected shape; refusing';
  END IF;
END $$;

-- AT MOST ONE active subaccount per store, enforced by the database. Without
-- this, two concurrent bank-detail changes could both commit and a later
-- split would pick whichever active row it happened to read first.
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_subaccounts_one_active
  ON public.store_subaccounts (store_id) WHERE is_active;

-- Superseded subaccounts are kept, never deleted: "which account did this
-- store's money settle to in March" must stay answerable.
CREATE INDEX IF NOT EXISTS idx_store_subaccounts_store_created
  ON public.store_subaccounts (store_id, created_at DESC);

-- ONE STORE PER SUBACCOUNT CODE, FOREVER (founder's review, 2026-12-27).
-- Deliberately global, not WHERE is_active: a superseded row keeps its code,
-- and if another store could claim that code, that store's sales would
-- settle into the first store's bank account. A split is built from the code
-- alone, so this is the index that makes "whose money is this" answerable
-- from the code itself rather than from whichever row was read first.
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_subaccounts_code
  ON public.store_subaccounts (subaccount_code);

-- 4. store_agreement_acceptances: who accepted which version, and when.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.store_agreement_acceptances') IS NULL THEN
    CREATE TABLE public.store_agreement_acceptances (
      id          uuid        NOT NULL DEFAULT gen_random_uuid(),
      store_id    uuid        NOT NULL,
      accepted_by uuid        NOT NULL,
      version     text        NOT NULL,
      accepted_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT store_agreement_acceptances_pkey PRIMARY KEY (id),
      CONSTRAINT store_agreement_acceptances_store_id_version_key UNIQUE (store_id, version),
      CONSTRAINT store_agreement_acceptances_store_id_fkey FOREIGN KEY (store_id) REFERENCES public.stores(id),
      CONSTRAINT store_agreement_acceptances_accepted_by_fkey FOREIGN KEY (accepted_by) REFERENCES public.store_users(id),
      CONSTRAINT store_agreement_acceptances_version_check CHECK (char_length(version) BETWEEN 1 AND 40)
    );
  END IF;

  rel := 'public.store_agreement_acceptances'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 5
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('id', 'uuid', true, true),
              ('store_id', 'uuid', true, false),
              ('accepted_by', 'uuid', true, false),
              ('version', 'text', true, false),
              ('accepted_at', 'timestamp with time zone', true, true))) <> 5
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'p') <> 1
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'u') <> 1
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'f') <> 2
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'c') <> 1
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'x') <> 0
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = rel AND c.contype = 'u'
                       AND c.conname = 'store_agreement_acceptances_store_id_version_key'
                       AND c.conkey = ARRAY[
                             (SELECT a.attnum FROM pg_attribute a
                               WHERE a.attrelid = rel AND a.attname = 'store_id'),
                             (SELECT a.attnum FROM pg_attribute a
                               WHERE a.attrelid = rel AND a.attname = 'version')]::int2[]) THEN
    RAISE EXCEPTION 'v54: public.store_agreement_acceptances exists with an unexpected shape; refusing';
  END IF;
END $$;

-- 5. store_refund_recoveries: recorded, never auto-deducted.
DO $$
DECLARE
  rel oid;
BEGIN
  IF to_regclass('public.store_refund_recoveries') IS NULL THEN
    CREATE TABLE public.store_refund_recoveries (
      id                 uuid          NOT NULL DEFAULT gen_random_uuid(),
      order_id           uuid          NOT NULL,
      store_id           uuid          NOT NULL,
      amount             numeric(10,2) NOT NULL,
      cause              text          NOT NULL,
      status             text          NOT NULL DEFAULT 'owed',
      paystack_refund_id text,
      resolved_at        timestamptz,
      admin_notes        text,
      created_at         timestamptz   NOT NULL DEFAULT now(),
      updated_at         timestamptz   NOT NULL DEFAULT now(),
      CONSTRAINT store_refund_recoveries_pkey PRIMARY KEY (id),
      CONSTRAINT store_refund_recoveries_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id),
      CONSTRAINT store_refund_recoveries_store_id_fkey FOREIGN KEY (store_id) REFERENCES public.stores(id),
      CONSTRAINT store_refund_recoveries_amount_check CHECK (amount > 0),
      CONSTRAINT store_refund_recoveries_cause_check CHECK (cause = ANY (ARRAY['refund', 'partial_refund', 'return', 'chargeback'])),
      CONSTRAINT store_refund_recoveries_status_check CHECK (status = ANY (ARRAY['owed', 'recovered', 'written_off'])),
      CONSTRAINT store_refund_recoveries_paystack_refund_id_check CHECK (paystack_refund_id IS NULL OR char_length(paystack_refund_id) <= 100),
      CONSTRAINT store_refund_recoveries_admin_notes_check CHECK (admin_notes IS NULL OR char_length(admin_notes) <= 1000)
    );
  END IF;

  rel := 'public.store_refund_recoveries'::regclass;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped) <> 11
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = rel AND a.attnum > 0 AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef) IN (
              ('id', 'uuid', true, true),
              ('order_id', 'uuid', true, false),
              ('store_id', 'uuid', true, false),
              ('amount', 'numeric(10,2)', true, false),
              ('cause', 'text', true, false),
              ('status', 'text', true, true),
              ('paystack_refund_id', 'text', false, false),
              ('resolved_at', 'timestamp with time zone', false, false),
              ('admin_notes', 'text', false, false),
              ('created_at', 'timestamp with time zone', true, true),
              ('updated_at', 'timestamp with time zone', true, true))) <> 11
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'p') <> 1
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'f') <> 2
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype = 'c') <> 5
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = rel AND c.contype IN ('u', 'x')) <> 0 THEN
    RAISE EXCEPTION 'v54: public.store_refund_recoveries exists with an unexpected shape; refusing';
  END IF;
END $$;

-- "What does this store still owe Flash" and "what came out of this order".
CREATE INDEX IF NOT EXISTS idx_store_refund_recoveries_store_status
  ON public.store_refund_recoveries (store_id, status);
CREATE INDEX IF NOT EXISTS idx_store_refund_recoveries_order
  ON public.store_refund_recoveries (order_id);

-- ONE RECOVERY RECORD PER PAYSTACK REFUND (founder's review, 2026-12-27).
-- Paystack retries a webhook until it is acknowledged, so without this a
-- retry would record the same refund as owed a second time and double what
-- the store is asked to pay back. Partial because the id is NULL until
-- Paystack has actually issued the refund: several rows may be waiting for
-- one. (A plain UNIQUE index would also allow many NULLs, since NULL is
-- never equal to NULL -- the predicate states the intent instead of
-- relying on that.)
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_refund_recoveries_refund_id
  ON public.store_refund_recoveries (paystack_refund_id)
  WHERE paystack_refund_id IS NOT NULL;

-- 5b. The indexes, asserted rather than assumed. Three of them carry money
--     invariants the whole split depends on -- one active subaccount per
--     store, one store per subaccount code, one recovery per Paystack refund
--     id -- and an index that silently failed to be created would show up
--     only on the day a store changes its bank account, or the day Paystack
--     retries a refund webhook.
DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_indexdef(i.indexrelid) INTO def
    FROM pg_index i
   WHERE i.indrelid = 'public.store_subaccounts'::regclass
     AND i.indexrelid::regclass::text = 'idx_store_subaccounts_one_active';
  IF def IS NULL OR NOT EXISTS (SELECT 1 FROM pg_index i
                                 WHERE i.indexrelid::regclass::text = 'idx_store_subaccounts_one_active'
                                   AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'v54: idx_store_subaccounts_one_active must be a partial UNIQUE index; refusing';
  END IF;

  -- One store per subaccount code: UNIQUE over EVERY row, not a partial one.
  -- A partial version of this index would let a superseded row's code be
  -- re-used by another store, which is the exact failure it exists to stop.
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indrelid = 'public.store_subaccounts'::regclass
                    AND i.indexrelid::regclass::text = 'idx_store_subaccounts_code'
                    AND i.indisunique AND i.indpred IS NULL) THEN
    RAISE EXCEPTION 'v54: idx_store_subaccounts_code must be a UNIQUE index over every row; refusing';
  END IF;

  -- One recovery per Paystack refund id, and NULLs still allowed: a UNIQUE
  -- index without the predicate would be wrong the other way round.
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indrelid = 'public.store_refund_recoveries'::regclass
                    AND i.indexrelid::regclass::text = 'idx_store_refund_recoveries_refund_id'
                    AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'v54: idx_store_refund_recoveries_refund_id must be a partial UNIQUE index; refusing';
  END IF;

  IF (SELECT count(*) FROM pg_index i WHERE i.indrelid = 'public.store_subaccounts'::regclass) <> 4
     OR (SELECT count(*) FROM pg_index i WHERE i.indrelid = 'public.store_agreement_acceptances'::regclass) <> 2
     OR (SELECT count(*) FROM pg_index i WHERE i.indrelid = 'public.store_refund_recoveries'::regclass) <> 4 THEN
    RAISE EXCEPTION 'v54: the new tables do not carry exactly the expected indexes; refusing';
  END IF;
END $$;

-- 6. feature_switches: the CHECK gains one key; its row is seeded false.
DO $$
DECLARE
  chk text;
  all_keys text[] := ARRAY['card_payments', 'new_orders', 'cash_orders', 'driver_payouts',
                           'store_portal_writes', 'signups', 'premium', 'boosts',
                           'feed', 'driver_free_month', 'partner_stores'];
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO chk
    FROM pg_constraint c
   WHERE c.conrelid = 'public.feature_switches'::regclass AND c.contype = 'c'
     AND c.conname = 'feature_switches_key_check';
  IF chk IS NULL THEN
    RAISE EXCEPTION 'v54: feature_switches_key_check is missing; refusing';
  END IF;

  IF position('''partner_stores''' IN chk) = 0 THEN
    ALTER TABLE public.feature_switches
      DROP CONSTRAINT feature_switches_key_check,
      ADD CONSTRAINT feature_switches_key_check CHECK (key IN (
        'card_payments', 'new_orders', 'cash_orders', 'driver_payouts',
        'store_portal_writes', 'signups', 'premium', 'boosts',
        'feed', 'driver_free_month', 'partner_stores'));
    SELECT pg_get_constraintdef(c.oid) INTO chk
      FROM pg_constraint c
     WHERE c.conrelid = 'public.feature_switches'::regclass AND c.contype = 'c'
       AND c.conname = 'feature_switches_key_check';
  END IF;

  -- Exact shape: one CHECK, and it names all eleven keys (a later migration
  -- may add more; that does not make this check fail).
  IF (SELECT count(*) FROM unnest(all_keys) k WHERE position('''' || k || '''' IN chk) > 0) <> 11
     OR (SELECT count(*) FROM pg_constraint c
          WHERE c.conrelid = 'public.feature_switches'::regclass AND c.contype = 'c') <> 1 THEN
    RAISE EXCEPTION 'v54: feature_switches_key_check has an unexpected shape; refusing';
  END IF;
END $$;

INSERT INTO public.feature_switches (key, enabled) VALUES
  ('partner_stores', false)
ON CONFLICT (key) DO NOTHING;

-- 7. Rule 9: RLS on (no FORCE, no policies) for the three new tables.
--    Nothing is granted to anyone here. Only when it is off, so a re-run
--    takes no lock.
--    Written out one table at a time, not as a loop over format(): rule 9 is
--    enforced by reading this file (tests/unit/migrationFile.test.js), so the
--    statement has to be here in full for each table.
DO $$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.store_subaccounts'::regclass) THEN
    ALTER TABLE public.store_subaccounts ENABLE ROW LEVEL SECURITY;
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.store_agreement_acceptances'::regclass) THEN
    ALTER TABLE public.store_agreement_acceptances ENABLE ROW LEVEL SECURITY;
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.store_refund_recoveries'::regclass) THEN
    ALTER TABLE public.store_refund_recoveries ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

-- 8. Prove it inside the transaction; any failure rolls everything back.
DO $$
DECLARE
  t text;
  rel regclass;
  bad text;
BEGIN
  -- The three new tables: RLS on, no policies, nothing for anon/authenticated.
  FOREACH t IN ARRAY ARRAY['store_subaccounts', 'store_agreement_acceptances', 'store_refund_recoveries'] LOOP
    rel := ('public.' || t)::regclass;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
      RAISE EXCEPTION 'v54: RLS must be on for %; refusing', t;
    END IF;
    IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = rel) THEN
      RAISE EXCEPTION 'v54: % must not FORCE row level security; refusing', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel) THEN
      RAISE EXCEPTION 'v54: % must have no policies; refusing', t;
    END IF;
    SELECT string_agg(DISTINCT g.rolname, ', ') INTO bad
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
      JOIN pg_roles g ON g.oid = a.grantee
     WHERE c.oid = rel
       AND g.rolname IN ('anon', 'authenticated');
    IF bad IS NOT NULL THEN
      RAISE EXCEPTION 'v54: % hold privileges on % (rule 9); refusing', bad, t;
    END IF;
  END LOOP;

  -- The two tables this file altered keep the RLS v43 gave them.
  FOREACH t IN ARRAY ARRAY['stores', 'feature_switches'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'v54: RLS must still be on for %; refusing', t;
    END IF;
  END LOOP;
END $$;

-- 9. Ledger row, with the changed-file refusal (as v42-v53).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v54', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v54';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v54: the ledger already records a different sha256 for v54 (this file changed after it was applied); refusing';
  END IF;
END $$;
