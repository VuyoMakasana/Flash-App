// FI-262 (G-C, decisions F1/F2): one meaning of "this driver has gone
// silent", shared by the connection-lost cron, auto-match and the offer push.
//
// Signal: drivers.updated_at, as the connection-lost cron already used. It
// moves on every location write (background task, the app's foreground
// heartbeat), on going online and on saving the push token. It also moves on
// a few things that are not signs of life (a customer's rating, an admin
// status change), so a driver can look active for up to 25 minutes longer
// than they are; a dedicated last_seen_at column is recorded as an FI.
//
// On iOS the background location task only reports after the phone moves
// 20 m, so a parked driver with Flash in the background goes silent. The
// reminder below asks them to open Flash, which sends a heartbeat and puts
// them back into matching.

const pool = require("../config/database");
const { isWithinOperatingHours } = require("./operatingHoursService");

// F1: shared with the connection-lost cron (server.js).
const DRIVER_SILENT_MINUTES = 25;

// The reminder runs inside the connection-lost cron, every 10 minutes.
const REMINDER_INTERVAL_MINUTES = 10;

// SQL condition (for drivers aliased `d`) meaning "heard from recently".
// $n is DRIVER_SILENT_MINUTES.
function recentlyHeardFromSql(paramIndex) {
  return `d.updated_at >= NOW() - make_interval(mins => $${paramIndex})`;
}

// The tick this run belongs to: the nearest 10-minute boundary. The cron
// fires on those boundaries, so using the tick (not the moment the job
// happened to start) makes the windows below fit together exactly, whether
// a run starts a few seconds late or a few milliseconds early.
function tickFor(now) {
  const ms = REMINDER_INTERVAL_MINUTES * 60 * 1000;
  return new Date(Math.round(now.getTime() / ms) * ms);
}

// F2: remind each online, idle driver ONCE per silent spell, and only while
// Flash is open for orders (operatingHoursService: 07:00–19:00 SAST; outside
// those hours orders wait for the morning and drivers get none).
//
// "Once" needs no memory: a driver is reminded at the tick where their
// silence is at least 25 and less than 35 minutes old. Ticks are 10 minutes
// apart, so every silent spell passes through that window at exactly one
// tick. Consequences, by design:
//   - a restart or deploy can never send the reminder twice, or send a burst
//     to every silent driver: drivers silent for longer than 35 minutes are
//     outside the window and are never reminded again in that spell;
//   - a tick that doesn't run (process asleep, restarting, or the previous
//     run still going) means the drivers in that window get no reminder for
//     this spell; nothing is sent late;
//   - a new sign of life (moving, opening Flash) starts a new spell, which
//     can get its own reminder 25 minutes later.
async function remindSilentDrivers({ now = new Date() } = {}) {
  const tick = tickFor(now);
  if (!isWithinOperatingHours(tick)) return { reminded: 0, closed: true };

  const { rows } = await pool.query(
    `SELECT d.id
       FROM drivers d
      WHERE d.is_online = true
        AND d.status = 'approved'
        AND d.push_token IS NOT NULL
        AND d.updated_at <  $1::timestamptz - make_interval(mins => $2)
        AND d.updated_at >= $1::timestamptz - make_interval(mins => $3)
        AND NOT EXISTS (
          SELECT 1 FROM orders o
          WHERE o.driver_id = d.id
            AND o.status IN ('driver_assigned', 'driver_arrived_store', 'picked_up', 'in_transit')
        )`,
    [tick.toISOString(), DRIVER_SILENT_MINUTES, DRIVER_SILENT_MINUTES + REMINDER_INTERVAL_MINUTES],
  );

  const { notifyDriverAvailabilityReminder } = require("./notificationService");
  for (const { id } of rows) notifyDriverAvailabilityReminder(id); // background, never rejects
  return { reminded: rows.length, closed: false };
}

module.exports = {
  DRIVER_SILENT_MINUTES,
  REMINDER_INTERVAL_MINUTES,
  recentlyHeardFromSql,
  tickFor,
  remindSilentDrivers,
};
