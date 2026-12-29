'use strict';

// ─── The founder alert centre, Stage A (founder plan approved 2026-12-24) ──
//
// WHY THIS EXISTS. A read of every alert in the codebase on 2026-12-24 found
// two structural faults:
//
//   1. Eleven real events alerted NOBODY, and four more alerted only
//      `io.to('admin')` -- a socket room nothing is connected to, because the
//      admin panel has no socket client at all (FI-345). Among the silent
//      ones: an order auto-cancelled and REFUNDED because no driver was
//      available, and a wallet-ledger mismatch that only Sentry ever saw.
//   2. Every alert hard-coded its own channel, so adding a second channel
//      would mean editing fifteen call sites.
//
// This is the one place an event names its tier and its channels. A call site
// says WHAT happened; this file decides WHERE it goes. Adding WhatsApp in
// Stage B means writing one adapter and adding 'whatsapp' to channel lists --
// no call site changes.
//
// WHAT IT DELIBERATELY DOES NOT DO:
//   - It does not compose email. The email channel hands off to
//     emailService.sendAdminAlertEmail, so existing alert wording, recipients
//     and the one-send-per-recipient fan-out from #156 are all unchanged.
//   - It never rejects. Every call site fires it WITHOUT await behind a
//     .catch net, the pattern proven in FI-313: an alert must never delay,
//     fail or roll back the thing it is reporting on.
//   - It logs by event key, channel and recipient index -- NEVER an address,
//     a number, a name or anything else personal (founder's condition 6).

const CHANNELS = Object.freeze({
  EMAIL:    'email',
  WHATSAPP: 'whatsapp',
});

const TIERS = Object.freeze({
  INSTANT: 'instant',  // somebody is waiting, or money is at risk
  DIGEST:  'digest',   // counted and reported at 19:30 SAST
});

// The approved §1 table as data. `channels: []` means "no channel in Stage A":
// the event is WhatsApp-tier and waits for Stage B, and until then the evening
// digest is what reports it. Raising such an event is not an error -- it is
// recorded and skipped, so PR 2 can wire call sites before the channel exists.
const ALERT_EVENTS = Object.freeze({
  // ── Wired in this PR ──────────────────────────────────────────────────
  order_no_driver_cancelled: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'an order was cancelled because no driver was available',
  },
  wallet_reconciliation_mismatch: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a wallet balance does not match its ledger',
  },

  // ── Wired in Stage A PR 2 ─────────────────────────────────────────────
  // These two already emailed before PR 2, from their own call sites. They
  // are email-tier HERE so that routing them through raise() keeps sending
  // exactly what they sent before: with `channels: []` the adapter loop
  // would find nothing to do and two working alerts would go silent.
  driver_connection_lost:     { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'a driver stopped reporting their location' },
  driver_documents_submitted: { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'a driver application is ready to review' },

  // ── Wired in partner stores Stage 0 PR 2 (FI-094) ─────────────────────
  // Email-tier because it is not a report, it is an outage: while a store has
  // no pickup coordinates, EVERY checkout from that store fails. The body
  // carries the store's id and an admin link, never its name.
  store_location_missing: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a store has no pickup location, so its checkouts are failing',
  },

  // ── Wired in partner stores Stage 0 PR 7 (the split at payment time) ──
  // Both are money events, so both are instant and email-tier.
  //
  // split_refused: a partner-store card payment was REFUSED before anything
  // was charged, because no safe split could be formed (no active subaccount,
  // no commission rate, the cut below Paystack's fee ceiling, or the amounts
  // not reconciling). The customer cannot pay that order until it is fixed,
  // so somebody has to know at once. Body: the order number, the refusal code
  // and an admin link -- never a name, an address or an account number.
  split_refused: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a partner-store payment was refused because the split could not be formed',
  },
  // split_mismatch: the money WAS taken, and what Paystack actually split
  // does not match what Flash sent. That can mean a store was paid the wrong
  // amount, so it is the most serious of the two even though nothing is
  // broken for the customer. Body: the order number, the expected and
  // observed cents, and which checks failed.
  split_mismatch: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a payment split does not match what Flash sent',
  },
  // recovery_record_failed: the customer's refund went through, but the row
  // recording the store's part of it could not be written. The refund is
  // safe -- that is the whole point of the savepoint it runs in -- but Flash
  // now has no record of money it may need to invoice back, and nothing else
  // will ever notice. Body: the order, the refund id and the database's own
  // message; no names, no amounts a store could be identified by.
  recovery_record_failed: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a refund went through but its store-recovery record did not',
  },

  // ── Partner stores Stage 0 PR 8: the five approval gates. ────────────────
  //
  // store_gate_lost: a shop Flash had signed off has stopped meeting a gate
  // and is now HIDDEN from customers (founder decision, 2026-12-28, option
  // (a)). Hiding is the safe failure, but it is an invisible one: the owner
  // sees no orders and nobody knows why. Raised by jobs/storeGateWatchJob.js,
  // once a day per store per set of reasons. Body: the store id, which gates
  // it now fails, and an admin link -- never the shop's name or the owner's.
  store_gate_lost: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a live shop has been hidden from customers',
  },

  // ── Partner stores Stage 0 PR 9 (FI-374): three SILENT changes. ──────────
  //
  // Each of these already wrote an audit row (PR 5 and PR 6 chose what goes in
  // them) and told Flash nothing. Since FI-094 the pin decides the delivery
  // fee, where the driver is sent and which drivers are offered the job; since
  // PR 7 the bank row decides which account every future split settles into.
  // A shop can change either one at any time, from its own portal.
  //
  // store_pin_moved carries NO COORDINATES (founder, 2026-12-28): a small shop
  // may be trading from someone's home, and an alert goes to an inbox. The
  // coordinates stay on the review screen, behind the admin login, where
  // checking them is the point.
  store_pin_moved: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a shop moved its pickup pin',
  },
  // Where a shop's money goes, changed by the shop. The body carries the bank
  // code and the last four digits only -- the same fields the audit row holds,
  // and all that is ever persisted of an account number anywhere.
  store_bank_changed: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a shop changed its payout account',
  },
  // The superseded subaccount could not be switched off at Paystack. It can no
  // longer receive a Flash split (Flash only ever sends the stored active
  // code), but it should not be left live. The code itself is NOT in the body.
  store_subaccount_deactivate_failed: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'an old payout account could not be switched off',
  },
  // store_test_window_opened: an admin has given ONE customer account a
  // private view of ONE store that passes gates 1-4, for 60 minutes, so the
  // test order can be placed at all. Worth an instant alert precisely because
  // it is the one mechanism that makes a not-yet-live store orderable, even
  // if only by one named account. Body: the store id, how long the window
  // lasts and when it expires -- never the account's email address. Who
  // opened it is in the admin_actions row, not in the alert.
  store_test_window_opened: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a store test window was opened',
  },
  // store_test_order_placed: the test order itself. It is a REAL order with
  // real money, deliberately -- there is no special payment path and no test
  // flag on the order row (that would be a migration), so this alert and the
  // admin_actions rows ARE the audit trail. Body: the order number and the
  // store id.
  store_test_order_placed: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a test order was placed in a store test window',
  },

  // ── Partner stores Stage 0 PR 10 (FI-354): a shop applied. ───────────────
  //
  // THIS EVENT EXISTED BEFORE THIS PR WITH `channels: []` AND NO CALL SITE AT
  // ALL. So it reached nobody twice over: no channel, and nothing raising it.
  // controllers/storeOnboardingController.js created the store and the owner
  // account, committed, and returned 201 in silence -- an application sat in
  // the table until somebody happened to open the admin panel (FI-354, where
  // both paths are recorded as checked: the controller AND its router).
  //
  // NOT TO BE CONFUSED WITH THE WEBSITE FORM. routes/marketingRoutes.js has
  // always emailed on a 'seller' application to marketing_applications
  // (sendMarketingLeadEmail), and the digest counts that separately. This
  // event is the STORE PORTAL path -- a real `stores` row with a real owner
  // login attached -- which is why the subject says so.
  //
  // Body: the store's id and the review-screen link. Never the shop's name,
  // the owner's name, their email, their phone number or the address they
  // typed, all of which the application itself carries.
  store_application: {
    tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL],
    subject: 'a new shop applied through the store portal',
  },

  // ── Email-tier, already wired to their own senders; listed so the table
  //    is the whole picture and Stage B can add WhatsApp in one place. ────
  order_missed_acceptance:   { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'an order was missed at acceptance' },
  order_missed_preparation:  { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'an order was missed while preparing' },
  refund_failed:             { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'a refund failed' },
  payment_unanswered:        { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'a payment got no answer from Paystack' },
  payment_stray:             { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'a payment arrived that does not match an order' },
  // SOS is the ONE event whose body may carry personal data: the live
  // location and a direct admin-panel link (founder decision 2026-12-25, for
  // safety -- in an emergency speed beats the rule). See sosController.
  sos:                       { tier: TIERS.INSTANT, channels: [CHANNELS.EMAIL], subject: 'an SOS was raised' },

  // ── WhatsApp-tier: no channel until Stage B, digest reports them. ──────
  order_new_paid:            { tier: TIERS.INSTANT, channels: [], subject: 'a new paid order is waiting' },
  order_escalation:          { tier: TIERS.INSTANT, channels: [], subject: 'an order needs attention' },
  driver_reassigned:         { tier: TIERS.INSTANT, channels: [], subject: 'an order was taken off a driver' },
  driver_suspended:          { tier: TIERS.INSTANT, channels: [], subject: 'a driver was suspended' },
  order_stuck_delivered:     { tier: TIERS.INSTANT, channels: [], subject: 'an order is stuck at delivered' },
  chat_report:               { tier: TIERS.INSTANT, channels: [], subject: 'a chat report was filed' },
  feed_report:               { tier: TIERS.INSTANT, channels: [], subject: 'a Feed report was filed' },
  return_requested:          { tier: TIERS.INSTANT, channels: [], subject: 'a return was requested' },
  return_awaiting_review:    { tier: TIERS.INSTANT, channels: [], subject: 'a return is waiting for review' },
  // store_application LEFT THIS TIER in Stage 0 PR 10 (FI-354): it is
  // email-tier now, and is defined above with the other store events.
  delivery_code_cancelled:   { tier: TIERS.INSTANT, channels: [], subject: 'a delivery code was cancelled after 5 wrong tries' },

  // ── The digest itself (Stage A PR 3). ─────────────────────────────────
  //
  // THE ONE EVENT ALLOWED PAST THE DAILY ALERT-EMAIL BUDGET, and the bypass
  // is a property of THIS TABLE ROW rather than an argument to raise()
  // (founder's decision D1, 2026-12-25). A call site cannot ask for a bypass;
  // only this table can grant one, which is the same principle that already
  // makes this file the only place a channel is decided.
  // tests/unit/eveningDigest.test.js, "the budget bypass › digest_evening is
  // the ONLY event allowed past the daily budget", asserts exactly that.
  digest_evening: {
    tier: TIERS.DIGEST, channels: [CHANNELS.EMAIL], bypassDailyBudget: true,
    subject: 'evening digest',
  },

  // ── Digest-tier: counted, never sent on their own. ────────────────────
  order_cancelled_by_customer: { tier: TIERS.DIGEST, channels: [], subject: 'a customer cancelled an order' },
  refund_completed:            { tier: TIERS.DIGEST, channels: [], subject: 'a refund completed' },
  rating_low:                  { tier: TIERS.DIGEST, channels: [], subject: 'a 1-2 star rating was left' },
  driver_signup:               { tier: TIERS.DIGEST, channels: [], subject: 'a driver signed up' },
  contact_message:             { tier: TIERS.DIGEST, channels: [], subject: 'a contact form message arrived' },
  waitlist_signup:             { tier: TIERS.DIGEST, channels: [], subject: 'somebody joined the waitlist' },
  product_sold_out:            { tier: TIERS.DIGEST, channels: [], subject: 'a product sold out' },
});

// Logged once per event key, not per raise: an unwired WhatsApp-tier event
// fires on every order, and a line per order would bury the log it sits in.
const announcedMissingChannel = new Set();

// ─── Channel adapters ──────────────────────────────────────────────────────
//
// Each returns a plain result and throws nothing the caller has to handle;
// raise() isolates them from each other regardless.
//
// THE DIGEST RULE (founder, 2026-12-24), now enforced here rather than
// described as future work: the 19:30 evening digest passes
// `bypassDailyBudget: true` down to sendPerRecipient. It COUNTS towards the
// day's alert-email total but is never blocked by it, because the digest is
// how the founder finds out the budget tripped at all -- blocking it would
// hide the one message that reports the problem.
//
// The flag is read from the EVENT DEFINITION, never from the caller, so only
// digest_evening can ever have it (see that entry above). Everything else
// gets `undefined`, which sendAdminAlertEmail defaults to false.
//
// The digest reads the day's totals from emailService.alertEmailBudgetToday()
// -- the persisted public.alert_email_budget row (v51) -- NOT the synchronous
// alertEmailBudget(), which only knows what this process has sent since it
// started. It also reports `fellBackToday`, so a day on which the counter ran
// on the in-memory count is visible rather than silently under-reported.
// eveningDigestService.js does exactly that.
async function sendOnEmail({ event, subject, lines, bypassDailyBudget = false }) {
  const { sendAdminAlertEmail } = require('./emailService');
  const result = await sendAdminAlertEmail({ subject, lines, bypassDailyBudget });
  // null means "no admin accounts and no extras" -- a real condition, not a
  // failure, and already logged by emailService without an address.
  if (result === null) return { channel: CHANNELS.EMAIL, event, sent: 0, skipped: 'no recipients' };
  return {
    channel:    CHANNELS.EMAIL,
    event,
    sent:       result.sent ?? 0,
    total:      result.total ?? 0,
    suppressed: result.suppressed ?? 0,
  };
}

const ADAPTERS = Object.freeze({
  [CHANNELS.EMAIL]: sendOnEmail,
  // [CHANNELS.WHATSAPP]: added in Stage B, once Meta setup is done.
});

/**
 * Raise an alert.
 *
 * @param {string} event  a key of ALERT_EVENTS.
 * @param {string} [title] overrides the event's default subject.
 * @param {string[]} [lines] the body. Order number, amount, what happened --
 *        never a name, address, phone number, email or chat content.
 * @param {string} [link] an admin-panel URL, appended as the last line.
 * @returns {Promise<{event, tier, delivered, results}>} never rejects.
 */
async function raise({ event, title = null, lines = [], link = null }) {
  const results = [];
  try {
    const definition = ALERT_EVENTS[event];
    if (!definition) {
      // A typo in an event key must not cost the alert silently.
      console.warn(`[Alert] Unknown event "${event}" — nothing was sent. Add it to ALERT_EVENTS.`);
      return { event, tier: null, delivered: 0, results };
    }

    const subject = title || definition.subject;
    const body = [...lines.map((l) => String(l ?? ''))];
    if (link) body.push(`Open: ${link}`);

    if (!definition.channels.length) {
      if (!announcedMissingChannel.has(event)) {
        announcedMissingChannel.add(event);
        console.log(
          `[Alert] ${event} (${definition.tier}) has no channel configured yet — `
          + 'it will be reported in the evening digest.',
        );
      }
      return { event, tier: definition.tier, delivered: 0, results };
    }

    let delivered = 0;
    for (const channel of definition.channels) {
      const adapter = ADAPTERS[channel];
      if (!adapter) {
        console.warn(`[Alert] ${event}: channel "${channel}" has no adapter — skipped.`);
        results.push({ channel, ok: false, error: 'no adapter' });
        continue;
      }
      // Isolated on purpose (founder's condition 5): a WhatsApp failure must
      // never stop the email, and the other way round.
      try {
        const result = await adapter({
          event, subject, lines: body,
          bypassDailyBudget: definition.bypassDailyBudget === true,
        });
        delivered += result.sent ?? 0;
        results.push({ channel, ok: true, ...result });
        console.log(`[Alert] ${event}: ${channel} sent ${result.sent ?? 0}/${result.total ?? 0}`
          + `${result.suppressed ? `, ${result.suppressed} over budget` : ''}`);
      } catch (err) {
        // The message can quote an address the provider rejected, so it is
        // redacted before it reaches a log line.
        const { redactEmails } = require('./emailService');
        const reason = redactEmails(err.message);
        results.push({ channel, ok: false, error: reason });
        console.warn(`[Alert] ${event}: ${channel} failed — ${reason}`);
      }
    }

    return { event, tier: definition.tier, delivered, results };
  } catch (err) {
    // raise() never rejects: the thing being reported on has already
    // happened, and an alert problem must not become its problem.
    console.warn(`[Alert] raise(${event}) failed — ${err.message}`);
    return { event, tier: null, delivered: 0, results };
  }
}

// Test-only: the "logged once" set is process-wide state.
function resetAnnouncedChannels() {
  announcedMissingChannel.clear();
}

module.exports = {
  raise,
  ALERT_EVENTS,
  CHANNELS,
  TIERS,
  resetAnnouncedChannels,
};
