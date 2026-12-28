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
