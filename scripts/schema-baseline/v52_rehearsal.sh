#!/usr/bin/env bash
# v52 rehearsal (the July 2026 test-cash-order wallet correction). DEVELOPER
# TOOL, LOCAL ONLY. It never connects to anything: the container runs with
# --network none.
#
# Step D's own rehearsal (scripts/prod-migrations/rehearse.sh) restores a
# SCHEMA-ONLY dump, where every table is empty, so it can only prove that v52
# is a clean no-op and that a wrong file_sha is refused. It cannot prove the
# correction itself. This script does: it rebuilds production's post-v51 shape
# AND the exact rows the founder's reviewer measured on 2026-12-24 for driver
# 4f8c8b40-d6ed-4464-b225-40ccbeec8e32 -
#   driver_wallets        147.45 / 202.50 / 47.50 / 2
#   driver_wallet_ledger  11 TEST rows over five cash orders
#                         (pending_credit 472.50, pending_debit 270.00,
#                          available_credit 32.45) plus the REAL card order's
#                         2 rows (pending_credit 135.00, available_credit
#                         135.00)
#   driver_commission_debts  45.00 outstanding (MRNL4I6J),
#                            22.50 collected_wallet (MSC1WOTA)
# - then rehearses v52 against it:
#   1. the fixture matches every measured number;
#   2. apply -> 135.00 / 0 / 0 / 0, 11 ledger rows and 2 debt rows gone, the
#      REAL order's two rows byte-identical, wallet == ledger;
#   3. re-apply is a clean no-op ("already corrected");
#   4. a wrong file_sha is refused and changes nothing;
#   5. the rollback puts the four numbers and the two debt rows back;
#   6. it REFUSES, and changes nothing, when the before-state differs: a
#      changed wallet number, a missing/extra ledger row, a changed debt row,
#      a card payment_method, a paystack_reference, a settled Paystack
#      payment row, a missing test order, a missing real order;
#   7. on a database with no such driver it writes nothing but the ledger row.
# Every step asserts; any failure exits non-zero.
#
# Run from the repo root:  bash scripts/schema-baseline/v52_rehearsal.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1

REPO="$(pwd)"
F=v52_wallet_test_data_correction.sql
RF=rollback/v52_wallet_test_data_correction.rollback.sql
[ -f "backend/src/db/migrations/$F" ] || { echo "run from the repo root" >&2; exit 1; }
HERE=scripts/schema-baseline
BASE="$HERE/production_schema_baseline.sql"
WORK="$HERE/.v52-rehearsal-tmp"
NAME="flash-v52-rehearsal-$$"
DRIVER=4f8c8b40-d6ed-4464-b225-40ccbeec8e32

winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -wa "$1"; else (cd "$1" && pwd); fi; }
fail() { echo "V52 REHEARSAL FAILED: $*" >&2; exit 1; }
pass() { echo "  [PASS] $*"; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
rm -rf "$WORK"; mkdir -p "$WORK"

SHA="$(sha256sum "backend/src/db/migrations/$F" | cut -c1-64)"
WRONG="$(printf '%s' "$SHA" | tr '0-9a-f' '1-9a-f0')"
echo "file sha256 = $SHA"

python -I "$HERE/baseline_to_restorable.py" "$BASE" > "$WORK/restorable.sql"
[ "$(grep -c '^CREATE TABLE ' "$WORK/restorable.sql")" = 72 ] || fail "the baseline is not the post-v51 one (72 tables)"

docker run -d --rm --name "$NAME" --network none --tmpfs /var/lib/postgresql/data:rw \
  -e POSTGRES_USER=supabase_admin -e POSTGRES_PASSWORD=rehearsal \
  -v "$(winpath "$REPO/backend/src/db/migrations"):/m:ro" \
  -v "$(winpath "$REPO/$WORK"):/work" postgres:17 >/dev/null
for _ in $(seq 1 60); do docker exec "$NAME" psql -U supabase_admin -d postgres -At -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
echo "container $NAME: network=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME"), server $(docker exec "$NAME" psql -U supabase_admin -d postgres -At -c 'SHOW server_version')"

docker exec -i "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U supabase_admin -d postgres <<'SQL'
CREATE ROLE postgres LOGIN NOSUPERUSER BYPASSRLS CREATEDB CREATEROLE;
CREATE ROLE anon NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
GRANT anon, authenticated, service_role TO postgres;
CREATE DATABASE prodshape OWNER postgres;
SQL

PGQ() { docker exec -i "$NAME" psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d prodshape "$@"; }
APPLY() { docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape --single-transaction -v file_sha="$1" "${@:2}" -f "/m/$F"; }
ROLLBACK() { docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape --single-transaction -f "/m/$RF"; }
DUMP() { docker exec "$NAME" pg_dump -U supabase_admin -d prodshape --schema=public --restrict-key=v52rehearsal > "$WORK/$1.sql"; }

WALLET() { PGQ -c "SELECT wallet_balance || ' / ' || pending_balance || ' / ' || cash_commission_debt || ' / ' || unpaid_cash_deliveries FROM public.driver_wallets WHERE driver_id = '$DRIVER'"; }
LEDGER_N() { PGQ -c "SELECT count(*) FROM public.driver_wallet_ledger WHERE driver_id = '$DRIVER'"; }
TEST_LEDGER_N() { PGQ -c "SELECT count(*) FROM public.driver_wallet_ledger l JOIN public.orders o ON o.id = l.order_id WHERE l.driver_id = '$DRIVER' AND o.order_number <> 'FLASH-MXUQK7V8-7B59'"; }
DEBTS_N() { PGQ -c "SELECT count(*) FROM public.driver_commission_debts WHERE driver_id = '$DRIVER'"; }
REAL_ROWS() { PGQ -c "SELECT string_agg(l.id || ':' || l.entry_type || ':' || l.amount || ':' || COALESCE(l.note,'-') || ':' || l.created_at, '|' ORDER BY l.id) FROM public.driver_wallet_ledger l JOIN public.orders o ON o.id = l.order_id WHERE o.order_number = 'FLASH-MXUQK7V8-7B59'"; }
WALLET_VS_LEDGER() { PGQ -c "SELECT (w.wallet_balance = COALESCE(sum(l.amount) FILTER (WHERE l.entry_type = 'available_credit'),0) - COALESCE(sum(l.amount) FILTER (WHERE l.entry_type = 'payout_debit'),0) - COALESCE(sum(l.amount) FILTER (WHERE l.entry_type = 'commission_debit'),0)) FROM public.driver_wallets w LEFT JOIN public.driver_wallet_ledger l ON l.driver_id = w.driver_id WHERE w.driver_id = '$DRIVER' GROUP BY w.wallet_balance"; }

# Applies on a COPY of the fixture state: each refusal test changes the
# database first, proves v52 refuses, then undoes its own change, so the
# fixture is identical again for the next one.
# Each refusal test: make the database differ from the measured state, dump it,
# prove v52 refuses with the expected message, dump again and require the two
# dumps to be BYTE-IDENTICAL (so the refused apply changed nothing at all),
# then undo its own change for the next test. The byte comparison brackets the
# apply only - comparing across the undo would fail on nothing worse than the
# fresh ids and timestamps a re-inserted row gets.
REFUSES() { # setup-sql, undo-sql, expected-message-fragment, label
  PGQ -c "$1" >/dev/null
  DUMP ref_pre
  if APPLY "$SHA" 2>"$WORK/ref.err" >/dev/null; then PGQ -c "$2" >/dev/null; fail "v52 applied although: $4"; fi
  grep -q "$3" "$WORK/ref.err" || { cat "$WORK/ref.err"; PGQ -c "$2" >/dev/null; fail "wrong refusal message for: $4"; }
  DUMP ref_post
  cmp -s "$WORK/ref_pre.sql" "$WORK/ref_post.sql" || { PGQ -c "$2" >/dev/null; fail "the refused apply CHANGED something: $4"; }
  PGQ -c "$2" >/dev/null
  pass "refused, database byte-identical: $4 ($(grep -m1 -o 'v52: [^;]*' "$WORK/ref.err" | cut -c1-100))"
}

# The eleven TEST ledger rows, exactly as measured. A function, because
# step 5's rollback deliberately does NOT re-create them, so the fixture has
# to be rebuilt before the refusal tests in step 6.
SEED_TEST_LEDGER() {
  PGQ -c "DELETE FROM public.driver_wallet_ledger l USING public.orders o WHERE o.id = l.order_id AND l.driver_id = '$DRIVER' AND o.order_number <> 'FLASH-MXUQK7V8-7B59'" >/dev/null
  PGQ <<SQL >/dev/null
INSERT INTO public.driver_wallet_ledger (driver_id, order_id, amount, entry_type, note, created_at) VALUES
  ('$DRIVER', '00000000-0000-0000-0000-00000000a001', 135.00, 'pending_credit',  'driver_assigned_pending', '2026-07-16 10:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a002',  67.50, 'pending_credit',  'driver_assigned_pending', '2026-07-17 10:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a002',  67.50, 'pending_debit',   'order_cancelled',         '2026-07-17 11:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a002',  67.50, 'pending_credit',  'driver_assigned_pending', '2026-07-21 09:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a002',  67.50, 'pending_debit',   'order_cancelled',         '2026-07-21 09:35+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a003',  67.50, 'pending_credit',  'driver_assigned_pending', '2026-07-21 10:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a003',  67.50, 'pending_debit',   'order_cancelled',         '2026-07-21 11:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a004',  67.50, 'pending_credit',  'driver_assigned_pending', '2026-07-27 10:05+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a004',  67.50, 'pending_debit',   'order_cancelled',         '2026-07-27 10:35+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a004',  32.45, 'available_credit', 'pre_pickup_cancellation_compensation', '2026-07-27 10:36+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a005',  67.50, 'pending_credit',  'driver_assigned_pending', '2026-08-02 10:05+02');
SQL
}

echo "== 1. production's post-v51 shape, with the rows measured on 2026-12-24"
docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape -c "DROP SCHEMA public CASCADE" >/dev/null
docker cp "$WORK/restorable.sql" "$NAME:/tmp/restorable.sql" >/dev/null
docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape -f /tmp/restorable.sql >/dev/null
PGQ <<'SQL' >/dev/null
INSERT INTO public.schema_migrations_ledger (version, sha256) VALUES
  ('v42', 'b4dd4c841c00672c3bbbb11fcc80e840e56af7d7d10623e851b2034332df55fd'),
  ('v43', '4c26cb102bf3f30d2ea6d8c7f1d83ee6c79d1835a80e268a021b4b115eb11689'),
  ('v44', '332926f437bf11a68f36b59810ff1f9881b1e6808ebffebfba22c6332c74d68c'),
  ('v45', '5b341cf5c1a9abcbffc6c831c31becc490764f5856a8ea6546395be9ac841d04'),
  ('v46', 'da804b1ae23533f871fe4f1344269b17617fc0e3bd104dbe328402829e2e47de'),
  ('v47', '3f948359b90c678c3edc496adb4a7cb3b1867e9b3465b72d903c9fb8aba9e292'),
  ('v48', 'ca5145742f5a741d419bdf8913964116b280a6c12bef64811e25863d90ca998e'),
  ('v49', '374fd06867eae5e11e1873a3bda5b48d35da34b1bb731cfbff5fa1b8530c8ea3'),
  ('v50', '73a3d32b912089dda4d225600cc54d392a99d907b7a31c6eaa11a5cb70707e43'),
  ('v51', '7811c23bc5f027b1d9f1badd6f980898cbc92bec53ac16e3b6e509ae32b03b41');
SQL

echo "== 1b. no such driver yet: v52 must write nothing but its ledger row"
APPLY "$SHA" >/dev/null
[ "$(PGQ -c "SELECT count(*) FROM public.schema_migrations_ledger WHERE version = 'v52'")" = 1 ] || fail "no v52 ledger row"
[ "$(PGQ -c 'SELECT count(*) FROM public.driver_wallets')" = 0 ] || fail "v52 created rows on an empty database"
pass "on a database with no such driver: ledger row written, nothing else (this is what step D's schema-only rehearsal exercises)"
ROLLBACK >/dev/null
[ "$(PGQ -c "SELECT count(*) FROM public.schema_migrations_ledger WHERE version = 'v52'")" = 0 ] || fail "rollback left the ledger row"
pass "its rollback on that database also writes nothing but removes the ledger row"

# The fixture: one user, one store, the driver, six orders, the wallet, the
# eleven TEST ledger rows, the real order's two rows, the two debt rows.
PGQ <<SQL >/dev/null
INSERT INTO public.users (id, name, email, password_hash)
  VALUES ('00000000-0000-0000-0000-0000000000c1', 'Customer', 'c@example.test', 'x');
INSERT INTO public.stores (id, name, status, is_active)
  VALUES ('00000000-0000-0000-0000-0000000000b1', 'Rehearsal Store', 'approved', true);
INSERT INTO public.drivers (id, name, email, password_hash, status, commission_blocked)
  VALUES ('$DRIVER', 'Test Driver', 'd@example.test', 'x', 'approved', false);
INSERT INTO public.driver_wallets (driver_id, wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries)
  VALUES ('$DRIVER', 147.45, 202.50, 47.50, 2);

INSERT INTO public.orders (id, user_id, order_number, subtotal, delivery_fee, total, status, payment_method, created_at) VALUES
  ('00000000-0000-0000-0000-00000000a001', '00000000-0000-0000-0000-0000000000c1', 'FLASH-MRNL4I6J-6BF9', 400, 180, 580, 'completed', 'cash', '2026-07-16 10:00+02'),
  ('00000000-0000-0000-0000-00000000a002', '00000000-0000-0000-0000-0000000000c1', 'FLASH-MRP5ERVJ-1A4B', 400,  90, 490, 'cancelled', 'cash', '2026-07-17 10:00+02'),
  ('00000000-0000-0000-0000-00000000a003', '00000000-0000-0000-0000-0000000000c1', 'FLASH-MRUSMTIV-EE13', 400,  90, 490, 'cancelled', 'cash', '2026-07-21 10:00+02'),
  ('00000000-0000-0000-0000-00000000a004', '00000000-0000-0000-0000-0000000000c1', 'FLASH-MS35KTH9-CB70', 400,  90, 490, 'cancelled', 'cash', '2026-07-27 10:00+02'),
  ('00000000-0000-0000-0000-00000000a005', '00000000-0000-0000-0000-0000000000c1', 'FLASH-MSC1WOTA-FB1D', 400,  90, 490, 'completed', 'cash', '2026-08-02 10:00+02'),
  ('00000000-0000-0000-0000-00000000a0ff', '00000000-0000-0000-0000-0000000000c1', 'FLASH-MXUQK7V8-7B59', 400, 180, 580, 'completed', 'card', '2026-12-20 05:00+02');

-- The REAL order's two rows. These must come out untouched.
INSERT INTO public.driver_wallet_ledger (driver_id, order_id, amount, entry_type, note, created_at) VALUES
  ('$DRIVER', '00000000-0000-0000-0000-00000000a0ff', 135.00, 'pending_credit',   'driver_assigned_pending',   '2026-12-20 05:01+02'),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a0ff', 135.00, 'available_credit', 'delivery_completed_release', '2026-12-20 13:20+02');

INSERT INTO public.driver_commission_debts (driver_id, order_id, commission_amount, status, created_at, settled_at) VALUES
  ('$DRIVER', '00000000-0000-0000-0000-00000000a001', 45.00, 'outstanding',      '2026-07-16 12:00+02', NULL),
  ('$DRIVER', '00000000-0000-0000-0000-00000000a005', 22.50, 'collected_wallet', '2026-08-02 12:00+02', '2026-08-02 12:00+02');
SQL

SEED_TEST_LEDGER
[ "$(WALLET)" = "147.45 / 202.50 / 47.50 / 2" ] || fail "fixture wallet: $(WALLET)"
[ "$(LEDGER_N)" = 13 ] && [ "$(TEST_LEDGER_N)" = 11 ] && [ "$(DEBTS_N)" = 2 ] || fail "fixture rows: ledger $(LEDGER_N) (test $(TEST_LEDGER_N)), debts $(DEBTS_N)"
[ "$(PGQ -c "SELECT COALESCE(sum(l.amount) FILTER (WHERE l.entry_type='pending_credit'),0) || '/' || COALESCE(sum(l.amount) FILTER (WHERE l.entry_type='pending_debit'),0) || '/' || COALESCE(sum(l.amount) FILTER (WHERE l.entry_type='available_credit'),0) FROM public.driver_wallet_ledger l JOIN public.orders o ON o.id=l.order_id WHERE o.order_number <> 'FLASH-MXUQK7V8-7B59'")" = "472.50/270.00/32.45" ] || fail "fixture test sums"
pass "fixture = the measured state: wallet $(WALLET); 11 test ledger rows (472.50/270.00/32.45) + the real order's 2; 2 debt rows"
R0="$(REAL_ROWS)"
DUMP fixture

echo "== 2. apply (step D's psql flags)"
APPLY "$SHA" 2>&1 | grep -E 'NOTICE|ERROR' | sed 's/^/  /' || true
[ "$(WALLET)" = "135.00 / 0.00 / 0.00 / 0" ] || fail "after apply the wallet reads $(WALLET)"
[ "$(LEDGER_N)" = 2 ] && [ "$(TEST_LEDGER_N)" = 0 ] && [ "$(DEBTS_N)" = 0 ] || fail "after apply: ledger $(LEDGER_N), test $(TEST_LEDGER_N), debts $(DEBTS_N)"
[ "$(REAL_ROWS)" = "$R0" ] || fail "the REAL order's rows changed"
[ "$(WALLET_VS_LEDGER)" = t ] || fail "the wallet does not equal its ledger"
[ "$(PGQ -c "SELECT count(*) FROM public.orders")" = 6 ] || fail "an order row was deleted"
[ "$(PGQ -c "SELECT commission_blocked FROM public.drivers WHERE id = '$DRIVER'")" = f ] || fail "commission_blocked changed"
pass "wallet 147.45/202.50/47.50/2 -> $(WALLET); 11 ledger + 2 debt rows gone; the real order's 2 rows byte-identical; wallet == ledger; all 6 orders still there; commission_blocked still false"
DUMP after1

echo "== 3. re-apply is a clean no-op"
APPLY "$SHA" 2>&1 | grep -E 'already corrected' | sed 's/^/  /' || fail "the second apply did not report 'already corrected'"
DUMP after2; cmp -s "$WORK/after1.sql" "$WORK/after2.sql" || fail "the second apply changed something"
pass "second apply: 'already corrected', full dump byte-identical"

echo "== 4. a wrong file_sha is refused and changes nothing"
if APPLY "$WRONG" 2>"$WORK/wrong.err" >/dev/null; then fail "wrong sha accepted"; fi
grep -m1 ERROR "$WORK/wrong.err" | sed 's/^/  /'
DUMP after3; cmp -s "$WORK/after1.sql" "$WORK/after3.sql" || fail "the refused apply changed something"
pass "refused; dump unchanged"

echo "== 5. the rollback restores the numbers and the debt rows"
ROLLBACK 2>&1 | grep -E 'NOTICE' | sed 's/^/  /' || true
[ "$(WALLET)" = "147.45 / 202.50 / 47.50 / 2" ] || fail "after rollback the wallet reads $(WALLET)"
[ "$(DEBTS_N)" = 2 ] || fail "after rollback: $(DEBTS_N) debt row(s)"
[ "$(PGQ -c "SELECT d.commission_amount || ':' || d.status FROM public.driver_commission_debts d JOIN public.orders o ON o.id = d.order_id WHERE o.order_number = 'FLASH-MRNL4I6J-6BF9'")" = "45.00:outstanding" ] || fail "MRNL4I6J debt row"
[ "$(PGQ -c "SELECT d.commission_amount || ':' || d.status FROM public.driver_commission_debts d JOIN public.orders o ON o.id = d.order_id WHERE o.order_number = 'FLASH-MSC1WOTA-FB1D'")" = "22.50:collected_wallet" ] || fail "MSC1WOTA debt row"
[ "$(TEST_LEDGER_N)" = 0 ] || fail "the rollback invented ledger rows"
[ "$(REAL_ROWS)" = "$R0" ] || fail "the rollback touched the real order"
[ "$(PGQ -c "SELECT count(*) FROM public.schema_migrations_ledger WHERE version = 'v52'")" = 0 ] || fail "ledger row not removed"
pass "wallet back to $(WALLET), both debt rows restored, the 11 TEST ledger rows deliberately NOT invented, the real order untouched, ledger row removed"
if ROLLBACK 2>"$WORK/rb2.err" >/dev/null; then fail "a second rollback was accepted"; fi
pass "a second rollback is refused: $(grep -m1 -o 'v52 rollback: [^;]*' "$WORK/rb2.err")"

echo "== 6. it refuses when the before-state differs (each changes nothing)"
# Step 5's rollback restored the numbers but not the eleven ledger rows, so
# put the measured state back before testing the refusals.
SEED_TEST_LEDGER
[ "$(WALLET)" = "147.45 / 202.50 / 47.50 / 2" ] && [ "$(TEST_LEDGER_N)" = 11 ] && [ "$(DEBTS_N)" = 2 ] && [ "$(REAL_ROWS)" = "$R0" ] \
  || fail "could not rebuild the measured state: wallet $(WALLET), test rows $(TEST_LEDGER_N), debts $(DEBTS_N)"
pass "measured state rebuilt: wallet $(WALLET), 11 test ledger rows, 2 debt rows, the real order untouched"
DUMP before_refusals
REFUSES "UPDATE public.driver_wallets SET wallet_balance = 147.46 WHERE driver_id = '$DRIVER'" \
        "UPDATE public.driver_wallets SET wallet_balance = 147.45 WHERE driver_id = '$DRIVER'" \
        'but 147.45 / 202.50 / 47.50 / 2 was measured' 'the wallet is one cent out'
REFUSES "UPDATE public.driver_wallets SET unpaid_cash_deliveries = 1 WHERE driver_id = '$DRIVER'" \
        "UPDATE public.driver_wallets SET unpaid_cash_deliveries = 2 WHERE driver_id = '$DRIVER'" \
        'but 147.45 / 202.50 / 47.50 / 2 was measured' 'unpaid_cash_deliveries is 1, not 2'
REFUSES "DELETE FROM public.driver_wallet_ledger WHERE order_id = '00000000-0000-0000-0000-00000000a001'" \
        "INSERT INTO public.driver_wallet_ledger (driver_id, order_id, amount, entry_type, note, created_at) VALUES ('$DRIVER', '00000000-0000-0000-0000-00000000a001', 135.00, 'pending_credit', 'driver_assigned_pending', '2026-07-16 10:05+02')" \
        'ledger row(s)' 'one test ledger row is missing'
REFUSES "INSERT INTO public.driver_wallet_ledger (driver_id, order_id, amount, entry_type, note) VALUES ('$DRIVER', '00000000-0000-0000-0000-00000000a003', 10.00, 'payout_debit', 'extra')" \
        "DELETE FROM public.driver_wallet_ledger WHERE note = 'extra'" \
        'ledger row(s)' 'an unexpected payout_debit row on a test order'
REFUSES "UPDATE public.driver_commission_debts SET commission_amount = 44.00 WHERE order_id = '00000000-0000-0000-0000-00000000a001'" \
        "UPDATE public.driver_commission_debts SET commission_amount = 45.00 WHERE order_id = '00000000-0000-0000-0000-00000000a001'" \
        'commission-debt row' 'a debt row holds a different amount'
REFUSES "UPDATE public.driver_wallet_ledger SET amount = 134.00 WHERE order_id = '00000000-0000-0000-0000-00000000a0ff' AND entry_type = 'available_credit'" \
        "UPDATE public.driver_wallet_ledger SET amount = 135.00 WHERE order_id = '00000000-0000-0000-0000-00000000a0ff' AND entry_type = 'available_credit'" \
        'the real order' 'the REAL order no longer holds its 135.00'
REFUSES "INSERT INTO public.driver_commission_debts (driver_id, order_id, commission_amount, status) VALUES ('$DRIVER', '00000000-0000-0000-0000-00000000a0ff', 45.00, 'outstanding')" \
        "DELETE FROM public.driver_commission_debts WHERE order_id = '00000000-0000-0000-0000-00000000a0ff'" \
        'has a commission-debt row' 'the REAL card order has a commission-debt row'
REFUSES "UPDATE public.orders SET payment_method = 'card' WHERE order_number = 'FLASH-MS35KTH9-CB70'" \
        "UPDATE public.orders SET payment_method = 'cash' WHERE order_number = 'FLASH-MS35KTH9-CB70'" \
        'are not payment_method cash' 'PAYMENT SAFETY: a test order says card'
REFUSES "UPDATE public.orders SET paystack_reference = 'ref_x' WHERE order_number = 'FLASH-MRP5ERVJ-1A4B'" \
        "UPDATE public.orders SET paystack_reference = NULL WHERE order_number = 'FLASH-MRP5ERVJ-1A4B'" \
        'carry a paystack_reference' 'PAYMENT SAFETY: a test order carries a paystack_reference'
REFUSES "INSERT INTO public.payments (order_id, user_id, amount, provider, status) VALUES ('00000000-0000-0000-0000-00000000a004', '00000000-0000-0000-0000-0000000000c1', 490, 'paystack', 'paid')" \
        "DELETE FROM public.payments WHERE order_id = '00000000-0000-0000-0000-00000000a004'" \
        'settled Paystack payment row' 'PAYMENT SAFETY: a settled Paystack payment row'
REFUSES "INSERT INTO public.payments (order_id, user_id, amount, provider, status) VALUES ('00000000-0000-0000-0000-00000000a004', '00000000-0000-0000-0000-0000000000c1', 490, 'Paystack', 'SUCCESS')" \
        "DELETE FROM public.payments WHERE order_id = '00000000-0000-0000-0000-00000000a004'" \
        'settled Paystack payment row' 'PAYMENT SAFETY: the same in different letter case, spelled SUCCESS'
REFUSES "UPDATE public.orders SET order_number = 'FLASH-GONE-0001' WHERE order_number = 'FLASH-MSC1WOTA-FB1D'" \
        "UPDATE public.orders SET order_number = 'FLASH-MSC1WOTA-FB1D' WHERE order_number = 'FLASH-GONE-0001'" \
        'expected all five test orders, found 4' 'a test order is missing'
REFUSES "UPDATE public.orders SET order_number = 'FLASH-GONE-0002' WHERE order_number = 'FLASH-MXUQK7V8-7B59'" \
        "UPDATE public.orders SET order_number = 'FLASH-MXUQK7V8-7B59' WHERE order_number = 'FLASH-GONE-0002'" \
        'the real order .* is not in this database' 'the REAL order is missing'
# And the measured state is still intact by content after all of them (ids and
# timestamps of rows re-inserted by the undo steps are new, so this compares
# what the numbers say, not the raw bytes).
[ "$(WALLET)" = "147.45 / 202.50 / 47.50 / 2" ] && [ "$(TEST_LEDGER_N)" = 11 ] && [ "$(DEBTS_N)" = 2 ] && [ "$(REAL_ROWS)" = "$R0" ] \
  || fail "the refusal tests left the fixture changed: wallet $(WALLET), test rows $(TEST_LEDGER_N), debts $(DEBTS_N)"
[ "$(PGQ -c "SELECT COALESCE(sum(l.amount) FILTER (WHERE l.entry_type='pending_credit'),0) || '/' || COALESCE(sum(l.amount) FILTER (WHERE l.entry_type='pending_debit'),0) || '/' || COALESCE(sum(l.amount) FILTER (WHERE l.entry_type='available_credit'),0) FROM public.driver_wallet_ledger l JOIN public.orders o ON o.id=l.order_id WHERE o.order_number <> 'FLASH-MXUQK7V8-7B59'")" = "472.50/270.00/32.45" ] || fail "test sums after the refusals"
pass "every refusal left the database byte-identical, and the measured state is intact afterwards"

echo "== 6b. an unsettled Paystack row is reported but does not block"
PGQ -c "INSERT INTO public.payments (order_id, user_id, amount, provider, status) VALUES ('00000000-0000-0000-0000-00000000a004', '00000000-0000-0000-0000-0000000000c1', 490, 'paystack', 'failed')" >/dev/null
APPLY "$SHA" 2>&1 | grep -E 'unsettled Paystack|corrected driver' | sed 's/^/  /' || fail "the failed Paystack row blocked the apply or was not reported"
[ "$(WALLET)" = "135.00 / 0.00 / 0.00 / 0" ] || fail "wallet after 6b: $(WALLET)"
pass "a FAILED Paystack attempt is printed as a NOTICE and the correction still runs"

echo "== 7. the end state, one more time"
[ "$(WALLET)" = "135.00 / 0.00 / 0.00 / 0" ] || fail "end wallet"
[ "$(LEDGER_N)" = 2 ] && [ "$(REAL_ROWS)" = "$R0" ] && [ "$(WALLET_VS_LEDGER)" = t ] || fail "end state"
echo "  wallet_balance / pending_balance / cash_commission_debt / unpaid_cash_deliveries = $(WALLET)"
echo "  ledger rows left: $(LEDGER_N) (both FLASH-MXUQK7V8-7B59), wallet == ledger: $(WALLET_VS_LEDGER)"
echo "V52 REHEARSAL PASSED"
