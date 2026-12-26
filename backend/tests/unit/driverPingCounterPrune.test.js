'use strict';
/**
 * tests/unit/driverPingCounterPrune.test.js
 *
 * FI-337, item (g): Driver._pingCounters was an unbounded Map that nothing
 * ever removed from — one entry per driver who had pinged since the process
 * started, kept for the life of the process. A slow leak (a UUID key and an
 * integer each), but unbounded by design.
 *
 * The counter exists only to decide which ping writes a driver_locations
 * history row ("every 5th"), so dropping an idle driver's entry is harmless:
 * the worst case is that their cycle restarts. These tests pin both halves —
 * that idle entries really are dropped, and that an actively pinging driver's
 * count is NOT disturbed, which is the part a careless prune would break.
 */

jest.mock('../../src/config/database');

const Driver = require('../../src/models/Driver');

const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

beforeEach(() => {
  jest.clearAllMocks();
  Driver._pingCounters.clear();
  Driver._pingCountersSweptAt = 0;
  Driver.query = jest.fn().mockResolvedValue({ rows: [] });
});

describe('Driver._sweepPingCounters', () => {
  test('drops a driver who has not pinged for over 30 minutes', () => {
    const now = Date.now();
    Driver._pingCounters.set(A, { count: 3, seenAt: now - 31 * 60 * 1000 });

    const removed = Driver._sweepPingCounters(now);

    expect(removed).toBe(1);
    expect(Driver._pingCounters.has(A)).toBe(false);
  });

  test('keeps a driver who is still pinging', () => {
    const now = Date.now();
    // A driver on the normal ~10 s cadence; also the 29-minute edge, which a
    // sweep that used the wrong comparison would wrongly drop.
    Driver._pingCounters.set(A, { count: 12, seenAt: now - 10 * 1000 });
    Driver._pingCounters.set(B, { count: 7,  seenAt: now - 29 * 60 * 1000 });

    expect(Driver._sweepPingCounters(now)).toBe(0);
    expect(Driver._pingCounters.get(A).count).toBe(12);
    expect(Driver._pingCounters.get(B).count).toBe(7);
  });

  test('runs at most once every 10 minutes, so a busy fleet does not rescan on every ping', () => {
    const now = Date.now();
    Driver._pingCounters.set(A, { count: 1, seenAt: now - 31 * 60 * 1000 });

    expect(Driver._sweepPingCounters(now)).toBe(1);

    // A second stale entry arriving a minute later is not swept yet...
    Driver._pingCounters.set(B, { count: 1, seenAt: now - 31 * 60 * 1000 });
    expect(Driver._sweepPingCounters(now + 60 * 1000)).toBe(0);
    expect(Driver._pingCounters.has(B)).toBe(true);

    // ...but it is on the next pass.
    expect(Driver._sweepPingCounters(now + 11 * 60 * 1000)).toBe(1);
    expect(Driver._pingCounters.has(B)).toBe(false);
  });
});

describe('updateLocation still counts correctly', () => {
  // The history write is the behaviour the counter exists for: it must still
  // happen on exactly the 5th ping, and not on the others.
  const ping = () => Driver.updateLocation(A, -33.9, 25.6, null, null);
  const historyWrites = () =>
    Driver.query.mock.calls.filter(([sql]) => /INSERT INTO driver_locations/i.test(sql)).length;

  test('writes a history row on the 5th ping and not before', async () => {
    for (let i = 0; i < 4; i += 1) await ping();
    expect(historyWrites()).toBe(0);

    await ping();
    expect(historyWrites()).toBe(1);
    expect(Driver._pingCounters.get(A).count).toBe(5);
  });

  test('records seenAt so the sweep can tell an active driver from an idle one', async () => {
    const before = Date.now();
    await ping();

    const entry = Driver._pingCounters.get(A);
    expect(entry.count).toBe(1);
    expect(entry.seenAt).toBeGreaterThanOrEqual(before);
  });

  test('a driver whose entry was swept simply starts the cycle again', async () => {
    for (let i = 0; i < 7; i += 1) await ping();
    expect(historyWrites()).toBe(1); // the 5th
    Driver.query.mockClear();

    // They go quiet for an hour and are swept.
    Driver._pingCounters.set(A, { count: 7, seenAt: Date.now() - 60 * 60 * 1000 });
    Driver._pingCountersSweptAt = 0;
    Driver._sweepPingCounters();
    expect(Driver._pingCounters.has(A)).toBe(false);

    // Coming back costs at most four extra pings before the next history
    // row — which is why losing a counter is harmless rather than a bug.
    for (let i = 0; i < 5; i += 1) await ping();
    expect(historyWrites()).toBe(1);
  });
});
