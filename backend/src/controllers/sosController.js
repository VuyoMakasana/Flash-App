'use strict';

/**
 * sosController.js
 *
 * One-tap SOS/safety action, available to both customer and driver during
 * an active delivery — deliberately simple (one insert, one admin alert),
 * since this needs to work reliably under stress rather than be
 * feature-rich. No separate workflow/status machine: sos_alerts rows have
 * an acknowledged_at/acknowledged_by pair ready for whenever an admin
 * interface exists to use them, but building a full acknowledgment
 * workflow with no admin UI to call it from would be premature scope.
 */

const db = require('../config/database');
const SosAlert = require('../models/SosAlert');
const alertService = require('../services/alertService');

class SosController {
  static async trigger(req, res) {
    const { orderId } = req.params;
    const { lat, lng } = req.body;
    const io = req.app.get('io');

    try {
      const orderResult = await db.query(
        `SELECT id, order_number, user_id, driver_id, status, pickup_address, dropoff_address
         FROM orders WHERE id = $1`,
        [orderId],
      );
      if (!orderResult.rows.length) {
        return res.status(404).json({ error: 'Order not found' });
      }
      const order = orderResult.rows[0];

      const allowed =
        (req.userRole === 'user' && String(order.user_id) === String(req.userId)) ||
        (req.userRole === 'driver' && String(order.driver_id) === String(req.userId));
      if (!allowed) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const alert = await SosAlert.create(orderId, req.userRole, req.userId, lat, lng);

      // FI-345: nothing is connected to the 'admin' socket room, so this emit
      // reaches nobody. Left in place deliberately; the alert below is the
      // real channel. (This payload stays as it is: it never leaves the
      // server, because there is no client to receive it.)
      if (io) {
        io.to('admin').emit('sos_alert', {
          id: alert.id,
          orderId,
          triggeredByRole: req.userRole,
          triggeredById: req.userId,
          lat: alert.lat,
          lng: alert.lng,
          pickupAddress: order.pickup_address,
          dropoffAddress: order.dropoff_address,
          orderStatus: order.status,
          createdAt: alert.created_at,
          message: `SOS triggered by ${req.userRole} on order ${orderId}`,
        });
      } else {
        console.error(`[SOS] ALERT with no io instance available — orderId=${orderId} role=${req.userRole} userId=${req.userId}`);
      }

      // Fired without awaiting — the in-app "help is on the way" response
      // below must never wait on an SMTP round trip. The .catch() here
      // means a bug in the alert path can NEVER affect the response a user
      // in a real emergency is waiting on. Addendum 2 §4's own notification
      // tiering named this the single most important item to wire up first,
      // ahead of every other return/cancellation/threshold notification
      // named alongside it.
      //
      // Stage A PR 2: this goes through alertService.raise() now, so Stage B
      // adds WhatsApp here without touching this controller -- the channel an
      // SOS most wants. Same recipients: raise() hands off to the same
      // sendAdminAlertEmail.
      //
      // ───────────────────────────────────────────────────────────────────
      // THE ONE EXCEPTION TO THE NO-PERSONAL-DATA RULE IN AN ALERT BODY.
      // Founder decision, 2026-12-25, for SAFETY: in an emergency speed
      // matters more than the rule, so an SOS alert — and ONLY an SOS alert —
      // carries the live-location Google Maps link (when a location was
      // recorded) and a direct link to this alert in the admin panel. Every
      // other alert in the system stays free of personal data; do not copy
      // this pattern into one.
      //
      // Still deliberately absent, even here: the pickup and dropoff
      // addresses, and anybody's name, phone number or email address. The
      // addresses are on the alert's own admin-panel page, which the link
      // below opens directly.
      // ───────────────────────────────────────────────────────────────────
      const mapsLink = alert.lat != null && alert.lng != null
        ? `https://www.google.com/maps/search/?api=1&query=${alert.lat},${alert.lng}`
        : null;
      // NOT APP_URL: that is the PUBLIC SITE (flashdelivery.co.za), as
      // middleware/cors.js and routes/paymentReturnRoutes.js both record, so
      // a link built on it would be dead (founder, 2026-12-25). The admin
      // panel is served by the BACKEND at ADMIN_PANEL_PATH = '/admin-panel',
      // which in production is https://api.flashdelivery.co.za/admin-panel.
      // Built the same way paymentReturnUrl() builds its production address:
      // the API's own public host in production, and no link at all anywhere
      // else — a localhost link in an admin's inbox is worse than none, and
      // the body still names the alert id. No new env var.
      //
      // The path: AdminJS builds a record URL as
      // {rootPath}/resources/{resourceId}/records/{id}/{action}, and
      // @adminjs/sql's Resource.id() returns the table name — so sos_alerts.
      const adminLink = process.env.NODE_ENV === 'production'
        ? `https://api.flashdelivery.co.za/admin-panel/resources/sos_alerts/records/${alert.id}/show`
        : null;

      alertService.raise({
        event: 'sos',
        title: `SOS ALERT — order ${order.order_number || orderId}`,
        lines: [
          `Order: ${order.order_number || orderId}`,
          `Order ID: ${orderId}`,
          `Order status: ${order.status}`,
          `Triggered by: the ${req.userRole} on this order`,
          `Alert ID: ${alert.id}`,
          mapsLink
            ? `Live location when the alert was raised: ${mapsLink}`
            : 'No live location was provided with the alert.',
          "Acknowledge it in the admin panel as soon as you've responded.",
        ],
        link: adminLink,
      }).catch((alertErr) => console.error('[SOS] Failed to raise the alert:', alertErr.message));

      return res.status(201).json({
        success: true,
        message: 'Help is on the way. Support has been notified.',
      });
    } catch (err) {
      console.error('[SOS] trigger error:', err.message);
      // A safety feature must never fail silently with just a generic error —
      // if the app itself can't get the alert through, the user needs to
      // know to fall back to calling emergency services directly.
      return res.status(500).json({
        error: 'Could not send SOS alert through the app. If you are in immediate danger, please call emergency services directly.',
      });
    }
  }
}

module.exports = SosController;
