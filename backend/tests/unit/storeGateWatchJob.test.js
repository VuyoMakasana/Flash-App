'use strict';
/**
 * tests/unit/storeGateWatchJob.test.js
 *
 * Partner stores Stage 0 PR 8 -- the hourly watch on live partner stores.
 *
 * Hiding a store that stops meeting a gate is automatic and silent (it falls
 * out of the same clause every customer read already evaluates). Silent is
 * the SAFE failure but also an invisible one, so this job exists to say so.
 * What is asserted here is the saying-so, not the hiding:
 *
 *   - it does nothing at all while `partner_stores` is off (no partner store
 *     is visible to anyone, so none can be losing visibility);
 *   - it only watches stores Flash once signed off (a store still setting up
 *     is not "losing" anything, and alerting about it would make this noise);
 *   - a store that still passes every gate raises nothing;
 *   - the same store failing the same gates is reported ONCE a day, but a
 *     CHANGE in which gates fail is reported immediately;
 *   - the alert carries the order-of-business facts only -- store id and
 *     gate names. No owner name, no email, no phone, no address;
 *   - one store's failure never stops the others being checked, and a failed
 *     alert is not reported as a sent one.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn() }));
jest.mock('../../src/services/partnerStores', () => ({ partnerStoresLive: jest.fn() }));

const db = require('../../src/config/database');
const alertService = require('../../src/services/alertService');
const { partnerStoresLive } = require('../../src/services/partnerStores');
const storeGates = require('../../src/services/storeGates');
const { checkStoreGates, resetAnnounced, SUPPRESS_MS } = require('../../src/jobs/storeGateWatchJob');

const STORE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STORE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// gateStatusForStore's own row shape -- the job calls the real function, so
// what is mocked is the database underneath it, not the gate logic.
const gateRow = (id, over = {}) => ({
  id,
  is_flash_owned: false,
  gate_location: true,
  gate_payout: true,
  gate_agreement: true,
  gate_products: true,
  gate_test_order: true,
  active_products: 5,
  ...over,
});

/** The live-store list, then one gate row per store, in order. */
const answerWith = (liveIds, rows) => {
  db.query.mockResolvedValueOnce({ rows: liveIds.map((id) => ({ id })) });
  rows.forEach((row) => db.query.mockResolvedValueOnce({ rows: [row] }));
};

beforeEach(() => {
  jest.clearAllMocks();
  resetAnnounced();
  partnerStoresLive.mockResolvedValue(true);
});

test('while partner_stores is off it touches nothing', async () => {
  partnerStoresLive.mockResolvedValue(false);
  const result = await checkStoreGates();
  expect(result).toEqual({ checked: 0, alerted: [] });
  expect(db.query).not.toHaveBeenCalled();
  expect(alertService.raise).not.toHaveBeenCalled();
});

test('it only looks at approved, active, non-Flash stores that were signed off', async () => {
  answerWith([], []);
  await checkStoreGates();
  const [sql, params] = db.query.mock.calls[0];
  expect(sql).toMatch(/s\.status = 'approved'/);
  expect(sql).toMatch(/s\.is_active = true/);
  expect(sql).toMatch(/NOT COALESCE\(\(to_jsonb\(s\) ->> 'is_flash_owned'\)::boolean, true\)/);
  expect(sql).toMatch(/FROM admin_actions aa/);
  expect(params).toEqual([storeGates.ACTION_TEST_ORDER_VERIFIED]);
});

test('a store that still passes every gate raises nothing', async () => {
  answerWith([STORE_A], [gateRow(STORE_A)]);
  const result = await checkStoreGates();
  expect(result).toEqual({ checked: 1, alerted: [] });
  expect(alertService.raise).not.toHaveBeenCalled();
});

test('a store that has lost a gate is reported, in plain words and with no personal data', async () => {
  answerWith([STORE_A], [gateRow(STORE_A, { gate_payout: false })]);
  const result = await checkStoreGates();

  expect(result.alerted).toEqual([{ storeId: STORE_A, missing: ['payout'] }]);
  const alert = alertService.raise.mock.calls[0][0];
  expect(alert.event).toBe('store_gate_lost');
  expect(alert.lines[0]).toBe(`Store: ${STORE_A}`);
  expect(alert.lines[1]).toBe(`Now missing: ${storeGates.GATE_LABELS.payout}`);
  expect(alert.lines.join(' ')).toMatch(/Orders already placed with it are unaffected/);
  // Nothing that could identify a person: the whole alert is ids and labels.
  const text = JSON.stringify(alert);
  expect(text).not.toMatch(/@/);
  expect(text).not.toMatch(/\+?27\d{7,}/);
  expect(text).not.toMatch(/owner_|email|phone|address/i);
});

test('the same store failing the same gates is reported once a day, then again', async () => {
  answerWith([STORE_A], [gateRow(STORE_A, { gate_products: false })]);
  const first = await checkStoreGates({ now: 1_000_000 });
  expect(first.alerted).toHaveLength(1);

  answerWith([STORE_A], [gateRow(STORE_A, { gate_products: false })]);
  const soon = await checkStoreGates({ now: 1_000_000 + 60 * 60 * 1000 });
  expect(soon.alerted).toEqual([]);
  expect(alertService.raise).toHaveBeenCalledTimes(1);

  answerWith([STORE_A], [gateRow(STORE_A, { gate_products: false })]);
  const tomorrow = await checkStoreGates({ now: 1_000_000 + SUPPRESS_MS + 1 });
  expect(tomorrow.alerted).toHaveLength(1);
  expect(alertService.raise).toHaveBeenCalledTimes(2);
});

test('a CHANGE in which gates fail is reported straight away', async () => {
  answerWith([STORE_A], [gateRow(STORE_A, { gate_products: false })]);
  await checkStoreGates({ now: 2_000_000 });

  answerWith([STORE_A], [gateRow(STORE_A, { gate_products: false, gate_payout: false })]);
  const worse = await checkStoreGates({ now: 2_000_000 + 60 * 1000 });
  expect(worse.alerted).toEqual([{ storeId: STORE_A, missing: ['payout', 'products'] }]);
  expect(alertService.raise).toHaveBeenCalledTimes(2);
});

test('one store failing to be read does not stop the next one being checked', async () => {
  db.query.mockResolvedValueOnce({ rows: [{ id: STORE_A }, { id: STORE_B }] });
  db.query.mockRejectedValueOnce(new Error('connection terminated'));
  db.query.mockResolvedValueOnce({ rows: [gateRow(STORE_B, { gate_location: false })] });

  const result = await checkStoreGates();
  expect(result.checked).toBe(2);
  expect(result.alerted).toEqual([{ storeId: STORE_B, missing: ['location'] }]);
});

test('an alert that fails to send is not reported as sent', async () => {
  answerWith([STORE_A], [gateRow(STORE_A, { gate_agreement: false })]);
  alertService.raise.mockRejectedValueOnce(new Error('Resend is down'));
  const result = await checkStoreGates();
  expect(result.alerted).toEqual([]);
  expect(result.checked).toBe(1);
});
