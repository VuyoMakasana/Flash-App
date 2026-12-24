-- flash-migration: v52
-- name: wallet_test_data_correction
-- data-only: yes
-- issue: the R20 wallet mismatch left by July 2026 TEST cash orders (FI-348)
-- before-schema-sha256: 053c212816a5d9cb2b0cd1f9f221472be1653ac623ea132978d54aba08d2fb75
-- after-schema-sha256: 053c212816a5d9cb2b0cd1f9f221472be1653ac623ea132978d54aba08d2fb75
--
-- DATA ONLY. This file changes ROWS and no schema at all: no table, column,
-- constraint, index or privilege is added, removed or altered, which is why
-- BEFORE and AFTER are the same fingerprint and why the header above says
-- 'data-only: yes' (D-Apply.ps1 check 5 then proves the schema did not move
-- instead of proving a delta; FI-348, founder decision 2026-12-24).
--
-- WHAT IT CORRECTS (founder decision 2, 2026-12-24, option 2)
--   Driver 4f8c8b40-d6ed-4464-b225-40ccbeec8e32 did five CASH test deliveries
--   in July/August 2026. No real money was ever involved in them. They left
--   the wallet holding amounts that are not owed to anyone:
--
--                            measured now   after this file
--     wallet_balance              147.45            135.00
--     pending_balance             202.50              0.00
--     cash_commission_debt         47.50              0.00
--     unpaid_cash_deliveries           2                 0
--
--   The same driver did ONE REAL card delivery on 2026-12-20,
--   FLASH-MXUQK7V8-7B59. Its R135.00 available_credit is real money owed to
--   the driver. This file never touches that order's rows, and the 135.00 it
--   leaves in wallet_balance IS that money: after the correction the wallet
--   equals its ledger exactly (135.00 available_credit, nothing else).
--
--   Removed: the 11 driver_wallet_ledger rows and the 2
--   driver_commission_debts rows belonging to the five test order numbers.
--   The orders, users and stores themselves are NOT touched - the pre-launch
--   test-data clean-up is a separate, later plan (founder, 2026-12-24).
--   drivers.commission_blocked is NOT touched either (it is false in
--   production); this file asserts it still holds whatever it held.
--
-- THE TWO ODDITIES, EXPLAINED (asked for before writing this file)
--   1. Why is the wallet gap R20.00 when R22.50 was collected from it?
--      available_credit totals 167.45 but wallet_balance is 147.45, a gap of
--      20.00. Of that, -22.50 is the cash commission collected from the
--      wallet on 2026-08-02 for FLASH-MSC1WOTA-FB1D: at the time
--      recordCashCommission deducted from wallet_balance WITHOUT writing a
--      commission_debit ledger row (those rows only exist since 2026-11-29),
--      so the wallet moved and the ledger did not. That leaves +2.50
--      unexplained.
--   2. Why is cash_commission_debt 47.50 when the only outstanding debt row
--      is 45.00? The same +2.50. It appears in both numbers, together with
--      one extra unpaid_cash_deliveries (2 where the rows justify 1).
--      A R2.50 commission is impossible under computeCommission
--      (max(10, 25% of the fee)), so these counters were not written by the
--      commission code with any fee. The likely causes are a direct database
--      edit during July/August testing, or a test order that was deleted and
--      took its driver_commission_debts row with it (ON DELETE CASCADE),
--      leaving the counter increments behind. I COULD NOT VERIFY WHICH, and
--      this file does not need to know: it sets the four numbers to what the
--      remaining ledger says they must be, rather than adjusting them by a
--      computed difference.
--
-- IT REFUSES, AND CHANGES NOTHING, UNLESS ALL OF THIS HOLDS
--   - the wallet is exactly 147.45 / 202.50 / 47.50 / 2;
--   - the five test orders all exist, and the ledger holds exactly 11 rows
--     for them summing to pending_credit 472.50, pending_debit 270.00,
--     available_credit 32.45, with no payout_debit or commission_debit;
--   - the real order exists with exactly its 2 rows (pending_credit 135.00
--     and available_credit 135.00);
--   - the two test debt rows are exactly 45.00 'outstanding' (MRNL4I6J) and
--     22.50 'collected_wallet' (MSC1WOTA), and the real order has none;
--   - PAYMENT SAFETY (founder addition 1, 2026-12-24): all five test orders
--     are payment_method 'cash', none has a paystack_reference, and none has
--     a payments row from Paystack in a settled state. That proves, inside
--     this transaction, that no real card money is tied to them.
--   Any difference raises and rolls the whole file back. It corrects this one
--   driver's five named orders or nothing at all.
--
-- Fingerprints: sha256 of normalize_schema.py --baseline output for a
-- prod_dump_schema.sh dump of public (docs/PROD_MIGRATIONS.md s3). Both are
-- v51's AFTER, i.e. production as it stands once v51 has been applied.
--
-- Runners (both wrap this whole file in ONE transaction; it has no BEGIN/COMMIT):
--   production: scripts/prod-migrations/D-Apply.ps1, i.e. psql -X
--               -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f
--   fresh / CI: migrateV52 in backend/src/db/migrate.js (applyMigrationFile),
--               which computes the same sha256 over the same bytes.
-- The psql variable is used exactly once, on the SET LOCAL line below.
--
-- Idempotent three ways over:
--   - a database with no such driver (every fresh/CI database, and step D's
--     schema-only rehearsal, where every table is empty) returns at once and
--     writes nothing but the ledger row;
--   - a database where the test rows are already gone and the wallet already
--     reads 135.00 / 0 / 0 / 0 returns the same way;
--   - the rows gone but the wallet NOT corrected raises, because that
--     combination cannot come from this file and means someone edited the
--     wallet by hand.
-- A run with a different file hash for v52 fails.
--
-- Locks (held until COMMIT, milliseconds on these row counts), lock_timeout 5s:
--   driver_wallets: ROW SHARE then ROW EXCLUSIVE - the wallet row is taken
--     FOR UPDATE before it is read, so a delivery completing at the same
--     moment cannot slip between the check and the write;
--   driver_wallet_ledger, driver_commission_debts: ROW EXCLUSIVE;
--   drivers, orders, payments: ACCESS SHARE (read only).
--   If anything is busy the file fails cleanly and changes nothing.
--
-- Deploy order (rule 5): no code change goes with this file. The backend
-- reads these four numbers as they stand; after the correction it reads the
-- corrected ones. Nothing needs redeploying.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL flash.file_sha = :'file_sha';

-- 1. Guards (schema facts only, never data: step D's rehearsal restores a
--    schema-only dump, in which every table is empty).
DO $$
BEGIN
  IF current_setting('flash.file_sha') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'v52: file_sha is not a lowercase sha256 hex digest';
  END IF;
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v52: v42 (public.schema_migrations_ledger) must be applied first; refusing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.schema_migrations_ledger'::regclass) THEN
    RAISE EXCEPTION 'v52: v43 (RLS lockdown) must be applied first; refusing';
  END IF;
  IF to_regclass('public.alert_email_budget') IS NULL THEN
    RAISE EXCEPTION 'v52: v51 (public.alert_email_budget) must be applied first; refusing';
  END IF;
  -- The tables this file reads or writes, with the columns it relies on.
  IF to_regclass('public.driver_wallets') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.driver_wallets'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('driver_id', 'uuid'), ('wallet_balance', 'numeric(12,2)'),
              ('pending_balance', 'numeric(12,2)'), ('cash_commission_debt', 'numeric(10,2)'),
              ('unpaid_cash_deliveries', 'integer'))) <> 5 THEN
    RAISE EXCEPTION 'v52: public.driver_wallets with the four balance columns is required; refusing';
  END IF;
  IF to_regclass('public.driver_wallet_ledger') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.driver_wallet_ledger'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('id', 'uuid'), ('driver_id', 'uuid'), ('order_id', 'uuid'),
              ('amount', 'numeric(12,2)'), ('entry_type', 'character varying(30)'))) <> 5 THEN
    RAISE EXCEPTION 'v52: public.driver_wallet_ledger with id, driver_id, order_id, amount and entry_type is required; refusing';
  END IF;
  IF to_regclass('public.driver_commission_debts') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.driver_commission_debts'::regclass AND NOT a.attisdropped
            AND (a.attname, format_type(a.atttypid, a.atttypmod)) IN (
              ('driver_id', 'uuid'), ('order_id', 'uuid'),
              ('commission_amount', 'numeric(10,2)'), ('status', 'character varying(20)'))) <> 4 THEN
    RAISE EXCEPTION 'v52: public.driver_commission_debts with order_id, commission_amount and status is required; refusing';
  END IF;
  IF to_regclass('public.orders') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.orders'::regclass AND NOT a.attisdropped
            AND a.attname IN ('order_number', 'payment_method', 'paystack_reference')) <> 3 THEN
    RAISE EXCEPTION 'v52: public.orders with order_number, payment_method and paystack_reference is required; refusing';
  END IF;
  IF to_regclass('public.payments') IS NULL
     OR (SELECT count(*) FROM pg_attribute a
          WHERE a.attrelid = 'public.payments'::regclass AND NOT a.attisdropped
            AND a.attname IN ('order_id', 'provider', 'status')) <> 3 THEN
    RAISE EXCEPTION 'v52: public.payments with order_id, provider and status is required; refusing';
  END IF;
  IF to_regclass('public.drivers') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.drivers'::regclass AND NOT a.attisdropped
                       AND a.attname = 'commission_blocked') THEN
    RAISE EXCEPTION 'v52: public.drivers with commission_blocked is required; refusing';
  END IF;
END $$;

-- 2. The correction.
DO $$
DECLARE
  v_driver   constant uuid   := '4f8c8b40-d6ed-4464-b225-40ccbeec8e32';
  test_nos   constant text[] := ARRAY['FLASH-MRNL4I6J-6BF9',
                                      'FLASH-MRP5ERVJ-1A4B',
                                      'FLASH-MRUSMTIV-EE13',
                                      'FLASH-MS35KTH9-CB70',
                                      'FLASH-MSC1WOTA-FB1D'];
  real_no    constant text   := 'FLASH-MXUQK7V8-7B59';
  -- The end state, from the ledger that is left: wallet_balance = the real
  -- order's 135.00 available_credit; pending_balance = its 135.00
  -- pending_credit minus the same 135.00 released to available = 0.
  want_wallet  constant numeric := 135.00;
  want_pending constant numeric := 0.00;

  test_ids   uuid[];
  real_id    uuid;
  real_rows  uuid[];
  w          record;
  l          record;
  dbt        record;
  blocked    boolean;
  bad        text;
  n          integer;
  n_ledger   integer;
  n_debts    integer;
BEGIN
  -- 2a. Nothing of this driver's here: every fresh and CI database, and step
  --     D's schema-only rehearsal. Write nothing.
  IF NOT EXISTS (SELECT 1 FROM public.drivers WHERE id = v_driver) THEN
    RAISE NOTICE 'v52: driver % is not in this database; nothing to correct', v_driver;
    RETURN;
  END IF;

  SELECT array_agg(id ORDER BY order_number) INTO test_ids
    FROM public.orders WHERE order_number = ANY (test_nos);
  SELECT id INTO real_id FROM public.orders WHERE order_number = real_no;

  IF test_ids IS NULL AND real_id IS NULL THEN
    RAISE NOTICE 'v52: none of the six named orders is in this database; nothing to correct';
    RETURN;
  END IF;

  -- 2b. The six orders must all be here - before and after the correction
  --     alike, because this file never deletes an order row.
  IF COALESCE(array_length(test_ids, 1), 0) <> 5 THEN
    RAISE EXCEPTION 'v52: expected all five test orders, found %; refusing', COALESCE(array_length(test_ids, 1), 0);
  END IF;
  IF real_id IS NULL THEN
    RAISE EXCEPTION 'v52: the real order % is not in this database; refusing (its R135.00 must stay)', real_no;
  END IF;

  -- Serialise against any concurrent wallet write before reading the numbers.
  SELECT wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries
    INTO w FROM public.driver_wallets WHERE driver_id = v_driver FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'v52: driver % exists but has no driver_wallets row; refusing', v_driver;
  END IF;

  SELECT count(*)::int INTO n_ledger FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = ANY (test_ids);
  SELECT count(*)::int INTO n_debts FROM public.driver_commission_debts
   WHERE driver_id = v_driver AND order_id = ANY (test_ids);

  -- 2c. Already corrected? Then this is a clean no-op.
  IF n_ledger = 0 AND n_debts = 0 THEN
    IF w.wallet_balance = want_wallet AND w.pending_balance = want_pending
       AND w.cash_commission_debt = 0 AND w.unpaid_cash_deliveries = 0 THEN
      RAISE NOTICE 'v52: already corrected (wallet 135.00 / 0 / 0 / 0, no test rows); nothing to do';
      RETURN;
    END IF;
    -- Rows gone but the numbers not corrected: this file can never leave that
    -- state (it is one transaction), so something else changed the wallet.
    RAISE EXCEPTION 'v52: the test ledger and debt rows are already gone but the wallet reads % / % / % / % instead of 135.00 / 0.00 / 0.00 / 0; refusing, because this file cannot have left that state',
      w.wallet_balance, w.pending_balance, w.cash_commission_debt, w.unpaid_cash_deliveries;
  END IF;

  -- 2d. The before-state must be EXACTLY what was measured on 2026-12-24.
  IF NOT (w.wallet_balance = 147.45 AND w.pending_balance = 202.50
          AND w.cash_commission_debt = 47.50 AND w.unpaid_cash_deliveries = 2) THEN
    RAISE EXCEPTION 'v52: the wallet reads % / % / % / % but 147.45 / 202.50 / 47.50 / 2 was measured; refusing',
      w.wallet_balance, w.pending_balance, w.cash_commission_debt, w.unpaid_cash_deliveries;
  END IF;

  SELECT count(*)::int AS n_rows,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'pending_credit'), 0)   AS pc,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'pending_debit'), 0)    AS pd,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'available_credit'), 0) AS ac,
         count(*) FILTER (WHERE entry_type NOT IN ('pending_credit', 'pending_debit', 'available_credit')) AS other
    INTO l
    FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = ANY (test_ids);
  IF NOT (l.n_rows = 11 AND l.pc = 472.50 AND l.pd = 270.00 AND l.ac = 32.45 AND l.other = 0) THEN
    RAISE EXCEPTION 'v52: the test orders hold % ledger row(s) (pending_credit %, pending_debit %, available_credit %, other %) but 11 rows / 472.50 / 270.00 / 32.45 / 0 was measured; refusing',
      l.n_rows, l.pc, l.pd, l.ac, l.other;
  END IF;

  -- The real order: exactly its two rows, and they are the money that stays.
  SELECT array_agg(id ORDER BY id) INTO real_rows
    FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = real_id;
  SELECT count(*)::int AS n_rows,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'pending_credit'), 0)   AS pc,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'available_credit'), 0) AS ac,
         count(*) FILTER (WHERE entry_type NOT IN ('pending_credit', 'available_credit')) AS other
    INTO l
    FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = real_id;
  IF NOT (l.n_rows = 2 AND l.pc = 135.00 AND l.ac = 135.00 AND l.other = 0) THEN
    RAISE EXCEPTION 'v52: the real order % holds % ledger row(s) (pending_credit %, available_credit %, other %) but 2 rows / 135.00 / 135.00 / 0 was measured; refusing',
      real_no, l.n_rows, l.pc, l.ac, l.other;
  END IF;

  -- Exactly the two measured debt rows, and none for the real (card) order.
  SELECT count(*)::int AS n_rows,
         count(*) FILTER (WHERE o.order_number = 'FLASH-MRNL4I6J-6BF9'
                            AND dd.commission_amount = 45.00 AND dd.status = 'outstanding')      AS mrnl,
         count(*) FILTER (WHERE o.order_number = 'FLASH-MSC1WOTA-FB1D'
                            AND dd.commission_amount = 22.50 AND dd.status = 'collected_wallet') AS msc
    INTO dbt
    FROM public.driver_commission_debts dd
    JOIN public.orders o ON o.id = dd.order_id
   WHERE dd.driver_id = v_driver AND dd.order_id = ANY (test_ids);
  IF NOT (dbt.n_rows = 2 AND dbt.mrnl = 1 AND dbt.msc = 1) THEN
    RAISE EXCEPTION 'v52: the test orders hold % commission-debt row(s) (45.00 outstanding: %, 22.50 collected_wallet: %) but exactly those two were measured; refusing',
      dbt.n_rows, dbt.mrnl, dbt.msc;
  END IF;
  IF EXISTS (SELECT 1 FROM public.driver_commission_debts WHERE order_id = real_id) THEN
    RAISE EXCEPTION 'v52: the real order % has a commission-debt row; it was a CARD delivery and had none when measured; refusing', real_no;
  END IF;

  -- 2e. PAYMENT SAFETY (founder addition 1): prove in this transaction that
  --     no real card money is tied to the five test orders.
  SELECT string_agg(order_number || ' (' || COALESCE(payment_method, 'NULL') || ')', ', ' ORDER BY order_number)
    INTO bad
    FROM public.orders
   WHERE id = ANY (test_ids) AND payment_method IS DISTINCT FROM 'cash';
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v52: these test orders are not payment_method cash: %; refusing', bad;
  END IF;
  SELECT string_agg(order_number, ', ' ORDER BY order_number) INTO bad
    FROM public.orders
   WHERE id = ANY (test_ids) AND paystack_reference IS NOT NULL;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v52: these test orders carry a paystack_reference: %; refusing', bad;
  END IF;
  SELECT string_agg(DISTINCT o.order_number, ', ') INTO bad
    FROM public.payments p
    JOIN public.orders o ON o.id = p.order_id
   WHERE p.order_id = ANY (test_ids)
     AND lower(COALESCE(p.provider, '')) = 'paystack'
     AND lower(COALESCE(p.status, '')) IN ('paid', 'success', 'successful', 'completed');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'v52: these test orders have a settled Paystack payment row: %; refusing', bad;
  END IF;
  -- Any other Paystack row (a failed or abandoned attempt) does not block the
  -- correction, but it is printed so step D's output records it.
  SELECT string_agg(DISTINCT o.order_number || ':' || COALESCE(p.status, 'NULL'), ', ') INTO bad
    FROM public.payments p
    JOIN public.orders o ON o.id = p.order_id
   WHERE p.order_id = ANY (test_ids) AND lower(COALESCE(p.provider, '')) = 'paystack';
  IF bad IS NOT NULL THEN
    RAISE NOTICE 'v52: unsettled Paystack payment row(s) on the test orders (not a blocker): %', bad;
  END IF;

  SELECT commission_blocked INTO blocked FROM public.drivers WHERE id = v_driver;

  -- 2f. The correction itself.
  DELETE FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver AND order_id = ANY (test_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 11 THEN
    RAISE EXCEPTION 'v52: deleted % ledger row(s), expected 11; refusing', n;
  END IF;

  DELETE FROM public.driver_commission_debts
   WHERE driver_id = v_driver AND order_id = ANY (test_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 2 THEN
    RAISE EXCEPTION 'v52: deleted % commission-debt row(s), expected 2; refusing', n;
  END IF;

  UPDATE public.driver_wallets
     SET wallet_balance         = want_wallet,
         pending_balance        = want_pending,
         cash_commission_debt   = 0,
         unpaid_cash_deliveries = 0,
         updated_at             = NOW()
   WHERE driver_id = v_driver;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN
    RAISE EXCEPTION 'v52: updated % wallet row(s), expected 1; refusing', n;
  END IF;

  -- 2g. Prove the end state, inside the same transaction.
  SELECT wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries
    INTO w FROM public.driver_wallets WHERE driver_id = v_driver;
  IF NOT (w.wallet_balance = 135.00 AND w.pending_balance = 0
          AND w.cash_commission_debt = 0 AND w.unpaid_cash_deliveries = 0) THEN
    RAISE EXCEPTION 'v52: after the correction the wallet reads % / % / % / %, not 135.00 / 0 / 0 / 0; refusing',
      w.wallet_balance, w.pending_balance, w.cash_commission_debt, w.unpaid_cash_deliveries;
  END IF;

  -- The wallet now equals its ledger: balance = available - payouts - commission.
  SELECT count(*)::int AS n_rows,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'available_credit'), 0) AS ac,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'payout_debit'), 0)     AS pod,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'commission_debit'), 0) AS cd,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'pending_credit'), 0)   AS pc,
         COALESCE(sum(amount) FILTER (WHERE entry_type = 'pending_debit'), 0)    AS pd
    INTO l
    FROM public.driver_wallet_ledger
   WHERE driver_id = v_driver;
  IF l.ac - l.pod - l.cd <> w.wallet_balance THEN
    RAISE EXCEPTION 'v52: the wallet still does not equal its ledger (% - % - % <> %); refusing',
      l.ac, l.pod, l.cd, w.wallet_balance;
  END IF;
  -- pending: 135.00 credited on assignment, the same 135.00 released to
  -- available on completion, nothing debited -> 0.
  IF l.pc - l.pd - l.ac <> w.pending_balance THEN
    RAISE EXCEPTION 'v52: pending_balance % does not equal % - % - %; refusing',
      w.pending_balance, l.pc, l.pd, l.ac;
  END IF;

  -- Only the real order's two rows are left, and they are the same rows.
  IF l.n_rows <> 2 THEN
    RAISE EXCEPTION 'v52: % ledger row(s) left for this driver, expected the real order''s 2; refusing', l.n_rows;
  END IF;
  IF real_rows IS DISTINCT FROM (SELECT array_agg(id ORDER BY id)
                                   FROM public.driver_wallet_ledger
                                  WHERE driver_id = v_driver AND order_id = real_id) THEN
    RAISE EXCEPTION 'v52: the real order''s ledger rows are not the same rows they were; refusing';
  END IF;
  IF EXISTS (SELECT 1 FROM public.driver_wallet_ledger
              WHERE driver_id = v_driver AND order_id = ANY (test_ids))
     OR EXISTS (SELECT 1 FROM public.driver_commission_debts
                 WHERE driver_id = v_driver AND order_id = ANY (test_ids)) THEN
    RAISE EXCEPTION 'v52: test rows are still present after the delete; refusing';
  END IF;

  -- The five test orders themselves are untouched (the clean-up is a later
  -- plan), and so is commission_blocked.
  IF (SELECT count(*)::int FROM public.orders WHERE id = ANY (test_ids)) <> 5 THEN
    RAISE EXCEPTION 'v52: a test order row disappeared; refusing';
  END IF;
  IF (SELECT commission_blocked FROM public.drivers WHERE id = v_driver) IS DISTINCT FROM blocked THEN
    RAISE EXCEPTION 'v52: drivers.commission_blocked changed; refusing';
  END IF;

  RAISE NOTICE 'v52: corrected driver % - wallet 147.45/202.50/47.50/2 -> 135.00/0/0/0, 11 ledger rows and 2 debt rows removed, the real order % untouched',
    v_driver, real_no;
END $$;

-- 3. Ledger row, with the changed-file refusal (as v42-v51).
DO $$
DECLARE
  got text;
BEGIN
  INSERT INTO public.schema_migrations_ledger (version, sha256)
  VALUES ('v52', current_setting('flash.file_sha'))
  ON CONFLICT (version) DO NOTHING;

  SELECT sha256 INTO got FROM public.schema_migrations_ledger WHERE version = 'v52';
  IF got IS DISTINCT FROM current_setting('flash.file_sha') THEN
    RAISE EXCEPTION 'v52: the ledger already records a different sha256 for v52 (this file changed after it was applied); refusing';
  END IF;
END $$;
