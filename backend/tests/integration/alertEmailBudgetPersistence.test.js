'use strict';
/**
 * tests/integration/alertEmailBudgetPersistence.test.js
 *
 * The persisted alert-email budget against a REAL local Postgres: the three
 * statements in emailService (reserve / suppress / release) and the row they
 * share, public.alert_email_budget (v51).
 *
 * The unit suite (tests/unit/alertEmailBudget.test.js) pins the guard's
 * behaviour against an emulated row. This file pins the SQL itself -- the
 * CASE arithmetic that makes a different sast_date the daily reset, and the
 * atomicity that stops two instances from both taking the last slot. An
 * emulation cannot prove either.
 *
 * It never sends email: sendEmail is not involved, only the slot functions.
 * It restores whatever the row held when it started, so the shared test
 * database is left exactly as it was found.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * isn't a local database).
 */
const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const SAVED_RESEND_KEY = process.env.RESEND_API_KEY;
process.env.RESEND_API_KEY = 're_test_key_for_integration_tests';

d('the persisted alert-email budget (local Postgres)', () => {
  let pool;
  let emailService;
  let savedRow = null;
  const SAVED_LIMIT = process.env.ALERT_EMAIL_DAILY_LIMIT;

  // The guard's own idea of "today", so the test and the code agree even if
  // the suite runs across midnight SAST.
  const sastToday = () => new Date(Date.now() + 120 * 60_000).toISOString().slice(0, 10);

  const row = async () => (await pool.query(
    'SELECT id, sast_date::text AS sast_date, sent, suppressed FROM public.alert_email_budget',
  )).rows;

  const setRow = (date, sent, suppressed) => pool.query(
    `INSERT INTO public.alert_email_budget (id, sast_date, sent, suppressed)
     VALUES (true, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE
        SET sast_date = EXCLUDED.sast_date, sent = EXCLUDED.sent,
            suppressed = EXCLUDED.suppressed, updated_at = now()`,
    [date, sent, suppressed],
  );

  beforeAll(async () => {
    pool = require('../../src/config/database');
    emailService = require('../../src/services/emailService');
    const existing = await row();
    savedRow = existing[0] || null;
  });

  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.ALERT_EMAIL_DAILY_LIMIT;
    emailService.resetAlertEmailBudget();
    await pool.query('DELETE FROM public.alert_email_budget');
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM public.alert_email_budget').catch(() => {});
    if (savedRow) {
      await setRow(savedRow.sast_date, savedRow.sent, savedRow.suppressed).catch(() => {});
    }
    if (SAVED_LIMIT === undefined) delete process.env.ALERT_EMAIL_DAILY_LIMIT;
    else process.env.ALERT_EMAIL_DAILY_LIMIT = SAVED_LIMIT;
    if (SAVED_RESEND_KEY === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = SAVED_RESEND_KEY;
    emailService.resetAlertEmailBudget();
  });

  test('the first reservation creates the day\'s row; the table can never hold two', async () => {
    const slot = await emailService.reserveAlertEmailSlot({ limit: 60 });
    expect(slot).toEqual(expect.objectContaining({
      allowed: true, reserved: true, sent: 1, suppressed: 0, source: 'db',
    }));
    expect(await row()).toEqual([
      { id: true, sast_date: sastToday(), sent: 1, suppressed: 0 },
    ]);

    // Ten more reservations stay in the same row: the boolean primary key
    // makes a second one impossible, which is why no code can pick wrongly.
    for (let i = 0; i < 10; i += 1) await emailService.reserveAlertEmailSlot({ limit: 60 });
    const rows = await row();
    expect(rows).toHaveLength(1);
    expect(rows[0].sent).toBe(11);
  });

  test('the count survives a restart: a fresh process reads the row, not zero', async () => {
    await setRow(sastToday(), 3, 0);
    // What a deploy looks like: the process has its own empty counter.
    emailService.resetAlertEmailBudget();
    expect(emailService.alertEmailBudget().sent).toBe(0);

    const slot = await emailService.reserveAlertEmailSlot({ limit: 3 });
    expect(slot).toEqual(expect.objectContaining({ allowed: false, reserved: false, source: 'db' }));
    // Claimed, found to be over, handed back and recorded as suppressed.
    expect(await row()).toEqual([
      { id: true, sast_date: sastToday(), sent: 3, suppressed: 1 },
    ]);
    // ...and the in-memory mirror now holds the real number, so a database
    // outage later in the day continues from 3 rather than from 0.
    expect(emailService.alertEmailBudget().sent).toBe(3);
  });

  test('a different SAST date IS the daily reset, in one statement', async () => {
    await setRow('2020-01-01', 59, 11);
    const slot = await emailService.reserveAlertEmailSlot({ limit: 60 });
    expect(slot).toEqual(expect.objectContaining({ allowed: true, sent: 1, suppressed: 0 }));
    expect(await row()).toEqual([
      { id: true, sast_date: sastToday(), sent: 1, suppressed: 0 },
    ]);
  });

  test('two concurrent reservations cannot both take the last slot', async () => {
    await setRow(sastToday(), 59, 0);
    // Both start before either finishes. The row is the arbiter: exactly one
    // gets 60 and is allowed, the other gets 61 and is refused.
    const [a, b] = await Promise.all([
      emailService.reserveAlertEmailSlot({ limit: 60 }),
      emailService.reserveAlertEmailSlot({ limit: 60 }),
    ]);
    const allowed = [a, b].filter((s) => s.allowed);
    const refused = [a, b].filter((s) => !s.allowed);
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toEqual(expect.objectContaining({ reserved: true, sent: 60 }));
    // The refused one briefly held slot 61 and then handed it back, so what it
    // reports is the count AFTER the correction -- the true one -- not the 61
    // it saw for a moment.
    expect(refused[0]).toEqual(expect.objectContaining({ reserved: false, sent: 60, suppressed: 1 }));
    // The refused one handed its slot back and left a suppressed count.
    expect(await row()).toEqual([
      { id: true, sast_date: sastToday(), sent: 60, suppressed: 1 },
    ]);
  });

  test('ten concurrent reservations against four slots allow exactly four', async () => {
    const slots = await Promise.all(
      Array.from({ length: 10 }, () => emailService.reserveAlertEmailSlot({ limit: 4 })),
    );
    expect(slots.filter((s) => s.allowed)).toHaveLength(4);
    const [r] = await row();
    expect(r.sent).toBe(4);
    expect(r.suppressed).toBe(6);
    // Nothing went negative, and the CHECK constraints were never tested by
    // an underflow (which would have raised instead of clamping).
    expect(r.sent + r.suppressed).toBe(10);
  });

  test('releasing a failed send\'s slot does not count it as suppressed', async () => {
    await setRow(sastToday(), 5, 2);
    await emailService.reserveAlertEmailSlot({ limit: 60 });
    expect((await row())[0].sent).toBe(6);

    await emailService.releaseAlertEmailSlot();
    expect(await row()).toEqual([
      { id: true, sast_date: sastToday(), sent: 5, suppressed: 2 },
    ]);
  });

  test('a release can never drive the count below zero', async () => {
    await setRow(sastToday(), 0, 0);
    await emailService.releaseAlertEmailSlot();
    await emailService.releaseAlertEmailSlot();
    expect((await row())[0].sent).toBe(0);
  });

  test('the digest bypass is never refused, and still counts', async () => {
    await setRow(sastToday(), 60, 4);
    const slot = await emailService.reserveAlertEmailSlot({ limit: 60, bypass: true });
    expect(slot).toEqual(expect.objectContaining({ allowed: true, reserved: true, sent: 61 }));
    expect((await row())[0]).toEqual({ id: true, sast_date: sastToday(), sent: 61, suppressed: 4 });
  });

  test('alertEmailBudgetToday reads the real row', async () => {
    await setRow(sastToday(), 46, 3);
    await expect(emailService.alertEmailBudgetToday()).resolves.toEqual(expect.objectContaining({
      date: sastToday(), sent: 46, suppressed: 3, limit: 60,
      warning: true, blocked: false, source: 'db', fellBackToday: false,
    }));
  });

  test('with no row at all it reports an empty day rather than failing', async () => {
    expect(await row()).toEqual([]);
    await expect(emailService.alertEmailBudgetToday()).resolves.toEqual(expect.objectContaining({
      sent: 0, suppressed: 0, blocked: false, source: 'db',
    }));
  });

  test('it writes nothing outside its own row', async () => {
    const before = (await pool.query(
      "SELECT count(*)::int AS n FROM public.schema_migrations_ledger",
    )).rows[0].n;
    await emailService.reserveAlertEmailSlot({ limit: 60 });
    await emailService.releaseAlertEmailSlot();
    const after = (await pool.query(
      "SELECT count(*)::int AS n FROM public.schema_migrations_ledger",
    )).rows[0].n;
    expect(after).toBe(before);
  });
});
