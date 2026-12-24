'use strict';

// L0.2 (#71): the production migration contract.
//
// A schema change ships as ONE standalone SQL file in backend/src/db/migrations/.
// Fresh/CI databases get it through migrate.js (applyMigrationFile); production
// gets the SAME bytes through scripts/prod-migrations/D-Apply.ps1, which runs
//   psql -X -v ON_ERROR_STOP=1 --single-transaction -v file_sha=<sha> -f <file>
// The ledger row records sha256(file bytes). These tests pin down that every
// runner computes that hash identically, and that the header fingerprints and
// SHA256SUMS agree with the committed files.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const {
  MIGRATIONS_DIR,
  fileSha256,
  parseHeader,
  bindFileSha,
  readChecksums,
  listMigrations,
  loadMigration,
  applyMigrationFile,
} = require('../../src/db/migrationFile');

const REPO = path.resolve(__dirname, '..', '..', '..');
const BASELINE = path.join(REPO, 'scripts', 'schema-baseline', 'production_schema_baseline.sql');
const PS_MODULE = path.join(REPO, 'scripts', 'prod-migrations', 'FlashMigration.psm1');
const PS_DIR = path.join(REPO, 'scripts', 'prod-migrations');

// The committed baseline before v42 (docs/SCHEMA_BASELINE.md §10: 72,732 bytes, 66 tables).
const BASELINE_BEFORE_V42 = '697134afc4a774331a0c34cf2e11fb37d140ddd5d65a95f4795e664280a6962d';

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function findPowerShell() {
  for (const exe of ['pwsh', 'powershell']) {
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
    if (r.status === 0) return exe;
  }
  return null;
}

describe('migration files: format', () => {
  const migrations = listMigrations();

  test('there is at least v42, and versions are consecutive from v42', () => {
    expect(migrations.length).toBeGreaterThanOrEqual(1);
    migrations.forEach((m, i) => expect(m.version).toBe(`v${42 + i}`));
  });

  test.each(listMigrations().map((m) => [m.fileName]))('%s: LF only, no BEGIN/COMMIT, no psql meta-commands, one file_sha placeholder', (fileName) => {
    const text = fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8');
    expect(text.includes('\r')).toBe(false);
    // Transaction control statements only (PL/pgSQL's `BEGIN` inside DO $$ is fine).
    expect(text).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|END)\s*(TRANSACTION|WORK)?\s*;/im);
    expect(text).not.toMatch(/^\s*\\/m);
    expect(text.split(":'file_sha'").length).toBe(2);
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';$/m);
    expect(text).toMatch(/^SET LOCAL statement_timeout = '60s';$/m);
  });

  test.each(listMigrations().map((m) => [m.fileName]))('%s: header names its own version and has both fingerprints', (fileName) => {
    const h = parseHeader(fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8'));
    expect(fileName.startsWith(`${h.version}_`)).toBe(true);
    expect(h.before).toMatch(/^[0-9a-f]{64}$/);
    expect(h.after).toMatch(/^[0-9a-f]{64}$/);
    // The data-only header (founder decision, 2026-12-24, FI-348) and the
    // fingerprints must agree, BOTH ways round:
    //   - `-- data-only: yes` (exactly that, nothing else) => BEFORE == AFTER;
    //   - no such header                                   => BEFORE != AFTER.
    // The second half is what stops a schema-changing file from wearing the
    // header to escape step D's delta check: with the header it would also
    // have to claim the schema never moved, and step D then proves on a real
    // copy of production that it did not (D-Apply.ps1 check 5, 'equal' mode).
    expect([null, 'yes']).toContain(h.dataOnly);
    if (h.dataOnly === 'yes') {
      expect(h.before).toBe(h.after);
    } else {
      expect(h.before).not.toBe(h.after);
    }
  });

  test('fingerprints chain: v42 BEFORE = the pre-v42 baseline; each BEFORE = the previous AFTER', () => {
    expect(migrations[0].header.before).toBe(BASELINE_BEFORE_V42);
    for (let i = 1; i < migrations.length; i++) {
      expect(migrations[i].header.before).toBe(migrations[i - 1].header.after);
    }
  });

  test('the latest AFTER fingerprint equals sha256 of the committed baseline', () => {
    const latest = migrations[migrations.length - 1];
    const bytes = fs.readFileSync(BASELINE);
    expect(bytes.includes(0x0d)).toBe(false);
    expect(sha(bytes)).toBe(latest.header.after);
  });
});

describe('file hash: every runner computes the same value', () => {
  const migrations = listMigrations();

  test('SHA256SUMS lists exactly the migration and rollback files, with their current hashes', () => {
    const sums = readChecksums();
    const rollbackDir = path.join(MIGRATIONS_DIR, 'rollback');
    const rollbacks = fs.existsSync(rollbackDir)
      ? fs.readdirSync(rollbackDir).filter((f) => f.endsWith('.rollback.sql')).map((f) => `rollback/${f}`)
      : [];
    const expected = [...migrations.map((m) => m.fileName), ...rollbacks].sort();
    expect(Object.keys(sums).sort()).toEqual(expected);
    for (const f of expected) {
      const bytes = fs.readFileSync(path.join(MIGRATIONS_DIR, f));
      expect(bytes.includes(0x0d)).toBe(false);
      expect(sums[f]).toBe(sha(bytes));
    }
  });

  test('every migration has a rollback file that names the same version', () => {
    for (const m of migrations) {
      const p = path.join(MIGRATIONS_DIR, 'rollback', m.fileName.replace(/\.sql$/, '.rollback.sql'));
      expect(fs.existsSync(p)).toBe(true);
      expect(fs.readFileSync(p, 'utf8')).toMatch(new RegExp(`^-- flash-rollback: ${m.version}$`, 'm'));
    }
  });

  test('fileSha256 = sha256 over the raw bytes (no decoding, no newline changes)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-sha-'));
    const p = path.join(dir, 'x.sql');
    const bytes = Buffer.from('SELECT 1;\r\né\n', 'utf8');
    fs.writeFileSync(p, bytes);
    expect(fileSha256(p)).toBe(sha(bytes));
    expect(fileSha256(p)).not.toBe(sha(Buffer.from('SELECT 1;\né\n', 'utf8')));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('sha256sum (GNU coreutils) agrees with fileSha256', () => {
    const probe = spawnSync('sha256sum', ['--version'], { encoding: 'utf8' });
    if (probe.status !== 0) {
      if (process.env.CI) throw new Error('sha256sum is required in CI');
      return;
    }
    for (const m of migrations) {
      const r = spawnSync('sha256sum', [m.fileName], { cwd: MIGRATIONS_DIR, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout.split(/\s+/)[0]).toBe(m.sha);
    }
  });

  test('PowerShell Get-FlashFileSha256 (the founder runner) agrees with fileSha256', () => {
    const exe = findPowerShell();
    if (!exe) {
      if (process.env.CI) throw new Error('PowerShell (pwsh) is required in CI for the runner-parity test');
      return;
    }
    for (const m of migrations) {
      const file = path.join(MIGRATIONS_DIR, m.fileName);
      const cmd = `Import-Module '${PS_MODULE.replace(/'/g, "''")}' -Force; Get-FlashFileSha256 -Path '${file.replace(/'/g, "''")}'`;
      const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe(m.sha);
    }
  });
});

describe('bindFileSha: what migrate.js sends equals what psql -v file_sha=... sends', () => {
  const H = 'a'.repeat(64);

  test("replaces the single :'file_sha' with a quoted literal, exactly as psql does", () => {
    expect(bindFileSha("SET LOCAL flash.file_sha = :'file_sha';\nSELECT 1;", H)).toBe(`SET LOCAL flash.file_sha = '${H}';\nSELECT 1;`);
  });

  test('refuses a value that is not 64 lowercase hex characters', () => {
    for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}'`, 'g'.repeat(64)]) {
      expect(() => bindFileSha(":'file_sha'", bad)).toThrow(/64 lowercase hex/);
    }
  });

  test('refuses zero or two placeholders', () => {
    expect(() => bindFileSha('SELECT 1;', H)).toThrow(/exactly one/);
    expect(() => bindFileSha(":'file_sha' :'file_sha'", H)).toThrow(/exactly one/);
  });

  test('loadMigration binds the hash of the file itself', () => {
    for (const m of migrations()) {
      const loaded = loadMigration(m.fileName);
      expect(loaded.sha).toBe(fileSha256(path.join(MIGRATIONS_DIR, m.fileName)));
      expect(loaded.sql).toContain(`SET LOCAL flash.file_sha = '${loaded.sha}';`);
      expect(loaded.sql).not.toContain(":'file_sha'");
    }
  });

  test('loadMigration refuses a file whose hash is not the one in SHA256SUMS', () => {
    const m = migrations()[0];
    expect(() => loadMigration(m.fileName, { [m.fileName]: 'b'.repeat(64) })).toThrow(/does not match SHA256SUMS/);
  });

  function migrations() { return listMigrations(); }
});

// Founder decision 9 (2026-12-20, v50): migrate.js no longer re-runs a file
// the ledger already records with the same sha256 (v44's "exactly 8 rows"
// check broke every re-run once v50 added switch rows). The real-database
// proof is in tests/integration/feedStorePostsMigration.test.js.
describe('applyMigrationFile: the skip rule', () => {
  // A fake pg client: answers "does the ledger table exist?" with
  // `ledgerExists`, the ledger lookup with `recorded`, and records every
  // statement it is sent.
  function fakeClient(recorded, { ledgerExists = true } = {}) {
    const sent = [];
    return {
      sent,
      query: jest.fn(async (sql, params) => {
        sent.push(String(sql).trim().split(/\s+/).slice(0, 2).join(' '));
        if (/^SELECT to_regclass\(/.test(String(sql).trim())) return { rows: [{ present: ledgerExists }] };
        if (/schema_migrations_ledger/.test(sql) && params) return { rows: recorded === null ? [] : [{ sha256: recorded }] };
        return { rows: [] };
      }),
    };
  }
  const latest = () => listMigrations()[listMigrations().length - 1];
  const first = () => listMigrations()[0];

  test('no ledger row yet: runs the file in one transaction, looking the version up by its own name', async () => {
    const m = latest();
    const client = fakeClient(null);
    const out = await applyMigrationFile(client, m.fileName);
    expect(out.skipped).toBeUndefined();
    expect(client.query.mock.calls[1][1]).toEqual([m.version]);
    expect(client.sent.slice(2)).toEqual(['BEGIN', expect.any(String), 'COMMIT']);
    expect(client.query.mock.calls[3][0]).toContain(`SET LOCAL flash.file_sha = '${m.sha}';`);
  });

  test('a fresh database with no ledger table: never reads the ledger, runs the file (the schema check found this)', async () => {
    const m = first();
    const client = fakeClient(null, { ledgerExists: false });
    const out = await applyMigrationFile(client, m.fileName);
    expect(out.skipped).toBeUndefined();
    expect(client.query.mock.calls.some(([sql, params]) => params && /schema_migrations_ledger/.test(sql))).toBe(false);
    expect(client.sent.slice(1)).toEqual(['BEGIN', expect.any(String), 'COMMIT']);
  });

  test('the ledger records the same sha256: skipped, nothing is run', async () => {
    const m = latest();
    const client = fakeClient(m.sha);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const out = await applyMigrationFile(client, m.fileName);
    expect(out).toEqual(expect.objectContaining({ fileName: m.fileName, sha: m.sha, skipped: true }));
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.sent).not.toContain('BEGIN');
    console.log.mockRestore();
  });

  test('the ledger records a different sha256: refused before anything runs', async () => {
    const m = latest();
    const client = fakeClient('e'.repeat(64));
    await expect(applyMigrationFile(client, m.fileName))
      .rejects.toThrow(new RegExp(`ledger records a different sha256 for ${m.version}`));
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.sent).not.toContain('BEGIN');
  });

  test('a failing file is rolled back and the error is passed on', async () => {
    const m = latest();
    const client = fakeClient(null);
    client.query.mockImplementation(async (sql, params) => {
      if (/^SELECT to_regclass\(/.test(String(sql).trim())) return { rows: [{ present: true }] };
      if (params) return { rows: [] };
      if (String(sql).startsWith('SET LOCAL') || String(sql).includes('flash.file_sha')) throw new Error('boom');
      return { rows: [] };
    });
    await expect(applyMigrationFile(client, m.fileName)).rejects.toThrow('boom');
    expect(client.query.mock.calls.map((c) => String(c[0]).trim().split(/\s+/)[0])).toEqual(['SELECT', 'SELECT', 'BEGIN', expect.any(String), 'ROLLBACK']);
  });
});

describe('founder scripts: Windows PowerShell 5.1 and container safety', () => {
  const psFiles = fs.readdirSync(PS_DIR).filter((f) => /\.(ps1|psm1)$/.test(f));
  const shFiles = fs.readdirSync(PS_DIR).filter((f) => f.endsWith('.sh'));

  test('there is one PowerShell script per step A-E, plus the shared module', () => {
    for (const step of ['A-', 'B-', 'C-', 'D-', 'E-']) {
      expect(psFiles.filter((f) => f.startsWith(step) && f.endsWith('.ps1'))).toHaveLength(1);
    }
    expect(psFiles).toContain('FlashMigration.psm1');
  });

  test.each(psFiles.map((f) => [f]))('%s is ASCII-only (PowerShell 5.1 misreads UTF-8 without BOM)', (f) => {
    const bytes = fs.readFileSync(path.join(PS_DIR, f));
    expect([...bytes].every((b) => b < 0x80)).toBe(true);
  });

  test.each(psFiles.filter((f) => f.endsWith('.ps1')).map((f) => [f]))('%s never calls bash, wsl or host python', (f) => {
    const text = fs.readFileSync(path.join(PS_DIR, f), 'utf8');
    expect(text).not.toMatch(/(^|[\s;&|(])(bash|wsl|python3?|py)(\.exe)?\s/im);
  });

  test.each(psFiles.filter((f) => f.endsWith('.ps1')).map((f) => [f]))('%s reads the connection string with Read-Host -AsSecureString via the module and clears it', (f) => {
    const text = fs.readFileSync(path.join(PS_DIR, f), 'utf8');
    if (!/Read-FlashProdUrl/.test(text)) return; // step C is local-only and never asks for it
    expect(text).toMatch(/finally\s*\{[^}]*Clear-FlashProdUrl/);
  });

  test('the module reads the URL only with Read-Host -AsSecureString and never echoes it', () => {
    const text = fs.readFileSync(PS_MODULE, 'utf8');
    expect(text).toMatch(/Read-Host[^\n]*-AsSecureString/);
    expect(text).not.toMatch(/Write-(Host|Output)[^\n]*FLASH_PROD_DB_URL/);
  });

  test.each(shFiles.map((f) => [f]))('%s (runs inside the container) is LF-only', (f) => {
    expect(fs.readFileSync(path.join(PS_DIR, f)).includes(0x0d)).toBe(false);
  });
});

// Data-only migrations (founder decision, 2026-12-24, FI-348). A file whose
// header says exactly `-- data-only: yes` changes rows and no schema, so step
// D asserts "the schema did not move" instead of "the delta matches". These
// tests pin the two halves that make that safe:
//   - Get-FlashMigration, the gate every A-E step loads the file through,
//     refuses any header/fingerprint combination that does not agree;
//   - D-Apply.ps1 reaches the delta check only for a normal file and the
//     'equal' checks only for a data-only one, and nothing else about step D
//     is conditional on it (founder condition 2: step A < 12 h, the verified
//     backup, the review link, OUTSIDE WINDOW and the typed APPLY vNN all
//     still apply).
describe('data-only migrations: Get-FlashMigration is the gate', () => {
  const exe = findPowerShell();
  const maybe = exe ? test : (process.env.CI ? test : test.skip);
  const FP_A = 'a'.repeat(64);
  const FP_B = 'b'.repeat(64);

  // A throwaway repo-shaped tree, because Get-FlashRepoRoot is
  // $PSScriptRoot\..\.. - so the module loaded from <tmp>\scripts\prod-migrations
  // reads <tmp>\backend\src\db\migrations.
  function fixture({ before, after, dataOnly }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-dataonly-'));
    const mig = path.join(root, 'backend', 'src', 'db', 'migrations');
    fs.mkdirSync(path.join(mig, 'rollback'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts', 'prod-migrations'), { recursive: true });
    fs.copyFileSync(PS_MODULE, path.join(root, 'scripts', 'prod-migrations', 'FlashMigration.psm1'));
    const head = [
      '-- flash-migration: v99',
      '-- name: fixture',
      ...(dataOnly === undefined ? [] : [`-- data-only: ${dataOnly}`]),
      `-- before-schema-sha256: ${before}`,
      `-- after-schema-sha256: ${after}`,
      '',
      "SET LOCAL lock_timeout = '5s';",
      '',
    ].join('\n');
    const rb = '-- flash-rollback: v99\n';
    const name = 'v99_fixture.sql';
    const rbName = 'v99_fixture.rollback.sql';
    fs.writeFileSync(path.join(mig, name), head);
    fs.writeFileSync(path.join(mig, 'rollback', rbName), rb);
    fs.writeFileSync(path.join(mig, 'SHA256SUMS'),
      `${sha(Buffer.from(head))}  ${name}\n${sha(Buffer.from(rb))}  rollback/${rbName}\n`);
    return root;
  }

  // Returns { ok, err }: what Get-FlashMigration did with that fixture.
  function load(opts) {
    const root = fixture(opts);
    const mod = path.join(root, 'scripts', 'prod-migrations', 'FlashMigration.psm1');
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `Import-Module '${mod.replace(/'/g, "''")}' -Force; try { $m = Get-FlashMigration -Version v99; 'OK DataOnly=' + $m.DataOnly } catch { 'ERR ' + $_.Exception.Message }`],
    { encoding: 'utf8' });
    fs.rmSync(root, { recursive: true, force: true });
    const out = (r.stdout || '').trim();
    return { ok: out.startsWith('OK'), out, stderr: r.stderr };
  }

  maybe('accepts a data-only file: BEFORE == AFTER with the exact header', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const r = load({ before: FP_A, after: FP_A, dataOnly: 'yes' });
    expect(r.out).toBe('OK DataOnly=True');
  });

  maybe('accepts a normal file: BEFORE != AFTER with no data-only header', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const r = load({ before: FP_A, after: FP_B });
    expect(r.out).toBe('OK DataOnly=False');
  });

  // THE one that matters: a file that really does change the schema cannot
  // put the header on to skip the delta check, because the header forces it
  // to claim BEFORE == AFTER as well.
  maybe('REFUSES a schema-changing file that wears the data-only header', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const r = load({ before: FP_A, after: FP_B, dataOnly: 'yes' });
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/data-only: yes', so BEFORE and AFTER must be the same fingerprint/);
  });

  maybe('REFUSES BEFORE == AFTER without the header (a migration that changes nothing)', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const r = load({ before: FP_A, after: FP_A });
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/BEFORE == AFTER but no 'data-only: yes' header/);
  });

  maybe.each([['Yes'], ['YES'], ['true'], ['no'], ['1']])(
    "REFUSES the near-miss header value '%s' rather than reading it as not-data-only", (value) => {
      if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
      // With BEFORE == AFTER: if the value were read as "not data-only" this
      // would pass as a normal file, which is exactly the silent downgrade
      // the exact-match rule exists to prevent.
      const r = load({ before: FP_A, after: FP_A, dataOnly: value });
      expect(r.ok).toBe(false);
      expect(r.out).toMatch(/must read exactly 'data-only: yes'/);
    },
  );
});

describe('data-only migrations: D-Apply.ps1 keeps every other check', () => {
  const text = fs.readFileSync(path.join(PS_DIR, 'D-Apply.ps1'), 'utf8');
  // Exactly two places look at the flag: check 5's branch, and the notice in
  // section 6. Nothing else in step D is conditional on it.
  const checkFiveStart = text.indexOf('if ($m.DataOnly) {');
  const checkFiveEnd = text.indexOf('# 6. confirmation');
  const checkFive = text.slice(checkFiveStart, checkFiveEnd);

  test('the flag is read in exactly two places: check 5 and the section 6 notice', () => {
    expect(text.match(/\$m\.DataOnly/g)).toHaveLength(2);
    expect(checkFiveStart).toBeGreaterThan(-1);
    expect(checkFiveStart).toBeLessThan(checkFiveEnd);
    // The second one is the notice, inside section 6.
    expect(text.indexOf('$m.DataOnly', checkFiveStart + 'if ($m.DataOnly) {'.length)).toBeGreaterThan(checkFiveEnd);
  });

  test('the delta check is reachable only for a normal file, the equal checks only for a data-only one', () => {
    const split = checkFive.indexOf('} elseif ($Rollback) {');
    expect(split).toBeGreaterThan(-1);
    const dataOnlyPart = checkFive.slice(0, split);
    const normalPart = checkFive.slice(split);
    expect(dataOnlyPart).toContain("-Mode 'equal'");
    expect(dataOnlyPart).not.toContain("-Mode 'same-delta'");
    expect(normalPart).toContain("-Mode 'same-delta'");
    expect(normalPart).not.toContain("-Mode 'equal'");
    // Both kinds assert the schema twice: apply/rollback on the local copy,
    // and the pair of fingerprints the header declares.
    expect(dataOnlyPart.match(/Test-FlashSchemaDelta/g)).toHaveLength(4); // 2 per mode
    // The second apply and the wrong file_sha are proved above the branch, so
    // they are unconditional for both kinds.
    const above = text.slice(0, checkFiveStart);
    expect(above).toMatch(/rehearsal: second apply changes nothing/);
    expect(above).toMatch(/rehearsal: refused wrong file_sha changed nothing/);
  });

  test('step A, the verified backup, the review link and both confirmations apply to a data-only file too', () => {
    for (const re of [
      /Write-FlashCheck 'step A is less than 12 hours old'/,
      /Write-FlashCheck 'step C verified this backup'/,
      /Write-FlashCheck 'the backup file is unchanged since step C'/,
      /Write-FlashCheck 'step C is less than 24 hours old'/,
      /Write-FlashCheck 'second review link given'/,
      /Write-FlashCheck 'sha256 == value in the merged PR'/,
      /Confirm-FlashTyped -Expected 'OUTSIDE WINDOW'/,
      /Confirm-FlashTyped -Expected \(\$mode \+ ' ' \+ \$Migration\)/,
      /Write-FlashCheck 'production == expected fingerprint, re-checked now'/,
    ]) {
      expect(text).toMatch(re);
      // ...and none of them sits inside check 5's data-only branch, so none
      // can be skipped by the flag.
      expect(checkFive).not.toMatch(re);
    }
  });

  test('it prints the data-only warning before asking for any confirmation', () => {
    const warn = text.indexOf("Write-Host '  DATA-ONLY migration: schema must stay unchanged'");
    expect(warn).toBeGreaterThan(-1);
    expect(warn).toBeLessThan(text.indexOf("Confirm-FlashTyped -Expected 'OUTSIDE WINDOW'"));
    expect(warn).toBeLessThan(text.indexOf("Confirm-FlashTyped -Expected ($mode + ' ' + $Migration)"));
  });
});

// v43 / FI-081 (#73): standing rule 9 (docs/PROD_MIGRATIONS.md s1). Every
// migration from v43 on that creates a table must enable RLS on it in the
// same file, and no migration may grant anything to anon/authenticated.
describe('rule 9: new tables get RLS, nothing is granted to anon/authenticated', () => {
  const fromV43 = listMigrations().filter((m) => Number(m.version.slice(1)) >= 43);

  test('there is at least one migration the rule applies to (v43)', () => {
    expect(fromV43.map((m) => m.version)).toContain('v43');
  });

  test.each(fromV43.map((m) => [m.fileName]))('%s: every CREATE TABLE has a matching ENABLE ROW LEVEL SECURITY', (fileName) => {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8').replace(/^\s*--.*$/gm, '');
    const created = [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi)].map((x) => x[1].toLowerCase());
    for (const t of created) {
      expect(sql).toMatch(new RegExp(`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:public\\.)?"?${t}"? ENABLE ROW LEVEL SECURITY`, 'i'));
    }
  });

  test.each(listMigrations().map((m) => [m.fileName]))('%s: grants nothing to anon or authenticated', (fileName) => {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8').replace(/^\s*--.*$/gm, '');
    expect(sql).not.toMatch(/\bGRANT\b[^;]*\bTO\b[^;]*\b(anon|authenticated)\b/i);
  });
});

// v43 post-check evaluator (R-RlsReadiness.ps1 -PostV43). Pure PowerShell
// function, judged here on synthetic readiness output.
describe('Test-FlashV43Lockdown (the v43 check after step E)', () => {
  const exe = findPowerShell();
  const GOOD = [
    'session|postgres|postgres|17.6',
    'role|postgres|super=false|bypassrls=true|inherit=true|canlogin=true',
    'default_acl|supabase_admin|tables|public|{anon=arwdDxtm/supabase_admin,authenticated=arwdDxtm/supabase_admin}',
    'default_acl|postgres|tables|public|{service_role=arwdDxtm/postgres}',
    'owners|postgres',
    'summary|tables=67|exempt=67|not_exempt=0|rls_enabled=67|tables_with_anon_or_auth_privs=0',
    'verdict|OK|',
  ];
  function judge(lines) {
    const file = path.join(os.tmpdir(), `flash-v43-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(file, lines.join('\n'));
    const cmd = `Import-Module '${PS_MODULE.replace(/'/g, "''")}' -Force; $r = Test-FlashV43Lockdown -Lines ([System.IO.File]::ReadAllLines('${file.replace(/'/g, "''")}')); if ($r.Pass) { 'PASS' } else { 'FAIL'; $r.Failures }`;
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { encoding: 'utf8' });
    fs.rmSync(file, { force: true });
    expect(r.stderr).toBe('');
    return r.stdout.trim().split(/\r?\n/);
  }
  const replace = (from, to) => GOOD.map((l) => (l.startsWith(from) ? to : l));
  const maybe = exe ? test : (process.env.CI ? test : test.skip);

  maybe('PASSES the expected post-v43 state (supabase_admin defaults are an accepted gap)', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    expect(judge(GOOD)).toEqual(['PASS']);
  });

  maybe.each([
    ['RLS not on every table', replace('summary|', 'summary|tables=67|exempt=67|not_exempt=0|rls_enabled=66|tables_with_anon_or_auth_privs=0'), /rls_enabled=66/],
    ['a table still granted to anon/authenticated', replace('summary|', 'summary|tables=67|exempt=67|not_exempt=0|rls_enabled=67|tables_with_anon_or_auth_privs=1'), /tables_with_anon_or_auth_privs=1/],
    ['a table count other than 67', replace('summary|', 'summary|tables=68|exempt=68|not_exempt=0|rls_enabled=68|tables_with_anon_or_auth_privs=0'), /tables=68/],
    ['a sequence still granted', [...GOOD, 'sequence|some_seq|postgres|1|0'], /sequence some_seq/],
    ['a function still executable', [...GOOD, 'function|f()|postgres|f|t|t'], /function f\(\)/],
    ['postgres default privileges still mention anon', replace('default_acl|postgres|', 'default_acl|postgres|tables|public|{anon=arwdDxtm/postgres,service_role=arwdDxtm/postgres}'), /postgres default privileges/],
    ['postgres default privileges still mention authenticated (sequences)', [...GOOD, 'default_acl|postgres|sequences|public|{authenticated=rwU/postgres}'], /postgres default privileges for sequences/],
    ['verdict STOP', replace('verdict|', 'verdict|STOP|orders'), /verdict is not OK/],
    ['no summary at all', GOOD.filter((l) => !l.startsWith('summary|')), /no summary line/],
  ])('FAILS when %s', (_name, lines, why) => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const out = judge(lines);
    expect(out[0]).toBe('FAIL');
    expect(out.slice(1).join('\n')).toMatch(why);
  });
});

// Rule 11 (FI-085): from v44 on, every function created in public must
// REVOKE EXECUTE ... FROM PUBLIC in the same file.
describe('rule 11: new functions revoke EXECUTE from PUBLIC', () => {
  const FN = /CREATE (?:OR REPLACE )?(?:FUNCTION|PROCEDURE) (?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi;
  const revoked = (sql, f) => new RegExp(`REVOKE (?:EXECUTE|ALL)(?: PRIVILEGES)? ON (?:FUNCTION|PROCEDURE|ROUTINE) (?:public\\.)?"?${f}"?\\s*\\([^)]*\\) FROM PUBLIC`, 'i').test(sql);
  const missing = (sql) => [...sql.matchAll(FN)].map((x) => x[1].toLowerCase()).filter((f) => !revoked(sql, f));
  test('the check catches a missing revoke and accepts a correct one', () => {
    expect(missing('CREATE FUNCTION public.f(a int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;')).toEqual(['f']);
    expect(missing('CREATE OR REPLACE FUNCTION public.f(a int) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;\nREVOKE EXECUTE ON FUNCTION public.f(int) FROM PUBLIC;')).toEqual([]);
  });
  test('every migration from v44 on revokes EXECUTE from PUBLIC on each function it creates', () => {
    for (const m of listMigrations().filter((x) => Number(x.version.slice(1)) >= 44)) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, m.fileName), 'utf8').replace(/^\s*--.*$/gm, '');
      expect({ file: m.fileName, missing: missing(sql) }).toEqual({ file: m.fileName, missing: [] });
    }
  });
});

// R-RlsReadiness.ps1 used to save to a fixed name, so each run overwrote the
// previous evidence (the post-v44 run replaced the pre-v43 file). It now uses
// a time-stamped name from Get-FlashStampedFileName.
describe('Get-FlashStampedFileName (evidence files are never overwritten)', () => {
  const exe = findPowerShell();
  const maybe = exe ? test : (process.env.CI ? test : test.skip);
  const ps = (cmd) => spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `Import-Module '${PS_MODULE.replace(/'/g, "''")}' -Force; ${cmd}`], { encoding: 'utf8' });

  maybe('builds <base>_<yyyyMMdd_HHmmss>.<ext> from the given time', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const r = ps("Get-FlashStampedFileName -Base 'rls_readiness' -Now ([DateTime]::new(2026, 11, 21, 14, 17, 5))");
    expect(r.stderr).toBe('');
    expect(r.stdout.trim()).toBe('rls_readiness_20261121_141705.txt');
  });

  maybe('two runs a second apart get different names', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    const r = ps("$t = [DateTime]::new(2026, 11, 21, 14, 17, 5); (Get-FlashStampedFileName -Base 'rls_post_v43' -Now $t) + '|' + (Get-FlashStampedFileName -Base 'rls_post_v43' -Now $t.AddSeconds(1))");
    const [a, b] = r.stdout.trim().split('|');
    expect(a).toBe('rls_post_v43_20261121_141705.txt');
    expect(b).toBe('rls_post_v43_20261121_141706.txt');
  });

  maybe('refuses a base or extension that could escape the folder', () => {
    if (!exe) throw new Error('PowerShell (pwsh) is required in CI');
    for (const bad of ["-Base '../x'", "-Base 'a/b'", "-Base 'a b'", "-Base 'ok' -Extension 'txt/..'"]) {
      const r = ps(`try { Get-FlashStampedFileName ${bad}; 'NO-THROW' } catch { 'THREW' }`);
      expect(r.stdout.trim()).toBe('THREW');
    }
  });

  test('R-RlsReadiness.ps1 saves through it and no longer names a fixed file', () => {
    const text = fs.readFileSync(path.join(PS_DIR, 'R-RlsReadiness.ps1'), 'utf8');
    expect(text).toMatch(/Get-FlashStampedFileName -Base/);
    expect(text).not.toMatch(/'rls_readiness\.txt'|'rls_post_v43\.txt'/);
  });
});
