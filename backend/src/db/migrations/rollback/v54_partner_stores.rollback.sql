-- flash-rollback: v54
-- issue: partner stores Stage 0 PR 3 (FI-093, FI-312, FI-326, the approval gates)
--
-- Undoes v54 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Refuses unless the ledger records v54 and nothing later.
--
-- It is meant for "v54 caused a problem soon after it was applied", before
-- PR 4 (the first code that reads any of it) is deployed. At that point the
-- three tables are empty, the column is read by nothing and the switch key is
-- unknown to the backend, so this rollback loses nothing at all.
--
-- DATA LOSS IF IT IS RUN LATER, once Stage 0 is live. In order of how much it
-- costs to recreate:
--   store_agreement_acceptances -- WHO ACCEPTED THE AGREEMENT AND WHEN. This
--     is contractual evidence. It cannot be reconstructed from anything else,
--     and every store would have to be asked to accept again. If Stage 0 is
--     live, export this table before rolling back.
--   store_refund_recoveries -- what each store still owes Flash for refunds
--     and chargebacks Flash absorbed. Money owed to Flash, recoverable only
--     from Paystack's own refund and dispute records plus the orders table.
--     Its UNIQUE index on paystack_refund_id goes too, so until the table is
--     rebuilt nothing stops a retried webhook recording the same refund
--     twice: rebuild the index with the table, never the table alone.
--   store_subaccounts -- the Paystack subaccount codes. Recoverable from the
--     Paystack dashboard, but every store's "Get paid" step would have to be
--     redone to re-link them, and until it is, no partner order can split.
--     Its UNIQUE index on subaccount_code goes too -- the guarantee that one
--     code belongs to exactly one store, and so that a split can never pay
--     the wrong shop. Same rule: rebuild the index with the table.
--   stores.is_flash_owned -- costs nothing: v54 re-seeds it.
--   the partner_stores switch row -- costs nothing: it is re-seeded false.
-- It does NOT refuse on those rows. Once Stage 0 is live rows always exist,
-- and a rollback that can never run is no rollback.
--
-- WARNING: deploy backend code that no longer reads any of this BEFORE
-- rolling back. With PR 4's code live and the column gone, every store query
-- that names is_flash_owned would raise "column does not exist" -- the
-- catalog and the storefront with it. This is the rollback's one real
-- hazard, and it is the reason rule 5 puts the migration a whole PR ahead of
-- the code.
--
-- Locks (all until COMMIT, milliseconds on production's row counts):
--   store_subaccounts, store_agreement_acceptances, store_refund_recoveries:
--     ACCESS EXCLUSIVE (the DROPs).
--   stores: ACCESS EXCLUSIVE (DROP COLUMN is catalog-only, no rewrite).
--   feature_switches: ROW EXCLUSIVE (the DELETE) then ACCESS EXCLUSIVE (the
--     CHECK is put back, so its ten remaining rows are re-checked).
--   schema_migrations_ledger: ROW EXCLUSIVE (the DELETE).
--   lock_timeout 5s. Nothing else is touched.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v54 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v54') THEN
    RAISE EXCEPTION 'v54 rollback: the ledger has no v54 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 54) THEN
    RAISE EXCEPTION 'v54 rollback: the ledger records migrations after v54; refusing';
  END IF;

  -- The three tables, newest first. Their indexes go with them. Nothing
  -- references them, so no CASCADE is needed and none is used: a DROP that
  -- needed CASCADE here would mean something unexpected points at them, and
  -- failing is the right answer to that.
  DROP TABLE IF EXISTS public.store_refund_recoveries;
  DROP TABLE IF EXISTS public.store_agreement_acceptances;
  DROP TABLE IF EXISTS public.store_subaccounts;

  -- Nothing v54 created may survive the drops. The three money invariants
  -- live in indexes on those tables (one active subaccount per store, one
  -- store per subaccount code, one recovery per Paystack refund id), so an
  -- index left behind would mean a table was left behind: asserted, not
  -- assumed.
  IF EXISTS (SELECT 1 FROM pg_class c
              WHERE c.relkind = 'i' AND c.relnamespace = 'public'::regnamespace
                AND c.relname IN ('idx_store_subaccounts_one_active',
                                  'idx_store_subaccounts_code',
                                  'idx_store_subaccounts_store_created',
                                  'idx_store_refund_recoveries_store_status',
                                  'idx_store_refund_recoveries_order',
                                  'idx_store_refund_recoveries_refund_id')) THEN
    RAISE EXCEPTION 'v54 rollback: a v54 index survived the table drops; refusing';
  END IF;

  -- The column. Catalog-only; the seeded true for Flash Closet goes with it.
  IF EXISTS (SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = 'public.stores'::regclass AND NOT a.attisdropped
                AND a.attname = 'is_flash_owned') THEN
    ALTER TABLE public.stores DROP COLUMN is_flash_owned;
  END IF;

  -- The switch row FIRST, then the CHECK: putting the ten-key CHECK back
  -- while a partner_stores row still exists would fail its own validation.
  DELETE FROM public.feature_switches WHERE key = 'partner_stores';

  IF EXISTS (SELECT 1 FROM pg_constraint c
              WHERE c.conrelid = 'public.feature_switches'::regclass
                AND c.conname = 'feature_switches_key_check'
                AND position('''partner_stores''' IN pg_get_constraintdef(c.oid)) > 0) THEN
    ALTER TABLE public.feature_switches
      DROP CONSTRAINT feature_switches_key_check,
      ADD CONSTRAINT feature_switches_key_check CHECK (key IN (
        'card_payments', 'new_orders', 'cash_orders', 'driver_payouts',
        'store_portal_writes', 'signups', 'premium', 'boosts',
        'feed', 'driver_free_month'));
  END IF;

  DELETE FROM public.schema_migrations_ledger WHERE version = 'v54';
END $$;
