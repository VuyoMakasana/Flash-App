'use strict';
/**
 * tests/integration/silentDriverReminder.test.js
 *
 * FI-262 (G-C, decisions F1/F2), against a REAL local Postgres: the SQL
 * windows are the whole guarantee, so they are run for real here.
 *  - Each online, idle, approved driver with a push token who goes silent is
 *    reminded exactly ONCE across a run of 10-minute ticks.
 *  - A driver silent for a long time when the ticks start (a deploy after a
 *    quiet spell) is never reminded: no burst after a restart.
 *  - Nothing is sent outside operating hours.
 *  - The shared "heard from recently" condition works in SQL.
 * The push itself is mocked; only who would be reminded is checked. Rows
 * are tagged and deleted in afterAll. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');

jest.mock('../../src/services/notificationService', () => ({
  notifyDriverAvailabilityReminder: jest.fn(),
}));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

const MIN = 60 * 1000;
// Monday 14 Dec 2026, 10:00 SAST (08:00 UTC): Flash is open (07:00-19:00 SAST).
const BASE = new Date('2026-12-14T08:00:00.000Z');
const at = (minutesFromBase) => new Date(BASE.getTime() + minutesFromBase * MIN);

d('FI-262: silent-driver reminder (real database)', () => {
  let pool;
  let notify;
  let remindSilentDrivers;
  let recentlyHeardFromSql;
  const tag = `sdr-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};
  let userId;
  let orderId;

  async function driver(key, { lastHeardMinutes, online = true, status = 'approved', token = true }) {
    const { rows } = await pool.query(
      `INSERT INTO drivers (name, email, password_hash, status, is_online, push_token, updated_at)
       VALUES ($1, $2, 'x', $3, $4, $5, $6) RETURNING id`,
      [`${tag} ${key}`, `${tag}-${key}@example.test`, status, online,
        token ? `ExponentPushToken[${tag}-${key}]` : null, at(lastHeardMinutes).toISOString()],
    );
    ids[key] = rows[0].id;
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    notify = require('../../src/services/notificationService').notifyDriverAvailabilityReminder;
    ({ remindSilentDrivers, recentlyHeardFromSql } = require('../../src/services/driverAvailability'));

    userId = (await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}@example.test`],
    )).rows[0].id;

    await driver('silentSoon', { lastHeardMinutes: -3 });       // goes silent during the run
    await driver('exactly25', { lastHeardMinutes: -25 });       // on the window's edge at the first tick
    await driver('justSilent', { lastHeardMinutes: -30 });      // inside the window at the first tick
    await driver('longSilent', { lastHeardMinutes: -120 });     // silent long before the run (deploy case)
    await driver('offline', { lastHeardMinutes: -3, online: false });
    await driver('pending', { lastHeardMinutes: -3, status: 'pending_documents' });
    await driver('noToken', { lastHeardMinutes: -3, token: false });
    await driver('busy', { lastHeardMinutes: -3 });

    orderId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, user_id, driver_id, order_number, subtotal, delivery_fee, total, status, payment_status, payment_method)
       VALUES ($1, $2, $3, $4, 100.00, 30.00, 130.00, 'driver_assigned', 'paid', 'card')`,
      [orderId, userId, ids.busy, `${tag}-1`],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM orders WHERE id = $1', [orderId]);
    await pool.query('DELETE FROM drivers WHERE email LIKE $1', [`${tag}-%`]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  beforeEach(() => notify.mockClear());

  const remindedOurs = () => {
    const ours = new Set(Object.values(ids));
    return notify.mock.calls.map(([id]) => id).filter((id) => ours.has(id));
  };
  const countFor = (key) => remindedOurs().filter((id) => id === ids[key]).length;

  test('across two hours of ticks, each silent idle driver is reminded exactly once', async () => {
    for (let m = 0; m <= 120; m += 10) {
      await remindSilentDrivers({ now: at(m) });
    }
    expect(countFor('silentSoon')).toBe(1);
    expect(countFor('exactly25')).toBe(1);
    expect(countFor('justSilent')).toBe(1);
    expect(countFor('longSilent')).toBe(0);
    expect(countFor('offline')).toBe(0);
    expect(countFor('pending')).toBe(0);
    expect(countFor('noToken')).toBe(0);
    expect(countFor('busy')).toBe(0);
  });

  test('a run that starts a few seconds late or early belongs to the same tick', async () => {
    await remindSilentDrivers({ now: new Date(at(0).getTime() + 4000) });
    const late = remindedOurs().sort();
    notify.mockClear();
    await remindSilentDrivers({ now: new Date(at(0).getTime() - 50) });
    expect(remindedOurs().sort()).toEqual(late);
  });

  test('a restart that skips a tick sends nothing late and no burst', async () => {
    // Ticks 0..20 ran before the "restart"; 30 was missed; 40 onwards run.
    for (const m of [0, 10, 20, 40, 50, 60]) await remindSilentDrivers({ now: at(m) });
    // silentSoon (silent from -3) was due at tick 30, which was missed: no
    // reminder for that spell, rather than a late one.
    expect(countFor('silentSoon')).toBe(0);
    expect(countFor('longSilent')).toBe(0);
    expect(countFor('justSilent')).toBe(1);
  });

  test('nothing is sent outside operating hours', async () => {
    // 21:00 SAST: the window would match drivers silent from 20:25-20:35.
    await pool.query('UPDATE drivers SET updated_at = $1 WHERE id = $2', [new Date('2026-12-14T18:30:00.000Z').toISOString(), ids.silentSoon]);
    const result = await remindSilentDrivers({ now: new Date('2026-12-14T19:00:00.000Z') });
    expect(result.closed).toBe(true);
    expect(remindedOurs()).toHaveLength(0);
    await pool.query('UPDATE drivers SET updated_at = $1 WHERE id = $2', [at(-3).toISOString(), ids.silentSoon]);
  });

  test('the shared "heard from recently" condition keeps fresh drivers and drops silent ones', async () => {
    await pool.query('UPDATE drivers SET updated_at = NOW() - INTERVAL \'5 minutes\' WHERE id = $1', [ids.silentSoon]);
    await pool.query('UPDATE drivers SET updated_at = NOW() - INTERVAL \'40 minutes\' WHERE id = $1', [ids.justSilent]);
    const { rows } = await pool.query(
      `SELECT d.id FROM drivers d WHERE d.id = ANY($2::uuid[]) AND ${recentlyHeardFromSql(1)}`,
      [25, [ids.silentSoon, ids.justSilent]],
    );
    expect(rows.map((r) => r.id)).toEqual([ids.silentSoon]);
  });
});
