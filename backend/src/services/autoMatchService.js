'use strict';

/**
 * autoMatchService.js
 *
 * Implements the customer-facing "Any Available Driver" checkout option
 * (orders.delivery_mode = 'fleet') — auto-assigns the nearest online,
 * available driver to an order once it's paid and waiting for a driver.
 *
 * Split out from fleetIntelligenceService.js, which is a completely
 * separate, admin-only demand-clustering/analytics tool. The two used to
 * share a file (and this feature's customer-facing copy used to say "Flash
 * Fleet", the same name as that admin tool) — a real naming collision risk,
 * not just a cosmetic one, given fleetIntelligenceService.js was previously
 * found reaching drivers when it shouldn't have (see fleetIntelligenceService.js's
 * own header comment). This function was always correctly customer-facing
 * and never touched the admin-only path, but keeping it in the same file
 * under a shared name made that far too easy to get wrong in the future.
 */

const pool = require("../config/database");
const { assignDriver } = require("./orderStateMachineService");
const UserBlock = require("../models/UserBlock");
const { DRIVER_SILENT_MINUTES, recentlyHeardFromSql } = require("./driverAvailability");

async function autoAssignNearestDriver(orderId, io) {
  const orderResult = await pool.query(
    `SELECT id, user_id, delivery_mode, status,
            preferred_driver_id, preferred_driver_expires_at,
            pickup_lat, pickup_lng
     FROM orders WHERE id = $1`,
    [orderId],
  );

  if (!orderResult.rows.length) return null;
  const order = orderResult.rows[0];
  if (order.delivery_mode !== "fleet") return null;
  if (order.status !== "waiting_for_driver") return null;

  // FI-361: skip only while the trusted-driver window is actually LIVE.
  // This used to be a bare `|| order.preferred_driver_id` presence check with
  // no expiry test -- the only reader of this field in the codebase without
  // one -- so an order that ever had a preferred driver was written off by
  // auto-match permanently, long after the 3-minute window died. Every other
  // reader spells the test exactly this way:
  //   orderStateMachineService.js assignDriver (the window gate),
  //   orderStateMachineService.js markReadyForPickup,
  //   notificationService.js notifyDriversNewOrder,
  //   models/Payment.js's cash broadcast,
  // and models/Driver.js's SQL does the same thing in four branches. An id
  // with a NULL expiry counts as open, which is that filter's third branch.
  const hasUnexpiredPreference =
    order.preferred_driver_id &&
    order.preferred_driver_expires_at &&
    new Date(order.preferred_driver_expires_at).getTime() > Date.now();

  if (hasUnexpiredPreference) return null;

  // §2.7 audit: exclude any driver either direction of a chat block pairs
  // this customer with -- a block only prevents *future* pairing, so this
  // doesn't touch orders already in progress. Fetched once as a plain id
  // array (a single indexed lookup against user_blocks, bounded by this
  // one customer's own block count, never the whole table) rather than a
  // per-candidate-driver correlated subquery in the query below -- keeps
  // the driver-matching query's cost independent of how large user_blocks
  // grows as the platform scales.
  const blockedDriverIds = await UserBlock.getBlockedDriverIdsForUser(order.user_id);

  const nearby = await pool.query(
    `SELECT d.id,
            (6371 * acos(
              cos(radians($1)) * cos(radians(d.current_lat)) *
              cos(radians(d.current_lng) - radians($2)) +
              sin(radians($1)) * sin(radians(d.current_lat))
            )) AS distance_km
     FROM drivers d
     WHERE d.is_online = true
       AND d.status = 'approved'
       AND d.current_lat IS NOT NULL
       AND d.current_lng IS NOT NULL
       -- FI-262: skip drivers we haven't heard from recently (same cutoff
       -- as the connection-lost cron): their position is stale and their
       -- phone may be off.
       AND ${recentlyHeardFromSql(4)}
       AND NOT EXISTS (
         SELECT 1 FROM orders o
         WHERE o.driver_id = d.id
           AND o.status IN ('driver_assigned', 'driver_arrived_store', 'picked_up', 'in_transit')
       )
       AND NOT (d.id = ANY($3::uuid[]))
     ORDER BY distance_km ASC
     LIMIT 1`,
    [order.pickup_lat, order.pickup_lng, blockedDriverIds, DRIVER_SILENT_MINUTES],
  );

  if (!nearby.rows.length) return null;

  const driverId = nearby.rows[0].id;
  // FI-361 (founder review): the window is re-checked under `FOR UPDATE`
  // inside assignDriver as well, not just in the read above. Today that is
  // redundant -- the expiry is written once by Order.create and only ever
  // cleared, so a window dead at the SELECT cannot be alive here. It is set
  // because FI-366's likely fix (start the window when the order reaches
  // waiting_for_driver) would make the expiry restartable, and from that
  // moment this flag is the only thing stopping auto-match from handing a
  // reserved order to a stranger in the gap between the two reads.
  const assigned = await assignDriver(orderId, driverId, { io, enforceTrustedDriverWindow: true });
  // G-C finding #6c: the driver hears about the assignment directly. Sent in
  // the background; never holds up the caller.
  const { notifyDriverAssigned } = require('./notificationService');
  notifyDriverAssigned(driverId, orderId); // never rejects
  return assigned;
}

module.exports = { autoAssignNearestDriver };
