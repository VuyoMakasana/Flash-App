'use strict';
/**
 * tests/unit/cashOtpCheck.test.js
 *
 * FI-292: cashOtpService.checkOtpInTransaction, the delivery-code check that
 * runs inside the confirm's own transaction. It returns what happened instead
 * of throwing, so a wrong try can be COMMITTED (before, it threw and the
 * caller's rollback erased the count, which therefore stayed 0 forever).
 * The real end-to-end proof is tests/integration/cardDeliveryCode.test.js.
 */

jest.mock('../../src/config/database');

const db = require('../../src/config/database');
const cashOtpService = require('../../src/services/cashOtpService');

const ORDER_ID = '0d3c1a2b-1111-4222-8333-444455556666';

// A real code and its real hash, from generateOtp itself (hashOtp is private).
async function realCode() {
  db.query.mockResolvedValueOnce({ rows: [{ id: ORDER_ID, cash_otp_expires_at: new Date() }] });
  const { otp } = await cashOtpService.generateOtp(ORDER_ID);
  const [, params] = db.query.mock.calls[db.query.mock.calls.length - 1];
  return { otp, hash: params[1] };
}

function clientWithRow(row) {
  return { query: jest.fn().mockResolvedValueOnce({ rows: row ? [row] : [] }).mockResolvedValue({ rows: [] }) };
}
const future = () => new Date(Date.now() + 5 * 60 * 1000);
const wrongFor = (otp) => (otp === '123456' ? '654321' : '123456');

beforeAll(() => jest.spyOn(console, 'warn').mockImplementation(() => {})); // dev-secret warning
beforeEach(() => jest.clearAllMocks());

test('MAX_ATTEMPTS is 5', () => {
  expect(cashOtpService.MAX_ATTEMPTS).toBe(5);
});

test('right code: valid, the code is cleared (one use), nothing is committed here', async () => {
  const { otp, hash } = await realCode();
  const client = clientWithRow({ cash_otp_hash: hash, cash_otp_expires_at: future(), cash_otp_attempts: 2 });
  await expect(cashOtpService.checkOtpInTransaction(client, ORDER_ID, otp)).resolves.toEqual({ status: 'valid' });
  const sql = client.query.mock.calls.map((c) => c[0]);
  expect(sql[1]).toMatch(/cash_otp_hash = NULL/);
  expect(sql[1]).toMatch(/cash_otp_attempts = 0/);
  expect(sql.join(' ')).not.toMatch(/BEGIN|COMMIT|ROLLBACK/);
});

test('wrong code: one try counted, triesLeft returned, code kept, nothing thrown', async () => {
  const { otp, hash } = await realCode();
  const client = clientWithRow({ cash_otp_hash: hash, cash_otp_expires_at: future(), cash_otp_attempts: 0 });
  await expect(cashOtpService.checkOtpInTransaction(client, ORDER_ID, wrongFor(otp)))
    .resolves.toEqual({ status: 'wrong', triesLeft: 4, cancelled: false });
  const [sql, params] = client.query.mock.calls[1];
  expect(sql).toMatch(/cash_otp_attempts = \$2/);
  expect(sql).not.toMatch(/cash_otp_hash = NULL/);
  expect(params).toEqual([ORDER_ID, 1]);
});

test('the 5th wrong code cancels the code (cleared) and reports cancelled', async () => {
  const { otp, hash } = await realCode();
  const client = clientWithRow({ cash_otp_hash: hash, cash_otp_expires_at: future(), cash_otp_attempts: 4 });
  await expect(cashOtpService.checkOtpInTransaction(client, ORDER_ID, wrongFor(otp)))
    .resolves.toEqual({ status: 'wrong', triesLeft: 0, cancelled: true });
  const [sql, params] = client.query.mock.calls[1];
  expect(sql).toMatch(/cash_otp_hash = NULL/);
  expect(sql).toMatch(/cash_otp_plain = NULL/);
  expect(params).toEqual([ORDER_ID, 5]);
});

test('no code, a cancelled code, or an order with no row: missing, nothing written', async () => {
  for (const row of [
    null,
    { cash_otp_hash: null, cash_otp_expires_at: null, cash_otp_attempts: 5 },
    { cash_otp_hash: 'ab', cash_otp_expires_at: future(), cash_otp_attempts: 5 },
  ]) {
    const client = clientWithRow(row);
    await expect(cashOtpService.checkOtpInTransaction(client, ORDER_ID, '123456')).resolves.toEqual({ status: 'missing' });
    expect(client.query).toHaveBeenCalledTimes(1);
  }
});

test('expired code: expired, nothing written, even when the code is right', async () => {
  const { otp, hash } = await realCode();
  const client = clientWithRow({ cash_otp_hash: hash, cash_otp_expires_at: new Date(Date.now() - 1000), cash_otp_attempts: 0 });
  await expect(cashOtpService.checkOtpInTransaction(client, ORDER_ID, otp)).resolves.toEqual({ status: 'expired' });
  expect(client.query).toHaveBeenCalledTimes(1);
});

test('the read does not lock again (the caller already holds the row lock)', async () => {
  const client = clientWithRow(null);
  await cashOtpService.checkOtpInTransaction(client, ORDER_ID, '123456');
  expect(client.query.mock.calls[0][0]).not.toMatch(/FOR UPDATE/);
});
