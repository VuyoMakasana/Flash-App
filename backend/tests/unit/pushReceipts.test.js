'use strict';
/**
 * G-C (G6, decision E4): push receipts, checked from memory every 5 minutes.
 * Tickets are read once they are 15 minutes old, at most 1000 per request.
 * DeviceNotRegistered clears the token; other errors go to Sentry as code,
 * type, count and order ids only (never the token or message).
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/notificationService', () => ({
  postToExpo: jest.fn(),
  clearPushTokenEverywhere: jest.fn().mockResolvedValue(),
}));

const Sentry = require('@sentry/node');
const { postToExpo, clearPushTokenEverywhere } = require('../../src/services/notificationService');
const receipts = require('../../src/services/pushReceipts');

const MIN = 60 * 1000;
const T0 = 1_000_000_000_000;

let captureSpy;
beforeEach(() => {
  jest.clearAllMocks();
  receipts._resetForTests();
  captureSpy = jest.spyOn(Sentry, 'captureException').mockImplementation(() => {});
});
afterEach(() => captureSpy.mockRestore());

const tok = (n) => `ExponentPushToken[r${n}]`;

test('tickets younger than 15 minutes are not checked yet', async () => {
  receipts.track('a', { token: tok(1), type: 'order_update', orderId: 'o1', sentAt: T0 });
  const counts = await receipts.checkReceipts({ now: T0 + 14 * MIN });
  expect(postToExpo).not.toHaveBeenCalled();
  expect(counts.checked).toBe(0);
  expect(receipts.size()).toBe(1);
});

test('ok receipts are dropped; DeviceNotRegistered clears the token; other errors go to Sentry without tokens', async () => {
  receipts.track('ok1', { token: tok(1), type: 'order_update', orderId: 'o1', sentAt: T0 });
  receipts.track('dead', { token: tok(2), type: 'new_order', orderId: 'o2', sentAt: T0 });
  receipts.track('cred1', { token: tok(3), type: 'new_order', orderId: 'o3', sentAt: T0 });
  receipts.track('cred2', { token: tok(4), type: 'new_order', orderId: 'o4', sentAt: T0 });
  postToExpo.mockResolvedValueOnce({
    status: 200,
    json: {
      data: {
        ok1: { status: 'ok' },
        dead: { status: 'error', message: `"${tok(2)}" is not registered`, details: { error: 'DeviceNotRegistered' } },
        cred1: { status: 'error', message: `bad creds for ${tok(3)}`, details: { error: 'InvalidCredentials' } },
        cred2: { status: 'error', message: `bad creds for ${tok(4)}`, details: { error: 'InvalidCredentials' } },
      },
    },
  });

  const counts = await receipts.checkReceipts({ now: T0 + 15 * MIN });

  expect(postToExpo).toHaveBeenCalledWith('/--/api/v2/push/getReceipts', { ids: ['ok1', 'dead', 'cred1', 'cred2'] });
  expect(counts).toMatchObject({ checked: 4, ok: 1, deviceNotRegistered: 1, otherErrors: 2 });
  expect(clearPushTokenEverywhere).toHaveBeenCalledWith(tok(2));
  expect(receipts.size()).toBe(0);

  // One report per (code, type), with counts and order ids only.
  expect(captureSpy).toHaveBeenCalledTimes(1);
  const [err, opts] = captureSpy.mock.calls[0];
  expect(err.message).toBe('Push receipt error: InvalidCredentials');
  expect(opts.extra).toEqual({ errorCode: 'InvalidCredentials', notificationType: 'new_order', count: 2, orderIds: ['o3', 'o4'] });
  expect(JSON.stringify(captureSpy.mock.calls)).not.toContain('ExponentPushToken');
});

test('a receipt Expo has not made yet stays for the next run, and is given up after 24 h', async () => {
  receipts.track('late', { token: tok(1), sentAt: T0 });
  postToExpo.mockResolvedValue({ status: 200, json: { data: {} } });

  let counts = await receipts.checkReceipts({ now: T0 + 20 * MIN });
  expect(counts.missing).toBe(1);
  expect(receipts.size()).toBe(1);

  counts = await receipts.checkReceipts({ now: T0 + 24 * 60 * MIN });
  expect(counts.expired).toBe(1);
  expect(receipts.size()).toBe(0);
});

test('a failed receipts request keeps the tickets for the next run', async () => {
  receipts.track('x', { token: tok(1), sentAt: T0 });
  postToExpo.mockRejectedValueOnce(new Error('timeout'));
  let counts = await receipts.checkReceipts({ now: T0 + 16 * MIN });
  expect(counts.requestFailures).toBe(1);
  expect(receipts.size()).toBe(1);

  postToExpo.mockResolvedValueOnce({ status: 503, json: null });
  counts = await receipts.checkReceipts({ now: T0 + 21 * MIN });
  expect(counts.requestFailures).toBe(1);
  expect(receipts.size()).toBe(1);
});

test('asks for at most 1000 receipts per request', async () => {
  for (let i = 0; i < 2500; i += 1) receipts.track(`id${i}`, { token: tok(i), sentAt: T0 });
  postToExpo.mockResolvedValue({ status: 200, json: { data: {} } });
  await receipts.checkReceipts({ now: T0 + 16 * MIN });
  expect(postToExpo.mock.calls.map(([, body]) => body.ids.length)).toEqual([1000, 1000, 500]);
});

test('memory is capped: past 20,000 tickets the oldest is dropped', () => {
  for (let i = 0; i < receipts.MAX_TRACKED + 5; i += 1) receipts.track(`id${i}`, { token: tok(i), sentAt: T0 + i });
  expect(receipts.size()).toBe(receipts.MAX_TRACKED);
});
