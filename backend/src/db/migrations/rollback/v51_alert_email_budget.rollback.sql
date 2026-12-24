-- flash-rollback: v51
-- issue: alert centre Stage A, the de-duplication-flag SQL plan (FI-347)
--
-- Undoes v51 ONLY on an explicit founder decision (docs/PROD_MIGRATIONS.md
-- s7), through D-Apply.ps1 -Rollback. Never run by migrate.js.
-- Refuses unless the ledger records v51 and nothing later.
--
-- It is meant for "v51 caused a problem soon after it was applied", before
-- the Stage A PR that moves the alert-email counter into this table has been
-- deployed. At that point the table is empty and nothing reads it, so this
-- rollback loses nothing at all.
--
-- Data loss if it is run later, once that code is live: the single row
-- holding today's alert-email counts (sent and suppressed for the current
-- SAST day). That is the same loss a restart causes today (FI-347), and it
-- only means the day's 60-email alert budget starts again from zero; no
-- alert, order, payment or customer data is involved. It does NOT refuse on
-- that row, because once the code is live the row always exists and a
-- rollback that can never run is no rollback.
--
-- WARNING: deploy backend code that no longer uses alert_email_budget BEFORE
-- rolling back. With that code live and the table gone, every alert-email
-- send path would raise "relation does not exist". Admin and store alert
-- emails go through one fan-out point (emailService.sendPerRecipient), so
-- they would stop; customer and store transactional email (verification,
-- password reset, welcome) calls sendEmail directly and is unaffected.
--
-- Locks: ACCESS EXCLUSIVE on alert_email_budget (the DROP) and ROW EXCLUSIVE
-- on schema_migrations_ledger (the DELETE), both until COMMIT, milliseconds;
-- lock_timeout 5s. Nothing else is touched.
-- No BEGIN/COMMIT here: the runner wraps the file in one transaction.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.schema_migrations_ledger') IS NULL THEN
    RAISE EXCEPTION 'v51 rollback: public.schema_migrations_ledger does not exist; refusing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations_ledger WHERE version = 'v51') THEN
    RAISE EXCEPTION 'v51 rollback: the ledger has no v51 row; nothing to roll back';
  END IF;
  IF EXISTS (SELECT 1 FROM public.schema_migrations_ledger
              WHERE version ~ '^v[0-9]+$' AND substring(version FROM 2)::int > 51) THEN
    RAISE EXCEPTION 'v51 rollback: the ledger records migrations after v51; refusing';
  END IF;

  DROP TABLE IF EXISTS public.alert_email_budget;
  DELETE FROM public.schema_migrations_ledger WHERE version = 'v51';
END $$;
