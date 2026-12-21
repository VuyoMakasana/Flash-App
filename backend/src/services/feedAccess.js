'use strict';

// Feed phase 1 (founder decisions, 2026-12-20): who can see and use the
// customer Feed.
//
//   - FEATURE_FEED=off (Render, needs a restart): nobody. The emergency
//     backstop, as for every switch.
//   - the `feed` switch on (admin panel): every signed-in customer.
//   - the switch off or missing, or the check failing (it fails CLOSED):
//     only the customers on the preview list (decision 3), so the founder can
//     test with real accounts before switching it on for everyone.
//
// The preview list is FEED_PREVIEW_USER_IDS: customer account ids (users.id)
// separated by commas. Anything that isn't an id is ignored, and only the
// count is logged, never the value.

const { featureSwitches } = require('./featureSwitches');
const { featureIsOn } = require('../middleware/requireFeature');

const FEED = 'feed';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let parsed = { raw: undefined, ids: new Set() };

// Parsed once per value, so the warning is logged once, not on every request.
function previewUserIds(raw = process.env.FEED_PREVIEW_USER_IDS) {
  if (raw === parsed.raw) return parsed.ids;
  const ids = new Set();
  let invalid = 0;
  for (const part of String(raw ?? '').split(',')) {
    const candidate = part.trim().toLowerCase();
    if (!candidate) continue;
    if (UUID.test(candidate)) ids.add(candidate);
    else invalid += 1;
  }
  if (invalid) console.warn(`[Feed] FEED_PREVIEW_USER_IDS: ignored ${invalid} value(s) that are not account ids`);
  parsed = { raw, ids };
  return ids;
}

// Is the Feed on for everyone? The store portal shows this as "live".
async function feedIsLive(switches = featureSwitches) {
  return featureIsOn(FEED, switches);
}

// Can this customer see and use the Feed?
async function canUseFeed(userId, { switches = featureSwitches, env = process.env } = {}) {
  if (switches.envOverrideOff(FEED)) return false;
  if (await feedIsLive(switches)) return true;
  return typeof userId === 'string' && previewUserIds(env.FEED_PREVIEW_USER_IDS).has(userId.toLowerCase());
}

module.exports = { FEED, canUseFeed, feedIsLive, previewUserIds };
