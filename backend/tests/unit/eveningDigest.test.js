'use strict';

// The 19:30 SAST evening digest (alert centre Stage A PR 3).
//
// What these pin:
//   - it is sent at most once per SAST day, even when a restart's catch-up
//     fires after 19:30 (FI-349);
//   - it passes bypassDailyBudget: true all the way to sendPerRecipient, and
//     digest_evening is the ONLY event that can;
//   - the body carries counts and rand amounts and nothing personal;
//   - a section that could not be read says so instead of printing 0;
//   - the claim is released only when nothing at all was sent.

jest.mock('../../src/config/database', () => ({
  query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
  connect: jest.fn(),
  on: jest.fn(),
  end: jest.fn(),
}));

const digest = require('../../src/services/eveningDigestService');
const dailyRunService = require('../../src/services/dailyRunService');
const alertService = require('../../src/services/alertService');
const emailService = require('../../src/services/emailService');
const DigestStats = require('../../src/models/DigestStats');
const DriverWallet = require('../../src/models/DriverWallet');
const DailyJobRun = require('../../src/models/DailyJobRun');
const storeReview = require('../../src/services/storeReview');
const storeWeeklyEmail = require('../../src/services/storeWeeklyEmailService');

// 2026-12-26 17:30 UTC = 19:30 SAST, the real slot.
const AT_1930 = new Date('2026-12-26T17:30:00.000Z');

const ZERO = {
  orders: { placed: 0, card: 0, cash: 0, unknownMethod: 0, reachedReady: 0, codeCancelled: 0 },
  events: { delivered: 0, completed: 0, escalated: 0, stuckAtDelivered: 0 },
  cancellations: { total: 0, byCustomer: 0, noDriver: 0, storeNotAccepted: 0, paymentNotCompleted: 0, other: 0 },
  money: {
    cardPayments: 0, cardPaymentsTotal: 0, refundsStarted: 0, refundsStartedTotal: 0,
    refundsCompleted: 0, refundsCompletedTotal: 0,
  },
  reports: { chatReports: 0, feedReports: 0, returnsRequested: 0, storeApplications: 0, driversSuspended: 0 },
  digestTier: { lowRatings: 0, driverSignups: 0, contactMessages: 0, waitlistSignups: 0 },
};

const BUSY = {
  orders: { placed: 14, card: 11, cash: 3, unknownMethod: 0, reachedReady: 12, codeCancelled: 1 },
  events: { delivered: 9, completed: 8, escalated: 1, stuckAtDelivered: 1 },
  cancellations: { total: 4, byCustomer: 1, noDriver: 1, storeNotAccepted: 0, paymentNotCompleted: 2, other: 0 },
  money: {
    cardPayments: 11, cardPaymentsTotal: 4820, refundsStarted: 3, refundsStartedTotal: 905,
    refundsCompleted: 2, refundsCompletedTotal: 610,
  },
  reports: { chatReports: 0, feedReports: 0, returnsRequested: 1, storeApplications: 0, driversSuspended: 0 },
  digestTier: { lowRatings: 1, driverSignups: 2, contactMessages: 0, waitlistSignups: 4 },
};

function stubStats(shape, {
  soldOut = 3, awaitingReview = 1, wallets = { count: 0, total: 0, rows: [] },
  // Stage 0 PR 10. The digest counts the buckets storeReview already
  // produces, so the stub is shaped exactly like listForReview's answer.
  attention = { new_application: [], ready_for_test_order: [], lost_a_gate: [] },
  appliedToday = 0,
} = {}) {
  jest.spyOn(DigestStats, 'ordersPlaced').mockResolvedValue(shape.orders);
  jest.spyOn(DigestStats, 'orderEvents').mockResolvedValue(shape.events);
  jest.spyOn(DigestStats, 'cancellations').mockResolvedValue(shape.cancellations);
  jest.spyOn(DigestStats, 'money').mockResolvedValue(shape.money);
  jest.spyOn(DigestStats, 'reports').mockResolvedValue(shape.reports);
  jest.spyOn(DigestStats, 'digestTier').mockResolvedValue(shape.digestTier);
  jest.spyOn(DigestStats, 'awaitingReturnReview').mockResolvedValue(awaitingReview);
  // Each row is one product; publicStock() decides whether it is sold out.
  jest.spyOn(DigestStats, 'activeCatalogueStock').mockResolvedValue([
    ...Array.from({ length: soldOut }, () => ({ sizes: ['M'], stock_by_size: { M: 0 } })),
    { sizes: ['M'], stock_by_size: { M: 4 } },
  ]);
  jest.spyOn(DriverWallet, 'findLedgerMismatches').mockResolvedValue(wallets);
  jest.spyOn(DailyJobRun, 'findRun').mockResolvedValue(new Date('2026-12-26T04:56:00.000Z'));
  jest.spyOn(storeReview, 'listForReview').mockResolvedValue({ stores: [], attention });
  jest.spyOn(DigestStats, 'storeApplicationsToday').mockResolvedValue(appliedToday);
}

function stubBudget(over = {}) {
  jest.spyOn(emailService, 'alertEmailBudgetToday').mockResolvedValue({
    date: '2026-12-26', sent: 18, suppressed: 0, limit: 60, warning: false, blocked: false,
    source: 'db', fellBackToday: false, fallbackReasons: [], ...over,
  });
}

describe('the evening digest', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  describe('at most once per SAST day (FI-349)', () => {
    test('a restart after 19:30 does NOT send a second digest', async () => {
      jest.spyOn(dailyRunService, 'claimToday').mockResolvedValue({
        claimed: false, sastDate: '2026-12-26', failed: false,
      });
      const raise = jest.spyOn(alertService, 'raise');

      const result = await digest.run({ now: AT_1930 });

      expect(result).toEqual({ ran: false, reason: 'already sent today' });
      expect(raise).not.toHaveBeenCalled();
    });

    test('a failed claim stops it too, and says which it was', async () => {
      jest.spyOn(dailyRunService, 'claimToday').mockResolvedValue({
        claimed: false, sastDate: '2026-12-26', failed: true,
      });
      const raise = jest.spyOn(alertService, 'raise');

      const result = await digest.run({ now: AT_1930 });

      expect(result).toEqual({ ran: false, reason: 'claim failed' });
      expect(raise).not.toHaveBeenCalled();
    });

    test('the winner sends exactly one email and keeps the claim', async () => {
      jest.spyOn(dailyRunService, 'claimToday').mockResolvedValue({
        claimed: true, sastDate: '2026-12-26', failed: false,
      });
      const release = jest.spyOn(dailyRunService, 'releaseToday').mockResolvedValue(1);
      const raise = jest.spyOn(alertService, 'raise').mockResolvedValue({
        event: 'digest_evening', tier: 'digest', delivered: 2, results: [],
      });
      stubStats(BUSY);
      stubBudget();

      const result = await digest.run({ now: AT_1930 });

      expect(result).toEqual({ ran: true, sent: 2 });
      expect(raise).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
    });
  });

  describe('releasing the claim (founder decision (b))', () => {
    test('nothing sent at all releases the day, so a restart retries', async () => {
      jest.spyOn(dailyRunService, 'claimToday').mockResolvedValue({
        claimed: true, sastDate: '2026-12-26', failed: false,
      });
      const release = jest.spyOn(dailyRunService, 'releaseToday').mockResolvedValue(1);
      jest.spyOn(alertService, 'raise').mockResolvedValue({
        event: 'digest_evening', tier: 'digest', delivered: 0, results: [],
      });
      stubStats(ZERO);
      stubBudget();

      const result = await digest.run({ now: AT_1930 });

      expect(result).toEqual({ ran: true, sent: 0, reason: 'nothing was sent' });
      expect(release).toHaveBeenCalledWith('evening-digest', '2026-12-26');
    });

    test('a PARTIAL send keeps the claim — no recipient may get a second copy', async () => {
      jest.spyOn(dailyRunService, 'claimToday').mockResolvedValue({
        claimed: true, sastDate: '2026-12-26', failed: false,
      });
      const release = jest.spyOn(dailyRunService, 'releaseToday').mockResolvedValue(1);
      jest.spyOn(alertService, 'raise').mockResolvedValue({
        event: 'digest_evening', tier: 'digest', delivered: 1, results: [],
      });
      stubStats(BUSY);
      stubBudget();

      await digest.run({ now: AT_1930 });

      expect(release).not.toHaveBeenCalled();
    });
  });

  describe('the budget bypass', () => {
    test('digest_evening is the ONLY event allowed past the daily budget', () => {
      const flagged = Object.entries(alertService.ALERT_EVENTS)
        .filter(([, def]) => def.bypassDailyBudget === true)
        .map(([key]) => key);
      expect(flagged).toEqual(['digest_evening']);
    });

    test('bypassDailyBudget: true reaches sendPerRecipient', async () => {
      const seen = [];
      jest.spyOn(emailService, 'sendAdminAlertEmail').mockImplementation(async (args) => {
        seen.push(args);
        return { sent: 1, total: 1, suppressed: 0 };
      });

      await alertService.raise({ event: 'digest_evening', lines: ['Orders placed: 0'] });

      expect(seen).toHaveLength(1);
      expect(seen[0].bypassDailyBudget).toBe(true);
    });

    test('an ordinary alert does not get the bypass', async () => {
      const seen = [];
      jest.spyOn(emailService, 'sendAdminAlertEmail').mockImplementation(async (args) => {
        seen.push(args);
        return { sent: 1, total: 1, suppressed: 0 };
      });

      await alertService.raise({ event: 'sos', lines: ['Order: FL-1'] });

      expect(seen[0].bypassDailyBudget).toBe(false);
    });
  });

  describe('the body', () => {
    const build = (shape, opts) => {
      stubStats(shape, opts);
      return digest.run({ now: AT_1930 });
    };

    let lines;
    let raised;
    const captureLines = () => {
      jest.spyOn(dailyRunService, 'claimToday').mockResolvedValue({
        claimed: true, sastDate: '2026-12-26', failed: false,
      });
      jest.spyOn(dailyRunService, 'releaseToday').mockResolvedValue(1);
      jest.spyOn(alertService, 'raise').mockImplementation(async (args) => {
        lines = args.lines;
        raised = args;
        return { event: args.event, tier: 'digest', delivered: 1, results: [] };
      });
    };

    beforeEach(() => { lines = null; raised = null; captureLines(); });

    test('a busy day carries every section, with counts and rand only', async () => {
      stubBudget();
      await build(BUSY);
      const body = lines.join('\n');

      expect(body).toContain('TODAY AT A GLANCE');
      expect(body).toContain('Orders placed: 14 (card 11, cash 3)');
      expect(body).toContain('Card payments received: 11 (R4 820.00)');
      expect(body).toContain('Delivered: 9, of which completed: 8');
      expect(body).toContain('Cancelled: 4');
      expect(body).toContain('  cancelled by the customer: 1');
      expect(body).toContain('  no driver was available: 1');
      expect(body).toContain('  the store did not accept in time: 0');
      expect(body).toContain('  payment was never completed: 2');
      expect(body).toContain('Refunds started today: 3 (R905.00)');
      expect(body).toContain("Orders that reached 'waiting for a driver': 12 (of the orders placed today)");
      expect(body).toContain('Orders taken off a driver: not tracked yet');
      expect(body).toContain('Returns requested: 1');
      expect(body).toContain('Returns waiting for review right now: 1');
      expect(body).toContain('Delivery codes cancelled after 5 wrong tries: 1 (of the orders placed today)');
      expect(body).toContain('Refunds completed: 2 (R610.00)');
      expect(body).toContain('Ratings of 1 or 2 stars: 1');
      expect(body).toContain('Drivers signed up: 2');
      expect(body).toContain('Waitlist signups: 4');
      expect(body).toContain('Products currently sold out: 3');
      expect(body).toContain('Alert emails sent today: 18 of 60.');
      expect(body).toContain("Today's reconciliation ran at 06:56.");
      expect(body).toContain('Wallets that disagree with their ledger right now: 0');
      expect(body).toContain('Reassignments are not counted anywhere');
      // en-ZA renders the weekday with a comma: "Saturday, 26 December 2026".
      expect(body).toContain('Flash evening digest — Saturday, 26 December 2026, 00:00 to 19:30 SAST.');
      expect(raised.event).toBe('digest_evening');
      expect(raised.title).toBe('evening digest, Saturday, 26 December 2026');
    });

    // FI-351 was withdrawn: feedController.alertAdmins() has emailed both
    // admin addresses on every Feed report since #132, so a Feed report is
    // NOT one of the events that reach nobody. The line has to sit under the
    // "already email you" header or the digest tells the founder something
    // untrue about their own alerting.
    test('Feed reports are listed as already emailed, not as unreachable', async () => {
      stubBudget();
      await build(BUSY);

      const body = lines.join('\n');
      const silent = body.indexOf('NO INSTANT CHANNEL YET');
      const alreadyEmailed = body.indexOf('ALSO WHATSAPP-TIER, but these already email you');
      const feed = body.indexOf('Feed reports filed:');

      expect(silent).toBeGreaterThan(-1);
      expect(alreadyEmailed).toBeGreaterThan(silent);
      expect(feed).toBeGreaterThan(alreadyEmailed);

      // The six that genuinely reach nobody stay in the section above it.
      const silentSection = body.slice(silent, alreadyEmailed);
      expect(silentSection).toContain('Chat reports filed:');
      expect(silentSection).toContain('Returns requested:');
      expect(silentSection).not.toContain('Feed reports filed:');
    });

    test('a quiet day is still sent, and says so', async () => {
      stubBudget();
      await build(ZERO, { soldOut: 0, awaitingReview: 0 });
      const body = lines.join('\n');

      expect(body).toContain('Quiet day: nothing was placed, cancelled, refunded or reported today.');
      expect(body).toContain('Orders placed: 0 (card 0, cash 0)');
      expect(body).toContain('Products currently sold out: 0');
    });

    // ── THE SHOPS SECTION (partner stores Stage 0 PR 10, FI-354) ──────────
    //
    // The three counts come from storeReview's buckets, so these tests stub
    // that read rather than restating the gate rules. What they pin is that
    // the digest REPORTS the buckets faithfully, names the day figure
    // separately, and never prints a 0 for a read that failed.
    test('the shops section reports the three buckets and the day figure', async () => {
      stubBudget();
      await build(ZERO, {
        soldOut: 0,
        awaitingReview: 0,
        attention: {
          new_application: ['s1', 's2'],
          ready_for_test_order: ['s3'],
          lost_a_gate: [],
        },
        appliedToday: 1,
      });
      const body = lines.join('\n');

      expect(body).toContain('SHOPS');
      expect(body).toContain('New applications waiting for you: 2 (1 arrived today)');
      expect(body).toContain('Shops ready for a test order: 1');
      expect(body).toContain('Shops that lost a gate and are hidden from customers: 0');
    });

    test('a shop that applied today is not a quiet day', async () => {
      stubBudget();
      await build(ZERO, { soldOut: 0, awaitingReview: 0, appliedToday: 1 });

      expect(lines.join('\n')).not.toContain('Quiet day');
    });

    test('shops simply carrying on waiting IS still a quiet day', async () => {
      // Standing state, not something that happened today. Two applications
      // that arrived last week must not make every day since then noisy.
      stubBudget();
      await build(ZERO, {
        soldOut: 0,
        awaitingReview: 0,
        attention: { new_application: ['s1', 's2'], ready_for_test_order: [], lost_a_gate: [] },
        appliedToday: 0,
      });
      const body = lines.join('\n');

      expect(body).toContain('Quiet day');
      expect(body).toContain('New applications waiting for you: 2 (0 arrived today)');
    });

    test('an unreadable shops read says so instead of printing 0', async () => {
      stubBudget();
      stubStats(ZERO, { soldOut: 0, awaitingReview: 0 });
      storeReview.listForReview.mockRejectedValue(new Error('relation "stores" does not exist'));
      DigestStats.storeApplicationsToday.mockRejectedValue(new Error('no connection'));

      await digest.run({ now: AT_1930 });
      const body = lines.join('\n');

      expect(body).toContain('New applications waiting for you: could not be read');
      expect(body).toContain('Shops ready for a test order: could not be read');
      expect(body).toContain('Shops that lost a gate and are hidden from customers: could not be read');
      expect(body).toContain('(could not be read arrived today)');
      // An unreadable section is never a quiet day, it is an unknown one.
      expect(body).not.toContain('Quiet day');
    });

    test('an unreadable shops read does not stop the rest of the digest', async () => {
      stubBudget();
      stubStats(BUSY);
      storeReview.listForReview.mockRejectedValue(new Error('gone'));

      const result = await digest.run({ now: AT_1930 });

      expect(result.ran).toBe(true);
      expect(lines.join('\n')).toContain('Orders placed: 14 (card 11, cash 3)');
    });

    test('the website seller form is named as the website form, not as shops', async () => {
      // The old label, "Store applications", read as though it covered the
      // portal. It never has: it counts marketing_applications. FI-354.
      stubBudget();
      await build(BUSY);
      const body = lines.join('\n');

      expect(body).toContain('Seller enquiries from the website form: 0');
      expect(body).not.toContain('Store applications:');
      // And it stays in the "already email you" section, because that form
      // really does email on every submission.
      const alreadyEmailed = body.indexOf('ALSO WHATSAPP-TIER, but these already email you');
      expect(body.indexOf('Seller enquiries from the website form:')).toBeGreaterThan(alreadyEmailed);
    });

    test('a tripped budget is reported, which is the whole point of the bypass', async () => {
      stubBudget({ sent: 60, suppressed: 7, blocked: true, warning: true });
      await build(BUSY);

      expect(lines.join('\n')).toContain(
        'The daily budget stopped alert emails today at 60 — 7 were suppressed and did not go out.',
      );
    });

    test('a warning day says how close it got', async () => {
      stubBudget({ sent: 48, warning: true });
      await build(BUSY);

      // It must name the THRESHOLD that was crossed, not just restate the
      // day's count, and take it from where emailService defines it.
      expect(emailService.ALERT_EMAIL_WARNING_AT).toBe(45);
      expect(lines.join('\n')).toContain(
        'Warning: alert emails passed the warning level of 45 today (48 sent, limit 60).',
      );
    });

    test('fellBackToday is reported with its reasons', async () => {
      stubBudget({ source: 'memory', fellBackToday: true, fallbackReasons: ['timeout', 'missing table'] });
      await build(BUSY);

      expect(lines.join('\n')).toContain(
        'The alert counter fell back to the in-memory count today (timeout, missing table), '
        + 'so the figure above may be lower than the real one.',
      );
    });

    test('a reconciliation that never ran today is flagged, not hidden', async () => {
      stubBudget();
      stubStats(BUSY);
      DailyJobRun.findRun.mockResolvedValue(null);
      await digest.run({ now: AT_1930 });

      expect(lines.join('\n')).toContain("Today's reconciliation has NOT run");
    });

    test('real wallet mismatches carry the count and the total, never a driver id', async () => {
      stubBudget();
      await build(BUSY, {
        wallets: { count: 2, total: 45.5, rows: [{ driverId: 'd-1' }, { driverId: 'd-2' }] },
      });
      const body = lines.join('\n');

      expect(body).toContain('Wallets that disagree with their ledger right now: 2 (R45.50 in total)');
      expect(body).not.toContain('d-1');
    });

    // Stage 0 PR 14: the weekly shop email leaves a shop out when the day's
    // email budget is low. That must not be visible only in a server log.
    describe('weekly shop emails', () => {
      test('says how many shops were skipped, asking about the digest\'s own day', async () => {
        stubBudget();
        const outcomes = jest.spyOn(storeWeeklyEmail, 'outcomesFor')
          .mockResolvedValue({ sent: 4, skipped: 3 });
        await build(BUSY);

        expect(outcomes).toHaveBeenCalledWith('2026-12-26');
        expect(lines).toContain(
          "Weekly shop emails: 4 sent, 3 skipped because today's email budget ran low.",
        );
      });

      test('says nothing when no shop was skipped', async () => {
        stubBudget();
        jest.spyOn(storeWeeklyEmail, 'outcomesFor').mockResolvedValue({ sent: 4, skipped: 0 });
        await build(BUSY);

        expect(lines.join('\n')).not.toMatch(/weekly shop email/i);
      });

      test('says so when it could not be read', async () => {
        stubBudget();
        jest.spyOn(storeWeeklyEmail, 'outcomesFor').mockRejectedValue(new Error('no table'));
        await build(BUSY);

        expect(lines).toContain('Whether any weekly shop email was skipped could not be read.');
      });
    });

    test('a section that could not be read says so instead of printing 0', async () => {
      stubBudget();
      stubStats(BUSY);
      DigestStats.money.mockRejectedValue(new Error('relation "payment_refunds" does not exist'));
      await digest.run({ now: AT_1930 });
      const body = lines.join('\n');

      expect(body).toContain('Card payments received: could not be read');
      expect(body).toContain('Refunds completed: could not be read');
      // Everything else still reports.
      expect(body).toContain('Orders placed: 14 (card 11, cash 3)');
      // And an unreadable section can never read as a quiet day.
      expect(body).not.toContain('Quiet day');
    });

    test('the body and the logs carry nothing personal', async () => {
      stubBudget();
      await build(BUSY);
      const body = lines.join('\n');
      const logged = [...console.log.mock.calls, ...console.warn.mock.calls, ...console.error.mock.calls]
        .flat().join('\n');

      for (const text of [body, logged]) {
        expect(text).not.toMatch(/@/);                       // no email address
        expect(text).not.toMatch(/\+?\d{9,}/);               // no phone number
        expect(text).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}-/i); // no uuid
      }
      // The one URL the email may contain is the admin panel, which is not
      // personal. raise() appends it to the body as the last line, from link.
      expect(raised.link).toBe('https://api.flashdelivery.co.za/admin-panel');
    });
  });
});
