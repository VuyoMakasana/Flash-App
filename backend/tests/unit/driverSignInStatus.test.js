'use strict';
/**
 * tests/unit/driverSignInStatus.test.js
 *
 * FI-025 (#54), founder decision 2026-12-03: a driver who is still onboarding
 * (pending_documents, documents_submitted, under_review) gets the normal
 * token pair on every sign-in path (email + password, Google, Apple), with
 * their status in the response, so the app can take them to onboarding.
 * Rejected and suspended drivers are still refused with no tokens. Approved
 * drivers are unchanged. Order, earnings, wallet and online routes stay behind
 * requireApprovedDriver (tested at the bottom: a pending driver's token is
 * refused there, because the status is read from the database every time).
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/googleAuthService', () => ({ verifyGoogleToken: jest.fn() }));
jest.mock('../../src/services/appleAuthService', () => ({ verifyAppleToken: jest.fn() }));
jest.mock('../../src/services/emailService', () => ({
  sendPasswordResetEmail: jest.fn(), sendEmailVerificationEmail: jest.fn(),
}));
jest.mock('../../src/middleware/requireFeature', () => ({
  featureIsOn: jest.fn().mockResolvedValue(true),
  refuseFeature: jest.fn(),
}));
jest.mock('../../src/models/Driver', () => ({ verifyPassword: jest.fn() }));

const pool = require('../../src/config/database');
const { verifyGoogleToken } = require('../../src/services/googleAuthService');
const { verifyAppleToken } = require('../../src/services/appleAuthService');
const Driver = require('../../src/models/Driver');
const AuthController = require('../../src/controllers/authController');
const { requireApprovedDriver } = require('../../src/middleware/auth');

function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  r.set = jest.fn(() => r);
  return r;
}

function driverRow(status) {
  return { id: `drv-${status}`, email: `${status}@example.test`, password_hash: 'secret-hash', status, google_id: 'g-1', apple_id: 'a-1' };
}

// Google / Apple: the provider id finds this driver.
function dbWith(driver) {
  pool.query = jest.fn(async (sql) => {
    const s = String(sql);
    if (/FROM drivers WHERE (google_id|apple_id) = \$1/.test(s)) return { rows: driver ? [{ ...driver }] : [] };
    if (/INSERT INTO refresh_tokens/.test(s)) return { rows: [] };
    return { rows: [] };
  });
}
const tokenIssued = () => pool.query.mock.calls.some(([s]) => /INSERT INTO refresh_tokens/.test(String(s)));

const PATHS = {
  'email + password': async (driver) => {
    const { password_hash, ...safe } = driver;
    Driver.verifyPassword.mockResolvedValue(safe);
    dbWith(null);
    const r = res();
    await AuthController.loginDriver({ body: { email: driver.email, password: 'pw' } }, r);
    return r;
  },
  Google: async (driver) => {
    dbWith(driver);
    verifyGoogleToken.mockResolvedValue({ sub: 'g-1', email: driver.email, emailVerified: true });
    const r = res();
    await AuthController.googleSignInDriver({ body: { idToken: 't' } }, r);
    return r;
  },
  Apple: async (driver) => {
    dbWith(driver);
    verifyAppleToken.mockResolvedValue({ sub: 'a-1', email: driver.email, emailVerified: true });
    const r = res();
    await AuthController.appleSignInDriver({ body: { identityToken: 't' } }, r);
    return r;
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-unit-tests-only-000000';
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const NEXT_STEP = {
  pending_documents: 'upload_documents',
  documents_submitted: 'await_review',
  under_review: 'await_review',
};

describe.each(Object.keys(PATHS))('%s sign-in', (path) => {
  test.each(Object.keys(NEXT_STEP))('%s: signed in with the token pair, status and next step in the response', async (status) => {
    const r = await PATHS[path](driverRow(status));
    expect(r.status).not.toHaveBeenCalledWith(403);
    const body = r.json.mock.calls[0][0];
    expect(body).toEqual(expect.objectContaining({
      token: expect.any(String), refreshToken: expect.any(String), status, nextStep: NEXT_STEP[status],
    }));
    expect(body.driver.status).toBe(status);
    expect(body.driver.password_hash).toBeUndefined();
    expect(tokenIssued()).toBe(true);
  });

  test('approved: signed in as before (status in the response, no next step)', async () => {
    const r = await PATHS[path](driverRow('approved'));
    const body = r.json.mock.calls[0][0];
    expect(body).toEqual(expect.objectContaining({ token: expect.any(String), refreshToken: expect.any(String), status: 'approved' }));
    expect(body.nextStep).toBeUndefined();
  });

  test.each([
    ['rejected', /not approved/i],
    ['suspended', /suspended/i],
  ])('%s: refused with 403 and no tokens', async (status, msg) => {
    const r = await PATHS[path](driverRow(status));
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json).toHaveBeenCalledWith({ error: expect.stringMatching(msg), status });
    expect(r.json.mock.calls[0][0].token).toBeUndefined();
    expect(tokenIssued()).toBe(false);
  });

  test('an unknown status: refused (only the four listed statuses may sign in)', async () => {
    const r = await PATHS[path](driverRow('some_new_status'));
    expect(r.status).toHaveBeenCalledWith(403);
    expect(tokenIssued()).toBe(false);
  });
});

describe('requireApprovedDriver still gates a signed-in onboarding driver', () => {
  test.each(Object.keys(NEXT_STEP))('%s: refused (403) on an approved-only route; approved passes', async (status) => {
    pool.query = jest.fn().mockResolvedValue({ rows: [{ status }] });
    const r = res();
    const next = jest.fn();
    await requireApprovedDriver({ userId: 'd1' }, r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);

    pool.query = jest.fn().mockResolvedValue({ rows: [{ status: 'approved' }] });
    const next2 = jest.fn();
    await requireApprovedDriver({ userId: 'd1' }, res(), next2);
    expect(next2).toHaveBeenCalled();
  });
});
