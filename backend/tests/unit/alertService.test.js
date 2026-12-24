'use strict';
/**
 * tests/unit/alertService.test.js
 *
 * The founder alert centre's shared entry point (Stage A, founder plan
 * approved 2026-12-24).
 *
 * The properties that matter: raise() NEVER rejects (every call site fires it
 * without await on top of something that has already happened), one channel
 * failing never stops another, an event with no channel yet is recorded
 * rather than lost, and no log line ever carries an address.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/emailService');

const emailService = require('../../src/services/emailService');
const alertService = require('../../src/services/alertService');

const { raise, ALERT_EVENTS, CHANNELS, TIERS } = alertService;

const logged = () => [
  ...console.log.mock.calls,
  ...console.warn.mock.calls,
].map((c) => c.join(' '));

beforeEach(() => {
  jest.clearAllMocks();
  alertService.resetAnnouncedChannels();
  emailService.sendAdminAlertEmail = jest.fn().mockResolvedValue({ sent: 2, total: 2, suppressed: 0 });
  emailService.redactEmails = jest.fn((m) => String(m ?? '').replace(/\S+@\S+\.\S+/g, '[address]'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the event registry', () => {
  test('every event declares a tier, a channel list and a subject', () => {
    for (const [key, def] of Object.entries(ALERT_EVENTS)) {
      expect(Object.values(TIERS)).toContain(def.tier);
      expect(Array.isArray(def.channels)).toBe(true);
      expect(typeof def.subject).toBe('string');
      expect(def.subject.length).toBeGreaterThan(0);
      expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  test('no event names a channel that has no adapter yet', () => {
    // WhatsApp arrives in Stage B. Until then no event may route to it, or the
    // alert would be silently dropped rather than deferred to the digest.
    for (const def of Object.values(ALERT_EVENTS)) {
      for (const channel of def.channels) expect(channel).toBe(CHANNELS.EMAIL);
    }
  });

  test('the two events wired in this PR are email-tier and instant', () => {
    for (const key of ['order_no_driver_cancelled', 'wallet_reconciliation_mismatch']) {
      expect(ALERT_EVENTS[key].tier).toBe(TIERS.INSTANT);
      expect(ALERT_EVENTS[key].channels).toEqual([CHANNELS.EMAIL]);
    }
  });
});

describe('raise()', () => {
  test('sends on the email channel through the existing admin-alert sender', async () => {
    const result = await raise({
      event: 'order_no_driver_cancelled',
      lines: ['Order: FLASH-TEST-0001', 'Amount: R400.00'],
    });

    expect(emailService.sendAdminAlertEmail).toHaveBeenCalledTimes(1);
    const arg = emailService.sendAdminAlertEmail.mock.calls[0][0];
    expect(arg.subject).toBe(ALERT_EVENTS.order_no_driver_cancelled.subject);
    expect(arg.lines).toEqual(['Order: FLASH-TEST-0001', 'Amount: R400.00']);
    expect(result).toEqual(expect.objectContaining({
      event: 'order_no_driver_cancelled', tier: 'instant', delivered: 2,
    }));
  });

  test('a title overrides the default subject, and a link becomes the last line', async () => {
    await raise({
      event: 'wallet_reconciliation_mismatch',
      title: 'something specific',
      lines: ['Wallets: 2'],
      link: 'https://admin.example.test/wallets',
    });
    const arg = emailService.sendAdminAlertEmail.mock.calls[0][0];
    expect(arg.subject).toBe('something specific');
    expect(arg.lines).toEqual(['Wallets: 2', 'Open: https://admin.example.test/wallets']);
  });

  test('an event with no channel yet is recorded, not sent, and not an error', async () => {
    const result = await raise({ event: 'order_new_paid', lines: ['Order: X'] });
    expect(emailService.sendAdminAlertEmail).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ tier: 'instant', delivered: 0 }));
    expect(logged().join('\n')).toContain('will be reported in the evening digest');
  });

  test('the "no channel yet" line is logged once per event, not once per order', async () => {
    await raise({ event: 'order_new_paid' });
    await raise({ event: 'order_new_paid' });
    await raise({ event: 'order_new_paid' });
    const lines = logged().filter((l) => l.includes('has no channel configured yet'));
    expect(lines).toHaveLength(1);
  });

  test('an unknown event key is reported and sends nothing', async () => {
    const result = await raise({ event: 'not_a_real_event', lines: ['x'] });
    expect(emailService.sendAdminAlertEmail).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ delivered: 0, tier: null }));
    expect(logged().join('\n')).toContain('Unknown event "not_a_real_event"');
  });

  test('NEVER rejects when a channel throws', async () => {
    emailService.sendAdminAlertEmail = jest.fn().mockRejectedValue(new Error('Resend is down'));
    await expect(raise({ event: 'order_no_driver_cancelled', lines: ['x'] })).resolves.toEqual(
      expect.objectContaining({ delivered: 0 }),
    );
  });

  test('NEVER rejects even when the registry lookup itself blows up', async () => {
    await expect(raise({})).resolves.toEqual(expect.objectContaining({ delivered: 0 }));
    await expect(raise({ event: 'order_no_driver_cancelled', lines: null }))
      .resolves.toEqual(expect.objectContaining({ delivered: 0 }));
  });

  test('"no admin accounts" is a condition, not a failure', async () => {
    emailService.sendAdminAlertEmail = jest.fn().mockResolvedValue(null);
    const result = await raise({ event: 'order_no_driver_cancelled', lines: ['x'] });
    expect(result.delivered).toBe(0);
    expect(result.results[0]).toEqual(expect.objectContaining({ ok: true, skipped: 'no recipients' }));
  });

  test('a provider error that quotes an address is redacted before it is logged', async () => {
    emailService.sendAdminAlertEmail = jest.fn().mockRejectedValue(
      new Error('The recipient blocked@example.test is on the suppression list'),
    );
    await raise({ event: 'order_no_driver_cancelled', lines: ['x'] });
    const all = logged().join('\n');
    expect(all).toContain('[address]');
    expect(all).not.toContain('@');
  });

  test('no log line carries an address on the happy path either', async () => {
    await raise({ event: 'order_no_driver_cancelled', lines: ['Order: FLASH-1', 'Amount: R400.00'] });
    expect(logged().join('\n')).not.toContain('@');
  });

  test('reports how many sends the budget suppressed', async () => {
    emailService.sendAdminAlertEmail = jest.fn().mockResolvedValue({ sent: 1, total: 2, suppressed: 1 });
    const result = await raise({ event: 'order_no_driver_cancelled', lines: ['x'] });
    expect(result.results[0]).toEqual(expect.objectContaining({ sent: 1, suppressed: 1 }));
    expect(logged().join('\n')).toContain('1 over budget');
  });
});

// The reconciliation job lives inside createApp()'s cron registration, which a
// unit test cannot reach without standing up the whole app. Checked at source
// level instead, the same way #156 pinned its paymentController and server.js
// wiring.
describe('the reconciliation wiring in server.js (event #16)', () => {
  const src = require('fs').readFileSync(require.resolve('../../src/server.js'), 'utf8');

  test('raises the reconciliation alert', () => {
    expect(src).toContain("alertService.raise({ event: 'wallet_reconciliation_mismatch', lines })");
  });

  test('raises it once per run, only when there is something to report', () => {
    expect(src).toContain('if (walletMismatches > 0 || refundMismatches > 0) {');
    // One raise call in the whole file: a per-driver email is exactly what the
    // founder ruled out (answer 3).
    expect(src.match(/wallet_reconciliation_mismatch/g)).toHaveLength(1);
  });

  test('keeps the existing Sentry capture per driver', () => {
    expect(src).toContain('Sentry.captureException(mismatchErr)');
  });

  test('reports a count and a total, never a driver id', () => {
    expect(src).toContain('Wallets that disagree with their ledger: ${walletMismatches}');
    expect(src).toContain('Total difference: R${walletMismatchTotal.toFixed(2)}');
    const raiseBlock = src.slice(src.indexOf('if (walletMismatches > 0 ||'), src.indexOf('wallet_reconciliation_mismatch'));
    expect(raiseBlock).not.toContain('driver_id');
  });

  test('never awaits the alert inside the cron run', () => {
    expect(src).toContain("console.warn('[Cron] Reconciliation alert rejected:'");
    expect(src).not.toContain('await alertService.raise');
  });
});
