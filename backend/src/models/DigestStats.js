'use strict';

const BaseModel = require('./BaseModel');
const { ORDER_STATES } = require('../services/orderStateMachineService');

// ─── The read-only counts behind the 19:30 SAST evening digest ─────────────
//
// Every method takes one parameter: the SAST calendar day as 'YYYY-MM-DD'
// (cronRunner.sastDateKey). Counts and rand amounts only — no method here
// selects a name, an email, a phone number, an address, an order number, an
// id, or any free text. That is not a convention, it is what the digest is
// allowed to contain (founder's condition, 2026-12-25).
//
// ─── WHY THERE ARE TWO DAY EXPRESSIONS ─────────────────────────────────────
//
// This schema mixes the two timestamp kinds, and the SAST day boundary is
// wrong for one of them if you use the other's expression:
//
//   timestamptz          -- order_cancellations.created_at, payment_refunds.*,
//                           orders.delivered_at and the four flag/escalation
//                           columns, chat_reports, feed_reports,
//                           driver_penalties, driver_ratings, app_ratings,
//                           marketing_applications, marketing_waitlist,
//                           marketing_contact_messages, stores
//   timestamp (no zone)  -- orders.created_at, payments.created_at,
//                           drivers.created_at, return_requests.created_at
//
// The no-zone columns hold UTC digits, because every connection to this
// database runs with its session timezone at UTC (the same fact Order.js:518
// records for drivers.updated_at). They must be re-tagged as UTC BEFORE being
// converted, or Postgres reads them as already being in the target zone and
// the result is two hours out — which silently moves every order placed after
// 22:00 SAST onto the wrong day. Integration tests assert both at 22:30 UTC.
const tzDay = (col) => `(${col} AT TIME ZONE 'Africa/Johannesburg')::date = $1::date`;
const utcDay = (col) => `((${col} AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Johannesburg')::date = $1::date`;

// "Reached 'waiting for a driver'" — derived from the state machine's own
// list rather than spelled out again here, so a state added there cannot
// quietly drop out of this count. 'cancelled' is excluded: it is reachable
// from anywhere, so it says nothing about whether the order was ever ready.
// 'en_route' is the legacy name normalised to driver_arrived_store
// (LEGACY_STATE_MAP) and can still be in old rows.
const READY_OR_LATER = [
  ...ORDER_STATES.slice(ORDER_STATES.indexOf('waiting_for_driver')).filter((s) => s !== 'cancelled'),
  'en_route',
];

// The five real reason strings written into order_cancellations by the
// automatic paths, checked against the inserts themselves rather than from
// memory: orderStateMachineService.js (store_preparation_timeout,
// no_driver_available_timeout, payment_never_initiated_timeout),
// paymentReconciliationJob.js (payment_not_completed_timeout) and server.js's
// store-acceptance cron (store_acceptance_timeout).
const CANCEL_REASONS = Object.freeze({
  NO_DRIVER: 'no_driver_available_timeout',
  STORE_ACCEPTANCE: 'store_acceptance_timeout',
  STORE_PREPARATION: 'store_preparation_timeout',
  PAYMENT_NEVER_INITIATED: 'payment_never_initiated_timeout',
  PAYMENT_NOT_COMPLETED: 'payment_not_completed_timeout',
});

const n = (value) => Number(value ?? 0);

class DigestStats extends BaseModel {
  /**
   * Orders placed today, by payment method, plus the two counts that can only
   * be keyed on the order's own day because the event itself is not
   * timestamped anywhere (founder's decision D3, 2026-12-25): an order
   * reaching 'waiting for a driver', and a delivery code cancelled after five
   * wrong tries (orders.cash_otp_attempts, no timestamp of its own). The
   * digest says in plain words that both are "orders placed today" counts.
   */
  static async ordersPlaced(sastDate) {
    const result = await this.query(
      `SELECT
         count(*)::int AS placed,
         count(*) FILTER (WHERE payment_method = 'cash')::int AS cash,
         count(*) FILTER (WHERE payment_method IS NOT NULL
                            AND payment_method <> 'cash')::int AS card,
         count(*) FILTER (WHERE payment_method IS NULL)::int AS unknown_method,
         count(*) FILTER (WHERE status::text = ANY($2::text[]))::int AS reached_ready,
         count(*) FILTER (WHERE COALESCE(cash_otp_attempts, 0) >= 5)::int AS code_cancelled
       FROM orders
       WHERE ${utcDay('created_at')}`,
      [sastDate, READY_OR_LATER],
    );
    const r = result.rows[0] || {};
    return {
      placed: n(r.placed),
      card: n(r.card),
      cash: n(r.cash),
      unknownMethod: n(r.unknown_method),
      reachedReady: n(r.reached_ready),
      codeCancelled: n(r.code_cancelled),
    };
  }

  /**
   * The order events that DO carry their own timestamptz: delivered today
   * (orders.delivered_at), of which completed; plus the two escalation
   * columns and the stuck-at-delivered flag. These are the honest per-event
   * counts, unlike the two above.
   */
  static async orderEvents(sastDate) {
    const result = await this.query(
      `SELECT
         count(*) FILTER (WHERE delivered_at IS NOT NULL
                            AND ${tzDay('delivered_at')})::int AS delivered,
         count(*) FILTER (WHERE delivered_at IS NOT NULL
                            AND ${tzDay('delivered_at')}
                            AND status = 'completed')::int AS completed,
         count(*) FILTER (WHERE acceptance_escalated_at IS NOT NULL
                            AND ${tzDay('acceptance_escalated_at')})::int AS escalated_acceptance,
         count(*) FILTER (WHERE preparation_escalated_at IS NOT NULL
                            AND ${tzDay('preparation_escalated_at')})::int AS escalated_preparation,
         count(*) FILTER (WHERE stuck_delivery_flagged_at IS NOT NULL
                            AND ${tzDay('stuck_delivery_flagged_at')})::int AS stuck_delivered
       FROM orders
       WHERE delivered_at IS NOT NULL
          OR acceptance_escalated_at IS NOT NULL
          OR preparation_escalated_at IS NOT NULL
          OR stuck_delivery_flagged_at IS NOT NULL`,
      [sastDate],
    );
    const r = result.rows[0] || {};
    return {
      delivered: n(r.delivered),
      completed: n(r.completed),
      escalated: n(r.escalated_acceptance) + n(r.escalated_preparation),
      stuckAtDelivered: n(r.stuck_delivered),
    };
  }

  /**
   * Today's cancellations, split five ways (founder's decision D6): the
   * customer, no driver, the store not accepting in time, payment never
   * completed, and everything else. 'Everything else' is a real remainder,
   * not a bucket for the unclassified: driver cancellations and admin
   * cancellations land there, and the digest says so.
   */
  static async cancellations(sastDate) {
    const result = await this.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE cancelled_by_role = 'user')::int AS by_customer,
         count(*) FILTER (WHERE reason = $2)::int AS no_driver,
         count(*) FILTER (WHERE reason IN ($3, $4))::int AS store_not_accepted,
         count(*) FILTER (WHERE reason IN ($5, $6))::int AS payment_not_completed
       FROM order_cancellations
       WHERE ${tzDay('created_at')}`,
      [
        sastDate,
        CANCEL_REASONS.NO_DRIVER,
        CANCEL_REASONS.STORE_ACCEPTANCE,
        CANCEL_REASONS.STORE_PREPARATION,
        CANCEL_REASONS.PAYMENT_NEVER_INITIATED,
        CANCEL_REASONS.PAYMENT_NOT_COMPLETED,
      ],
    );
    const r = result.rows[0] || {};
    const total = n(r.total);
    const byCustomer = n(r.by_customer);
    const noDriver = n(r.no_driver);
    const storeNotAccepted = n(r.store_not_accepted);
    const paymentNotCompleted = n(r.payment_not_completed);
    return {
      total,
      byCustomer,
      noDriver,
      storeNotAccepted,
      paymentNotCompleted,
      other: Math.max(0, total - byCustomer - noDriver - storeNotAccepted - paymentNotCompleted),
    };
  }

  /**
   * Money. Card payments actually recorded today (payments rows written by
   * Payment.js with status 'paid', type 'store' — NOT orders.payment_status,
   * which moves on to 'assigned'/'held'/'released' and so cannot be counted
   * after the fact), and refunds started and completed today.
   */
  static async money(sastDate) {
    const payments = await this.query(
      `SELECT count(*)::int AS count, COALESCE(SUM(amount), 0)::float8 AS total
         FROM payments
        WHERE status = 'paid' AND type = 'store' AND ${utcDay('created_at')}`,
      [sastDate],
    );
    const refunds = await this.query(
      `SELECT
         count(*) FILTER (WHERE ${tzDay('created_at')})::int AS started,
         COALESCE(SUM(amount) FILTER (WHERE ${tzDay('created_at')}), 0)::float8 AS started_total,
         count(*) FILTER (WHERE status = 'completed'
                            AND completed_at IS NOT NULL
                            AND ${tzDay('completed_at')})::int AS completed,
         COALESCE(SUM(amount) FILTER (WHERE status = 'completed'
                            AND completed_at IS NOT NULL
                            AND ${tzDay('completed_at')}), 0)::float8 AS completed_total
       FROM payment_refunds`,
      [sastDate],
    );
    const p = payments.rows[0] || {};
    const r = refunds.rows[0] || {};
    return {
      cardPayments: n(p.count),
      cardPaymentsTotal: n(p.total),
      refundsStarted: n(r.started),
      refundsStartedTotal: n(r.started_total),
      refundsCompleted: n(r.completed),
      refundsCompletedTotal: n(r.completed_total),
    };
  }

  /**
   * Reports, applications and suspensions. The auto-suspension is counted
   * from the driver_penalties row the cron writes alongside it
   * (server.js:603, `Auto-suspended by system: …`), which is the only durable
   * record that it happened; the LIKE is anchored so a penalty an admin typed
   * cannot match it.
   */
  static async reports(sastDate) {
    const result = await this.query(
      `SELECT
         (SELECT count(*)::int FROM chat_reports WHERE ${tzDay('created_at')}) AS chat_reports,
         (SELECT count(*)::int FROM feed_reports WHERE ${tzDay('created_at')}) AS feed_reports,
         (SELECT count(*)::int FROM return_requests WHERE ${utcDay('created_at')}) AS returns_requested,
         (SELECT count(*)::int FROM marketing_applications
           WHERE applicant_type = 'seller' AND ${tzDay('created_at')}) AS store_applications,
         (SELECT count(*)::int FROM driver_penalties
           WHERE reason LIKE 'Auto-suspended by system:%' AND ${tzDay('created_at')}) AS drivers_suspended`,
      [sastDate],
    );
    const r = result.rows[0] || {};
    return {
      chatReports: n(r.chat_reports),
      feedReports: n(r.feed_reports),
      returnsRequested: n(r.returns_requested),
      storeApplications: n(r.store_applications),
      driversSuspended: n(r.drivers_suspended),
    };
  }

  /** The digest-tier events that are not already counted elsewhere. */
  static async digestTier(sastDate) {
    const result = await this.query(
      `SELECT
         (SELECT count(*)::int FROM driver_ratings
           WHERE rating <= 2 AND ${tzDay('created_at')})
         + (SELECT count(*)::int FROM app_ratings
             WHERE rating <= 2 AND ${tzDay('created_at')}) AS low_ratings,
         (SELECT count(*)::int FROM drivers WHERE ${utcDay('created_at')}) AS driver_signups,
         (SELECT count(*)::int FROM marketing_contact_messages
           WHERE ${tzDay('created_at')}) AS contact_messages,
         (SELECT count(*)::int FROM marketing_waitlist
           WHERE ${tzDay('created_at')}) AS waitlist_signups`,
      [sastDate],
    );
    const r = result.rows[0] || {};
    return {
      lowRatings: n(r.low_ratings),
      driverSignups: n(r.driver_signups),
      contactMessages: n(r.contact_messages),
      waitlistSignups: n(r.waitlist_signups),
    };
  }

  /**
   * Two "right now" counts rather than day counts, because that is what the
   * events mean: a return waiting for review is a STATE (its reverse-delivery
   * order has completed and the return itself sits at 'approved' until a
   * human finalises it — Return.finalizeRefund's design), and a sold-out
   * product is sold out now or it is not (founder, 2026-12-25).
   */
  static async awaitingReturnReview() {
    const result = await this.query(
      `SELECT count(*)::int AS waiting
         FROM return_requests rr
         JOIN orders o ON o.id = rr.return_order_id
        WHERE rr.status = 'approved' AND o.status = 'completed'`,
    );
    return n((result.rows[0] || {}).waiting);
  }

  /**
   * How many shops applied through the store portal today (Stage 0 PR 10).
   *
   * NOT the same thing as the `store_applications` count in reports() above,
   * which counts `marketing_applications WHERE applicant_type = 'seller'` --
   * the website's "sell with us" form, which emails on every submission
   * through routes/marketingRoutes.js. THIS counts real `stores` rows, each
   * with an owner login attached, created by the portal's own application
   * endpoint. The two are different events with different follow-ups, which
   * is why the digest names them differently (FI-354).
   *
   * `stores.created_at` is timestamptz -- checked against information_schema
   * on the test database rather than assumed, because picking the wrong one of
   * this file's two day expressions moves everything after 22:00 SAST onto the
   * wrong day. So tzDay(), not utcDay().
   *
   * The status is deliberately NOT filtered. A shop that applied this morning
   * and was approved this afternoon still applied today, and a day count that
   * quietly dropped it would make the digest disagree with the founder's own
   * memory of the day.
   */
  static async storeApplicationsToday(sastDate) {
    const result = await this.query(
      `SELECT count(*)::int AS applied FROM stores WHERE ${tzDay('created_at')}`,
      [sastDate],
    );
    return n((result.rows[0] || {}).applied);
  }

  /**
   * The live catalogue, for the sold-out count. The rows are counted in JS by
   * the SAME publicStock() the customer-facing catalogue uses, instead of a
   * second sold-out definition written in SQL over the jsonb — so the number
   * is exactly what a customer would see, and it cannot drift from it. The
   * query returns only stock fields: no name, no price, no id.
   */
  static async activeCatalogueStock() {
    const result = await this.query(
      `SELECT sizes, stock_by_size
         FROM flash_inventory
        WHERE is_active = true AND coming_soon = false`,
    );
    return result.rows;
  }
}

module.exports = DigestStats;
module.exports.CANCEL_REASONS = CANCEL_REASONS;
module.exports.READY_OR_LATER = READY_OR_LATER;
