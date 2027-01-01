'use strict';

// ─── "Flash has opened partner shops" (FI-404, Stage 0 PR 14) ──────────────
//
// Two screens in the store portal promise an owner, in writing, that Flash
// will email them when partner shops open to customers and when they can add
// their bank account. This is that email. The founder sends it from the Store
// Review page; nothing sends it on a timer.
//
// ONLY THE OWNERS GET IT (founder, 2026-12-31). The promise was made on an
// owner-only page, and only an owner can open the setup page it links to.
//
// IT REFUSES WHILE `partner_stores` IS OFF, at the preview as well as at the
// send, because every sentence in it would be false. So the order is: flip
// the switch, then send this.
//
// THREE VERSIONS, because on the day the switch goes on almost no shop is
// live. A shop cannot add a bank account until then (the payout routes answer
// 503 while the switch is off), and Flash still has to place a test order
// with it afterwards. Telling those shops "you are live", or that they will
// go live "on their own", would be untrue:
//
//   live        all five gates hold
//   steps_left  the owner still has something to do
//   test_order  the owner is done and only Flash's test order is left
//
// Which gates hold comes from services/storeReview.js, the same read the
// review screen above the button shows. No gate is decided here.
//
// WHO HAS ALREADY HAD IT is a row per shop in public.daily_job_runs, claimed
// before the send by the same INSERT ... ON CONFLICT DO NOTHING the daily
// jobs use. That is what makes a double click safe: two requests cannot both
// claim one shop. A claim is handed back only when nothing reached that shop,
// so pressing the button again emails exactly the shops that were missed.
//
// THE AUDIT ROW IS WRITTEN FIRST and must succeed (AdminAction.logStrict). If
// Flash cannot record who sent this, it does not go out.

const AdminAction = require('../models/AdminAction');
const DailyJobRun = require('../models/DailyJobRun');
const dailyRunService = require('./dailyRunService');
const emailService = require('./emailService');
const partnerStores = require('./partnerStores');
const storeGates = require('./storeGates');
const storeReview = require('./storeReview');
const { formatDay } = require('../utils/format');

const MARKER_PREFIX = 'store-launch-announcement:';
const ACTION_SENDING = 'store_launch_announcement';
const ACTION_RESULT = 'store_launch_announcement_result';

const MESSAGES = Object.freeze({
  SWITCHED_OFF: 'Partner shops are still switched off, so this email would be false.',
  NO_SHOPS: 'There are no approved partner shops to email yet.',
  ALL_TOLD: 'Every approved partner shop has already had this email.',
  NO_OWNERS: 'None of the shops left to email has an active owner login.',
  AUDIT_FAILED: 'The audit record could not be written, so nothing was sent. Please try again.',
  UNREADABLE: 'The shops could not be checked just now. Nothing was sent.',
});

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Which of the three emails a shop should get. */
function versionFor(shop) {
  if (shop.missing.length === 0) return 'live';
  return shop.missing.some((gate) => gate !== 'test_order') ? 'steps_left' : 'test_order';
}

/** "Sent on 2 January to 7 shops and on 5 January to 1 shop. ..." or null. */
function alreadySentLine(markers) {
  if (!markers.length) return null;
  const perDay = new Map();
  for (const { sastDate } of markers) perDay.set(sastDate, (perDay.get(sastDate) || 0) + 1);
  const days = [...perDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, n]) => `on ${formatDay(day)} to ${count(n, 'shop')}`);
  return `Sent ${days.join(' and ')}. Only shops that haven't had it will be emailed.`;
}

/**
 * Work out exactly what a send would do right now. Reads only.
 *
 * `canSend` false always comes with a `message` that says why.
 */
async function plan() {
  const refuse = (message, extra = {}) => ({ canSend: false, message, shops: [], ...extra });

  if (!(await partnerStores.partnerStoresLive())) return refuse(MESSAGES.SWITCHED_OFF);

  const [{ stores }, markers] = await Promise.all([
    storeReview.listForReview(),
    DailyJobRun.listByPrefix(MARKER_PREFIX),
  ]);
  const approved = stores.filter((s) => s.status === 'approved' && s.is_active && !s.is_flash_owned);
  if (!approved.length) return refuse(MESSAGES.NO_SHOPS);

  const alreadySent = alreadySentLine(markers);
  const told = new Set(markers.map((row) => row.key));
  const waiting = approved.filter((s) => !told.has(s.id));
  if (!waiting.length) return refuse(MESSAGES.ALL_TOLD, { alreadySent });

  const owners = await emailService.getStoreOwnerRecipients(waiting.map((s) => s.id));
  const shops = waiting
    .filter((s) => (owners.get(s.id) || []).length)
    .map((s) => ({
      id: s.id, name: s.name, version: versionFor(s), missing: s.missing, recipients: owners.get(s.id),
    }));
  const withoutOwner = waiting.filter((s) => !(owners.get(s.id) || []).length).map((s) => s.name);
  const noOwner = withoutOwner.length
    ? `No active owner login, so these can't be emailed: ${withoutOwner.join(', ')}.`
    : null;
  if (!shops.length) return refuse(MESSAGES.NO_OWNERS, { alreadySent, noOwner });

  const addresses = shops.reduce((sum, s) => sum + s.recipients.length, 0);
  const budget = await emailService.alertEmailBudgetToday();
  const left = Math.max(0, budget.limit - budget.sent);
  if (addresses > left) {
    return refuse(
      `This needs ${count(addresses, 'email')} and today's budget has ${left} left. Nothing was sent.`,
      { alreadySent, noOwner },
    );
  }

  const inVersion = (version) => shops.filter((s) => s.version === version).length;
  return {
    canSend: true,
    message: `This will email ${count(shops.length, 'shop')} (${count(addresses, 'address', 'addresses')}): `
      + `${inVersion('live')} live, ${inVersion('steps_left')} with steps left, `
      + `${inVersion('test_order')} waiting for our test order. Today's email budget has ${left} left.`,
    alreadySent,
    noOwner,
    shops,
    addresses,
  };
}

/** What the screen may be given: sentences, never an address or a shop list. */
const forScreen = ({ canSend, message, alreadySent = null, noOwner = null }) => (
  { canSend, message, alreadySent, noOwner });

async function preview() {
  try {
    return forScreen(await plan());
  } catch (err) {
    console.error(`[StoreLaunch] preview failed: ${err.message}`);
    return forScreen({ canSend: false, message: MESSAGES.UNREADABLE });
  }
}

/** Email one shop. True only when it reached at least one of its owners. */
async function sendTo(shop) {
  try {
    const result = await emailService.sendStoreLaunchAnnouncementEmail({
      storeId: shop.id,
      storeName: shop.name,
      version: shop.version,
      // The owner's own steps, in the words the setup page uses. Flash's test
      // order is not the owner's to do, so it is never in this list.
      stepsLeft: storeGates.describeMissing(shop.missing.filter((gate) => gate !== 'test_order')),
      testOrderLeft: shop.missing.includes('test_order'),
      recipients: shop.recipients,
    });
    return result.sent > 0;
  } catch (err) {
    console.error(`[StoreLaunch] store ${shop.id} failed: ${emailService.redactEmails(err.message)}`);
    return false;
  }
}

/** Send it. `canSend` in the answer is always false: press Preview again first. */
async function send({ adminId, now = new Date() }) {
  let planned;
  try {
    // Worked out again here, never taken from the page: the preview may be an
    // hour old, and the switch or the budget may have changed since.
    planned = await plan();
  } catch (err) {
    console.error(`[StoreLaunch] send could not be planned: ${err.message}`);
    return forScreen({ canSend: false, message: MESSAGES.UNREADABLE });
  }
  if (!planned.canSend) return forScreen(planned);

  try {
    await AdminAction.logStrict(adminId, ACTION_SENDING, 'stores', null, {
      store_ids: planned.shops.map((s) => s.id), shops: planned.shops.length, addresses: planned.addresses,
    });
  } catch (err) {
    console.error(`[StoreLaunch] audit failed, nothing sent: ${err.message}`);
    return forScreen({ canSend: false, message: MESSAGES.AUDIT_FAILED });
  }

  const sent = [];
  const missed = [];
  let takenByAnother = 0;
  for (const shop of planned.shops) {
    const marker = `${MARKER_PREFIX}${shop.id}`;
    const claim = await dailyRunService.claimToday(marker, now);
    if (!claim.claimed) {
      // Not claimed and not failed: another click has this shop already.
      if (claim.failed) missed.push(shop);
      else takenByAnother += 1;
      continue;
    }
    if (await sendTo(shop)) {
      sent.push(shop);
    } else {
      await dailyRunService.releaseToday(marker, claim.sastDate);
      missed.push(shop);
    }
  }

  await AdminAction.log(adminId, ACTION_RESULT, 'stores', null, {
    sent_store_ids: sent.map((s) => s.id), missed_store_ids: missed.map((s) => s.id),
  });

  const message = [];
  if (sent.length || missed.length) message.push(`Sent to ${count(sent.length, 'shop')}.`);
  if (missed.length) {
    message.push(`Not reached: ${missed.map((s) => s.name).join(', ')}. `
      + 'Preview and send again to email only those.');
  }
  // The other send may have missed a shop, and only its own answer names it.
  if (takenByAnother) {
    message.push('Another send had already started, so nothing was sent twice. '
      + 'Preview again to check that every shop got it.');
  }
  return forScreen({ canSend: false, message: message.join(' ') });
}

module.exports = {
  preview, send, versionFor, MESSAGES, MARKER_PREFIX, ACTION_SENDING, ACTION_RESULT,
};
