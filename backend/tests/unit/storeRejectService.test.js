'use strict';

/**
 * What StoreOnboardingService.reject() reports back -- Stage 0 PR 9.
 *
 * The admin notice is built from `result.emailed`, so these four outcomes are
 * what the founder actually reads after rejecting an application. Getting this
 * wrong would mean the panel claiming an applicant was told when they weren't.
 *
 * emailService is replaced with a MODULE MOCK rather than a spy:
 * storeOnboardingService destructures its functions at require time, so a spy
 * installed on the exports afterwards would never be seen by it -- a test that
 * passed while proving nothing.
 */

jest.mock('../../src/services/emailService', () => ({
  sendStoreWelcomeEmail: jest.fn().mockResolvedValue({ messageId: 'x' }),
  sendStoreApplicationRejectedEmail: jest.fn().mockResolvedValue({ messageId: 'y' }),
  // The REAL redactEmails (FI-401), so the log guard below proves the
  // redaction that ships rather than a copy of its regex.
  redactEmails: jest.requireActual('../../src/services/emailService').redactEmails,
}));

const emailService = require('../../src/services/emailService');
const Store = require('../../src/models/Store');
const StoreOnboardingService = require('../../src/services/storeOnboardingService');

describe('rejecting an application', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });

  test('a store that is not awaiting review is refused, and nothing is sent', async () => {
    jest.spyOn(Store, 'reject').mockResolvedValue(null);

    const result = await StoreOnboardingService.reject('s1', 'a1', 'because');

    expect(result).toEqual({ ok: false, reason: 'not_pending' });
    expect(emailService.sendStoreApplicationRejectedEmail).not.toHaveBeenCalled();
  });

  test('no owner_email on file: reported as no_address, not as a failure', async () => {
    // stores.owner_email is NULLABLE and is NULL in production for Flash
    // Closet, so this is an ordinary outcome, not an error.
    jest.spyOn(Store, 'reject').mockResolvedValue({
      id: 's1', owner_email: null, owner_name: 'Thandi',
    });

    const result = await StoreOnboardingService.reject('s1', 'a1', 'because');

    expect(result.ok).toBe(true);
    expect(result.emailed).toBe('no_address');
    expect(emailService.sendStoreApplicationRejectedEmail).not.toHaveBeenCalled();
  });

  test('a mail failure does NOT undo the rejection', async () => {
    jest.spyOn(Store, 'reject').mockResolvedValue({
      id: 's1', owner_email: 'a@b.test', owner_name: 'Thandi',
    });
    emailService.sendStoreApplicationRejectedEmail.mockRejectedValueOnce(new Error('smtp down'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await StoreOnboardingService.reject('s1', 'a1', 'because');

    // The decision stands. The panel is told the email did not go out.
    expect(result.ok).toBe(true);
    expect(result.emailed).toBe('failed');
    quiet.mockRestore();
  });

  // FI-401, the rejection half: this line already logged the store id only,
  // but it interpolated the provider's message verbatim -- and the provider
  // quotes the address it rejected. Both log lines in this file are redacted.
  test('a failing rejection email never writes the address to the logs', async () => {
    const address = 'nomsa.dlamini@example.com';
    jest.spyOn(Store, 'reject').mockResolvedValue({
      id: 's1', owner_email: address, owner_name: 'Thandi',
    });
    emailService.sendStoreApplicationRejectedEmail.mockRejectedValueOnce(
      new Error(`The recipient ${address} is on the suppression list`),
    );
    const calls = [];
    const spy = jest.spyOn(console, 'error').mockImplementation((...args) => { calls.push(args); });

    const result = await StoreOnboardingService.reject('s1', 'a1', 'because');

    const text = calls.map((args) => args.map((a) => String(a)).join(' ')).join('\n');
    spy.mockRestore();

    expect(result.emailed).toBe('failed');
    expect(text).toContain('s1');
    expect(text).not.toContain(address);
    expect(text).not.toMatch(/@/);
    expect(text).toContain('[address]');
    expect(text).toContain('suppression list');
  });

  test('the happy path reports sent, with the reason and name passed through', async () => {
    jest.spyOn(Store, 'reject').mockResolvedValue({
      id: 's1', owner_email: 'a@b.test', owner_name: 'Thandi',
    });

    const result = await StoreOnboardingService.reject('s1', 'a1', 'Address unverifiable.');

    expect(result.emailed).toBe('sent');
    expect(emailService.sendStoreApplicationRejectedEmail).toHaveBeenCalledWith(
      'a@b.test',
      { ownerName: 'Thandi', reason: 'Address unverifiable.' },
    );
  });

  test('the reason is what reaches Store.reject, so rejection_reason is finally stored', async () => {
    const spy = jest.spyOn(Store, 'reject').mockResolvedValue({
      id: 's1', owner_email: null, owner_name: 'Thandi',
    });

    await StoreOnboardingService.reject('s1', 'admin-9', 'Could not verify the address.');

    // Before this PR the third argument was always undefined, because the
    // action had no form to collect it.
    expect(spy).toHaveBeenCalledWith('s1', 'admin-9', 'Could not verify the address.');
  });
});
