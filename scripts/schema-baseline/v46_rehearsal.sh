#!/usr/bin/env bash
# v46 rehearsal (returns policy, #108). DEVELOPER TOOL, LOCAL ONLY.
#
# Rebuilds production's state AFTER v45 in a throwaway postgres:17 container
# with --network none: the v45 baseline (69 tables, RLS on all; the fixture's
# normalized form must hash to v46's BEFORE), owned by postgres (LOGIN, NOT
# superuser, BYPASSRLS); anon/authenticated revoked; service_role granted;
# postgres's default privileges granting only service_role; supabase_admin's
# defaults still granting anon/authenticated (the accepted gap); one user,
# one delivered order and one pre-v46 return (the old 48-hour / R100 shape).
# Then rehearses v46:
#   apply -> the old return is untouched (defaults filled) -> readiness and
#   rule 9 -> every return_requests_policy_check rule -> re-apply with data
#   present changes nothing -> wrong sha refused -> rollback keeps the return
#   rows -> guards -> locks: applies while other busy tables are exclusively
#   locked; fails cleanly in ~5 s while return_requests is in use -> final
#   apply.
# Every step asserts; any failure exits non-zero.
#
# Run from the repo root:  bash scripts/schema-baseline/v46_rehearsal.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1

REPO="$(pwd)"
[ -f backend/src/db/migrations/v46_returns_policy.sql ] || { echo "run from the repo root" >&2; exit 1; }
HERE="scripts/schema-baseline"
WORK="$HERE/.v46-rehearsal-tmp"
NAME="flash-v46-rehearsal-$$"
F=/m/v46_returns_policy.sql
RF=/m/rollback/v46_returns_policy.rollback.sql
BEFORE_SHA=aefbc6affe4dc1b2041aaa318721620f4abf5289810b945dae11d013ce91ccd9
USER_ID=00000000-0000-0000-0000-0000000000c1
ORDER_ID=00000000-0000-0000-0000-0000000000d1
OLD_RET=00000000-0000-0000-0000-0000000000e1

winpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -wa "$1"; else (cd "$1" && pwd); fi; }
fail() { echo "V46 REHEARSAL FAILED: $*" >&2; exit 1; }
pass() { echo "  [PASS] $*"; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT
rm -rf "$WORK"; mkdir -p "$WORK"

# The working-tree baseline is v46's AFTER. v46 starts from v45's AFTER: drop
# the seven new return_requests lines and the policy CHECK.
python -I - "$HERE/production_schema_baseline.sql" "$WORK/baseline_before.sql" <<'PY'
import sys
s = open(sys.argv[1], encoding='utf-8').read()
new_cols = ('return_type ', 'resolution ', 'photo_keys ', 'conditions_confirmed ',
            'inspection_notes ', 'inspected_at ', 'inspected_by ')
out = []
for b in s.split('\n\n'):
    b = b.strip('\n')
    if not b:
        continue
    if b.startswith('CREATE TABLE public.return_requests ('):
        lines = [l for l in b.split('\n')
                 if not l.strip().startswith(new_cols) and 'return_requests_policy_check' not in l]
        i = lines.index(');')
        lines[i - 1] = lines[i - 1].rstrip(',')
        b = '\n'.join(lines)
    out.append(b)
open(sys.argv[2], 'w', encoding='utf-8', newline='\n').write('\n\n'.join(out) + '\n')
PY
[ "$(sha256sum "$WORK/baseline_before.sql" | cut -c1-64)" = "$BEFORE_SHA" ] || fail "the derived starting baseline is not v46's BEFORE (v45's AFTER)"
python -I "$HERE/baseline_to_restorable.py" "$WORK/baseline_before.sql" > "$WORK/restorable_before.sql"
[ "$(grep -c '^CREATE TABLE ' "$WORK/restorable_before.sql")" = 69 ] || fail "fixture does not have 69 tables"
SHA="$(sha256sum backend/src/db/migrations/v46_returns_policy.sql | cut -c1-64)"
WRONG="$(printf '%s' "$SHA" | tr '0-9a-f' '1-9a-f0')"

docker run -d --rm --name "$NAME" --network none --tmpfs /var/lib/postgresql/data:rw \
  -e POSTGRES_USER=supabase_admin -e POSTGRES_PASSWORD=rehearsal \
  -v "$(winpath "$REPO/backend/src/db/migrations"):/m:ro" \
  -v "$(winpath "$REPO/scripts/prod-migrations"):/p:ro" \
  -v "$(winpath "$REPO/$WORK"):/work" postgres:17 >/dev/null
for _ in $(seq 1 60); do docker exec "$NAME" psql -U supabase_admin -d postgres -At -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
echo "container $NAME: network=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME"), $(docker exec "$NAME" psql -U supabase_admin -d postgres -At -c 'SHOW server_version')"

SA()  { docker exec -i "$NAME" psql -X -q -At -v ON_ERROR_STOP=1 -U supabase_admin -d prodshape "$@"; }
PGQ() { docker exec -i "$NAME" psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d prodshape "$@"; }
APPLY() { docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape --single-transaction -v file_sha="$1" "${@:2}" -f "$F"; }
ROLLBACK() { docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape --single-transaction -f "$RF"; }
READY() { docker exec -e FLASH_PROD_DB_URL="postgresql://postgres@/prodshape?host=/var/run/postgresql" -e FLASH_BACKEND_ROLE=postgres "$NAME" sh /p/rls_readiness.sh > "$WORK/$1.txt"; }
DUMP() { docker exec "$NAME" pg_dump -U supabase_admin -d prodshape --schema=public --restrict-key=v46rehearsal > "$WORK/$1.sql"; }
REFUSED() { # sql, label: the statement must fail
  if PGQ -c "$1" >/dev/null 2>"$WORK/refused.err"; then fail "accepted: $2"; fi
  pass "refused: $2 ($(grep -m1 -o 'violates [a-z ]*constraint "[a-z_]*"' "$WORK/refused.err" || head -c 120 "$WORK/refused.err"))"
}
val() { grep "^summary|" "$WORK/$1.txt" | tr '|' '\n' | grep "^$2=" | cut -d= -f2; }
OLDROW() { PGQ -c "SELECT status || ' ' || fee_amount || ' ' || refund_amount || ' ' || COALESCE(reason,'-') FROM public.return_requests WHERE id = '$OLD_RET'"; }
NEWCOLS() { PGQ -c "SELECT COALESCE(return_type,'-') || ' ' || COALESCE(resolution,'-') || ' ' || photo_keys::text || ' ' || conditions_confirmed FROM public.return_requests WHERE id = '$OLD_RET'"; }
RETURNS() { PGQ -c "SELECT count(*) FROM public.return_requests"; }

echo "== 1. production's post-v45 state, with a pre-v46 return"
docker exec -i "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U supabase_admin -d postgres <<'SQL'
CREATE ROLE postgres LOGIN NOSUPERUSER BYPASSRLS CREATEDB CREATEROLE;
CREATE ROLE anon NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
GRANT anon, authenticated, service_role TO postgres;
CREATE DATABASE prodshape OWNER postgres;
SQL
docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape -c "DROP SCHEMA public CASCADE"
docker cp "$WORK/restorable_before.sql" "$NAME:/tmp/restorable_before.sql" >/dev/null
docker exec "$NAME" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prodshape -f /tmp/restorable_before.sql >/dev/null
PGQ <<SQL
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;
INSERT INTO public.schema_migrations_ledger (version, sha256) VALUES
  ('v42', 'b4dd4c841c00672c3bbbb11fcc80e840e56af7d7d10623e851b2034332df55fd'),
  ('v43', '4c26cb102bf3f30d2ea6d8c7f1d83ee6c79d1835a80e268a021b4b115eb11689'),
  ('v44', '332926f437bf11a68f36b59810ff1f9881b1e6808ebffebfba22c6332c74d68c'),
  ('v45', '5b341cf5c1a9abcbffc6c831c31becc490764f5856a8ea6546395be9ac841d04');
INSERT INTO public.users (id, name, email, password_hash) VALUES ('$USER_ID', 'Customer', 'c@example.test', 'x');
INSERT INTO public.orders (id, user_id, order_number, subtotal, delivery_fee, total, status, delivered_at)
  VALUES ('$ORDER_ID', '$USER_ID', 'FLASH-REHEARSAL-1', 400.00, 90.00, 490.00, 'completed', now() - interval '3 days');
INSERT INTO public.return_requests (id, order_id, user_id, reason, status, fee_amount, refund_amount)
  VALUES ('$OLD_RET', '$ORDER_ID', '$USER_ID', 'old flow', 'requested', 100.00, 300.00);
SQL
SA <<'SQL'
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
SQL
READY r0
[ "$(val r0 tables)" = 69 ] && [ "$(val r0 rls_enabled)" = 69 ] && [ "$(val r0 tables_with_anon_or_auth_privs)" = 0 ] && grep -q '^verdict|OK' "$WORK/r0.txt" || fail "fixture is not production's post-v45 state: $(grep '^summary' "$WORK/r0.txt")"
pass "fixture = production after v45 (its baseline hashes to BEFORE ${BEFORE_SHA:0:8}): $(grep '^summary' "$WORK/r0.txt" | cut -d'|' -f2-)"
O0="$(OLDROW)"

echo "== 2. apply (as postgres, step D's psql flags), with a pre-v46 return present"
APPLY "$SHA" >/dev/null
[ "$(OLDROW)" = "$O0" ] || fail "the pre-v46 return changed: $(OLDROW)"
[ "$(NEWCOLS)" = "- - [] false" ] || fail "the pre-v46 return's new columns: $(NEWCOLS)"
pass "the pre-v46 return is untouched ($O0); its new columns: no type, no resolution, [] photos, not confirmed"
READY r1
[ "$(val r1 tables)" = 69 ] && [ "$(val r1 rls_enabled)" = 69 ] && [ "$(val r1 tables_with_anon_or_auth_privs)" = 0 ] && grep -q '^verdict|OK' "$WORK/r1.txt" || fail "readiness after v46: $(grep '^summary' "$WORK/r1.txt")"
cmp -s <(grep '^table|return_requests|' "$WORK/r0.txt") <(grep '^table|return_requests|' "$WORK/r1.txt") || fail "the return_requests readiness row changed"
pass "readiness: $(grep '^summary' "$WORK/r1.txt" | cut -d'|' -f2-), verdict OK; return_requests row unchanged (RLS on, backend exempt, 0 anon / 0 authenticated)"
[ "$(SA -c "SELECT count(*) FROM pg_policy WHERE polrelid = 'public.return_requests'::regclass")" = 0 ] || fail "policies exist"
if SA -c "SET ROLE anon; SELECT photo_keys FROM public.return_requests" >/dev/null 2>&1; then fail "anon can read return_requests.photo_keys"; fi
pass "no policies; anon: permission denied on the new columns"

echo "== 3. the policy check (each refused change leaves nothing behind)"
R="UPDATE public.return_requests SET"
W="WHERE id = '$OLD_RET'"
REFUSED "$R return_type = 'unhappy' $W" "an unknown return type"
REFUSED "$R resolution = 'store_credit' $W" "an unknown resolution"
REFUSED "$R return_type = 'wrong_item', resolution = 'repair' $W" "a repair for a wrong item (repair is only for faulty)"
REFUSED "$R return_type = 'change_of_mind', resolution = 'replacement' $W" "a replacement for a change of mind"
REFUSED "$R photo_keys = '{\"a\":1}'::jsonb $W" "photo_keys that is not a JSON array"
REFUSED "$R photo_keys = NULL $W" "photo_keys NULL"
REFUSED "$R conditions_confirmed = NULL $W" "conditions_confirmed NULL"
REFUSED "$R resolution = 'repair' $W" "a repair on a return with no type (review of #109)"
REFUSED "$R resolution = 'refund' $W" "a resolution on a return with no type"
for combo in "change_of_mind|refund" "change_of_mind|NULL" "wrong_item|refund" "wrong_item|replacement" "damaged|replacement" "faulty|repair" "faulty|refund" "faulty|replacement"; do
  t="${combo%%|*}"; r="${combo##*|}"; [ "$r" = NULL ] && rv=NULL || rv="'$r'"
  PGQ -c "$R return_type = '$t', resolution = $rv, photo_keys = '[{\"publicId\":\"x\",\"resourceType\":\"image\"}]'::jsonb $W" >/dev/null || fail "refused a valid combination: $combo"
done
pass "accepted every valid type / resolution combination (8), with a photo list"
PGQ -c "$R return_type = NULL, resolution = NULL, photo_keys = '[]'::jsonb, conditions_confirmed = false $W"
[ "$(NEWCOLS)" = "- - [] false" ] && [ "$(OLDROW)" = "$O0" ] || fail "reset"
PGQ -c "$R return_type = 'damaged', resolution = 'refund', photo_keys = '[{\"publicId\":\"p1\",\"resourceType\":\"image\"}]'::jsonb, inspection_notes = 'checked', inspected_at = now(), inspected_by = '$USER_ID' $W"
DUMP d1; N1="$(NEWCOLS)"

echo "== 4. re-apply with v46 data present: nothing changes"
APPLY "$SHA" >/dev/null
DUMP d2; cmp -s "$WORK/d1.sql" "$WORK/d2.sql" || fail "re-apply changed the schema, privileges or data"
[ "$(NEWCOLS)" = "$N1" ] || fail "re-apply changed v46 data"
[ "$(PGQ -c "SELECT count(*) FROM public.schema_migrations_ledger WHERE version = 'v46'")" = 1 ] || fail "ledger rows"
pass "data kept ($N1); full dump with privileges and data byte-identical; one v46 ledger row"

echo "== 5. wrong file_sha (must be refused, no change)"
if APPLY "$WRONG" 2>"$WORK/wrong.err"; then fail "wrong sha accepted"; fi
grep -m1 ERROR "$WORK/wrong.err" | sed 's/^/  /'
DUMP d3; cmp -s "$WORK/d1.sql" "$WORK/d3.sql" || fail "refused apply changed something"
pass "refused; dump and data unchanged"

echo "== 6. rollback (keeps the return rows)"
ROLLBACK >/dev/null
[ "$(SA -c "SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.return_requests'::regclass AND attname IN ('return_type','resolution','photo_keys','conditions_confirmed','inspection_notes','inspected_at','inspected_by') AND NOT attisdropped")" = 0 ] || fail "v46 columns still exist"
[ "$(SA -c "SELECT count(*) FROM pg_constraint WHERE conname = 'return_requests_policy_check'")" = 0 ] || fail "policy check still exists"
[ "$(PGQ -c "SELECT count(*) FROM public.schema_migrations_ledger WHERE version = 'v46'")" = 0 ] || fail "ledger row not removed"
[ "$(RETURNS)" = 1 ] && [ "$(OLDROW)" = "$O0" ] || fail "the return row was lost or changed: $(OLDROW)"
READY r4
[ "$(val r4 tables)" = 69 ] && [ "$(val r4 rls_enabled)" = 69 ] || fail "rollback: tables/rls"
pass "columns and check dropped, ledger row removed, the return row kept ($O0), tables=69 rls_enabled=69"
if ROLLBACK 2>"$WORK/rb2.err"; then fail "second rollback accepted"; fi
pass "a second rollback is refused: $(grep -m1 -o 'v46 rollback: [^;]*' "$WORK/rb2.err")"
DUMP d4

echo "== 7. guards (each must change nothing)"
if APPLY "$SHA" -c "DROP TABLE public.admin_mfa_recovery_codes" 2>"$WORK/g1.err"; then fail "applied without v45"; fi
grep -q 'v46: v45 (public.admin_mfa_recovery_codes) must be applied first' "$WORK/g1.err" || fail "v45 guard: $(cat "$WORK/g1.err")"
pass "refused without v45 (a schema fact)"
if APPLY "$SHA" -c "DROP TABLE public.feature_switches" 2>"$WORK/g2.err"; then fail "applied without v44"; fi
grep -q 'v46: v44 (public.feature_switches) must be applied first' "$WORK/g2.err" || fail "v44 guard: $(cat "$WORK/g2.err")"
pass "refused without v44 (a schema fact)"
if APPLY "$SHA" -c "ALTER TABLE public.schema_migrations_ledger DISABLE ROW LEVEL SECURITY" 2>"$WORK/g3.err"; then fail "applied without v43"; fi
grep -q 'v46: v43 (RLS lockdown) must be applied first' "$WORK/g3.err" || fail "v43 guard: $(cat "$WORK/g3.err")"
pass "refused without v43 (a schema fact)"
if APPLY "$SHA" -c "ALTER TABLE public.return_requests ADD COLUMN resolution text" 2>"$WORK/g4.err"; then fail "a partial set of v46 columns was accepted"; fi
grep -q 'v46: public.return_requests has an unexpected returns-policy column or constraint shape' "$WORK/g4.err" || fail "shape guard: $(cat "$WORK/g4.err")"
pass "refused when return_requests already has some v46 columns (never silently skipped)"
if APPLY "$SHA" -c "ALTER TABLE public.return_requests ALTER COLUMN refund_amount TYPE numeric(12,2)" 2>"$WORK/g5.err"; then fail "an unexpected base shape was accepted"; fi
grep -q 'v46: public.return_requests with id, order_id, status, fee_amount and refund_amount is required' "$WORK/g5.err" || fail "base shape guard: $(cat "$WORK/g5.err")"
pass "refused when return_requests's existing columns aren't the expected shape"
if APPLY "$SHA" -c "CREATE POLICY p ON public.return_requests FOR SELECT USING (true)" 2>"$WORK/g6.err"; then fail "applied with a policy on return_requests"; fi
grep -q 'v46: return_requests must have no policies' "$WORK/g6.err" || fail "policy guard: $(cat "$WORK/g6.err")"
pass "refused when return_requests has a policy (rule 9)"
DUMP d5; cmp -s "$WORK/d4.sql" "$WORK/d5.sql" || fail "a refused attempt changed something"
pass "dump unchanged after the refused attempts"

echo "== 8. locks"
HOLD() { docker exec -d "$NAME" psql -X -q -U supabase_admin -d prodshape -c "BEGIN; LOCK TABLE $1 IN $2 MODE; SELECT pg_sleep(30); COMMIT;"; }
HELD() { SA -c "SELECT count(*) FROM pg_locks WHERE granted AND mode = '$2' AND relation IN ($1)"; }
FREE() { SA -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(30)%' AND pid <> pg_backend_pid()" >/dev/null; sleep 1; }
OTHERS="public.orders, public.order_items, public.users, public.return_request_items, public.store_credits, public.payments"
OTHER_IDS="'public.orders'::regclass, 'public.order_items'::regclass, 'public.users'::regclass, 'public.return_request_items'::regclass, 'public.store_credits'::regclass, 'public.payments'::regclass"
HOLD "$OTHERS" "ACCESS EXCLUSIVE"
for _ in $(seq 1 20); do [ "$(HELD "$OTHER_IDS" AccessExclusiveLock)" = 6 ] && break; sleep 0.5; done
[ "$(HELD "$OTHER_IDS" AccessExclusiveLock)" = 6 ] || fail "could not hold the locks on the other tables"
IN_TX_MS="$(docker exec "$NAME" psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d prodshape --single-transaction -v file_sha="$SHA" \
  -c "SELECT set_config('flash.t0', clock_timestamp()::text, true)" -f "$F" \
  -c "SELECT round(extract(epoch FROM clock_timestamp() - current_setting('flash.t0')::timestamptz) * 1000)" | tail -n 1)" \
  || fail "v46 waited on or failed behind locks on tables other than return_requests"
[ -n "$IN_TX_MS" ] && [ "$IN_TX_MS" -lt 5000 ] || fail "in-transaction time: '$IN_TX_MS'"
pass "applied while orders, order_items, users, return_request_items, store_credits and payments were exclusively locked; the whole file took ${IN_TX_MS} ms inside its transaction (an upper bound on how long return_requests is locked)"
FREE
ROLLBACK >/dev/null
HOLD "public.return_requests" "ACCESS SHARE"
for _ in $(seq 1 20); do [ "$(HELD "'public.return_requests'::regclass" AccessShareLock)" -ge 1 ] && break; sleep 0.5; done
# The wall clock includes docker exec + psql start-up, which varies a lot on
# Docker Desktop; measure that overhead with a no-op call the same way first
# and judge only the rest (review of #109).
OV0=$(date +%s%3N); PGQ -c "SELECT 1" >/dev/null; OV1=$(date +%s%3N)
OVERHEAD=$((OV1 - OV0))
T0=$(date +%s%3N)
if APPLY "$SHA" >/dev/null 2>"$WORK/lock.err"; then fail "v46 applied while return_requests was in use (it must wait for its lock)"; fi
T1=$(date +%s%3N)
grep -q 'lock timeout' "$WORK/lock.err" || fail "expected a lock timeout: $(cat "$WORK/lock.err")"
WAITED=$((T1 - T0 - OVERHEAD))
[ "$WAITED" -lt 10000 ] || fail "waited about $WAITED ms beyond the ${OVERHEAD} ms docker/psql overhead, not ~5 s"
FREE
DUMP d6; cmp -s "$WORK/d4.sql" "$WORK/d6.sql" || fail "the timed-out attempt changed something"
pass "while an open transaction reads return_requests, v46 gives up with a lock timeout after about $WAITED ms (lock_timeout 5s; $((T1 - T0)) ms wall clock including ${OVERHEAD} ms docker/psql overhead) and changes nothing"

echo "== 9. final apply"
APPLY "$SHA" >/dev/null
READY r5; cmp -s <(grep -v '^session' "$WORK/r1.txt") <(grep -v '^session' "$WORK/r5.txt") || fail "readiness after the final apply differs from the first apply"
[ "$(OLDROW)" = "$O0" ] || fail "the return row changed"
pass "readiness output identical to the first apply; the return row still intact"
echo "V46 REHEARSAL PASSED"
