'use strict';
/**
 * tests/unit/storeApplicationAlert.test.js -- partner stores Stage 0 PR 10.
 *
 * FI-354: a shop that applied through the store portal alerted nobody.
 * storeOnboardingController.apply() created the `stores` row and the owner's
 * login, committed, and returned 201 in silence -- no raise(), and no direct
 * sender in the controller or in its router (both checked, per the rule the
 * withdrawn FI-351 left behind).
 *
 * What this file pins, as behaviour rather than as a restatement of the code:
 *
 *   - a real application raises exactly one store_application alert;
 *   - the duplicate-email 201 raises NOTHING, because no store was created --
 *     alerting there would announce a shop that does not exist AND would hand
 *     the "is this address registered" probe the endpoint is written to
 *     refuse to anyone who can see the founder's inbox;
 *   - a validation failure and a database failure raise nothing;
 *   - the body carries the store id and the admin link and NOT ONE of the five
 *     personal fields the application itself carries;
 *   - an alert that throws still leaves the applicant with their 201.
 *
 * DELIBERATELY NOT ADDED TO alertStageA2's FILE SWEEP. That sweep fails a
 * source file for READING a personal field at all, which is right for a
 * controller that only reports -- and wrong here: this controller's whole
 * job is to take a name, an email, a phone number and an address and save
 * them. The rule that matters is about what reaches the ALERT, so it is
 * asserted on the captured payload instead. Mutation-checked: putting the
 * shop's name, its owner and their address into the body fails this file.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/emailService', () => ({ sendStoreWelcomeEmail: jest.fn() }));
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({ delivered: 1 }) }));
jest.mock('express-validator', () => ({
  validationResult: jest.fn(() => ({ isEmpty: () => true, array: () => [] })),
  body: jest.fn(),
}));

const pool = require('../../src/config/database');
const alertService = require('../../src/services/alertService');
const { validationResult } = require('express-validator');
const StoreOnboardingController = require('../../src/controllers/storeOnboardingController');

const STORE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// Every personal field a real application carries. None of them may appear in
// an alert body (founder's condition, 2026-12-25).
const APPLICATION = {
  store_name: 'Kwazakhele Threads',
  owner_name: 'Nomsa Dlamini',
  owner_email: 'Nomsa.Dlamini@Example.com',
  owner_phone: '0821110000',
  address: '14 Mkele Street',
};

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function mockClient({ duplicate = false, blowUp = false } = {}) {
  const client = {
    query: jest.fn(async (sql) => {
      const text = String(sql);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };
      if (text.includes('INSERT INTO stores')) {
        if (blowUp) throw new Error('relation "stores" does not exist');
        return { rows: [{ id: STORE_ID, status: 'pending', is_active: false }] };
      }
      if (text.includes('INSERT INTO store_users')) {
        if (duplicate) {
          const err = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        return { rows: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);
  return client;
}

beforeEach(() => {
  jest.clearAllMocks();
  alertService.raise.mockResolvedValue({ delivered: 1 });
  validationResult.mockReturnValue({ isEmpty: () => true, array: () => [] });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a shop applies through the portal (FI-354)', () => {
  test('raises exactly one store_application alert', async () => {
    mockClient();
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(alertService.raise).toHaveBeenCalledTimes(1);
    expect(alertService.raise.mock.calls[0][0].event).toBe('store_application');
  });

  test('the body carries the store id and says nothing is live yet', async () => {
    mockClient();

    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, mockRes());

    const body = alertService.raise.mock.calls[0][0].lines.join('\n');
    expect(body).toContain(`Store: ${STORE_ID}`);
    expect(body).toContain('A new shop applied through the store portal.');
    expect(body).toMatch(/switched off/);
  });

  test('the body carries none of the five personal fields the application holds', async () => {
    mockClient();

    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, mockRes());

    const call = alertService.raise.mock.calls[0][0];
    // The whole payload, link and title included -- not only the lines.
    const payload = JSON.stringify(call);
    for (const personal of [
      APPLICATION.store_name,
      APPLICATION.owner_name,
      APPLICATION.owner_email,
      APPLICATION.owner_email.toLowerCase(),
      APPLICATION.owner_phone,
      APPLICATION.address,
    ]) {
      expect(payload).not.toContain(personal);
    }
    // And no stray address-shaped or phone-shaped text from anywhere else.
    expect(payload).not.toMatch(/@/);
    expect(payload).not.toMatch(/\b0\d{9}\b/);
  });

  test('the link points at the review screen for this store, in production', async () => {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      mockClient();
      await StoreOnboardingController.apply({ body: { ...APPLICATION } }, mockRes());
      expect(alertService.raise.mock.calls[0][0].link)
        .toBe(`https://api.flashdelivery.co.za/admin-panel/pages/storeReview?storeId=${STORE_ID}`);
    } finally {
      process.env.NODE_ENV = was;
    }
  });

  test('a duplicate email raises nothing, because no shop was created', async () => {
    const client = mockClient({ duplicate: true });
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, res);

    // The applicant still gets the indistinguishable 201 ...
    expect(res.status).toHaveBeenCalledWith(201);
    // ... the transaction was rolled back ...
    expect(client.query.mock.calls.some(([s]) => /ROLLBACK/.test(String(s)))).toBe(true);
    // ... and nothing was announced.
    expect(alertService.raise).not.toHaveBeenCalled();
  });

  test('a database failure raises nothing', async () => {
    mockClient({ blowUp: true });
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(alertService.raise).not.toHaveBeenCalled();
  });

  test('a missing required field raises nothing', async () => {
    mockClient();
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { store_name: 'Only a name' } }, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(alertService.raise).not.toHaveBeenCalled();
  });

  test('an alert that fails does not cost the applicant their application', async () => {
    mockClient();
    alertService.raise.mockRejectedValue(new Error('Resend API 401'));
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, res);
    // Let the rejected promise's .catch run before the assertions.
    await Promise.resolve();

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  test('the application is not held up waiting for the alert', async () => {
    mockClient();
    let settle;
    alertService.raise.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    const res = mockRes();

    // The alert never settles, and the applicant is answered anyway.
    await StoreOnboardingController.apply({ body: { ...APPLICATION } }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    settle({ delivered: 0 });
  });
});
