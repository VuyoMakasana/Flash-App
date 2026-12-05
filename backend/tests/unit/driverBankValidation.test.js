'use strict';
/**
 * tests/unit/driverBankValidation.test.js
 *
 * FI-167 / FI-168: driver payout bank setup for South Africa.
 *
 *   - the bank lists ask Paystack for real ZA banks (currency=ZAR, perPage);
 *   - verification uses POST /bank/validate and FAILS CLOSED: only a complete
 *     pass returns a token, every other answer (no match, unknown shape,
 *     timeout, invalid JSON) does not, and nothing is written;
 *   - old app versions get a friendly 400, never a 500;
 *   - POST /bank/save only accepts what a signed verification token says;
 *   - per-driver limits: 5 an hour, 10 a day;
 *   - the ID / passport number never reaches a response, a log line (pino or
 *     console), the database, the token or Sentry.
 *
 * Runs on the real Express app. Paystack is never called: every test stubs
 * paystackService.request. Auth and the database are mocked.
 */
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));
jest.mock('../../src/socket/socketServer', () => jest.fn());
jest.mock('../../src/config/database', () => {
  const query = jest.fn(async () => ({ rows: [] }));
  return { query, connect: jest.fn(async () => ({ query, release: jest.fn() })), on: jest.fn(), end: jest.fn() };
});
jest.mock('../../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.userId = req.headers['x-user-id'];
    req.userRole = req.headers['x-user-role'];
    next();
  },
  requireRole: (...roles) => (req, res, next) => (roles.includes(req.userRole) ? next() : res.status(403).json({ error: 'forbidden' })),
  requireApprovedDriver: (_req, _res, next) => next(),
  authenticateStore: (_req, _res, next) => next(),
  requireStoreRole: () => (_req, _res, next) => next(),
  requireOwnStore: (_req, _res, next) => next(),
  requireStorePasswordCurrent: (_req, _res, next) => next(),
}));
// Every pino line (pino-http request logs included) goes into memory, at
// info level, so the tests can prove what is and isn't logged.
const mockLogLines = [];
jest.mock('../../src/config/logger', () => {
  const pino = jest.requireActual('pino');
  return pino({ level: 'info' }, { write: (line) => { mockLogLines.push(String(line)); } });
});
jest.mock('../../src/services/notificationService', () => ({
  ...jest.requireActual('../../src/services/notificationService'),
  sendPushNotification: jest.fn(() => Promise.resolve({ ok: true })),
  reportPushFailure: jest.fn(),
}));

const crypto = require('crypto');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pino = require('pino');
const pool = require('../../src/config/database');
const paystackService = require('../../src/services/paystackService');
const bankVerification = require('../../src/services/bankVerificationService');
const { REQUEST_LOG_REDACT } = require('../../src/config/logRedaction');
const { scrubSentryEvent } = require('../../src/config/sentryScrub');
const { bankVerifyHourlyLimiter, bankVerifyDailyLimiter } = require('../../src/middleware/rateLimiter');

// A valid South African ID number: 12 digits + the Luhn check digit.
function withLuhnDigit(base12) {
  for (let d = 0; d <= 9; d += 1) {
    if (bankVerification.passesLuhn(base12 + d)) return base12 + d;
  }
  throw new Error('no check digit');
}
const VALID_ID = withLuhnDigit('900101580908');
const BAD_LUHN_ID = VALID_ID.slice(0, 12) + String((Number(VALID_ID[12]) + 1) % 10);
const PASSPORT = 'A12345678';

const PASSING = {
  status: true,
  message: 'Personal Account Verification attempted',
  data: {
    accountAcceptsDebits: true,
    accountAcceptsCredits: true,
    accountHolderMatch: true,
    accountOpenForMoreThanThreeMonths: true,
    accountOpen: true,
    verified: true,
    verificationMessage: 'Account is verified successfully',
  },
};

const PASSWORD = 'correct-horse-battery';
let PASSWORD_HASH;
let app;

const newDriverId = () => crypto.randomUUID();
const driverHeaders = (id) => ({ 'x-user-role': 'driver', 'x-user-id': id });

function verifyBody(overrides = {}) {
  return {
    bank_code: '632005',
    account_number: '0123456789',
    account_type: 'personal',
    account_name: 'Ann Bron',
    document_type: 'identityNumber',
    document_number: VALID_ID,
    ...overrides,
  };
}

// Everything that could leak, as one string: pino lines, console calls,
// database calls.
let consoleSpies;
function everythingLogged() {
  const consoleText = consoleSpies.map((s) => s.mock.calls.map((c) => c.map(String).join(' ')).join('\n')).join('\n');
  const dbText = JSON.stringify(pool.query.mock.calls);
  return [mockLogLines.join('\n'), consoleText, dbText].join('\n');
}

beforeAll(async () => {
  process.env.RENDER = 'true';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-bank-validation';
  PASSWORD_HASH = await bcrypt.hash(PASSWORD, 4);
  app = require('../../src/server').createApp().app;
});
afterAll(() => { delete process.env.RENDER; });

beforeEach(() => {
  mockLogLines.length = 0;
  pool.query.mockReset();
  pool.query.mockImplementation(async () => ({ rows: [] }));
  jest.spyOn(paystackService, 'request').mockReset();
  consoleSpies = ['log', 'warn', 'error', 'info'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  consoleSpies.forEach((s) => s.mockRestore());
});

// ── Bank lists ──────────────────────────────────────────────────────────────
describe('bank lists (FI-167)', () => {
  test('the driver list asks Paystack for verification-enabled ZA banks', async () => {
    paystackService.request.mockResolvedValue({ status: true, data: [] });
    await paystackService.getBankList({ verificationOnly: true });
    expect(paystackService.request).toHaveBeenCalledWith('GET', '/bank?currency=ZAR&enabled_for_verification=true&perPage=100');
  });

  test('the store list (no options) asks for every ZA bank, no longer the invalid country=south_africa&per_page', async () => {
    paystackService.request.mockResolvedValue({ status: true, data: [] });
    await paystackService.getBankList();
    expect(paystackService.request).toHaveBeenCalledWith('GET', '/bank?currency=ZAR&perPage=100');
    const [, path] = paystackService.request.mock.calls[0];
    expect(path).not.toMatch(/south_africa|per_page/);
  });

  test('GET /api/drivers/bank/supported-banks returns real banks with their supported types, sorted; inactive banks and banks with no supported type are dropped', async () => {
    paystackService.request.mockResolvedValue({
      status: true,
      message: 'Banks retrieved',
      data: [
        { name: 'Capitec Bank Limited', code: '470010', active: true, is_deleted: false, supported_types: ['personal'] },
        { name: 'Absa Bank Limited, South Africa', code: '632005', active: true, is_deleted: false, supported_types: ['business', 'personal'] },
        { name: 'Closed Bank', code: '999999', active: false, is_deleted: false, supported_types: ['personal'] },
        { name: 'Deleted Bank', code: '888888', active: true, is_deleted: true, supported_types: ['personal'] },
        { name: 'No Types Bank', code: '777777', active: true, is_deleted: false },
        { name: 'Odd Types Bank', code: '666666', active: true, is_deleted: false, supported_types: ['savings'] },
        { name: 'Business Only Bank', code: '555555', active: true, is_deleted: false, supported_types: ['business'] },
      ],
    });
    const res = await request(app).get('/api/drivers/bank/supported-banks').set(driverHeaders(newDriverId()));
    expect(res.status).toBe(200);
    expect(res.body.banks).toEqual([
      // Personal accounts only for drivers (FI-172): Business is not offered.
      { name: 'Absa Bank Limited, South Africa', code: '632005', supported_types: ['personal'] },
      { name: 'Capitec Bank Limited', code: '470010', supported_types: ['personal'] },
      { name: 'No Types Bank', code: '777777', supported_types: ['personal'] },
      // 'Odd Types Bank' and 'Business Only Bank' don't list Personal, so they're left out.
    ]);
  });

  test.each([
    ['status false', { status: false, message: 'nope' }],
    ['data not an array', { status: true, data: null }],
  ])('a bad Paystack answer (%s) is a 502 with a plain message, not an empty list', async (_l, answer) => {
    paystackService.request.mockResolvedValue(answer);
    const res = await request(app).get('/api/drivers/bank/supported-banks').set(driverHeaders(newDriverId()));
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/bank list/i);
  });

  test('a Paystack timeout on the list is a 502, never a 500', async () => {
    paystackService.request.mockRejectedValue(new Error('Paystack API request timeout'));
    const res = await request(app).get('/api/drivers/bank/supported-banks').set(driverHeaders(newDriverId()));
    expect(res.status).toBe(502);
  });
});

// ── Input checks ────────────────────────────────────────────────────────────
describe('input checks', () => {
  test('SA ID: 13 digits with a valid Luhn check digit', () => {
    expect(bankVerification.isValidSaIdNumber(VALID_ID)).toBe(true);
    expect(bankVerification.isValidSaIdNumber(BAD_LUHN_ID)).toBe(false);
    expect(bankVerification.isValidSaIdNumber(VALID_ID.slice(1))).toBe(false);
    expect(bankVerification.isValidSaIdNumber(`${VALID_ID}0`)).toBe(false);
    expect(bankVerification.isValidSaIdNumber('12345abc90123')).toBe(false);
  });

  test('passport: 6 to 20 letters and digits', () => {
    expect(bankVerification.isValidPassportNumber('A12345678')).toBe(true);
    expect(bankVerification.isValidPassportNumber('A1234')).toBe(false);
    expect(bankVerification.isValidPassportNumber('A'.repeat(21))).toBe(false);
    expect(bankVerification.isValidPassportNumber('A1234-678')).toBe(false);
  });

  test.each([
    ['an ID that fails the Luhn check', { document_number: BAD_LUHN_ID }, /ID number isn't valid/],
    ['a 12-digit ID', { document_number: VALID_ID.slice(1) }, /ID number isn't valid/],
    ['a bad passport', { document_type: 'passportNumber', document_number: 'A1' }, /passport/i],
    ['letters in the account number', { account_number: '01234abc89' }, /digits/],
    ['a short account number', { account_number: '12345' }, /digits/],
    ['an unknown account type', { account_type: 'savings' }, /personal bank account/],
    ['a business account (deferred, FI-172)', { account_type: 'business' }, /personal bank accounts only for now/],
    ['no name', { account_name: ' ' }, /name/],
    ['a business registration number', { document_type: 'businessRegistrationNumber' }, /ID number or passport/],
    ['no bank', { bank_code: '' }, /bank/],
  ])('%s is a 400 before Paystack is called, and the ID is not echoed', async (_l, overrides, message) => {
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody(overrides));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_INPUT');
    expect(res.body.error).toMatch(message);
    expect(JSON.stringify(res.body)).not.toContain(VALID_ID);
    expect(JSON.stringify(res.body)).not.toContain(BAD_LUHN_ID);
    expect(paystackService.request).not.toHaveBeenCalled();
  });

  test('spaces in the ID and a lower-case passport are normalised before the call', async () => {
    paystackService.request.mockResolvedValue(PASSING);
    const spaced = `${VALID_ID.slice(0, 6)} ${VALID_ID.slice(6)}`;
    let res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody({ document_number: spaced }));
    expect(res.status).toBe(200);
    expect(paystackService.request.mock.calls[0][2].document_number).toBe(VALID_ID);
    res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId()))
      .send(verifyBody({ document_type: 'passportNumber', document_number: 'a12345678' }));
    expect(res.status).toBe(200);
    expect(paystackService.request.mock.calls[1][2].document_number).toBe(PASSPORT);
  });
});

// ── Old app versions ────────────────────────────────────────────────────────
describe('old app versions (account_number + bank_code only)', () => {
  test('POST /bank/verify is a 400 asking to update the app, never a 500, and Paystack is not called', async () => {
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId()))
      .send({ account_number: '0123456789', bank_code: '632005' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('APP_UPDATE_REQUIRED');
    expect(res.body.error).toMatch(/update the Flash Driver app/);
    expect(paystackService.request).not.toHaveBeenCalled();
  });

  test('POST /bank/save without a verification token is the same 400, and nothing is written', async () => {
    const res = await request(app).post('/api/drivers/bank/save').set(driverHeaders(newDriverId()))
      .send({ account_number: '0123456789', bank_code: '632005', account_name: 'Anyone', password: PASSWORD });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('APP_UPDATE_REQUIRED');
    expect(paystackService.request).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });
});

// ── Verify: success and every failure shape ────────────────────────────────
describe('POST /api/drivers/bank/verify (FI-168)', () => {
  test('a complete pass calls /bank/validate with the SA body and returns a token, not the ID', async () => {
    paystackService.request.mockResolvedValue(PASSING);
    const driverId = newDriverId();
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(driverId)).send(verifyBody());
    expect(res.status).toBe(200);
    expect(paystackService.request).toHaveBeenCalledWith('POST', '/bank/validate', {
      bank_code: '632005',
      country_code: 'ZA',
      account_number: '0123456789',
      account_name: 'Ann Bron',
      account_type: 'personal',
      document_type: 'identityNumber',
      document_number: VALID_ID,
    }, { timeoutMs: 15000 });
    expect(res.body).toMatchObject({ verified: true, account_name: 'Ann Bron', account_type: 'personal', expires_in: 900 });
    expect(typeof res.body.verification_token).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain(VALID_ID);
    // The token carries the confirmed account, not the ID.
    const decoded = jwt.decode(res.body.verification_token);
    expect(JSON.stringify(decoded)).not.toContain(VALID_ID);
    expect(decoded).toMatchObject({ sub: driverId, bank_code: '632005', account_number: '0123456789', account_name: 'Ann Bron' });
    // Verify writes nothing.
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('the verification token can never pass as a login token (signed with a derived key, not JWT_SECRET)', async () => {
    const token = bankVerification.signVerificationToken({
      driverId: newDriverId(), bankCode: '632005', accountNumber: '0123456789', accountName: 'Ann Bron', accountType: 'personal',
    });
    expect(() => jwt.verify(token, process.env.JWT_SECRET)).toThrow();
  });

  const notPassing = (patch) => ({ ...PASSING, data: { ...PASSING.data, ...patch } });
  test.each([
    ['verified false', notPassing({ verified: false }), 422],
    ['name does not match', notPassing({ accountHolderMatch: false }), 422],
    ['account closed', notPassing({ accountOpen: false }), 422],
    ['account does not accept credits', notPassing({ accountAcceptsCredits: false }), 422],
    ['accountAcceptsCredits missing', notPassing({ accountAcceptsCredits: undefined }), 422],
    ['verified as a string "true"', notPassing({ verified: 'true' }), 422],
    ['status false', { status: false, message: 'Bank code is invalid' }, 422],
    ['status true, no data', { status: true, message: 'Verification attempted' }, 422],
    ['data is a string', { status: true, data: 'verified' }, 422],
    ['an empty object', {}, 422],
    ['null', null, 422],
  ])('fails closed: %s → no token, nothing written', async (_l, answer, status) => {
    paystackService.request.mockResolvedValue(answer);
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody());
    expect(res.status).toBe(status);
    expect(res.body.code).toBe('NOT_VERIFIED');
    expect(res.body.verification_token).toBeUndefined();
    expect(res.body.verified).toBeUndefined();
    expect(pool.query).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(VALID_ID);
  });

  test.each([
    ['a timeout', new Error('Paystack API request timeout')],
    ['a non-JSON 5xx answer', new Error('Invalid Paystack response')],
    ['a network error', Object.assign(new Error('getaddrinfo ENOTFOUND api.paystack.co'), { code: 'ENOTFOUND' })],
  ])('fails closed: %s → 503 "try again", no token, nothing written', async (_l, err) => {
    paystackService.request.mockRejectedValue(err);
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PROVIDER_UNAVAILABLE');
    expect(res.body.verification_token).toBeUndefined();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('even if Paystack echoes the ID back in an error, it is not logged or returned', async () => {
    paystackService.request.mockResolvedValue({ status: false, message: `Document ${VALID_ID} could not be checked` });
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody());
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toContain(VALID_ID);
    expect(everythingLogged()).not.toContain(VALID_ID);
    paystackService.request.mockRejectedValue(new Error(`timeout for ${PASSPORT}`));
    const res2 = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId()))
      .send(verifyBody({ document_type: 'passportNumber', document_number: PASSPORT }));
    expect(res2.status).toBe(503);
    expect(everythingLogged()).not.toContain(PASSPORT);
  });
});

// ── Save ────────────────────────────────────────────────────────────────────
describe('POST /api/drivers/bank/save uses only what Paystack confirmed', () => {
  function mockDriverRow(driverId) {
    pool.query.mockImplementation(async (sql) => {
      if (/FROM drivers WHERE id/.test(String(sql))) {
        return { rows: [{ id: driverId, password_hash: PASSWORD_HASH, push_token: null }] };
      }
      return { rows: [] };
    });
  }

  async function verifiedToken(driverId, overrides = {}) {
    paystackService.request.mockResolvedValueOnce(PASSING);
    const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(driverId)).send(verifyBody(overrides));
    expect(res.status).toBe(200);
    return res.body.verification_token;
  }

  test('saves the token\'s account and name as a basa recipient; body values are ignored; no ID anywhere', async () => {
    const driverId = newDriverId();
    const token = await verifiedToken(driverId);
    mockDriverRow(driverId);
    paystackService.request.mockResolvedValueOnce({ status: true, data: { recipient_code: 'RCP_test123' } });
    const res = await request(app).post('/api/drivers/bank/save').set(driverHeaders(driverId)).send({
      verification_token: token,
      password: PASSWORD,
      // An attacker-supplied body must not change what is saved.
      account_number: '9999999999',
      bank_code: '000000',
      account_name: 'Somebody Else',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ success: true, recipient_code: 'RCP_test123', account_name: 'Ann Bron' });
    const recipientCall = paystackService.request.mock.calls.find(([, path]) => path === '/transferrecipient');
    expect(recipientCall[2]).toMatchObject({ type: 'basa', name: 'Ann Bron', account_number: '0123456789', bank_code: '632005', currency: 'ZAR' });
    const insert = pool.query.mock.calls.find(([sql]) => /INSERT INTO transfer_recipients/.test(String(sql)));
    expect(insert[1]).toEqual([driverId, 'RCP_test123', '0123456789', '632005', 'Ann Bron']);
    expect(everythingLogged()).not.toContain(VALID_ID);
    expect(JSON.stringify(paystackService.request.mock.calls.filter(([, p]) => p !== '/bank/validate'))).not.toContain(VALID_ID);
  });

  test('the password is still required, and a wrong one saves nothing', async () => {
    const driverId = newDriverId();
    const token = await verifiedToken(driverId);
    mockDriverRow(driverId);
    let res = await request(app).post('/api/drivers/bank/save').set(driverHeaders(driverId)).send({ verification_token: token });
    expect(res.status).toBe(400);
    res = await request(app).post('/api/drivers/bank/save').set(driverHeaders(driverId)).send({ verification_token: token, password: 'wrong' });
    // 403, not 401: the app treats a 401 as an expired login and signs out (FI-170).
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INCORRECT_PASSWORD');
    expect(paystackService.request.mock.calls.some(([, p]) => p === '/transferrecipient')).toBe(false);
    expect(pool.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(String(sql)))).toBe(false);
  });

  test.each([
    ['another driver\'s token', async () => verifiedToken(newDriverId())],
    ['a tampered token', async (id) => { const t = await verifiedToken(id); return `${t.slice(0, -3)}abc`; }],
    ['an expired token', async (id) => jwt.sign(
      { typ: 'driver_bank_verification', bank_code: '632005', account_number: '0123456789', account_name: 'Ann Bron', account_type: 'personal' },
      crypto.createHmac('sha256', process.env.JWT_SECRET).update('flash:driver-bank-verification:v1').digest(),
      { algorithm: 'HS256', audience: 'flash:driver-bank-save', subject: id, expiresIn: -10 },
    )],
    ['a login-style token signed with JWT_SECRET', async (id) => jwt.sign(
      { typ: 'driver_bank_verification', bank_code: '632005', account_number: '0123456789', account_name: 'Ann Bron', account_type: 'personal' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', audience: 'flash:driver-bank-save', subject: id, expiresIn: 600 },
    )],
  ])('%s is refused with "check again", and nothing is saved', async (_l, makeToken) => {
    const driverId = newDriverId();
    const token = await makeToken(driverId);
    mockDriverRow(driverId);
    paystackService.request.mockClear();
    const res = await request(app).post('/api/drivers/bank/save').set(driverHeaders(driverId)).send({ verification_token: token, password: PASSWORD });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VERIFICATION_EXPIRED');
    expect(paystackService.request).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });
});

// ── Rate limits ─────────────────────────────────────────────────────────────
describe('per-driver limits on /bank/verify', () => {
  const send = (driverId) => request(app).post('/api/drivers/bank/verify').set(driverHeaders(driverId)).send(verifyBody());

  test('5 checks an hour: the 6th is a 429 with a clear message; another driver is unaffected', async () => {
    paystackService.request.mockResolvedValue(notPassingHelper());
    const driverId = newDriverId();
    for (let i = 0; i < 5; i += 1) {
      expect((await send(driverId)).status).toBe(422);
    }
    const blocked = await send(driverId);
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(blocked.body.error).toMatch(/too many times/);
    expect(paystackService.request).toHaveBeenCalledTimes(5);
    expect((await send(newDriverId())).status).toBe(422);
  });

  test('10 checks a day, even across hours', async () => {
    paystackService.request.mockResolvedValue(notPassingHelper());
    const driverId = newDriverId();
    for (let hour = 0; hour < 2; hour += 1) {
      for (let i = 0; i < 5; i += 1) {
        expect((await send(driverId)).status).toBe(422);
      }
      // Simulate the hourly window passing.
      await bankVerifyHourlyLimiter.resetKey(`bank-verify-hour:${driverId}`);
    }
    const blocked = await send(driverId);
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(paystackService.request).toHaveBeenCalledTimes(10);
    await bankVerifyDailyLimiter.resetKey(`bank-verify-day:${driverId}`);
  });

  test('requests refused by the input checks do not use up the limit', async () => {
    const driverId = newDriverId();
    for (let i = 0; i < 8; i += 1) {
      expect((await request(app).post('/api/drivers/bank/verify').set(driverHeaders(driverId)).send(verifyBody({ document_number: BAD_LUHN_ID }))).status).toBe(400);
    }
    paystackService.request.mockResolvedValue(PASSING);
    expect((await send(driverId)).status).toBe(200);
  });

  function notPassingHelper() {
    return { ...PASSING, data: { ...PASSING.data, accountHolderMatch: false } };
  }
});

// ── Logs and Sentry ─────────────────────────────────────────────────────────
describe('the ID / passport number never reaches logs or Sentry', () => {
  test('pino-http request logs for a verify call do not contain it', async () => {
    paystackService.request.mockResolvedValue(PASSING);
    await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody());
    expect(mockLogLines.some((l) => l.includes('/api/drivers/bank/verify'))).toBe(true);
    expect(mockLogLines.join('\n')).not.toContain(VALID_ID);
  });

  test('the request-log redact list removes it even if a body is logged', () => {
    const lines = [];
    const log = pino({ redact: REQUEST_LOG_REDACT }, { write: (l) => lines.push(l) });
    log.info({ req: { body: { document_number: VALID_ID, id_number: VALID_ID } } }, 'req');
    log.info({ body: { document_number: VALID_ID } }, 'body');
    log.info({ input: { document_number: PASSPORT } }, 'nested');
    expect(lines.join('\n')).not.toContain(VALID_ID);
    expect(lines.join('\n')).not.toContain(PASSPORT);
  });

  test('the Sentry scrub removes it from request data, extra and contexts', () => {
    const event = scrubSentryEvent({
      request: { data: { document_number: VALID_ID, account_number: '0123456789' }, headers: { authorization: 'Bearer x' } },
      extra: { body: { idNumber: VALID_ID }, documentNumber: VALID_ID },
      contexts: { input: { id_number: VALID_ID } },
    });
    expect(JSON.stringify(event)).not.toContain(VALID_ID);
    expect(JSON.stringify(event)).not.toContain('Bearer x');
    expect(event.request.data.account_number).toBe('0123456789');
    const raw = scrubSentryEvent({ request: { data: `{"document_number":"${VALID_ID}"}` } });
    expect(JSON.stringify(raw)).not.toContain(VALID_ID);
  });

  test('scrubDocument removes the number and any 13-digit run', () => {
    expect(bankVerification.scrubDocument(`bad ${PASSPORT} and ${VALID_ID}`, PASSPORT)).toBe('bad [REDACTED] and [REDACTED]');
  });
});

// ── Paystack timeout for /bank/validate ─────────────────────────────────────
describe('the /bank/validate call times out at 15 s, other Paystack calls stay at 30 s', () => {
  const https = require('https');
  const { EventEmitter } = require('events');

  // A fake https.request that records the timeout it was given and answers
  // with a small JSON body. No network.
  function stubHttps() {
    const timeouts = [];
    const spy = jest.spyOn(https, 'request').mockImplementation((_opts, onResponse) => {
      const req = new EventEmitter();
      req.setTimeout = (ms) => { timeouts.push(ms); };
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter();
        onResponse(res);
        res.emit('data', '{"status":true,"data":{}}');
        res.emit('end');
      };
      return req;
    });
    return { timeouts, spy };
  }

  beforeEach(() => {
    // Use the real request() for these tests (the file's beforeEach stubs it).
    paystackService.request.mockRestore();
  });

  test('validateBankAccount uses 15000 ms; getBankList and createTransferRecipient keep 30000 ms', async () => {
    const { timeouts, spy } = stubHttps();
    try {
      await paystackService.validateBankAccount({
        bankCode: '632005', accountNumber: '0123456789', accountName: 'Ann Bron',
        accountType: 'personal', documentType: 'identityNumber', documentNumber: VALID_ID,
      });
      await paystackService.getBankList({ verificationOnly: true });
      await paystackService.createTransferRecipient({ name: 'Ann Bron', accountNumber: '0123456789', bankCode: '632005' });
      expect(timeouts).toEqual([15000, 30000, 30000]);
      expect(spy.mock.calls[0][0]).toMatchObject({ method: 'POST', path: '/bank/validate' });
    } finally {
      spy.mockRestore();
    }
  });

  test('15 s is shorter than the driver app request timeout (20 s)', () => {
    const fs = require('fs');
    const path = require('path');
    const apiSource = fs.readFileSync(path.resolve(__dirname, '../../../flash-driver-app/services/api.js'), 'utf8');
    const match = apiSource.match(/REQUEST_TIMEOUT_MS\s*=\s*([\d_]+)/);
    expect(match).not.toBeNull();
    expect(15000).toBeLessThan(Number(match[1].replace(/_/g, '')));
  });

  test('a validate call that hits the timeout is a 503 "try again", with no token', async () => {
    const spy = jest.spyOn(https, 'request').mockImplementation(() => {
      const req = new EventEmitter();
      req.setTimeout = () => { setImmediate(() => req.emit('timeout')); };
      req.write = () => {};
      req.destroy = () => {};
      req.end = () => {};
      return req;
    });
    try {
      const res = await request(app).post('/api/drivers/bank/verify').set(driverHeaders(newDriverId())).send(verifyBody());
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PROVIDER_UNAVAILABLE');
      expect(res.body.verification_token).toBeUndefined();
      expect(pool.query).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
