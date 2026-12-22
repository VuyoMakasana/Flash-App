'use strict';
/**
 * tests/unit/appRatingDuplicate.test.js
 *
 * FI-311 — one app rating per user per 60 seconds.
 *
 * These assert the SQL actually issued, not a restatement of the model's
 * logic, because the correctness of this fix is entirely in *where* and *how*
 * the two statements run:
 *
 *   1. Both the advisory lock and the insert must go to the transaction's own
 *      client. An advisory lock is held by the transaction that took it, so a
 *      lock taken on the pool (or any other connection) would guard nothing
 *      while the insert ran elsewhere. The "never pool.query" assertions are
 *      the point of this file, not padding.
 *   2. The duplicate check must be part of the INSERT (WHERE NOT EXISTS), not
 *      a separate round trip, so there is no gap between deciding and writing.
 *
 * The controller's response is asserted to be 201 whether or not a row was
 * written: a user who taps twice has still rated, and the app ignores the body.
 */

jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const User = require('../../src/models/User');
const UserController = require('../../src/controllers/userController');

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// A fake transaction client that records every statement and answers the
// INSERT with the rowCount the test asks for.
function fakeClient({ inserted = true } = {}) {
  const client = {
    sql: [],
    params: [],
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      client.sql.push(sql);
      client.params.push(params);
      if (/INSERT INTO app_ratings/i.test(sql)) {
        return { rows: [], rowCount: inserted ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };
  return client;
}

function res() {
  const r = { code: null, body: null };
  r.status = jest.fn((c) => { r.code = c; return r; });
  r.json = jest.fn((b) => { r.body = b; return r; });
  return r;
}

let client;
beforeEach(() => {
  jest.clearAllMocks();
  client = fakeClient();
  pool.connect.mockResolvedValue(client);
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
});

describe('User.rateApp', () => {
  test('runs the advisory lock and the insert on the transaction client, never the pool', async () => {
    await User.rateApp(USER_ID, 5, null);

    // Order matters: BEGIN, then the lock, then the insert, then COMMIT. The
    // lock must be taken before the insert or the window check races.
    expect(client.sql[0]).toBe('BEGIN');
    expect(client.sql[1]).toContain('pg_advisory_xact_lock');
    expect(client.sql[2]).toMatch(/INSERT INTO app_ratings/i);
    expect(client.sql[3]).toBe('COMMIT');

    // The lock is keyed on the user id, via hashtext, as assignDriver does.
    expect(client.sql[1]).toContain('hashtext($1::text)');
    expect(client.params[1]).toEqual([USER_ID]);

    // Nothing went to the pool directly: that is what would silently break it.
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('the 60-second window is part of the INSERT, scoped to this user', async () => {
    await User.rateApp(USER_ID, 4, null);

    const insert = client.sql[2];
    expect(insert).toMatch(/WHERE NOT EXISTS/i);
    expect(insert).toMatch(/created_at\s*>\s*NOW\(\)\s*-\s*INTERVAL\s*'60 seconds'/i);
    expect(insert).toMatch(/user_id\s*=\s*\$1/);
    // A second round trip to check first would reopen the gap this closes.
    expect(client.sql.filter((s) => /FROM app_ratings/i.test(s))).toHaveLength(1);
    expect(client.params[2]).toEqual([USER_ID, 4, null]);
  });

  test('returns true when a row was written and false when one was skipped', async () => {
    await expect(User.rateApp(USER_ID, 5, null)).resolves.toBe(true);

    client = fakeClient({ inserted: false });
    pool.connect.mockResolvedValue(client);
    await expect(User.rateApp(USER_ID, 5, null)).resolves.toBe(false);
    // A skip is a normal outcome, so the transaction still commits.
    expect(client.sql).toContain('COMMIT');
  });

  test('a blank comment is stored as null, and a comment is trimmed', async () => {
    await User.rateApp(USER_ID, 3, '   ');
    expect(client.params[2]).toEqual([USER_ID, 3, null]);

    client = fakeClient();
    pool.connect.mockResolvedValue(client);
    await User.rateApp(USER_ID, 3, '  good app  ');
    expect(client.params[2]).toEqual([USER_ID, 3, 'good app']);
  });

  test('a failure rolls back and propagates', async () => {
    client.query.mockImplementation(async (sql) => {
      client.sql.push(sql);
      if (/INSERT INTO app_ratings/i.test(sql)) throw new Error('boom');
      return { rows: [], rowCount: 0 };
    });
    await expect(User.rateApp(USER_ID, 5, null)).rejects.toThrow('boom');
    expect(client.sql).toContain('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe('UserController.rateApp', () => {
  const req = (body) => ({ userId: USER_ID, body });

  test('answers 201 when the rating was written', async () => {
    const r = res();
    await UserController.rateApp(req({ rating: 5 }), r);
    expect(r.code).toBe(201);
    expect(r.body).toEqual({ success: true });
  });

  test('answers the same 201 when the rating was skipped inside the window', async () => {
    client = fakeClient({ inserted: false });
    pool.connect.mockResolvedValue(client);

    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const r = res();
    await UserController.rateApp(req({ rating: 5, comment: 'twice' }), r);

    expect(r.code).toBe(201);
    expect(r.body).toEqual({ success: true });
    // Nothing is logged on a skip: a duplicate tap must not write the user id,
    // the score or the comment to the logs.
    expect(errorLog).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    errorLog.mockRestore(); log.mockRestore(); warn.mockRestore();
  });

  test('still refuses a rating outside 1-5 before touching the database', async () => {
    for (const rating of [0, 6, 2.5, 'five', null]) {
      const r = res();
      await UserController.rateApp(req({ rating }), r);
      expect(r.code).toBe(400);
    }
    expect(pool.connect).not.toHaveBeenCalled();
  });
});
