// Free first month for drivers (2026-12-16). The server sends
// driver.free_month = { ends_at } while the driver's free month is the plan
// running now (GET /api/drivers/me), otherwise null.
//
// The end date is shown in SAST (UTC+2, no daylight saving), worked out by
// hand so it doesn't depend on the phone's time-zone support.

const DAY_MS = 24 * 60 * 60 * 1000;
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// "Free month: 12 days left (ends 14 January)", or null when there is no
// free month running (none, ended, or an unreadable date).
export function freeMonthText(freeMonth, now = Date.now()) {
  const endsAt = Date.parse(freeMonth?.ends_at ?? '');
  if (!Number.isFinite(endsAt) || endsAt <= now) return null;
  const daysLeft = Math.ceil((endsAt - now) / DAY_MS);
  const sast = new Date(endsAt + SAST_OFFSET_MS);
  const ends = `${sast.getUTCDate()} ${MONTHS[sast.getUTCMonth()]}`;
  return `Free month: ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left (ends ${ends})`;
}
