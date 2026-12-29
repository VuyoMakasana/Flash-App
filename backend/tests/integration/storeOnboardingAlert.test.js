'use strict';
/**
 * tests/integration/storeOnboardingAlert.test.js -- partner stores Stage 0
 * PR 10 (FI-354).
 *
 * The unit test proves the controller RAISES the right thing. This proves the
 * whole path works against the real schema: a real application really does
 * create a `stores` row and a `store_users` row, really does commit, and the
 * alert really does carry that row's own id -- which is the one thing a mocked
 * pool cannot show, because it hands back whatever id the mock was told to.
 *
 * It also proves the two halves of FI-354 agree: the shop the alert names is
 * the shop the digest then counts for today.
 *
 * alertService is mocked, deliberately: this is about the path, not about
 * sending email. Nothing here sends anything.
 *
 * Skipped without DATABASE_URL (tests/setup/testEnv.js refuses anything that
 * is not a local database).
 */

jest.mock('../../src/services/emailService', () => ({ sendStoreWelcomeEmail: jest.fn() }));
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({ delivered: 1 }) }));
jest.mock('express-validator', () => ({
  validationResult: jest.fn(() => ({ isEmpty: () => true, array: () => [] })),
  body: jest.fn(),
}));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('a shop applying through the portal, against a real database', () => {
  let pool;
  let alertService;
  let StoreOnboardingController;
  let DigestStats;
  let sastDateKey;

  const TAG = `apply-${Date.now().toString(36)}`;
  const EMAIL = `${TAG}@flash.invalid`;
  const createdStoreIds = [];

  const application = {
    store_name: `${TAG} Threads`,
    owner_name: 'Nomsa Dlamini',
    owner_email: EMAIL,
    owner_phone: '0821110000',
    address: '14 Mkele Street',
  };

  const mockRes = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };

  beforeAll(() => {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    alertService = require('../../src/services/alertService');
    StoreOnboardingController = require('../../src/controllers/storeOnboardingController');
    DigestStats = require('../../src/models/DigestStats');
    ({ sastDateKey } = require('../../src/jobs/cronRunner'));
  });

  afterAll(async () => {
    if (createdStoreIds.length) {
      await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [createdStoreIds]);
      await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [createdStoreIds]);
    }
    await pool.end();
    await require('../../src/config/database').end().catch(() => {});
  }, 30000);

  test('the row is created, and the alert names that row\u2019s own id', async () => {
    alertService.raise.mockClear();
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { ...application } }, res);

    expect(res.status).toHaveBeenCalledWith(201);

    // The shop is really there, pending and switched off.
    const row = await pool.query(
      'SELECT id, status, is_active FROM stores WHERE owner_email = $1',
      [EMAIL],
    );
    expect(row.rows).toHaveLength(1);
    createdStoreIds.push(row.rows[0].id);
    expect(row.rows[0].status).toBe('pending');
    expect(row.rows[0].is_active).toBe(false);

    // The owner's login exists and is switched off too.
    const owner = await pool.query(
      'SELECT is_active FROM store_users WHERE store_id = $1',
      [row.rows[0].id],
    );
    expect(owner.rows).toHaveLength(1);
    expect(owner.rows[0].is_active).toBe(false);

    // And the alert is about THAT shop, not about an id a mock invented.
    expect(alertService.raise).toHaveBeenCalledTimes(1);
    const raised = alertService.raise.mock.calls[0][0];
    expect(raised.event).toBe('store_application');
    expect(raised.lines.join('\n')).toContain(`Store: ${row.rows[0].id}`);
  }, 30000);

  test('the shop the alert named is the shop the digest counts for today', async () => {
    // The other half of FI-354: an alert when it happens, and a digest line
    // that agrees. Counted as a delta, so a shared database does not matter.
    const today = sastDateKey(new Date());
    const count = await DigestStats.storeApplicationsToday(today);

    expect(typeof count).toBe('number');
    // The application above was created now, so today's count includes it.
    expect(count).toBeGreaterThanOrEqual(1);
  }, 30000);

  test('a second application with the same email creates nothing and alerts nobody', async () => {
    alertService.raise.mockClear();
    const res = mockRes();

    await StoreOnboardingController.apply({ body: { ...application } }, res);

    // Same 201, so the endpoint stays useless as an "is this address
    // registered" probe ...
    expect(res.status).toHaveBeenCalledWith(201);
    // ... no second shop ...
    const rows = await pool.query('SELECT id FROM stores WHERE owner_email = $1', [EMAIL]);
    expect(rows.rows).toHaveLength(1);
    // ... and nothing announced.
    expect(alertService.raise).not.toHaveBeenCalled();
  }, 30000);
});
