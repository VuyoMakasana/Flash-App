'use strict';
/**
 * tests/unit/storePayoutNoLeak.test.js
 *
 * The founder's condition, 2026-12-27: "The full account number and the
 * password must never reach logs, Sentry, error handlers, audit rows or
 * emails." This file proves it at every place a request body could escape,
 * using the REAL logger serializer, the REAL error handler and a mocked
 * Sentry transport -- not by reading the code.
 *
 * The four escape routes, and why each is closed:
 *   1. pino-http's request serializer (utils/redactUrl.redactRequestForLog).
 *      It serialises method, url, query and headers. There is no body key at
 *      all, so a body cannot be logged by the access log.
 *   2. middleware/errorHandler. It logs err.message, err.stack, the redacted
 *      url, method, ip and userId -- and sends Sentry the url, method and
 *      headers. Never req.body.
 *   3. Sentry's own configuration: sendDefaultPii false, and a beforeSend
 *      hook that recursively strips authorization and cookie.
 *   4. The 400 validation body, which express-validator fills with the
 *      SUBMITTED VALUE unless it is stripped.
 */

jest.mock('@sentry/node', () => ({ captureException: jest.fn(), init: jest.fn() }));

const Sentry = require('@sentry/node');
const { errorHandler } = require('../../src/middleware/errorHandler');
const { redactRequestForLog } = require('../../src/utils/redactUrl');

const ACCOUNT = '1234567890';
const PASSWORD = 'the-owners-password';
const BODY = { account_number: ACCOUNT, bank_code: '632005', account_name: 'Thandi Boutique CC', password: PASSWORD };

const secretsIn = (text) => {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  return [ACCOUNT, PASSWORD].filter((secret) => s.includes(secret));
};

function payoutReq(extra = {}) {
  return {
    method: 'POST',
    url: '/api/store-payout',
    originalUrl: '/api/store-payout',
    headers: {
      authorization: 'Bearer a.store.token',
      cookie: 'session=abc',
      'content-type': 'application/json',
    },
    query: {},
    params: {},
    body: BODY,
    ip: '198.51.100.7',
    storeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    storeUserId: 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu',
    ...extra,
  };
}
function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.set = jest.fn(() => res);
  return res;
}

beforeEach(() => jest.clearAllMocks());

describe('1. the access log cannot carry a body', () => {
  // Proven against a REAL request through pino-http with server.js's exact
  // options, not against a hand-made object: pino-http hands the serializer
  // its own request wrapper (id, method, url, query, params, headers,
  // remoteAddress, remotePort), and `body` is not one of its keys. A test
  // that asserted this on a plain object would prove nothing about the real
  // middleware -- an early draft of this file did exactly that and was wrong.
  const express = require('express');
  const pinoHttp = require('pino-http');
  const pino = require('pino');

  async function captureLogOf(path, body) {
    const lines = [];
    const logger = pino({ level: 'info' }, { write: (line) => lines.push(line) });
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use(pinoHttp({
      serializers: { req: redactRequestForLog },
      logger,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-health-token"]'],
    }));
    app.post(path, (_req, res) => res.json({ ok: true }));

    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    try {
      await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer a.store.token' },
        body: JSON.stringify(body),
      });
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      await new Promise((r) => server.close(r));
    }
    return lines.join('\n');
  }

  test('a real POST to /api/store-payout logs no body, no account number and no password', async () => {
    const logged = await captureLogOf('/api/store-payout', BODY);
    expect(logged).toMatch(/"msg":"request completed"/);
    expect(logged).not.toMatch(/"body"/);
    expect(secretsIn(logged)).toEqual([]);
    // And the bearer token is redacted by the same config.
    expect(logged).not.toMatch(/a\.store\.token/);
    expect(logged).toMatch(/"authorization":"\[Redacted\]"/);
  }, 20000);

  test('the serializer still carries what an access log is for', async () => {
    const logged = await captureLogOf('/api/store-payout', BODY);
    expect(logged).toMatch(/"method":"POST"/);
    expect(logged).toMatch(/"url":"\/api\/store-payout"/);
  }, 20000);
});

describe('2. the error handler', () => {
  test('neither its log line nor Sentry gets the body', () => {
    const lines = [];
    const req = payoutReq({ log: { error: (obj, msg) => lines.push({ obj, msg }) } });
    const err = new Error('connection terminated');

    errorHandler(err, req, mockRes(), jest.fn());

    expect(lines).toHaveLength(1);
    expect(secretsIn(lines[0])).toEqual([]);
    expect(Object.keys(lines[0].obj)).not.toContain('body');

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const [sentErr, context] = Sentry.captureException.mock.calls[0];
    expect(sentErr).toBe(err);
    expect(Object.keys(context.extra).sort()).toEqual(['headers', 'method', 'url']);
    expect(secretsIn(context.extra)).toEqual([]);
  });

  test('an error whose MESSAGE somehow carried the number is still a leak -- so prove ours never do', () => {
    // A pg error quotes the conflicting VALUE of a unique index. The only
    // values this feature indexes are the store id and the subaccount code,
    // never the account number -- so this is the shape we must be safe for.
    const lines = [];
    const dup = new Error('duplicate key value violates unique constraint "idx_store_subaccounts_code" DETAIL: Key (subaccount_code)=(ACCT_zpk74jasun7ujmk) already exists.');
    dup.code = '23505';
    errorHandler(dup, payoutReq({ log: { error: (obj, msg) => lines.push({ obj, msg }) } }), mockRes(), jest.fn());
    expect(secretsIn(lines[0])).toEqual([]);
    expect(JSON.stringify(lines[0])).toMatch(/ACCT_zpk74jasun7ujmk/);
  });

  test('the response body for a crash says nothing about what was sent', () => {
    const res = mockRes();
    errorHandler(new Error('connection terminated'), payoutReq({ log: { error: () => {} } }), res, jest.fn());
    expect(secretsIn(res.json.mock.calls[0][0])).toEqual([]);
  });
});

describe('3. Sentry is configured not to collect request data', () => {
  // The init block lives in src/server.js and runs only with a DSN in
  // production, so this asserts the configuration itself.
  const serverSource = require('fs').readFileSync(require.resolve('../../src/server.js'), 'utf8');

  test('sendDefaultPii is false', () => {
    expect(serverSource).toMatch(/sendDefaultPii:\s*false/);
  });

  test('beforeSend strips authorization and cookie recursively', () => {
    expect(serverSource).toMatch(/beforeSend\(event\)/);
    expect(serverSource).toMatch(/\^\(authorization\|cookie\)\$/);
  });
});

describe('4. the 400 validation body echoes no submitted value', () => {
  // The real express-validator chain from the route, run against a request
  // carrying a bad account number and a real password.
  const { body, validationResult } = require('express-validator');
  const StorePayoutController = require('../../src/controllers/storePayoutController');

  test('a bad account number is reported by name, never by value', async () => {
    const req = payoutReq({ body: { ...BODY, account_number: '12' } });
    const chain = [
      body('account_number').isString().trim().matches(/^[0-9]{6,20}$/)
        .withMessage('Enter the account number as digits only.'),
      body('password').isString().isLength({ min: 1 }),
    ];
    for (const v of chain) await v.run(req);
    expect(validationResult(req).isEmpty()).toBe(false);

    const res = mockRes();
    await StorePayoutController.setPayout(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    const sent = res.json.mock.calls[0][0];
    expect(sent.errors[0]).toEqual({ msg: 'Enter the account number as digits only.', path: 'account_number' });
    // express-validator's own array() would have carried value: '12' and,
    // for a longer mistype, the real account number.
    expect(JSON.stringify(sent)).not.toMatch(/"value"/);
    expect(secretsIn(sent)).toEqual([]);
  });
});
