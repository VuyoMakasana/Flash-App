'use strict';
/**
 * tests/unit/notificationService.test.js
 *
 * G-C (G6): the Expo push sender.
 *   - chunks of 100, 10 s timeout, up to 3 tries only on no answer/429/5xx,
 *     never a retry after Expo answered with tickets;
 *   - per-type expiry (E1), collapseId for order updates and offers only
 *     (never chat), threadId per order;
 *   - one re-send per project when Expo rejects mixed projects;
 *   - whole-request errors reported; tokens and message text never reach
 *     Sentry or the timing log;
 *   - DeviceNotRegistered clears the token; accepted tickets are tracked
 *     for the receipt check;
 *   - helpers return at once and send in the background; the shutdown can
 *     wait for sends in flight;
 *   - saving a token moves it off other accounts; logout clears only a
 *     matching token.
 * Also keeps the §2.6 audit's reportPushFailure coverage.
 */

jest.mock('../../src/config/database');
jest.mock('https');

const https = require('https');
const Sentry = require('@sentry/node');
const pool = require('../../src/config/database');
const logger = require('../../src/config/logger');
const pushReceipts = require('../../src/services/pushReceipts');
const svc = require('../../src/services/notificationService');

const {
  sendPushNotification,
  reportPushFailure,
  notifyUserOrderUpdate,
  notifyNewMessage,
  notifyDriversNewOrder,
  waitForInFlightPushes,
  inFlightCount,
  saveUserPushToken,
  saveDriverPushToken,
  clearPushToken,
  PUSH_TTL_SECONDS,
} = svc;

const TOKEN = (n) => `ExponentPushToken[tok${n}]`;

// Each entry answers one https.request call, in order:
//   { status, json }        an HTTP answer
//   { error: 'ECONNRESET' } a transport error
//   { timeout: true }       the request times out
//   { hang: true }          never answers (for "doesn't block" tests)
let answers;
let requests; // { options, body }
function queue(...list) {
  answers.push(...list);
}

function installHttpsMock() {
  https.request.mockImplementation((options, callback) => {
    const handlers = {};
    const req = {
      on: jest.fn((event, handler) => { handlers[event] = handler; return req; }),
      write: jest.fn((b) => { requests.push({ options, body: JSON.parse(b) }); }),
      destroy: jest.fn(),
      end: jest.fn(() => {
        const answer = answers.shift() || { status: 200, json: { data: [] } };
        if (answer.hang) return;
        setImmediate(() => {
          if (answer.error) return handlers.error && handlers.error(new Error(answer.error));
          if (answer.timeout) return handlers.timeout && handlers.timeout();
          const resHandlers = {};
          const res = {
            statusCode: answer.status,
            on: (event, handler) => { resHandlers[event] = handler; },
          };
          callback(res);
          if (resHandlers.data) resHandlers.data(JSON.stringify(answer.json));
          if (resHandlers.end) resHandlers.end();
        });
      }),
    };
    return req;
  });
}

const okTickets = (n, prefix = 't') => ({ status: 200, json: { data: Array.from({ length: n }, (_, i) => ({ status: 'ok', id: `${prefix}${i}` })) } });

let captureSpy;
let sleeps;
beforeEach(async () => {
  // Let background sends from the previous test settle before resetting mocks.
  await waitForInFlightPushes(50);
  jest.clearAllMocks();
  answers = [];
  requests = [];
  sleeps = [];
  installHttpsMock();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  captureSpy = jest.spyOn(Sentry, 'captureException').mockImplementation(() => {});
  svc._setSleepForTests((ms) => { sleeps.push(ms); return Promise.resolve(); });
  pushReceipts._resetForTests();
});
afterEach(() => captureSpy.mockRestore());

describe('reportPushFailure', () => {
  test('reports a transport-level failure with the given context', () => {
    reportPushFailure(
      { sent: false, reason: 'transport_error', error: 'socket hang up' },
      { orderId: 'order-1', userId: 'user-1', notificationType: 'order_update' },
    );
    expect(captureSpy).toHaveBeenCalledTimes(1);
    const [err, opts] = captureSpy.mock.calls[0];
    expect(err.message).toMatch(/transport failure/i);
    expect(opts.extra).toMatchObject({ orderId: 'order-1', userId: 'user-1', notificationType: 'order_update', error: 'socket hang up' });
  });

  test('does not report when there were simply no valid tokens', () => {
    reportPushFailure({ sent: false, reason: 'no_valid_tokens' }, { orderId: 'order-1' });
    expect(captureSpy).not.toHaveBeenCalled();
  });

  test('reports ticket errors by CODE only: the token in Expo\'s message never reaches Sentry', () => {
    reportPushFailure(
      { sent: true, response: { data: [{ status: 'error', message: `"${TOKEN(1)}" is not a registered push notification recipient`, details: { error: 'DeviceNotRegistered' } }] } },
      { orderId: 'order-2', notificationType: 'new_message' },
    );
    expect(captureSpy).toHaveBeenCalledTimes(1);
    const [err, opts] = captureSpy.mock.calls[0];
    expect(err.message).toMatch(/ticket error/i);
    expect(opts.extra.errorCodes).toEqual(['DeviceNotRegistered']);
    expect(JSON.stringify(opts.extra)).not.toContain('ExponentPushToken');
  });

  test('reports a whole-request rejection with its error codes', () => {
    reportPushFailure(
      { sent: false, failed: 3, requestErrorCodes: ['PUSH_TOO_MANY_NOTIFICATIONS'], response: { data: [] } },
      { orderId: 'order-5', notificationType: 'new_order' },
    );
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(captureSpy.mock.calls[0][1].extra).toMatchObject({ errorCodes: ['PUSH_TOO_MANY_NOTIFICATIONS'], failed: 3 });
  });

  test('does not report when the ticket succeeded, or when there is no result', () => {
    reportPushFailure({ sent: true, response: { data: [{ status: 'ok', id: 'ticket-1' }] } }, { orderId: 'order-3' });
    reportPushFailure(undefined, { orderId: 'order-4' });
    expect(captureSpy).not.toHaveBeenCalled();
  });
});

describe('sendPushNotification: sending', () => {
  test('returns sent:false, no_valid_tokens when there are no valid tokens', async () => {
    const result = await sendPushNotification({ tokens: ['garbage-token', null], title: 't', body: 'b' });
    expect(result).toEqual({ sent: false, reason: 'no_valid_tokens' });
    expect(https.request).not.toHaveBeenCalled();
  });

  test('sends at most 100 messages per request (250 tokens -> 100, 100, 50)', async () => {
    queue(okTickets(100, 'a'), okTickets(100, 'b'), okTickets(50, 'c'));
    const tokens = Array.from({ length: 250 }, (_, i) => TOKEN(i));
    const result = await sendPushNotification({ tokens, title: 't', body: 'b', data: { type: 'new_order', orderId: 'o1' } });
    expect(requests.map((r) => r.body.length)).toEqual([100, 100, 50]);
    expect(result).toMatchObject({ sent: true, accepted: 250, failed: 0, tries: 1 });
  });

  test('sends each token once even if it is listed twice', async () => {
    queue(okTickets(1));
    await sendPushNotification({ tokens: [TOKEN(1), TOKEN(1)], title: 't', body: 'b' });
    expect(requests[0].body).toHaveLength(1);
  });

  test('every request has a 10 s timeout', async () => {
    queue(okTickets(1));
    await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b' });
    expect(https.request.mock.calls[0][0].timeout).toBe(10000);
  });

  test('retries a transport error, then succeeds (with backoff)', async () => {
    queue({ error: 'ECONNRESET' }, okTickets(1));
    const result = await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b' });
    expect(result).toMatchObject({ sent: true, accepted: 1, tries: 2 });
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThanOrEqual(1000);
  });

  test('retries a timeout, a 429 and a 5xx: 3 tries at most', async () => {
    queue({ timeout: true }, { status: 429, json: {} }, { status: 503, json: {} });
    const result = await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b' });
    expect(https.request).toHaveBeenCalledTimes(3);
    // The last answer was a 503 with no tickets: failed, not sent.
    expect(result.sent).toBe(false);
    expect(result.failed).toBe(1);
    expect(result.requestErrorCodes).toEqual(['HTTP_503']);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThanOrEqual(3000);
  });

  test('three transport errors: sent:false, transport_error', async () => {
    queue({ error: 'ECONNRESET' }, { error: 'ECONNRESET' }, { error: 'ECONNRESET' });
    const result = await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b' });
    expect(result).toMatchObject({ sent: false, reason: 'transport_error', error: 'ECONNRESET' });
    expect(https.request).toHaveBeenCalledTimes(3);
  });

  test('never retries once Expo answered with tickets (even an error ticket)', async () => {
    queue({ status: 200, json: { data: [{ status: 'error', message: 'x', details: { error: 'MessageTooBig' } }] } });
    const result = await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b' });
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ accepted: 0, failed: 1, ticketErrorCodes: ['MessageTooBig'] });
  });

  test('never retries a 400 (a malformed request does not fix itself)', async () => {
    queue({ status: 400, json: { errors: [{ code: 'VALIDATION_ERROR', message: 'bad' }] } });
    const result = await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b' });
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(result.requestErrorCodes).toEqual(['VALIDATION_ERROR']);
  });

  test('mixed Expo projects: re-sends once per project with the tokens Expo lists', async () => {
    queue(
      { status: 400, json: { errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', details: { '@flash/driver': [TOKEN(1), TOKEN(3)], '@flash/dev': [TOKEN(2)] } }] } },
      okTickets(2, 'p'),
      okTickets(1, 'q'),
    );
    const result = await sendPushNotification({ tokens: [TOKEN(1), TOKEN(2), TOKEN(3)], title: 't', body: 'b' });
    expect(requests).toHaveLength(3);
    expect(requests[1].body.map((m) => m.to)).toEqual([TOKEN(1), TOKEN(3)]);
    expect(requests[2].body.map((m) => m.to)).toEqual([TOKEN(2)]);
    expect(result).toMatchObject({ accepted: 3, failed: 0 });
  });
});

describe('sendPushNotification: message fields', () => {
  async function firstMessage(data) {
    queue(okTickets(1));
    await sendPushNotification({ tokens: TOKEN(1), title: 't', body: 'b', data });
    return requests[requests.length - 1].body[0];
  }

  test('priority high and sound on every message', async () => {
    const m = await firstMessage({ type: 'order_update', orderId: 'o1' });
    expect(m).toMatchObject({ priority: 'high', sound: 'default' });
  });

  test.each([
    ['new_order', 5 * 60],
    ['driver_assigned', 30 * 60],
    ['driver_order_cancelled', 30 * 60],
    ['order_update', 60 * 60],
    ['new_message', 60 * 60],
    ['cash_otp_requested', 60 * 60],
    ['return_update', 24 * 60 * 60],
    ['trust_request', 24 * 60 * 60],
    ['payout_destination_changed', 24 * 60 * 60],
  ])('expiry (E1): %s -> %i s', async (type, ttl) => {
    expect(PUSH_TTL_SECONDS[type]).toBe(ttl);
    const m = await firstMessage({ type, orderId: 'o1' });
    expect(m.ttl).toBe(ttl);
  });

  test('collapseId: order updates and offers replace each other per order', async () => {
    expect((await firstMessage({ type: 'order_update', orderId: 'o1' })).collapseId).toBe('order-o1');
    expect((await firstMessage({ type: 'new_order', orderId: 'o1' })).collapseId).toBe('offer-o1');
  });

  test('chat never gets a collapseId (every message stays), but is grouped per order', async () => {
    const m = await firstMessage({ type: 'new_message', orderId: 'o9' });
    expect(m.collapseId).toBeUndefined();
    expect(m.threadId).toBe('order-o9');
  });
});

describe('sendPushNotification: tickets and logging', () => {
  test('DeviceNotRegistered on a ticket clears that token on every account', async () => {
    queue({ status: 200, json: { data: [{ status: 'ok', id: 'r1' }, { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } }] } });
    await sendPushNotification({ tokens: [TOKEN(1), TOKEN(2)], title: 't', body: 'b' });
    await new Promise((r) => setImmediate(r));
    const clears = pool.query.mock.calls.filter(([sql]) => /SET push_token = NULL WHERE push_token = \$1$/.test(sql));
    expect(clears.map(([sql, params]) => [sql.match(/UPDATE (\w+)/)[1], params[0]])).toEqual([
      ['users', TOKEN(2)],
      ['drivers', TOKEN(2)],
    ]);
  });

  test('accepted tickets are kept for the receipt check', async () => {
    queue(okTickets(2, 'k'));
    await sendPushNotification({ tokens: [TOKEN(1), TOKEN(2)], title: 't', body: 'b', data: { type: 'order_update', orderId: 'o1' } });
    expect(pushReceipts.size()).toBe(2);
  });

  test('the timing log has counts and the delay, and no token or text', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    queue(okTickets(1));
    await sendPushNotification({ tokens: TOKEN(7), title: 'Secret title', body: 'Secret body', data: { type: 'order_update', orderId: 'o1' }, eventAt: Date.now() - 50 });
    expect(info).toHaveBeenCalledTimes(1);
    const [fields, line] = info.mock.calls[0];
    expect(fields).toMatchObject({ type: 'order_update', orderId: 'o1', recipients: 1, accepted: 1, failed: 0, tries: 1 });
    expect(fields.eventToAcceptedMs).toBeGreaterThanOrEqual(50);
    const logged = JSON.stringify(info.mock.calls[0]);
    expect(logged).not.toContain('ExponentPushToken');
    expect(logged).not.toContain('Secret');
    expect(line).toMatch(/^\[Push\] type=order_update order=o1 recipients=1 accepted=1 failed=0 tries=1 eventToAcceptedMs=\d+$/);
    info.mockRestore();
  });
});

describe('helpers return at once and send in the background', () => {
  test('notifyUserOrderUpdate resolves before the push is sent; the shutdown wait is bounded', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: TOKEN(1) }] });
    queue({ hang: true });
    await notifyUserOrderUpdate('user-1', 'order-1', 'delivered');
    expect(inFlightCount()).toBeGreaterThanOrEqual(1);
    const waited = await waitForInFlightPushes(20);
    expect(waited.finished).toBe(false);
  });

  test('waitForInFlightPushes returns once a send finishes', async () => {
    const before = inFlightCount(); // the hanging send above never finishes
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: TOKEN(1) }] });
    queue(okTickets(1));
    await notifyUserOrderUpdate('user-1', 'order-1', 'delivered');
    expect(inFlightCount()).toBe(before + 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(inFlightCount()).toBe(before);
    expect(requests).toHaveLength(1);
  });

  test('reports to Sentry with orderId/userId/status when the push transport fails', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: TOKEN(1) }] });
    queue({ error: 'ECONNRESET' }, { error: 'ECONNRESET' }, { error: 'ECONNRESET' });
    await notifyUserOrderUpdate('user-1', 'order-1', 'delivered');
    await new Promise((r) => setTimeout(r, 30));
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(captureSpy.mock.calls[0][1].extra).toMatchObject({
      orderId: 'order-1', userId: 'user-1', status: 'delivered', notificationType: 'order_update',
    });
  });

  test('a clean send reports nothing', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: TOKEN(1) }] });
    queue(okTickets(1));
    await notifyUserOrderUpdate('user-1', 'order-1', 'delivered');
    await new Promise((r) => setTimeout(r, 30));
    expect(requests).toHaveLength(1);
    expect(captureSpy).not.toHaveBeenCalled();
  });

  test('chat push: no collapseId, 1 h expiry', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: TOKEN(1) }] });
    queue(okTickets(1));
    await notifyNewMessage('driver-1', 'driver', 'order-1', 'user', 'hello');
    await new Promise((r) => setTimeout(r, 30));
    const m = requests[0].body[0];
    expect(m).toMatchObject({ ttl: 3600, data: { type: 'new_message', orderId: 'order-1' } });
    expect(m.collapseId).toBeUndefined();
  });

  test('offers skip drivers who already have an active order', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ push_token: TOKEN(1) }] });
    queue(okTickets(1));
    await notifyDriversNewOrder('order-1', false);
    await new Promise((r) => setTimeout(r, 30));
    const [sql] = pool.query.mock.calls[0];
    expect(sql).toMatch(/NOT EXISTS/);
    expect(sql).toMatch(/'driver_assigned', 'driver_arrived_store', 'picked_up', 'in_transit'/);
    expect(requests[0].body[0]).toMatchObject({ ttl: 300, collapseId: 'offer-order-1' });
  });
});

describe('push tokens', () => {
  test('saving a customer token moves it off any other customer, in one statement', async () => {
    await saveUserPushToken('user-2', TOKEN(1));
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/UPDATE users SET push_token = NULL WHERE push_token = \$1 AND id <> \$2/);
    expect(sql).toMatch(/UPDATE users SET push_token = \$1, updated_at = NOW\(\) WHERE id = \$2/);
    expect(params).toEqual([TOKEN(1), 'user-2']);
  });

  test('saving a driver token moves it off any other driver', async () => {
    await saveDriverPushToken('drv-2', TOKEN(1));
    expect(pool.query.mock.calls[0][0]).toMatch(/UPDATE drivers SET push_token = NULL WHERE push_token = \$1 AND id <> \$2/);
  });

  test('logout clears the token only where it matches (id AND token)', async () => {
    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    expect(await clearPushToken('drv-1', 'driver', TOKEN(1))).toBe(true);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/UPDATE drivers SET push_token = NULL WHERE id = \$1 AND push_token = \$2/);
    expect(params).toEqual(['drv-1', TOKEN(1)]);
  });

  test('clearPushToken ignores a malformed token or an unknown role', async () => {
    expect(await clearPushToken('u1', 'user', 'not-a-token')).toBe(false);
    expect(await clearPushToken('a1', 'admin', TOKEN(1))).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
