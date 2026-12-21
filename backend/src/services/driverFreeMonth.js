'use strict';
// Free first month for drivers (founder-approved, 2026-12-16; PR 1 of 2).
//
// Every approved driver who has never had any driver_subscriptions row gets
// one R0 'monthly' plan (30 days, unlimited deliveries), once ever. The 30
// days start at approval:
//   (a) Admin.updateDriverStatus calls grantIfEligible right after a driver
//       is approved (both approval paths: the admin panel's Approve action
//       and PATCH /api/admin/drivers/:id/status);
//   (b) fallback: GET /api/drivers/me (every driver-app cold start and
//       refresh) grants it to an approved driver with no plan history, which
//       covers drivers approved before this shipped and a grant that failed
//       in (a).
//
// Nothing checks plans yet (founder decision 6, #102): until PR 2 adds the
// plan check, a way to pay and the reminders, the month only starts the
// clock. If PR 2 never ships, trial rows simply expire and plans stay free.
//
// Off switch: the driver_free_month row in the admin panel (seeded on by v50,
// 2026-12-21), or FEATURE_DRIVER_FREE_MONTH=off in Render plus a restart.
// With no row it is on. Off stops new grants only; months already granted run
// out normally.
const Subscription = require('../models/Subscription');
const { featureSwitches } = require('./featureSwitches');

const SWITCH_KEY = 'driver_free_month';

async function isOn() {
  return featureSwitches.isEnabled(SWITCH_KEY);
}

// Never throws: a failed grant must not undo an approval or break a profile
// load. Returns the new row or null.
async function grantIfEligible(driverId) {
  try {
    if (!(await isOn())) return null;
    const row = await Subscription.grantDriverFreeMonth(driverId);
    if (row) console.log(`[FreeMonth] granted to driver ${driverId}, ends ${new Date(row.expires_at).toISOString()}`);
    return row;
  } catch (err) {
    console.error(`[FreeMonth] grant failed for driver ${driverId}:`, err.message);
    return null;
  }
}

// For the profile response: { ends_at } while the driver's free month is the
// plan running now, otherwise null. Grants first when the driver is approved
// and has no plan history (the fallback, b). Never throws.
async function freeMonthForProfile(driver) {
  if (!driver || driver.status !== 'approved') return null;
  try {
    const state = await Subscription.getDriverFreeMonthState(driver.id);
    if (state.freeMonthEndsAt) return { ends_at: new Date(state.freeMonthEndsAt).toISOString() };
    if (state.hasHistory) return null;
    const row = await grantIfEligible(driver.id);
    return row ? { ends_at: new Date(row.expires_at).toISOString() } : null;
  } catch (err) {
    console.error(`[FreeMonth] profile check failed for driver ${driver.id}:`, err.message);
    return null;
  }
}

module.exports = { SWITCH_KEY, isOn, grantIfEligible, freeMonthForProfile };
