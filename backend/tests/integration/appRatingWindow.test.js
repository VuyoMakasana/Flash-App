'use strict';
/**
 * tests/integration/appRatingWindow.test.js
 *
 * FI-311 — one app rating per user per 60 seconds, against a REAL local
 * Postgres. The unit test pins the SQL; this pins the behaviour that only a
 * real database can show:
 *
 *   1. A second rating inside the window writes no row, and the caller still
 *      gets the same answer.
 *   2. Two calls fired at the same instant, on two separate connections, write
 *      exactly ONE row. This is the case the advisory lock exists for: without
 *      it, both transactions take their snapshot before either commits, both
 *      WHERE NOT EXISTS checks see nothing, and both insert. A row lock cannot
 *      help, because there is no row yet to lock.
 *   3. Once the window has passed, a rating is accepted again -- the fix
 *      suppresses duplicates, it does not block a user from ever re-rating.
 *   4. The window is per user: one user's rating never blocks another's.
 *
 * The window is crossed by BACKDATING created_at with an UPDATE, never by
 * sleeping, so the file stays fast and does not flake on a slow machine.
 * Every row this file creates is tagged and deleted in afterAll. Skipped
 * without DATABASE_URL (tests/setup/testEnv.js refuses anything that is not a
 * local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('FI-311 app-rating 60-second window', () => {
  const tag = `fi311-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let User;
  let userId;
  let otherUserId;

  const countFor = async (id) => Number(
    (await pool.query('SELECT count(*)::int AS n FROM app_ratings WHERE user_id = $1', [id])).rows[0].n,
  );

  // Move this user's ratings far enough back that the window has passed.
  const backdate = async (id) => pool.query(
    "UPDATE app_ratings SET created_at = NOW() - INTERVAL '10 minutes' WHERE user_id = $1",
    [id],
  );

  const clear = async (id) => pool.query('DELETE FROM app_ratings WHERE user_id = $1', [id]);

  beforeAll(async () => {
    pool = require('../../src/config/database');
    User = require('../../src/models/User');
    const mk = async (suffix) => (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [`${tag}-${suffix}`, `${tag}-${suffix}@example.test`],
    )).rows[0].id;
    userId = await mk('a');
    otherUserId = await mk('b');
  });

  afterAll(async () => {
    if (!pool) return;
    // app_ratings would cascade with the users, but delete it explicitly so a
    // failure part-way through still leaves nothing behind.
    for (const id of [userId, otherUserId]) {
      if (id) await clear(id).catch(() => {});
    }
    await pool.query('DELETE FROM users WHERE name LIKE $1', [`${tag}%`]).catch(() => {});
  });

  beforeEach(async () => {
    await clear(userId);
    await clear(otherUserId);
  });

  test('the first rating is written', async () => {
    await expect(User.rateApp(userId, 5, 'first')).resolves.toBe(true);
    expect(await countFor(userId)).toBe(1);

    const row = (await pool.query(
      'SELECT rating, comment FROM app_ratings WHERE user_id = $1', [userId],
    )).rows[0];
    expect(row.rating).toBe(5);
    expect(row.comment).toBe('first');
  });

  test('a second rating inside the window writes no row', async () => {
    await User.rateApp(userId, 5, 'first');
    await expect(User.rateApp(userId, 1, 'second')).resolves.toBe(false);

    expect(await countFor(userId)).toBe(1);
    // The row that survived is the first one: a duplicate must not overwrite
    // a rating the user already gave.
    const row = (await pool.query(
      'SELECT rating, comment FROM app_ratings WHERE user_id = $1', [userId],
    )).rows[0];
    expect(row.rating).toBe(5);
    expect(row.comment).toBe('first');
  });

  test('two simultaneous calls on separate connections write exactly one row', async () => {
    // Promise.all, so both are in flight together; BaseModel.transaction takes
    // its own pool connection per call, so these really are two connections
    // racing, not two statements queued on one.
    const results = await Promise.all([
      User.rateApp(userId, 5, 'race-a'),
      User.rateApp(userId, 4, 'race-b'),
    ]);

    expect(await countFor(userId)).toBe(1);
    // Exactly one call reports that it wrote the row; the other reports a skip.
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('five simultaneous calls still write exactly one row', async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => User.rateApp(userId, n, `burst-${n}`)),
    );
    expect(await countFor(userId)).toBe(1);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('a rating is accepted again once the window has passed', async () => {
    await User.rateApp(userId, 5, 'first');
    await backdate(userId);

    await expect(User.rateApp(userId, 2, 'later')).resolves.toBe(true);
    expect(await countFor(userId)).toBe(2);
  });

  test('the window is per user: another user can rate in the same instant', async () => {
    await User.rateApp(userId, 5, 'mine');
    await expect(User.rateApp(otherUserId, 3, 'theirs')).resolves.toBe(true);

    expect(await countFor(userId)).toBe(1);
    expect(await countFor(otherUserId)).toBe(1);
  });

  test('the advisory lock is released: the user can rate again after the window without hanging', async () => {
    // If the lock leaked (taken outside a transaction, or never committed),
    // this second call would block until the test timed out rather than
    // returning. Backdating first means the insert itself is allowed.
    await User.rateApp(userId, 5, null);
    await backdate(userId);
    await expect(User.rateApp(userId, 5, null)).resolves.toBe(true);

    const locks = Number((await pool.query(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'",
    )).rows[0].n);
    expect(locks).toBe(0);
  });
});
