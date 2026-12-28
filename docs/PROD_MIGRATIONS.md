# Flash: how a schema change reaches production (`PROD_MIGRATIONS.md`)

**Status:** approved by the founder 2026-11-20 (launch plan L0.2, #71). **Who this is for:** the founder, who runs every production step, and any developer writing a migration.

`migrate.js` is **never** run against production (`SCHEMA_BASELINE.md` §6, FI-060). From v42 on, every schema change is **one standalone SQL file**. The same bytes are applied in two places:

| Where | How |
|---|---|
| Fresh / CI / local databases | `migrate.js` → `migrateV42`… → `applyMigrationFile()` (`backend/src/db/migrationFile.js`) |
| Production | The founder runs steps **A–E** (`scripts/prod-migrations/*.ps1`). Step D runs `psql -X -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha256> -f <file>` |

## 1. Rules

1. Production schema changes happen **only** through steps A–E below. No Supabase SQL editor, MCP or CLI (FI-061).
2. **Every migration SQL gets a second review before step D** (a GitHub review or comment that names the file and its sha256). Step D asks for the link.
3. **Step B (backup) is mandatory** until the founder confirms that Supabase's own backups exist on the current plan (Dashboard → Database → Backups). Even then, B stays recommended.
4. **Additive first** (expand, then contract). A `DROP`, a data rewrite or a type change is a separate PR with its own explicit approval.
5. **Deploy order:** the migration PR must be safe to deploy *before* the SQL is applied. Code that needs the new schema ships in a later PR, merged only after step E passes.
6. **A migration file never changes after it is applied anywhere that matters.** The ledger records its sha256, and re-applying a changed file fails.
7. **Index changes on large tables** (`orders`, `order_items`, `driver_locations`, `browsing_events`, …) may need `CREATE INDEX CONCURRENTLY`. That **cannot run inside a transaction**, so it does not fit step D (`--single-transaction`). When that day comes, it gets **its own reviewed procedure**. Step D does not detect this by itself; the second reviewer must reject a plain `CREATE INDEX` on a large table (it takes a lock that blocks writes for the whole build).
8. Apply inside the awake window (06:45–19:45 SAST), at a quiet time. Step D warns outside the window. `lock_timeout = 5s` makes a migration give up rather than queue behind live traffic.
9. **Every migration that creates a table must `ENABLE ROW LEVEL SECURITY` on it, in the same file, and must grant nothing to `anon` or `authenticated`** (founder rule, 2026-11-21; FI-081). No policies unless the founder approves one: the backend role owns the tables and is exempt, and every other role is denied. This applies from v43 on. v42's ledger table predates the rule, and v43 enables RLS on it.
10. **Step E for every migration includes the Supabase security advisor** (Dashboard → Advisors → Security). Record its result in the migration PR: the date, and the remaining lints by name and count. A new ERROR or WARN that the migration introduced counts as step E failing. The founder runs it. Claude Code sessions in this repo cannot: the Supabase tools are denied in `.claude/settings.json` (`WORKFLOW.md` §1, rule 1).
11. **Every migration that creates a function in `public` must `REVOKE EXECUTE ON FUNCTION … FROM PUBLIC`, in the same file, and must grant nothing to `anon` or `authenticated`** (founder rule, 2026-11-21; FI-085). Postgres gives `PUBLIC` (every role, `anon` included) `EXECUTE` on every new function by default, and v43 does not change that.

## 2. Files

| File | What |
|---|---|
| `backend/src/db/migrations/vNN_<name>.sql` | The migration: header, then SQL. No `BEGIN`/`COMMIT`; both runners wrap it in one transaction. |
| `backend/src/db/migrations/rollback/vNN_<name>.rollback.sql` | Reviewed rollback, applied only on an explicit founder decision (§7). |
| `backend/src/db/migrations/SHA256SUMS` | `sha256sum` format, one line per migration and rollback file. CI checks it (`tests/unit/migrationFile.test.js`). |
| `backend/src/db/migrationFile.js` | Node side: hash, header parse, `:'file_sha'` binding, `applyMigrationFile()`. |
| `scripts/prod-migrations/A-…E-*.ps1` + `FlashMigration.psm1` | The founder's steps. Windows PowerShell 5.1, ASCII-only, **everything through `docker run`**. No bash, WSL or Python on the host. |
| `scripts/prod-migrations/*.sh`, `schema_delta.py` | Run **inside** containers (`postgres:17`, `python:3.12-alpine`). `run.sh` wraps every step container and reports its exit code (§5, Docker Desktop hang). |
| `scripts/prod-migrations/R-RlsReadiness.ps1` + `rls_readiness.sh` | **Read-only** readiness check (FI-081): table owners, RLS flags, `anon`/`authenticated` privileges, default privileges, and whether the backend role stays exempt from RLS on every table. With **`-PostV43`** it is also the v43 check after step E (§5). |
| `scripts/schema-baseline/v43_grant_rehearsal.sh` | Developer tool, local only: rebuilds production's real **grant** state (Supabase roles, grants, both default ACLs) and rehearses v43 apply / re-apply / wrong sha / rollback / guards / lock timeout. Step D's rehearsal can't do that, because its dump has no privileges. |
| `scripts/schema-baseline/v44_rehearsal.sh` | Developer tool, local only: production's post-v43 state (owner, grants, default ACLs), then v44 apply / seeds / a flipped switch surviving a re-apply / wrong sha / rollback / guards / applying while `orders`, `users` and `admins` are exclusively locked. |
| `scripts/schema-baseline/v45_rehearsal.sh` | Developer tool, local only: production's post-v44 state (its baseline must hash to v45's BEFORE) plus one admin, then v45 apply / readiness / every `admins_totp_check` and recovery-code rule / a re-apply with MFA data present / wrong sha / cascade / rollback / guards / locks (applies while other busy tables are exclusively locked; gives up cleanly after `lock_timeout` while `admins` is in use). |
| `scripts/schema-baseline/v46_rehearsal.sh` | Developer tool, local only: production's post-v45 state (its baseline must hash to v46's BEFORE) plus a return made under the old flow, then v46 apply (the old row untouched, new columns at their defaults) / readiness / every `return_requests_policy_check` rule / a re-apply / wrong sha / rollback (rows kept) / guards / locks (applies while other busy tables are exclusively locked; gives up cleanly after `lock_timeout` while `return_requests` is in use). **Each `vNN_rehearsal.sh` derives its starting state from the committed baseline as it was in its own PR**, so once a later migration moves the baseline it fails its starting-state check (BEFORE hash or table count) by design; run an older one at its own commit (`git worktree add … <commit>`). |
| `scripts/schema-baseline/production_schema_baseline.sql` | The committed baseline. After a migration PR, it is the **expected production schema after** the migration. |
| `scripts/schema-baseline/baseline_to_restorable.py` | Developer tool: builds a local prod-shaped database from the baseline (§4). |
| `schema-baseline-input/vNN/` (git-ignored) | Step working folder. **Schema dumps only, never table data.** |
| `C:\Users\makas\flash-secrets\backups\` | Full backups (§6). Outside the repo. |

**Header** (every migration file starts with it):
```
-- flash-migration: v42
-- name: schema_migrations_ledger
-- issue: #71
-- before-schema-sha256: <BEFORE fingerprint>
-- after-schema-sha256: <AFTER fingerprint>
```

## 3. Fingerprints and the file hash

- **Schema fingerprint** = sha256 of the bytes of `normalize_schema.py --baseline <dump>`. The dump is a `prod_dump_schema.sh` dump (schema-only, public, `--no-owner --no-privileges`). That is exactly the committed baseline's format.
  - **BEFORE:** production must match it before step D (checked in A and again just before applying).
  - **AFTER:** production must match it in step E. It must **also equal sha256 of the committed baseline**: CI checks this for the latest migration, and step E checks it again.
  - Consecutive migrations chain: v(n+1).BEFORE = v(n).AFTER (CI checks this).
  - No git ref (`main~1` etc.) is ever used to decide what production should look like. The header is the authority.
- **File hash (`file_sha`)** = lowercase hex sha256 over the file's **exact bytes**. `.gitattributes` forces LF for `backend/src/db/migrations/**`, so every OS sees the same bytes.
  - Production runner: PowerShell `Get-FileHash` (`Get-FlashFileSha256`), passed as `psql -v file_sha=…`. `apply_migration.sh` re-checks it with `sha256sum` inside the container before psql runs.
  - Fresh/CI: Node `crypto` in `migrationFile.js`, substituted for the file's single `:'file_sha'` placeholder as a quoted literal, exactly as psql does.
  - The file uses the variable **once**, `SET LOCAL flash.file_sha = :'file_sha';`. Every later statement reads `current_setting('flash.file_sha')`, because psql never substitutes inside `$$` blocks.
  - **Proven identical:** unit tests compare Node with GNU `sha256sum`, with the PowerShell module, and with `SHA256SUMS`. The integration test applies the file through psql exactly as step D does and checks the ledger row Node wrote. A wrong `file_sha` and a missing `file_sha` are both refused.

### Why some checks compare *changes*, not hashes
Restoring a dump and dumping it again **re-spells two CHECK constraints** on the production-only settlement tables. Postgres prints the restored `= ANY ((ARRAY[...])::text[])` as `= ANY (ARRAY[(...)::text, ...])`. Same meaning, different bytes (found and proven during L0.2). So a local copy of production never has production's fingerprint.

The rule that follows:
- Checks **on production** (A, D's re-check, E) compare **fingerprints**.
- Checks **on local copies** compare **like with like**:
  - step C compares the restored backup with step A's dump restored the same way;
  - step D's rehearsal checks that the copy's *change* (before → after) equals BEFORE → AFTER (`schema_delta.py same-delta`), and that the rollback returns the copy exactly to its start.

### Data-only migrations (`-- data-only: yes`, added 2026-12-24, FI-348)
A migration that corrects **rows** and changes no structure has BEFORE == AFTER, which both of the checks above refuse: the test asserts BEFORE != AFTER for every file, and `same_delta()` ends `return 0 if (ok and (aa or ar)) else 1`, so an *empty* delta exits 1 on purpose (it is what stops a migration that silently did nothing from passing as if it had worked).

Such a file carries one extra header line, spelled exactly:

```
-- data-only: yes
```

- The value must be exactly `yes`. `Get-FlashMigration` refuses `Yes`, `YES`, `true`, `no`, `1` and anything else.
- The pairing is enforced **both ways**, so the header cannot be used to dodge the delta check: a file that says `data-only: yes` must have BEFORE == AFTER, and a file that does not must have BEFORE != AFTER. Both refusals come from `Get-FlashMigration`, which every step calls, and the same pairing is asserted in `migrationFile.test.js` for every file in the repo.
- **Step D requires everything it requires today**: step A less than 12 h old, the verified backup from B/C less than 24 h old, the second-review link, the production re-check immediately before applying, and the typed `OUTSIDE WINDOW` and `APPLY vNN`. The only difference is check 5, which for a data-only file swaps *delta matches* for `schema_delta.py`'s existing `equal` mode, asserted on **both** sides: the rehearsal must show the apply moved no schema on the local copy, and the file's BEFORE and AFTER must describe the same schema. On `-Rollback` it checks the same two things for the rollback.
- Step D prints `DATA-ONLY migration: schema must stay unchanged` before both confirmations.
- `schema_delta.py` is unchanged; `equal` mode already existed. `A-ReadOnlyChecks.ps1`, `E-Verify.ps1` and `rehearse.sh` need nothing: a data-only file leaves the fingerprint where it was, so step E's "production == AFTER == committed baseline" passes unmodified.
- Step D's own `rehearse.sh` restores a **schema-only** dump, so a data-only file's row guards find nothing and it early-returns with a NOTICE. That proves the schema does not move, and nothing else. The row-level behaviour must be rehearsed separately against a copy that has the measured rows (see `scripts/schema-baseline/v52_rehearsal.sh`, the first example).

## 4. Writing a migration (developer)

1. Write `vNN_<name>.sql` from v42's pattern:
   - `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; SET LOCAL flash.file_sha = :'file_sha';`
   - guarded DDL (`to_regclass` / `pg_attribute` / `pg_constraint`, never `information_schema` or `pg_get_expr`, which lock tables; see `SCHEMA_BASELINE.md` §9);
   - an unexpected shape **raises** (it does not silently skip);
   - last, the ledger insert plus the "different sha256 → `RAISE EXCEPTION`" check.

   Then write its `rollback/…rollback.sql`.
   **Guards check the schema, never data.** Step D's rehearsal restores a **schema-only** dump, where every table, the ledger included, is empty. A guard such as "refuse unless the ledger has a v43 row" therefore fails in every rehearsal. Check a schema fact instead: v44 checks RLS on `schema_migrations_ledger`, which is v43's visible effect.
   **A data-only file** (rows, no structure) adds `-- data-only: yes` to the header, repeats BEFORE as AFTER, skips step 3 below (there is nothing to derive), and is rehearsed separately against a copy that has the real rows — see §3's data-only subsection and `scripts/schema-baseline/v52_rehearsal.sh`.
2. Add `migrateVNN` to `migrate.js`: one line calling `applyMigrationFile`. Move `pool.end()` to it.
3. **Compute AFTER** (all local, throwaway containers):
   `baseline_to_restorable.py <baseline>` → a local prod-shaped DB (its re-dump differs from the baseline only by the §3 re-spelling) → `rehearse.sh` → `schema_delta.py apply <baseline> rehearsal_before rehearsal_after_1` → the new baseline → its sha256 = AFTER; the old baseline's sha256 = BEFORE.
4. Commit the new baseline, put both fingerprints in the header, and regenerate `SHA256SUMS` (`sha256sum vNN_*.sql rollback/*.sql`).
5. Run `npm test` (unit and integration, local DB) and `bash scripts/schema-baseline/schema_check.sh`.
6. The PR description states:
   - at the top, **"Schema change: vNN, applied by the founder through steps A–E after merge"**;
   - the file's sha256 and the rollback's sha256 (step D asks for them);
   - BEFORE and AFTER;
   - the exact change (`schema_delta.py show`), the locks taken, and the deploy-order note.
7. Get the second review (§1.2) before step D.

## 5. Founder runbook (PowerShell, from the repo root, Docker Desktop running)

Every script that touches production asks for the **Session pooler** connection string with `Read-Host -AsSecureString`, inside the script. It never prints the string, passes it to Docker by name only, and clears it at the end, even on failure. Step C never asks for it.

Before step A: `git checkout main` and `git pull`. Step D refuses otherwise.

```powershell
# A. Read-only: server check, schema dump, ledger. Production must equal BEFORE.
powershell -ExecutionPolicy Bypass -File scripts\prod-migrations\A-ReadOnlyChecks.ps1 -Migration v42

# B. Read-only: full backup of public (schema + data) to C:\Users\makas\flash-secrets\backups\
powershell -ExecutionPolicy Bypass -File scripts\prod-migrations\B-Backup.ps1 -Migration v42

# C. Local only: restore the backup in a no-network container, row counts, schema == step A's. Type "yes" if counts look right.
powershell -ExecutionPolicy Bypass -File scripts\prod-migrations\C-VerifyBackup.ps1 -Migration v42 -Backup "C:\Users\makas\flash-secrets\backups\flash_public_<stamp>_pre-v42.dump"

#    -> second review of the SQL (link it in the PR)

# D. THE ONLY WRITE. Pre-checks, local rehearsal, typed confirmation "APPLY v42", re-check, apply.
powershell -ExecutionPolicy Bypass -File scripts\prod-migrations\D-Apply.ps1 -Migration v42 -Backup "C:\Users\makas\flash-secrets\backups\flash_public_<stamp>_pre-v42.dump"

# E. Read-only: production == AFTER == committed baseline; ledger row sha == file sha. Paste the summary into the PR.
powershell -ExecutionPolicy Bypass -File scripts\prod-migrations\E-Verify.ps1 -Migration v42
```

**What step D checks, in order** (it stops at the first failure):
1. **Git:**
   - no tracked changes;
   - no untracked files under `backend/src/db/migrations` or `scripts/`;
   - on `main`;
   - local `main` == `origin/main` after a fetch;
   - the file is tracked.

   (Unrelated untracked files, such as the store portal's local `.env`, don't block it.)
2. **File hash:** sha256 == `SHA256SUMS` == the value you paste from the merged PR.
3. **Second review:** you paste the link.
4. **Earlier steps:**
   - step A passed less than 12 h ago, on this file, with the BEFORE fingerprint;
   - the backup is unchanged since step C;
   - step C verified it less than 24 h ago, against step A's schema.
5. **Rehearsal** on step A's dump, in a no-network container:
   - the change equals BEFORE → AFTER;
   - a second apply is a no-op;
   - a wrong `file_sha` is refused and changes nothing;
   - the rollback returns to the start.
6. **Confirmation:** outside 06:45–19:45 SAST, type `OUTSIDE WINDOW`; then type `APPLY v42`.
7. **Production, just before applying:**
   - the server check;
   - production **still** equals BEFORE;
   - then `apply_migration.sh` re-checks the sha inside the container and applies it in one transaction.

**If step D fails at apply time:** `--single-transaction` plus `ON_ERROR_STOP` means **nothing was applied**. Send the error text; it contains no secrets.

**Docker Desktop hang (handled automatically).** Docker Desktop on Windows can leave a *finished* container "running" with no process inside, so an attached `docker run` never returns. That happened twice in about 40 container runs during L0.2's local proof. The scripts therefore never wait on an attached `docker run`. `Invoke-FlashContainer` instead:
- starts each container detached, inside `run.sh`, which prints `FLASH_EXIT=<code>`;
- polls it until it stops, or until it has shown no process for 10 seconds;
- takes the exit code from the marker line;
- always removes the container.

A step therefore shows a container's output when it finishes, not live. If the marker is missing, the step **fails**; it never guesses. `Clear-FlashProdUrl` also removes any leftover `flash-step-*` container, because a container holds the passed connection string in its config until it's removed.

**If step D's apply fails or is interrupted:** `--single-transaction` means it either committed or rolled back as a whole, never half. **Run step E: it reads production and tells you which.**

**If step E fails:** stop. Don't deploy code that depends on the change. Report the output, then decide (§7).

**v46: the check after step E.** Run `R-RlsReadiness.ps1 -BackendRole postgres` (**without** `-PostV43`). v46 adds no table, so it should show the same as after v45:
- `summary|tables=69|exempt=69|not_exempt=0|rls_enabled=69|tables_with_anon_or_auth_privs=0` and `verdict|OK`;
- the `return_requests` row unchanged from before.

Then the advisor: no ERROR or WARN, and INFO `rls_enabled_no_policy` on **69** tables (expected). v46 takes an ACCESS EXCLUSIVE lock on `return_requests` for the rest of its transaction (milliseconds in the rehearsal). If a customer is making a return at that moment, step D can fail with a lock timeout after 5 s and change nothing; just run step D again. The backend (PR G2) picks the new columns up within a minute of step E, with no restart; the admin panel's list and edit views show them after the next restart (the custom actions and the evidence on a return's page work either way).

**v45: the check after step E.** Run `R-RlsReadiness.ps1 -BackendRole postgres` (**without** `-PostV43`). It should show:
- `summary|tables=69|exempt=69|not_exempt=0|rls_enabled=69|tables_with_anon_or_auth_privs=0` and `verdict|OK`;
- `table|admin_mfa_recovery_codes|postgres|t|f|t|t|0|0`, and the `admins` row unchanged from before.

Then the advisor: no ERROR or WARN, and INFO `rls_enabled_no_policy` on **69** tables (expected). v45 takes an ACCESS EXCLUSIVE lock on `admins` for the rest of its transaction (90 ms in the rehearsal). If an admin is mid-login, step D can fail with a lock timeout after 5 s and change nothing; just run step D again.

**v44: the check after step E.** Run `R-RlsReadiness.ps1 -BackendRole postgres` (**without** `-PostV43`, which is v43-specific and expects 67 tables). It should show:
- `summary|tables=68|exempt=68|not_exempt=0|rls_enabled=68|tables_with_anon_or_auth_privs=0` and `verdict|OK`;
- `table|feature_switches|postgres|t|f|t|t|0|0`.

Then the advisor: no ERROR or WARN, and INFO `rls_enabled_no_policy` on **68** tables (expected). The 8 seed rows are data, so the fingerprint can't see them. v44 checks them inside its own transaction.

**v43 only: the check after step E.** The fingerprints compare `pg_dump --no-privileges` dumps. They see v43's 67 `ENABLE ROW LEVEL SECURITY` statements, but **not** its `REVOKE`s or default-privilege changes, so A–E alone can't verify half of v43. After step E passes, run (read-only):
```powershell
powershell -ExecutionPolicy Bypass -File scripts\prod-migrations\R-RlsReadiness.ps1 -BackendRole postgres -PostV43
```
It **passes only if** all of these hold:
- `rls_enabled=67` (and `tables=67`);
- `tables_with_anon_or_auth_privs=0`;
- no sequence or function in `public` is granted to `anon`/`authenticated`;
- `postgres`'s default ACLs no longer mention `anon`/`authenticated`;
- the verdict is OK (the backend role keeps access to every table).

`supabase_admin`'s default ACLs are printed as an accepted gap and aren't checked. Then **the security advisor (rule 10):**
- expect both `pg_graphql_anon_table_exposed` and `pg_graphql_authenticated_table_exposed` to go from 67 to **0**;
- expect **`rls_enabled_no_policy` (INFO) on all 67 tables**. That is intended: RLS on with no policy means deny-all for every role that doesn't bypass RLS. The backend role (`postgres`, BYPASSRLS, owner) is unaffected.
- Any new ERROR or WARN means step E failed.

## 6. Backups

- **Location:** `C:\Users\makas\flash-secrets\backups\` by default (`-BackupDir` to change it). Step B refuses a folder inside the repo.
- **Contents:** each file is `flash_public_<yyyyMMdd_HHmmss>_pre-vNN.dump` (custom format, the public schema's schema **and data**), with a `.sha256` file next to it and, after step C, a `.verified` file.
- **What's covered:** every Flash table lives in `public`. Supabase's own schemas (auth, storage) aren't used by Flash and are covered by Supabase's backups.
- **Retention:** keep the **newest 5**, and keep every **pre-migration backup for at least 30 days**. Step B lists older files and deletes them **only if you type `DELETE`**.
- **They contain customer data.** Any copy that leaves this laptop must be **encrypted first**: 7-Zip, AES-256, "encrypt file names" on, the password stored in the password manager. Never email one, and never put one in the repo or in chat.
- **Supabase backups: none.** The founder confirmed in the dashboard on 2026-11-21 that the **free plan has no backups**. **Step B is the only backup Flash has**, so it stays mandatory for every migration. Before launch, the founder decides between Supabase Pro (7 days of daily backups) and our own encrypted daily backup (`LAUNCH_INFRA_CHECKLIST.md` L-9).

## 7. Rollback

Rollback happens only on your explicit decision, for example when step E fails, or when the change itself turns out wrong after it's applied. It runs the same steps with `-Rollback`:
- **A:** production must equal AFTER, and the ledger must record vNN.
- **B and C:** a fresh backup, verified.
- **D:** applies `rollback/vNN_*.rollback.sql`. The rehearsal checks that the rollback's change equals AFTER → BEFORE. Paste the rollback file's sha from the PR.
- **E:** production must equal BEFORE, and the ledger no longer records vNN.

Then revert the migration PR, so the committed baseline matches production again.

**Last resort:** restore from the step B backup. That procedure is deliberately not scripted. Restoring over live production loses every write since the backup, so it's a decision for the moment, with Supabase support if needed.

**v42's rollback** drops the ledger table. It refuses if the ledger records any later migration.

## 8. What is and isn't proven (L0.2, 2026-11-20)

**Proven locally** (PR #72 verification), on throwaway containers only:
- A local database built from the committed baseline, standing in for production on an `--internal` Docker network with no route out. **Every container script** ran against it: server check, dump, ledger read, backup (it refuses to overwrite), restore check, rehearsal, both apply refusals (no confirmation; wrong sha), apply, idempotent re-apply, the step E delta check, rollback, and rollback-with-nothing-to-roll-back.
- All 6 PowerShell files parse under Windows PowerShell 5.1.26100 and are ASCII-only. These ran under 5.1:
  - the module's hash and migration loader, which agree with Node and `sha256sum`;
  - the local half of step D: the rehearsal, all fingerprints, the delta checks (including a negative), and the markers;
  - `Invoke-FlashContainer`:
    - exit 0 and output captured;
    - a non-zero exit propagated, and thrown unless `-AllowFailure`;
    - env passed by name;
    - no leftover containers;
    - `Clear-FlashProdUrl` removed a simulated leftover step container.

  The Docker Desktop fault itself can't be triggered on demand, so the 10-second no-process path is exercised only when the fault occurs.

**Not run by Claude Code, and not verifiable by it:**
- The `.ps1` scripts as a whole against production. Their production parts need your interactive Session-pooler prompt, and the scripts deliberately refuse any non-pooler host.
- **The first real run of step A is therefore also the first end-to-end run of the PowerShell glue.** Step A is read-only, so that is safe. If any step errors, send the output.

## 9. Production migration history

| Version | PR | Applied by / date (SAST) | BEFORE | AFTER | Ledger sha256 |
|---|---|---|---|---|---|
| v41 | #36 | **Not applied, not needed**: proven a no-op on production's shape (`SCHEMA_BASELINE.md` §11) | `697134af…` | `697134af…` | — |
| v42 | #72 (merged, deployed `09bf0d3`) | **Applied 2026-11-21 07:55 SAST by the founder**; steps A–E all passed, verified 09:38 SAST ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/72#issuecomment-7059420526); [second review](https://github.com/VuyoMakasana/Flash-App/pull/72#issuecomment-7047079722)) | `697134af…2a6962d` | `4355621a…951cd3` (73,021 bytes, 67 tables) | `b4dd4c84…df55fd` = file sha; ledger `applied_at 2026-11-21 05:55:45 UTC` |

**v42 details (from the step E record):**
- **Backup (step B):** `flash_public_20261121_074206_pre-v42.dump`, sha256 `f8d8b5a3e177e400269ef9ec8eec3ea7413758be0a34d122d60abe12c1355a93`, verified by step C.
- **Security advisor (rule 10), 2026-11-21 07:56 SAST:**
  - **no ERRORs**;
  - `pg_graphql_anon_table_exposed` and `pg_graphql_authenticated_table_exposed` each went from **66 to 67**.
- **Why the +1:** the new `schema_migrations_ledger` table inherited `postgres`'s default privileges, which grant `anon`/`authenticated` on every new table. v42 predates rule 9. It isn't reachable externally (the Data API is disabled), and the table holds only migration names and hashes.
- **Accepted by the founder, not rolled back.** v43 must cover all 67 tables, `schema_migrations_ledger` included, and alter `postgres`'s default privileges (FI-081).

| v43 | #80 (merged `5ce588d`) | **Applied 2026-11-21 11:09 SAST by the founder**; steps A–E and the `-PostV43` check all passed, verified 11:12 SAST ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/80#issuecomment-7060545953); [second review](https://github.com/VuyoMakasana/Flash-App/pull/80#issuecomment-7060172358)) | `4355621a…951cd3` | `689f03b4…5cf113` (77,270 bytes, 67 tables) | `4c26cb102bf3f30d2ea6d8c7f1d83ee6c79d1835a80e268a021b4b115eb11689` = file sha; ledger `applied_at 2026-11-21 09:09:52 UTC` |

**v43 details (from the step E record):**
- **Backup (step B):** `flash_public_20261121_105627_pre-v43.dump`, sha256 `eeba74694b79d192a4b376366fd2ca2b37e6bf30b3259b7829b92e2995273f73`, verified by step C.
- **Post-check (`R-RlsReadiness.ps1 -PostV43`): PASSED.** `tables=67`, `rls_enabled=67`, `tables_with_anon_or_auth_privs=0`; `postgres`'s default ACLs list only `postgres` and `service_role`; verdict OK.
- **Remaining, accepted gap:** `supabase_admin`'s default ACLs still list `anon`/`authenticated`. They only apply to objects `supabase_admin` creates; Flash's tables are created by `postgres`.
- **Security advisor (rule 10), 2026-11-21 11:10 SAST:**
  - **no ERRORs**;
  - `pg_graphql_anon_table_exposed` and `pg_graphql_authenticated_table_exposed` both went from **67 to 0**;
  - INFO `rls_enabled_no_policy` on 67 tables, as expected: only the backend role, which bypasses RLS, can read or write.
- **Live check (Render logs), 11:15–11:20 SAST:**
  - `GET /api/inventory` returned 200;
  - the startup catch-up jobs (`prune-driver-locations`, `prune-browsing-events`, `purge-expired-tokens`, `morning-release`, `wallet-and-refund-reconciliation`) and the 11:20 scheduled jobs all finished;
  - no permission or row-level security errors.

| v44 | #85 (merged `aae101a`) | **Applied 2026-11-21 14:17 SAST by the founder**; steps A–E and the v44 readiness check passed, verified 14:19 SAST ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/85#issuecomment-7063019801); [second review](https://github.com/VuyoMakasana/Flash-App/pull/85#issuecomment-7062314292)) | `689f03b4…5cf113` | `83a42d48…f9ceb001` (77,854 bytes, 68 tables) | `332926f437bf11a68f36b59810ff1f9881b1e6808ebffebfba22c6332c74d68c` = file sha; ledger `applied_at 2026-11-21 12:17:31 UTC` |
| v45 | #92 (merged `1f36637`) | **Applied 2026-11-24 01:35 SAST by the founder**, outside the 06:45–19:45 awake window by founder decision (no traffic; `admins` lock only). Steps A–E and the v45 readiness check passed, verified 01:39 SAST ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/92#issuecomment-7117592795); [second review](https://github.com/VuyoMakasana/Flash-App/pull/92#issuecomment-7116188335)) | `83a42d48…f9ceb001` | `aefbc6af…ce91ccd9` (79,132 bytes, 69 tables) | `5b341cf5c1a9abcbffc6c831c31becc490764f5856a8ea6546395be9ac841d04` = file sha; ledger `applied_at 2026-11-23 23:35:27 UTC` |
| v46 | #109 (merged `6bed149`) | **Applied 2026-12-03 23:08:59 SAST by the founder** (step D), outside the 06:45–19:45 awake window by founder decision (no traffic). Step E: production matched the committed AFTER; readiness OK; security advisor 23:17 SAST ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/109#issuecomment-7392638661)) | `aefbc6af…ce91ccd9` | `3c793d4b…095245bc` (80,192 bytes, 69 tables) | `da804b1ae23533f871fe4f1344269b17617fc0e3bd104dbe328402829e2e47de` = file sha (ledger row per the step E record; its `applied_at` is not in the record) |
| v47 | #117 (merged `934589c`) | **Applied 2026-12-06 23:16:41 SAST by the founder** (ledger `applied_at`). **No step E record was posted at the time** ([second review](https://github.com/VuyoMakasana/Flash-App/pull/117#issuecomment-7464192012)). Confirmed after the fact by v49 step A; see the v47 details | `3c793d4b…095245bc` | `4bcf5794…6e66dd43c` (80,420 bytes, 69 tables) | `3f948359b90c678c3edc496adb4a7cb3b1867e9b3465b72d903c9fb8aba9e292` = file sha; ledger `applied_at 2026-12-06 21:16:41 UTC` |
| v48 | #125 (merged `bb857da`); the code that uses it is #124 (merged `916b9e0`) | **Applied 2026-12-11 18:20:47 SAST by the founder** (ledger `applied_at`). **No step E record was posted at the time** ([second review](https://github.com/VuyoMakasana/Flash-App/pull/124#issuecomment-7621783572)). Confirmed after the fact by v49 step A; see the v48 details | `4bcf5794…6e66dd43c` | `f199d6f3…9b520ed2` (81,491 bytes, 70 tables) | `ca5145742f5a741d419bdf8913964116b280a6c12bef64811e25863d90ca998e` = file sha; ledger `applied_at 2026-12-11 16:20:47 UTC` |
| v49 | #133 (merged `50a096c`) | **Applied 2026-12-17 01:02 SAST by the founder**, outside the 06:45–19:45 awake window (rule 8). Steps A–E and the RLS readiness check passed; security advisor 01:04 SAST ([second review](https://github.com/VuyoMakasana/Flash-App/pull/133#issuecomment-7788339598)) | `f199d6f3…9b520ed2` | `3b527319…e012b7ad` (81,539 bytes, 70 tables) | `374fd06867eae5e11e1873a3bda5b48d35da34b1bb731cfbff5fa1b8530c8ea3` = file sha; ledger `applied_at 2026-12-16 23:02:02 UTC` |
| v50 | #143 (merged `0dc126e`); the Feed code that uses it is PRs 2–5 (PR 2 = backend) | **Applied 2026-12-21 21:34 SAST by the founder**, outside the 06:45–19:45 awake window (rule 8). Step D `APPLY COMMITTED`; step E passed; security advisor 0 ERROR / 0 WARN ([second review](https://github.com/VuyoMakasana/Flash-App/pull/143#issuecomment-7923511376)) | `3b527319…e012b7ad` | `a34e3f32…2d4224e0` (84,473 bytes, 71 tables) | `73a3d32b912089dda4d225600cc54d392a99d907b7a31c6eaa11a5cb70707e43` = file sha (ledger, confirmed by the founder 2026-12-21) |
| v51 | #159 (merged `c77a95e`); the code that moves the counter into it is PR #161 | **Applied 2026-12-24 21:14 SAST by the founder**, outside the 06:45–19:45 awake window (rule 8). Steps A–E passed, verified 21:16 SAST; security advisor 0 ERROR / 0 WARN ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/159); [second review](https://github.com/VuyoMakasana/Flash-App/pull/159#issuecomment-8040905326)) | `a34e3f32…2d4224e0` | `053c2128…08d2fb75` (85,103 bytes, 72 tables) | `7811c23bc5f027b1d9f1badd6f980898cbc92bec53ac16e3b6e509ae32b03b41` = file sha; ledger `applied_at 2026-12-24 19:14:41 UTC` |
| v52 | #160 (merged `62bacd6`); **data-only**, see §3 | **Applied 2026-12-24 21:31 SAST by the founder** as its own separate run after v51, outside the awake window. Steps A–E passed, verified 21:34 SAST; security advisor 0 ERROR / 0 WARN ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/160); [second review](https://github.com/VuyoMakasana/Flash-App/pull/160#issuecomment-8044006915)) | `053c2128…08d2fb75` | `053c2128…08d2fb75` (**identical — it changed rows, not structure**) | `3764600a3d3fc418fd448fe4268d45b68114f69f6f7f9721112b9846da4a1776` = file sha; ledger `applied_at 2026-12-24 19:31:46 UTC` |
| v53 | #163 (merged `5dbdd6e`); the code that claims a day in it is Stage A PR 3b (#164, the 19:30 digest and the wallet-reconciliation claim) | **Applied 2026-12-26 00:52 SAST by the founder**, outside the 06:45–19:45 awake window (rule 8), no orders in flight. Steps A–E passed, verified 00:56 SAST; security advisor 0 ERROR / 0 WARN ([step E record](https://github.com/VuyoMakasana/Flash-App/pull/163#issuecomment-8078458172)) | `053c2128…08d2fb75` | `dfca649b…abe8444a` (85,436 bytes, 73 tables) | `3f4c27d14a41247ce7a3ecdb4f9e484de113685a6e543699d71f567e2f1d4751` = file sha; ledger `applied_at 2026-12-25 22:53:42 UTC`; rollback `9c3dee69194938499ac5fb8e5d8438fcde686f763da6672a6df5fe0efbf52c2b` |
| v54 | this PR (partner stores Stage 0 PR 3); the first code that reads any of it is Stage 0 PR 4 | **Not yet applied.** Written 2026-12-27; the founder applies it through steps A–E after merge | `dfca649b…abe8444a` | `0dcf30ea…7ef7d811` (90,278 bytes, 76 tables) | `b553dac8d69a25519a03bbbb28dd40be95897d61ec8c36ff60072d7719e8ec4c` = file sha; rollback `9b464c70a4129f8f5d08d192f40576f139ffef28522a6af9c413b973718dc7a4` |

**v53 details (written 2026-12-25, not yet applied):**
- **What:** one new table, `public.daily_job_runs` (`job_name text`, `sast_date date`, `ran_at timestamptz DEFAULT now()`, `PRIMARY KEY (job_name, sast_date)`), RLS on, no policies, nothing granted. It is the durable at-most-once marker FI-349 needs: `cronRunner.dueForCatchUp()` asks whether a daily job's SAST time has passed, never whether it already ran today, so every restart re-runs the whole daily set (observed: the 06:56 wallet reconciliation emailed again at 13:33 and 19:17 SAST on 2026-12-24).
- **The mechanism is the primary key.** A job claims its day with `INSERT … ON CONFLICT (job_name, sast_date) DO NOTHING RETURNING sast_date` — one statement, so exactly one caller gets a row, whether the second is a restart's catch-up, a second Render instance or the 19:30 tick itself.
- **No v52 guard, on purpose.** v52 was data-only, so its only trace is a ledger **row**, and a guard may never depend on data (§4 step 1): step D's rehearsal restores a schema-only dump in which the ledger is empty. v51's `alert_email_budget` is the newest schema fact there is to check.
- **Rehearsed** with step D's own `rehearse.sh` in a `--network none` `postgres:17` container, on the committed baseline restored through `baseline_to_restorable.py`: apply → re-apply (no change) → wrong sha (refused, changed nothing) → rollback (back to BEFORE, byte-identical fingerprint). `schema_delta.py same-delta` against the two baselines printed `local change: removed=0 added=3 | expected change: removed=0 added=3 | SAME` — step D's check 5, passing in advance.
- **The change is exactly three statements:** `CREATE TABLE public.daily_job_runs`, its `ADD CONSTRAINT daily_job_runs_pkey PRIMARY KEY (job_name, sast_date)`, and `ENABLE ROW LEVEL SECURITY`. Nothing removed.
- **Deploy order (rule 5):** no code reads or writes the table until Stage A PR 3 merges, which happens only after step E passes. Applying it changes nothing about how Flash behaves; rolling it back before that PR also changes nothing.

**v54 details (written 2026-12-27, not yet applied):**
- **What:** one new column, three new tables and one widened CHECK — all additive, nothing dropped or rewritten.
  - `public.stores.is_flash_owned boolean NOT NULL DEFAULT false`, seeded `true` for the one Flash Closet row (`91fff27c-c2bb-4f06-8147-c72cb9f8db7a`). On PostgreSQL 11+ a `NOT NULL DEFAULT <constant>` add is catalog-only — no table rewrite, so the `ACCESS EXCLUSIVE` lock is held for the catalog update alone.
  - `public.store_subaccounts` — the Paystack **subaccount code** per store (plus bank code, bank name, the last four digits of the account and the account name). There is deliberately **no column for a full account number**: Flash never stores one. Two UNIQUE indexes carry its money invariants: `idx_store_subaccounts_one_active ON (store_id) WHERE is_active` makes "at most one active subaccount per store" a database fact rather than controller discipline, and `idx_store_subaccounts_code ON (subaccount_code)` — **global, not partial** — makes a code belong to exactly one store forever, so a split built from a code can never settle one shop's sales into another's bank account (founder's review, 2026-12-27). A superseded row is kept, never deleted, so "which account did this store's money settle to in March" stays answerable — and because it keeps its code, the code index has to cover every row, not just the active one.
  - `public.store_agreement_acceptances` — `UNIQUE (store_id, version)`, so a store accepts a given version once and a newly published version is a new row rather than an inherited `true`.
  - `public.store_refund_recoveries` — what a store owes Flash back after a refund, partial refund, return or chargeback on a split payment. It records; it deducts nothing, and `idx_store_refund_recoveries_refund_id ON (paystack_refund_id) WHERE paystack_refund_id IS NOT NULL` makes one Paystack refund one record, so a retried webhook cannot double what a store is asked to pay back (founder's review, 2026-12-27); the predicate keeps NULLs free, because the id is NULL until Paystack has issued the refund. There is no link to a wallet, a payout or a settlement table, because **Flash never holds a store's money** (Stage 0's standing rule): the store's share settles straight to the store's own bank account through the Paystack split, so a refund Flash pays out becomes an amount **owed**, tracked here and settled outside the system until PR 7 gives it a screen.
  - `feature_switches_key_check` widened from 10 keys to 11 with `partner_stores`, and the row seeded `enabled = false`. A new switch key needs a migration because the table's CHECK lists the allowed keys (same approach as v50's `feed`).
- **RLS and grants (rule 9):** all three new tables get `ENABLE ROW LEVEL SECURITY`, no `FORCE`, no policies and no grants. Section 8 proves it **inside the same transaction**: RLS on, zero policies, and `aclexplode()` over each table's ACL showing no `anon` or `authenticated` privileges — so the apply aborts rather than leaving an exposed table behind. It also re-checks that `stores` and `feature_switches` still have RLS on after being altered.
- **Guards are schema facts only, never data** (§4 step 1): v42's ledger, v43's RLS on the ledger, v44's `feature_switches`, **v53's `daily_job_runs`**, the existence of `stores`/`store_users`/`orders`, `orders.store_id` being `uuid`, and `stores.status` existing. Every unexpected shape **raises**; nothing is silently skipped. The `is_flash_owned` seed is a bare idempotent `UPDATE … WHERE id = … AND is_flash_owned = false`, which matches nothing in step D's empty rehearsal database and is therefore not a guard.
- **Rehearsed six times in all** (the file changed three times during review — see below — and each version was rehearsed) with step D's own `rehearse.sh` in `--network none` `postgres:17` containers, on the committed baseline restored through `baseline_to_restorable.py`: apply → re-apply (no change; only the four `CREATE INDEX IF NOT EXISTS` "already exists, skipping" notices) → wrong sha (refused, changed nothing) → rollback (back to BEFORE, byte-identical fingerprint). The last two rehearsals used the **final** file sha, and every rehearsal of the final DDL printed the same normalized fingerprints (before `0a7ad53d…`, after_1 = after_2 = after_3 `d2358119…`, rolled back `0a7ad53d…`). The three earlier rehearsals, before the founder's two indexes, printed after `089fe0b1…` — the only fingerprint change in the whole review, and it is exactly the two indexes. **The three changes:** the founder's review added the two UNIQUE indexes above (one store per subaccount code; one recovery per Paystack refund id), each with its own shape guard, its index-count guard and its rollback assertion. Before that, a `pg_get_expr()` assertion on `is_flash_owned`'s default was removed because §4 step 1 forbids it (the exact default is enforced by step E's comparison instead, as `SCHEMA_BASELINE.md` §9 does for v41's S1); and section 7's `FOREACH … EXECUTE format(…)` RLS loop was written out one table at a time, because `tests/unit/migrationFile.test.js` enforces rule 9 by reading the file and a loop hides the statement from it. `schema_delta.py same-delta` printed step D's check 5 passing in advance, in both directions: apply `local change: removed=2 added=24 | expected change: removed=2 added=24 | SAME`, rollback `removed=24 added=2 | removed=24 added=2 | SAME`. (The two "removed" entries are `stores` and `feature_switches`, which the normalizer re-emits whole because their definitions changed.)
- **Rollback** drops the three tables newest-first (no `CASCADE`, deliberately — a dependency Flash did not plan for should stop the rollback, not be destroyed by it), drops `is_flash_owned`, deletes the `partner_stores` switch row **before** restoring the 10-key CHECK (the other order would make the restore fail), and deletes the v54 ledger row. After the drops it asserts that **none of the six v54 indexes survives** — the three money invariants live in indexes, so an index left behind would mean a table was left behind. It refuses if the ledger has no v54 row or records anything after v54. **What a rollback destroys, in the order it matters:** agreement acceptances (contractual evidence of who accepted which version and when — unrecoverable), then refund recoveries (amounts stores owe Flash — money), then subaccount codes (recoverable from Paystack, but every store's "Get paid" step has to be redone). The column and the switch row cost nothing.
- **Deploy order (rule 5):** no code reads or writes any of it in this PR. The first reader is Stage 0 PR 4, which merges only after step E passes. Applying v54 changes nothing about how Flash behaves today; rolling it back before PR 4 also changes nothing. After PR 4 is live, a rollback would take `partner_stores` with it — turn the switch off first, then roll back.

**v44 details (from the step E record):**
- **Backup (step B):** `flash_public_20261121_140851_pre-v44.dump`, sha256 `94563bd59daf5f30e690fe7a72a17317202c3740f038d685ee466a78e717de30`, verified by step C.
- **Readiness (`R-RlsReadiness.ps1 -BackendRole postgres`):** `tables=68`, `rls_enabled=68`, `tables_with_anon_or_auth_privs=0`; `postgres`'s default ACLs list only `postgres` and `service_role`; verdict OK.
- **Security advisor (rule 10), 2026-11-21 15:04 SAST:** no ERRORs; no WARNs; INFO `rls_enabled_no_policy` on **68** tables (was 67; the +1 is `feature_switches`, expected).
- **No code reads the table yet;** that's L0.5b. The seed values on production are the v44 defaults: on for `card_payments`, `new_orders`, `cash_orders`, `store_portal_writes` and `signups`; off for `driver_payouts`, `premium` and `boosts`.

**v45 details (from the step E record):**
- **Backup (step B):** `flash_public_20261124_012130_pre-v45.dump`, sha256 `dc36276a4c0f91c3a4b168edd109e85d51c465adcfe0ec7c943f60af53875e25`, verified by step C.
- **Readiness (`R-RlsReadiness.ps1 -BackendRole postgres`):** `tables=69`, `rls_enabled=69`, `tables_with_anon_or_auth_privs=0`; `postgres`'s default ACLs list only `postgres` and `service_role`; verdict OK.
- **Security advisor (rule 10), 2026-11-24 01:57 SAST:** no ERRORs; no WARNs; INFO `rls_enabled_no_policy` on **69** tables (was 68; the +1 is `admin_mfa_recovery_codes`, expected).
- **No code reads the new columns or table yet.** The MFA code (PR 3) moved to the week after the 2026-11-29 real-money test (founder, 2026-11-24). Until it ships, every admin's three TOTP columns stay NULL.

**v46 details (from the step E record, [#109](https://github.com/VuyoMakasana/Flash-App/pull/109#issuecomment-7392638661)):**
- **Step D:** applied 2026-12-03 23:08:59 SAST, outside the awake window by founder decision (no traffic).
- **Backup (step B):** `flash_public_20261203_225357_pre-v46.dump`, sha256 `881d5fa200dee80cf26c4d3fb2944dc94e37be9d48a50aac245797f65ce87ae7`, verified by step C.
- **Step E:** production AFTER `3c793d4b651777b126ab898f6d309bf703ef28dc5900a5ecf906d96b095245bc` (80,192 bytes, 69 tables) == the committed baseline. The ledger has v46 with sha256 `da804b1ae23533f871fe4f1344269b17617fc0e3bd104dbe328402829e2e47de`.
- **Readiness:** `tables=69`, `exempt=69`, `rls_enabled=69`, `tables_with_anon_or_auth_privs=0`; verdict OK.
- **Security advisor (rule 10), 2026-12-03 23:17 SAST:** 0 errors, 0 warnings; INFO `rls_enabled_no_policy` on 69 tables (expected).

**v47 details (no step E record was posted at the time; recorded 2026-12-17 from the production ledger and the founder's backup folder):**
- **Ledger:** v47, sha256 `3f948359b90c678c3edc496adb4a7cb3b1867e9b3465b72d903c9fb8aba9e292` (= the file sha), `applied_at 2026-12-06 21:16:41 UTC` (23:16:41 SAST).
- **Backup:** `flash_public_20261206_230319_pre-v47.dump` (245,479 bytes), sha256 `5bcdd695220c004d27cf6b7fed2732f3abf5e596d1ad92bc0d1fc53650802800`. A `.verified` file is present next to it (file time 2026-12-06 23:08:59).
- **Readiness and security advisor at the time:** not recorded at the time.
- **Confirmed after the fact:** v49 step A (2026-12-17) found production == v48 AFTER `f199d6f3…`; readiness OK and advisor 0 ERROR / 0 WARN on 2026-12-17 01:04–01:06 SAST.
- **Second review:** [#117](https://github.com/VuyoMakasana/Flash-App/pull/117#issuecomment-7464192012). BEFORE `3c793d4b…095245bc`, AFTER `4bcf5794ec93f0124699a5731a5339060151737ea5a2a8373bf96c46e66dd43c` (80,420 bytes, 69 tables: the committed baseline at `934589c`).

**v48 details (no step E record was posted at the time; recorded 2026-12-17 from the production ledger and the founder's backup folder):**
- **Ledger:** v48, sha256 `ca5145742f5a741d419bdf8913964116b280a6c12bef64811e25863d90ca998e` (= the file sha), `applied_at 2026-12-11 16:20:47 UTC` (18:20:47 SAST).
- **Backups:** two pre-v48 backups exist.
  - `flash_public_20261211_175410_pre-v48.dump` (253,512 bytes), sha256 `4fad2465d55cf552056bbc3ea49e2801cc217f07e4fe522d7dc70ec45efedcac`. A `.verified` file is present next to it (file time 2026-12-11 17:59:02). This is the later of the two, taken before the apply.
  - An earlier `flash_public_20261211_153908_pre-v48.dump` (253,512 bytes), sha256 `4a440aeec70b7c3ede24b8365186827916440240606e2d80c42dda24b7a20aac`, with no `.verified` file.
- **Readiness and security advisor at the time:** not recorded at the time.
- **Confirmed after the fact:** v49 step A (2026-12-17) found production == v48 AFTER `f199d6f3…`; readiness OK and advisor 0 ERROR / 0 WARN on 2026-12-17 01:04–01:06 SAST.
- **Second review:** [#124](https://github.com/VuyoMakasana/Flash-App/pull/124#issuecomment-7621783572). BEFORE `4bcf5794…6e66dd43c`, AFTER `f199d6f337e355f4e713dbc55d32aaa15041a56537f14ce84b31398c9b520ed2` (81,491 bytes, 70 tables).

**v49 details (from the step E record):**
- **Backup (step B):** `flash_public_20261217_005136_pre-v49.dump`, sha256 `a901c623…2c0e4`, restore verified by step C.
- **Step E:** production matches AFTER `3b527319d5af90f1526572a41603b1a8ed0d7b03e1ea4d7b4bb45ec7e012b7ad`. The ledger has exactly one v49 row, sha256 `374fd06867eae5e11e1873a3bda5b48d35da34b1bb731cfbff5fa1b8530c8ea3`, `applied_at 2026-12-16 23:02:02 UTC`.
- **Readiness (`R-RlsReadiness.ps1 -BackendRole postgres`):** verdict OK. 70 tables, RLS enabled on 70, 70 exempt (backend role), 0 tables with `anon`/`authenticated` privileges.
- **Security advisor (rule 10), 2026-12-17 01:04 SAST:** no ERRORs; no WARNs; INFO `rls_enabled_no_policy` on **70** tables (unchanged: v49 adds a column, no table).
- **No code reads the column yet.** PR B (coming-soon products) is the first code to read or write it. Every existing product reads `false` (available).
- **Applied by the founder through the A–E scripts.** No Claude Code session touched production.

**v50 details (from the founder's step D/E report, 2026-12-21):**
- **Backup (step B):** `flash_public_20261221_210756_pre-v50.dump`, sha256 `b9dada9e…fd96c1`.
- **Step D:** `APPLY COMMITTED`, 2026-12-21 21:34 SAST, outside the 06:45–19:45 awake window (rule 8).
- **Step E:** PASSED. Production matches AFTER `a34e3f3286ad325991e8535e3d9bd9aca7b885340e2d931a605e1a7a2d4224e0` (84,473 bytes, 71 tables). The ledger has exactly one v50 row.
- **Ledger:** exactly one v50 row, sha256 `73a3d32b912089dda4d225600cc54d392a99d907b7a31c6eaa11a5cb70707e43` (= the file sha in SHA256SUMS). The founder confirmed this value on 2026-12-21; an earlier shortened form in the step D/E report was a typo.
- **Security advisor (rule 10):** 0 ERROR, 0 WARN; INFO `rls_enabled_no_policy` on **71** tables (was 70; +`feed_reports`, expected: RLS on, no policies, backend role only).
- **Second review:** [#143](https://github.com/VuyoMakasana/Flash-App/pull/143#issuecomment-7923511376). BEFORE `3b527319…e012b7ad`, AFTER `a34e3f32…2d4224e0`; rollback sha `630990baf05c8c5676c30ae212edcb8497853ea37534c210bee3bbe91ac9c043`.
- **Review note carried into PR 2:** `feed_post_products.store_id` (and `product_id`) are `varchar(100)`, while `stores.id` and `flash_inventory.id` are `uuid`. They are not foreign keys. The Feed code never trusts them as links: a tagged product is checked to be the store's own active product before it is written, and every customer read matches it against the post's own `store_id`.
- **Switches:** `feed` seeded **off**, and it stays off until the founder switches it on; `driver_free_month` seeded on.
- **Applied by the founder through the A–E scripts.** No Claude Code session touched production.

**v52 details (written 2026-12-24, not yet applied):**
- **Data-only** (§3): the only file in the repo with `-- data-only: yes`. BEFORE == AFTER == `053c212816a5d9cb2b0cd1f9f221472be1653ac623ea132978d54aba08d2fb75`. Step E must report that same fingerprint, unchanged.
- **What it corrects:** one driver's wallet, which still carries the effects of five cash test orders delivered 2026-08-01/02. `driver_wallets` goes from `wallet_balance 147.45 / pending_balance 202.50 / cash_commission_debt 47.50 / unpaid_cash_deliveries 2` to `135.00 / 0.00 / 0.00 / 0`; 11 `driver_wallet_ledger` rows on the five test orders and 2 `driver_commission_debts` rows are deleted.
- **The R135.00 is real money and is never touched.** It is the released payout for the one genuine card order. Its two ledger rows (`pending_credit 135.00`, `available_credit 135.00`) are captured by id before the deletes and asserted unchanged afterwards.
- **It deletes no orders, users or stores.** Removing the test orders themselves is a separate, later plan.
- **Payment safety (founder's condition):** before any delete it refuses unless all five test orders are `payment_method = 'cash'`, none has a `paystack_reference`, and none has a `payments` row whose provider is paystack and whose status is settled. Any other Paystack row on them raises a NOTICE and does not block.
- **Guards, then arithmetic:** section 1 checks schema facts only (so step D's schema-only rehearsal can run it); section 2 refuses unless the wallet, the 11 ledger rows, the 2 debt rows and the real order's 2 rows are *exactly* the measured before-state, and asserts the end state (`wallet_balance = Σ available_credit − Σ payout_debit − Σ commission_debit`, `pending_balance = Σ pending_credit − Σ pending_debit − Σ available_credit`). On a database without that driver it writes nothing but its ledger row.
- **`commission_blocked` is left alone** (it is `false` for this driver in production).
- **Two oddities, documented in the file itself and not silently "fixed":** the R20 gap between the wallet and the ledger is a −22.50 cash commission collected on 2026-08-02 that was never ledgered, plus **R2.50 that nothing in the schema explains**; and `cash_commission_debt 47.50` exceeds the one outstanding 45.00 debt row by the same R2.50. The cause (a direct database edit, or a cascaded-away debt row) **could not be verified**.
- **Rollback:** restores the four wallet numbers and both debt rows, and **deliberately does not re-create the 11 ledger rows** — their ids and timestamps are gone, and a fabricated history is harder to reason about later than a known gap. It says to restore step B's backup instead. It refuses unless the state is exactly what v52 leaves.
- **Rehearsed against a copy with the measured rows:** `bash scripts/schema-baseline/v52_rehearsal.sh` (developer-only, `--network none`, no production access). Step D's own `rehearse.sh` restores a schema-only dump, where v52 early-returns; it proves the schema does not move and nothing else.

**v51 and v52 as applied (from the founder's step E records, 2026-12-24):**
- **v51:** applied 21:14 SAST, verified 21:16. Backup `flash_public_20261224_210531_pre-v51.dump`, sha256 `b36d006e4efb6934f6e54f3a5833f1afdfc475332b4e1461d254bd864768de27`, restored and verified in step C (71 tables). Security advisor: 0 ERROR, 0 WARN; INFO `rls_enabled_no_policy` went 71 → 72, the +1 being `public.alert_email_budget` (RLS on, no policies, nothing granted to `anon`/`authenticated` — rule 9, as intended).
- **v52:** applied 21:31 SAST, verified 21:34, as a second separate A–E run. Backup `flash_public_20261224_212304_pre-v52.dump`, sha256 `e8cce2c82204b01043b95f9b32814807241ca6afba87a65630435972bd1fb4d4`, restored and verified in step C (72 tables; `driver_wallet_ledger` 13 rows and `driver_commission_debts` 2 rows before). Step D reported `wallet 147.45/202.50/47.50/2 -> 135.00/0/0/0, 11 ledger rows and 2 debt rows removed, the real order FLASH-MXUQK7V8-7B59 untouched`. An independent read-only check after the apply confirmed the wallet is 135.00 / 0.00 / 0.00 / 0 with exactly 2 ledger rows left, both the real order's, 0 commission-debt rows, and wallet == ledger. **The fingerprint did not move**, which is exactly what a data-only migration must prove: 0 ERROR, 0 WARN, INFO `rls_enabled_no_policy` ×72 unchanged.
- **Applied by the founder through the A–E scripts.** No Claude Code session touched production.

## 10. One-off data cleanups (not migrations)

A cleanup that changes **rows and not the schema** is not a migration: it has no
version, no fingerprint and no ledger row. It is still applied the same way --
**by the founder, after step B's backup, never by a Claude Code session** -- and
the dry run is read first.

### 10.1 FI-382: trimming the refund payloads already stored (2026-12-28)

**Why.** Until the FI-382 PR, `payment_refunds.provider_response` stored
Paystack's whole refund response, which carries the customer's name, email
address and phone number, a nested `transaction` with its own customer and card
`authorization`, and the Paystack dashboard user's email in `refunded_by` /
`merchant_note` / `initiated_by`. The code no longer writes any of that
(`src/utils/providerResponse.js`). These statements apply the same whitelist to
the rows that already exist.

**What the founder counted, production read-only, 2026-12-28:**

| Table | Rows | With a payload to trim |
|---|---|---|
| `payment_refunds` | 1 | 1 -- a refund of 23 Dec, holding a `customer` object with an email. `with_refunded_by = 0` |
| `payout_transactions` | 0 | 0 -- **nothing to clean**, so no statement is given for it. If rows appear before the same trimming is wanted there, the shape is identical with the transfer whitelist from `providerResponse.js` |

**What it keeps.** Exactly `safeRefundResponse`'s whitelist, so a cleaned old row
and a new row read alike: `id`, `status`, `amount`, `currency`, `domain`,
`deducted_amount`, `fully_deducted`, `refunded_at`, `expected_at`, `createdAt`,
`transaction_reference`, `bank_reference` (kept by founder decision -- it is the
**bank's** reference for the refund, what a customer quotes to their bank when
chasing it), `refund_type`, `refund_channel`, `retriable`, with `transaction`
reduced to its id; the envelope keys `status`, `message`, `event` where there is
an envelope; and **Flash's own markers**, which the refund-recovery paths read
and which must survive untouched: `acceptedByPaystack`, `refundId`, `orphaned`,
plus `error` (the failure path's own message -- Flash's text, no personal data,
and still written by the current code).

**Both statements handle every shape a row can hold**, because none is assumed: a
whole `{status, message, data}` envelope, a webhook body (`{event, data}`), a
bare data object with no envelope, a `data` that is null, only the markers, an
empty object, or SQL NULL.

**Step 1 -- dry run. Read-only. Run this first and read the output.**

```sql
-- FI-382 cleanup, DRY RUN (read-only).
WITH cleaned AS (
  SELECT
    r.id,
    r.provider_response AS before_value,
    (
      -- Flash's own markers always survive; the envelope keys survive only when
      -- there really is an envelope, which is what safeRefundResponse does.
      COALESCE((
        SELECT jsonb_object_agg(e.k, e.v)
          FROM jsonb_each(r.provider_response) AS e(k, v)
         WHERE e.k IN ('acceptedByPaystack', 'refundId', 'orphaned', 'error')
            OR (e.k IN ('status', 'message', 'event')
                AND jsonb_typeof(r.provider_response -> 'data') = 'object')
      ), '{}'::jsonb)
      ||
      CASE WHEN jsonb_typeof(r.provider_response -> 'data') = 'object' THEN
        -- the usual shape: {status, message, data: {...}} or {event, data: {...}}
        jsonb_build_object('data',
          COALESCE((
            SELECT jsonb_object_agg(d.k, d.v)
              FROM jsonb_each(r.provider_response -> 'data') AS d(k, v)
             WHERE d.k IN ('id', 'status', 'amount', 'currency', 'domain',
                           'deducted_amount', 'fully_deducted', 'refunded_at',
                           'expected_at', 'createdAt', 'transaction_reference',
                           'bank_reference', 'refund_type', 'refund_channel',
                           'retriable')
          ), '{}'::jsonb)
          || CASE WHEN (r.provider_response -> 'data') ? 'transaction' THEN
               jsonb_build_object('transaction',
                 CASE WHEN jsonb_typeof(r.provider_response -> 'data' -> 'transaction') = 'object'
                      THEN COALESCE(r.provider_response -> 'data' -> 'transaction' -> 'id', 'null'::jsonb)
                      ELSE r.provider_response -> 'data' -> 'transaction' END)
             ELSE '{}'::jsonb END
        )
      ELSE
        -- a bare data object, with no envelope around it
        COALESCE((
          SELECT jsonb_object_agg(d.k, d.v)
            FROM jsonb_each(r.provider_response) AS d(k, v)
           WHERE d.k IN ('id', 'status', 'amount', 'currency', 'domain',
                         'deducted_amount', 'fully_deducted', 'refunded_at',
                         'expected_at', 'createdAt', 'transaction_reference',
                         'bank_reference', 'refund_type', 'refund_channel',
                         'retriable')
        ), '{}'::jsonb)
        || CASE WHEN r.provider_response ? 'transaction' THEN
             jsonb_build_object('transaction',
               CASE WHEN jsonb_typeof(r.provider_response -> 'transaction') = 'object'
                    THEN COALESCE(r.provider_response -> 'transaction' -> 'id', 'null'::jsonb)
                    ELSE r.provider_response -> 'transaction' END)
           ELSE '{}'::jsonb END
      END
    ) AS after_value
  FROM payment_refunds r
  WHERE r.provider_response IS NOT NULL
    AND jsonb_typeof(r.provider_response) = 'object'
)
SELECT id,
       jsonb_pretty(before_value) AS stored_now,
       jsonb_pretty(after_value)  AS what_will_remain,
       before_value = after_value AS unchanged
  FROM cleaned
 ORDER BY id;
```

`what_will_remain` is exactly what step 2 will store; `unchanged = true` marks a
row step 2 will skip.

**Step 2 -- the UPDATE. Only after step B's backup.**

```sql
WITH cleaned AS (
  SELECT
    r.id,
    r.provider_response AS before_value,
    (
      -- Flash's own markers always survive; the envelope keys survive only when
      -- there really is an envelope, which is what safeRefundResponse does.
      COALESCE((
        SELECT jsonb_object_agg(e.k, e.v)
          FROM jsonb_each(r.provider_response) AS e(k, v)
         WHERE e.k IN ('acceptedByPaystack', 'refundId', 'orphaned', 'error')
            OR (e.k IN ('status', 'message', 'event')
                AND jsonb_typeof(r.provider_response -> 'data') = 'object')
      ), '{}'::jsonb)
      ||
      CASE WHEN jsonb_typeof(r.provider_response -> 'data') = 'object' THEN
        -- the usual shape: {status, message, data: {...}} or {event, data: {...}}
        jsonb_build_object('data',
          COALESCE((
            SELECT jsonb_object_agg(d.k, d.v)
              FROM jsonb_each(r.provider_response -> 'data') AS d(k, v)
             WHERE d.k IN ('id', 'status', 'amount', 'currency', 'domain',
                           'deducted_amount', 'fully_deducted', 'refunded_at',
                           'expected_at', 'createdAt', 'transaction_reference',
                           'bank_reference', 'refund_type', 'refund_channel',
                           'retriable')
          ), '{}'::jsonb)
          || CASE WHEN (r.provider_response -> 'data') ? 'transaction' THEN
               jsonb_build_object('transaction',
                 CASE WHEN jsonb_typeof(r.provider_response -> 'data' -> 'transaction') = 'object'
                      THEN COALESCE(r.provider_response -> 'data' -> 'transaction' -> 'id', 'null'::jsonb)
                      ELSE r.provider_response -> 'data' -> 'transaction' END)
             ELSE '{}'::jsonb END
        )
      ELSE
        -- a bare data object, with no envelope around it
        COALESCE((
          SELECT jsonb_object_agg(d.k, d.v)
            FROM jsonb_each(r.provider_response) AS d(k, v)
           WHERE d.k IN ('id', 'status', 'amount', 'currency', 'domain',
                         'deducted_amount', 'fully_deducted', 'refunded_at',
                         'expected_at', 'createdAt', 'transaction_reference',
                         'bank_reference', 'refund_type', 'refund_channel',
                         'retriable')
        ), '{}'::jsonb)
        || CASE WHEN r.provider_response ? 'transaction' THEN
             jsonb_build_object('transaction',
               CASE WHEN jsonb_typeof(r.provider_response -> 'transaction') = 'object'
                    THEN COALESCE(r.provider_response -> 'transaction' -> 'id', 'null'::jsonb)
                    ELSE r.provider_response -> 'transaction' END)
           ELSE '{}'::jsonb END
      END
    ) AS after_value
  FROM payment_refunds r
  WHERE r.provider_response IS NOT NULL
    AND jsonb_typeof(r.provider_response) = 'object'
)
UPDATE payment_refunds r
   SET provider_response = c.after_value
  FROM cleaned c
 WHERE r.id = c.id
   AND r.provider_response IS DISTINCT FROM c.after_value;
```

**What was proven, and what was not.** The CTE in step 2 is taken verbatim from
step 1's, so the two cannot drift. Both were run against the **local** Docker
database (`flash_test`) on ten synthetic rows covering every shape listed above,
inside a transaction that was **rolled back**. For each row the result was
compared against what `safeRefundResponse` returns for the same input in
JavaScript: **all ten matched** (`jsonb` normalises key order; the comparison was
order-insensitive), after removing Flash's markers, which the SQL keeps and the
JavaScript never sees. 5 rows changed, every result matched its own dry run, no
marker row and no NULL row was touched, no sensitive string survived, and **a
second run changed 0 rows** -- it is idempotent and safe to re-run.

It has **never been run against production**, and no Claude Code session has read
the one production row's contents -- the founder counted it read-only. The same
rule as a migration applies: the founder runs it, after the backup.
