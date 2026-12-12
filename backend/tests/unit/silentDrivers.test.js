'use strict';
/**
 * tests/unit/silentDrivers.test.js
 *
 * FI-262 (G-C, decisions F1/F2): one "silent driver" cutoff (25 minutes,
 * drivers.updated_at) shared by the connection-lost cron, auto-match and
 * the new-order push; and a reminder to online, idle drivers who went
 * silent, once per silent spell and only while Flash is open.
 * The SQL windows themselves run against a real database in
 * tests/integration/silentDriverReminder.test.js.
 */
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/config/database');
jest.mock('../../src/models/UserBlock', () => ({ getBlockedDriverIdsForUser: jest.fn().mockResolvedValue([]) }));
jest.mock('../../src/services/notificationService', () => ({
  ...jest.requireActual('../../src/services/notificationService'),
  notifyDriverAvailabilityReminder: jest.fn(),
  notifyDriverAssigned: jest.fn(),
}));

const pool = require('../../src/config/database');
const notificationService = require('../../src/services/notificationService');
const {
  DRIVER_SILENT_MINUTES,
  REMINDER_INTERVAL_MINUTES,
  tickFor,
  remindSilentDrivers,
} = require('../../src/services/driverAvailability');

beforeEach(() => {
  jest.clearAllMocks();
  pool.query = jest.fn().mockResolvedValue({ rows: [] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('the cutoff is 25 minutes and the reminder runs every 10 (F1)', () => {
  expect(DRIVER_SILENT_MINUTES).toBe(25);
  expect(REMINDER_INTERVAL_MINUTES).toBe(10);
});

describe('tickFor', () => {
  test.each([
    ['2026-12-14T08:10:00.000Z', '2026-12-14T08:10:00.000Z'],
    ['2026-12-14T08:10:04.500Z', '2026-12-14T08:10:00.000Z'], // a few seconds late
    ['2026-12-14T08:09:59.950Z', '2026-12-14T08:10:00.000Z'], // a few ms early
  ])('%s belongs to the %s tick', (now, tick) => {
    expect(tickFor(new Date(now)).toISOString()).toBe(tick);
  });
});

describe('remindSilentDrivers', () => {
  test('inside operating hours: asks for drivers silent 25 to 35 minutes before the tick and reminds each', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'd1' }, { id: 'd2' }] });

    const result = await remindSilentDrivers({ now: new Date('2026-12-14T08:10:03.000Z') }); // 10:10 SAST

    expect(result).toEqual({ reminded: 2, closed: false });
    const [sql, params] = pool.query.mock.calls[0];
    expect(params).toEqual(['2026-12-14T08:10:00.000Z', 25, 35]);
    expect(sql).toMatch(/d\.is_online = true/);
    expect(sql).toMatch(/d\.status = 'approved'/);
    expect(sql).toMatch(/d\.push_token IS NOT NULL/);
    expect(sql).toMatch(/d\.updated_at <\s+\$1::timestamptz - make_interval\(mins => \$2\)/);
    expect(sql).toMatch(/d\.updated_at >= \$1::timestamptz - make_interval\(mins => \$3\)/);
    expect(sql).toMatch(/NOT EXISTS/);
    expect(notificationService.notifyDriverAvailabilityReminder.mock.calls).toEqual([['d1'], ['d2']]);
  });

  test.each([
    ['before opening (06:50 SAST)', '2026-12-14T04:50:00.000Z'],
    ['after closing (19:00 SAST)', '2026-12-14T17:00:00.000Z'],
    ['at night', '2026-12-14T22:00:00.000Z'],
  ])('%s: no query, no reminder', async (_label, now) => {
    const result = await remindSilentDrivers({ now: new Date(now) });
    expect(result).toEqual({ reminded: 0, closed: true });
    expect(pool.query).not.toHaveBeenCalled();
    expect(notificationService.notifyDriverAvailabilityReminder).not.toHaveBeenCalled();
  });
});

describe('the reminder push', () => {
  test('collapses on the lock screen and expires after 10 minutes', () => {
    const { collapseIdFor, PUSH_TTL_SECONDS } = jest.requireActual('../../src/services/notificationService');
    expect(collapseIdFor('driver_availability')).toBe('driver-availability');
    expect(PUSH_TTL_SECONDS.driver_availability).toBe(600);
  });
});

describe('auto-match skips silent drivers', () => {
  test('the nearest-driver query filters on the shared cutoff', async () => {
    const { autoAssignNearestDriver } = require('../../src/services/autoMatchService');
    pool.query = jest.fn()
      .mockResolvedValueOnce({ rows: [{ id: 'o1', user_id: 'u1', delivery_mode: 'fleet', status: 'waiting_for_driver', pickup_lat: -33.96, pickup_lng: 25.6 }] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(autoAssignNearestDriver('o1', null)).resolves.toBeNull();

    const [sql, params] = pool.query.mock.calls[1];
    expect(sql).toMatch(/d\.updated_at >= NOW\(\) - make_interval\(mins => \$4\)/);
    expect(params[3]).toBe(25);
  });
});

describe('the new-order push skips silent drivers', () => {
  test('the broadcast query filters on the shared cutoff', async () => {
    const real = jest.requireActual('../../src/services/notificationService');
    pool.query = jest.fn().mockResolvedValue({ rows: [] });

    real.notifyDriversNewOrder('o1', false);
    await real.waitForInFlightPushes(1000);

    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/d\.updated_at >= NOW\(\) - make_interval\(mins => \$1\)/);
    expect(params).toEqual([25]);
  });
});

describe('the 10-minute connection-lost job', () => {
  let tick;
  beforeAll(() => {
    const cron = require('node-cron');
    const server = require('../../src/server');
    server.createApp({ withCronJobs: true });
    const names = server.cronJobs().map((j) => j.name);
    tick = cron.schedule.mock.calls[names.indexOf('flag-driver-connection-lost')][1];
  });

  test('uses the shared cutoff for orders with a driver', async () => {
    await tick();
    const scan = pool.query.mock.calls.find(([s]) => /FROM orders o\s+JOIN drivers d/.test(String(s)));
    expect(scan[0]).toMatch(/make_interval\(mins => \$1\)/);
    expect(scan[1]).toEqual([25]);
  });

  test('a failing flag scan still runs the reminder, and a failing reminder is only logged', async () => {
    const availability = require('../../src/services/driverAvailability');
    const remind = jest.spyOn(availability, 'remindSilentDrivers').mockRejectedValue(new Error('reminder down'));
    pool.query = jest.fn(async () => { throw new Error('scan down'); });

    await expect(tick()).resolves.toEqual({ ok: true });

    expect(remind).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith('[Cron] Driver-connection staleness detection error:', 'scan down');
    expect(console.warn).toHaveBeenCalledWith('[Cron] Silent-driver reminder error:', 'reminder down');
  });
});

describe('going online records where the driver is now', () => {
  const Driver = require('../../src/models/Driver');

  test('online with a position: the position is stored', async () => {
    await Driver.setOnlineStatus('d1', true, -33.9608, 25.6022);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/current_lat = COALESCE\(\$3, current_lat\)/);
    expect(params).toEqual([true, 'd1', -33.9608, 25.6022]);
  });

  test('going offline (or no position): the stored position is left alone', async () => {
    await Driver.setOnlineStatus('d1', false, -33.9608, 25.6022);
    await Driver.setOnlineStatus('d1', true);
    expect(pool.query.mock.calls[0][1]).toEqual([false, 'd1', null, null]);
    expect(pool.query.mock.calls[1][1]).toEqual([true, 'd1', null, null]);
  });
});

test('the stuck-assigned cron\'s cancel count does not make the driver look active', () => {
  const src = require('fs').readFileSync(require.resolve('../../src/server.js'), 'utf8');
  expect(src).toMatch(/UPDATE drivers SET cancel_count = COALESCE\(cancel_count, 0\) \+ 1 WHERE id = \$1/);
});
