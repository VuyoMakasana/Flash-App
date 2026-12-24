-- flash-rollback: v52
-- issue: the R20 wallet mismatch left by July 2026 TEST cash orders (FI-348)
--
-- Undoes v52 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Refuses unless the ledger records v52 and nothing later.
--
-- WHAT IT CAN AND CANNOT PUT BACK
--   It restores the four wallet NUMBERS exactly as they were measured on
--   2026-12-24 (147.45 / 202.50 / 47.50 / 2) and re-creates the two
--   driver_commission_debts rows, whose contents are fully known.
--   It does NOT re-create the 11 deleted driver_wallet_ledger rows. Their
--   ids and exact timestamps are gone, and inventing rows in a financial
--   ledger would be worse than leaving it short: a fabricated history is
--   harder to reason about later than a known gap.
--   So after this rollback the wallet reads what it read before v52 and the
--   ledger is missing the eleven July/August TEST rows. That is the same
--   state the wallet was in anyway - it already did not equal its ledger,
--   which is the whole reason v52 exists. No real money is involved either
--   way: FLASH-MXUQK7V8-7B59's two rows and its R135.00 are never touched by
--   v52 or by this file.
--   BEFORE ROLLING BACK, prefer restoring step B's backup if the point is to
--   get the eleven rows back; this file is for "put the numbers back as they
--   were and let me think again".
--
-- It refuses, and changes nothing, unless the state is exactly the one v52
-- leaves: wallet 135.00 / 0 / 0 / 0, no ledger or debt rows for the five test
-- orders, and the real order's two rows still present. If anything else has
-- happened to the wallet since (a delivery, a payout), it refuses rather than
-- overwrite a balance that now contains real money.
--
-- Locks: ROW SHARE then ROW EXCLUSIVE on driver_wallets (the row is taken FOR
-- UPDATE), ROW EXCLUSIVE on driver_commission_debts and
-- schema_migrations_ledger, ACCESS SHARE on drivers and orders. All until
-- COMMIT, milliseconds; lock_timeout 5s.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  v_driver   constant uuid   := '4f8c8b40-d6ed-4464-b225-40ccbeec8e32';
  test_nos   constant text[] := ARRAY['FLASH-MRNL4I6J-6BF9',
                                      'FLASH-MRP5ERVJ-1A4B',
                                      'FLASH-MRUSMTIV-EE13',
                                      'FLASH-MS35KTH9-CB70',
                                      'FLASH-MSC1WOTA-FB1D'];
  real_no    constant text   := 'FLASH-MXUQK7V8-7B59';
  test_ids   uuid[];
  real_id    uuid;
  w          record;
  n          integer;
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v52 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v52') THEN
    RAISE EXCEPTION 'v52 rollback: the ledger has no v52 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 52) THEN
    RAISE EXCEPTION 'v52 rollback: the ledger records migrations after v52; refusing';
  END IF;

  -- On a database that never had the driver (step D's schema-only rehearsal,
  -- and every fresh/CI database) v52 corrected nothing, so there is nothing
  -- to undo: drop the ledger row and stop.
  IF NOT EXISTS (SELECT 1 FROM public.drivers WHERE id = v_driver) THEN
    RAISE NOTICE 'v52 rollback: driver % is not in this database; v52 corrected nothing here', v_driver;
    DELETE FROM public.schema_migrations_ledger WHERE version = 'v52';
    RETURN;
  END IF;

  SELECT array_agg(id ORDER BY order_number) INTO test_ids
    FROM public.orders WHERE order_number = ANY (test_nos);
  SELECT id INTO real_id FROM public.orders WHERE order_number = real_no;
  IF test_ids IS NULL AND real_id IS NULL THEN
    RAISE NOTICE 'v52 rollback: none of the six named orders is here; v52 corrected nothing';
    DELETE FROM public.schema_migrations_ledger WHERE version = 'v52';
    RETURN;
  END IF;
  IF COALESCE(array_length(test_ids, 1), 0) <> 5 OR real_id IS NULL THEN
    RAISE EXCEPTION 'v52 rollback: expected all six named orders, found % test and % real; refusing',
      COALESCE(array_length(test_ids, 1), 0), (CASE WHEN real_id IS NULL THEN 0 ELSE 1 END);
  END IF;

  SELECT wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries
    INTO w FROM public.driver_wallets WHERE driver_id = v_driver FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'v52 rollback: driver % has no driver_wallets row; refusing', v_driver;
  END IF;

  -- Exactly the state v52 leaves, or nothing.
  IF NOT (w.wallet_balance = 135.00 AND w.pending_balance = 0
          AND w.cash_commission_debt = 0 AND w.unpaid_cash_deliveries = 0) THEN
    RAISE EXCEPTION 'v52 rollback: the wallet reads % / % / % / %, not the 135.00 / 0 / 0 / 0 v52 leaves; something has happened since, so refusing rather than overwriting it',
      w.wallet_balance, w.pending_balance, w.cash_commission_debt, w.unpaid_cash_deliveries;
  END IF;
  IF EXISTS (SELECT 1 FROM public.driver_wallet_ledger
              WHERE driver_id = v_driver AND order_id = ANY (test_ids)) THEN
    RAISE EXCEPTION 'v52 rollback: the test orders already have ledger rows again; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.driver_commission_debts
              WHERE driver_id = v_driver AND order_id = ANY (test_ids)) THEN
    RAISE EXCEPTION 'v52 rollback: the test orders already have commission-debt rows again; refusing';
  END IF;
  SELECT count(*)::int INTO n FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = real_id;
  IF n <> 2 THEN
    RAISE EXCEPTION 'v52 rollback: the real order % has % ledger row(s), expected its 2; refusing', real_no, n;
  END IF;

  -- Put back the two debt rows (their contents are fully known) and the four
  -- numbers. The eleven ledger rows are deliberately NOT invented; see above.
  INSERT INTO public.driver_commission_debts (driver_id, order_id, commission_amount, status, created_at, settled_at)
  SELECT v_driver, o.id, 45.00, 'outstanding', o.created_at, NULL
    FROM public.orders o WHERE o.order_number = 'FLASH-MRNL4I6J-6BF9';
  INSERT INTO public.driver_commission_debts (driver_id, order_id, commission_amount, status, created_at, settled_at)
  SELECT v_driver, o.id, 22.50, 'collected_wallet', o.created_at, TIMESTAMPTZ '2026-08-02 00:00:00+02'
    FROM public.orders o WHERE o.order_number = 'FLASH-MSC1WOTA-FB1D';

  UPDATE public.driver_wallets
     SET wallet_balance         = 147.45,
         pending_balance        = 202.50,
         cash_commission_debt   = 47.50,
         unpaid_cash_deliveries = 2,
         updated_at             = NOW()
   WHERE driver_id = v_driver;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'v52 rollback: updated % wallet row(s), expected 1; refusing', n;
  END IF;

  SELECT wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries
    INTO w FROM public.driver_wallets WHERE driver_id = v_driver;
  IF NOT (w.wallet_balance = 147.45 AND w.pending_balance = 202.50
          AND w.cash_commission_debt = 47.50 AND w.unpaid_cash_deliveries = 2) THEN
    RAISE EXCEPTION 'v52 rollback: the wallet did not go back to 147.45 / 202.50 / 47.50 / 2; refusing';
  END IF;
  SELECT count(*)::int INTO n FROM public.driver_commission_debts
   WHERE driver_id = v_driver AND order_id = ANY (test_ids);
  IF n <> 2 THEN
    RAISE EXCEPTION 'v52 rollback: % commission-debt row(s) restored, expected 2; refusing', n;
  END IF;
  SELECT count(*)::int INTO n FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = real_id;
  IF n <> 2 THEN
    RAISE EXCEPTION 'v52 rollback: the real order no longer has its 2 ledger rows; refusing';
  END IF;

  RAISE NOTICE 'v52 rollback: wallet back to 147.45 / 202.50 / 47.50 / 2 and both debt rows restored. The 11 TEST ledger rows are NOT re-created (ids and timestamps are gone); restore step B''s backup if you need them.';

  DELETE FROM public.schema_migrations_ledger WHERE version = 'v52';
END $$;
