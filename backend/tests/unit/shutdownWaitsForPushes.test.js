'use strict';
/**
 * G-C founder addition: pushes are sent in the background, so the graceful
 * shutdown waits (bounded) for sends already running BEFORE it closes the
 * DB pool (a send may still read or clear a token).
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/notificationService', () => ({
  waitForInFlightPushes: jest.fn(),
}));

const pool = require('../../src/config/database');
const { waitForInFlightPushes } = require('../../src/services/notificationService');
const server = require('../../src/server');

beforeEach(() => jest.clearAllMocks());

test('waits for in-flight pushes first, then closes the pool', async () => {
  const order = [];
  waitForInFlightPushes.mockImplementation(async () => { order.push('pushes'); return { pending: 2, finished: true }; });
  pool.end = jest.fn(async () => { order.push('pool'); });

  await server.drainPushesAndClosePool();

  expect(order).toEqual(['pushes', 'pool']);
  // Bounded so the whole shutdown fits inside the 10 s force-exit.
  expect(waitForInFlightPushes).toHaveBeenCalledWith(6000);
});

test('a failing push drain still closes the pool', async () => {
  waitForInFlightPushes.mockRejectedValue(new Error('boom'));
  pool.end = jest.fn().mockResolvedValue();
  await server.drainPushesAndClosePool();
  expect(pool.end).toHaveBeenCalledTimes(1);
});
