'use strict';

const db = require("../config/database");
const StoreAction = require("../models/StoreAction");
const {
  acceptOrder,
  rejectPendingAcceptance,
  markReadyForPickup,
} = require("../services/orderStateMachineService");
const storeOrderMoney = require("../services/storeOrderMoney");
const { weekStart, monthStart } = require("../utils/sastWindow");
const { sastDateKey } = require("../jobs/cronRunner");

// ── WHO SEES THE MONEY ON AN ORDER (founder's decision, 2026-12-29) ─────────
//
// Owner and Store Manager only. Sales Staff can see and action orders -- that
// is this router's role set -- but FLASH_STORE_ADMIN_DESIGN.md §5.3 does not
// grant them financials, and commission is a financial. Finance is the mirror
// case: it sees financials but is not on this router at all, so it reads the
// same money on the Analytics screen instead.
//
// DELIBERATELY NOT a change to either router's roles. Adding Finance here
// would also hand it Accept/Reject, because the whole router shares one
// requireStoreRole call -- a wider change than the question asked for.
const MONEY_VISIBLE_ROLES = ["owner", "store_manager"];

// ── FI-409: THE STORE-SAFE COLUMNS OF AN ORDER ─────────────────────────────
//
// getOrder used to select `o.*` -- all 60 columns of the orders row. It never
// leaked, for one reason only: nothing called it. storeApi.getOrder existed in
// the portal and was called from nowhere, exactly as getShopStatus was before
// PR 11. This PR gives it its first caller, so the response is an ALLOW-LIST
// from here on: a column added to `orders` later is excluded by default rather
// than published by default.
//
// What `o.*` was handing a shop, beyond the customer_phone the founder asked
// to be dropped:
//   dropoff_address, dropoff_lat, dropoff_lng  - the customer's home address
//   driver_payout, cancellation_penalty        - Flash's own economics
//   driver_phone (joined)                      - the driver's contact
// The customer's delivery code (cash_otp_plain/cash_otp_hash) was NOT among
// them: middleware/stripOrderSecrets.js strips those from every JSON response
// app-wide, which is why the allow-list does not need to mention them -- but
// it does not list them either, so both guards hold independently.
//
// driver_name stays and driver_phone goes (founder, 2026-12-29): a shop with a
// pickup problem contacts Flash, not the driver.
const ORDER_DETAIL_COLUMNS = [
  "o.id", "o.order_number", "o.status", "o.payment_status", "o.payment_method",
  "o.delivery_mode", "o.time_slot",
  "o.subtotal", "o.delivery_fee", "o.total",
  "o.created_at", "o.updated_at", "o.pickup_photo_at", "o.delivered_at",
  // The shop's OWN address -- where the driver collects. Not the customer's.
  "o.pickup_address",
  // Needed for the ownership check below, and it is the shop's own id.
  "o.store_id",
  // So a return can be labelled as one rather than looking like a R0 sale.
  "o.is_return_order",
].join(", ");

// Admin Platform Phase 3 (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §4/§6.4) —
// the Store Admin Portal's real Orders screen backend. Every handler here
// derives store scope from req.storeId (set by authenticateStore after
// verifying the store user's own token) and NEVER from req.params/body/
// query — the exact rule §5.1 names as CRITICAL. A mismatch is reported as
// 404, not 403, matching the same anti-enumeration convention
// Order.getByIdWithDetails already uses for user/driver ownership checks — a
// compromised Store A account should not even learn that a given order id
// belongs to a real (just not their) store.
//
// Actions reuse orderStateMachineService.acceptOrder/rejectPendingAcceptance/
// markReadyForPickup directly — the same functions the internal Admin
// Panel's own Accept/Reject/Mark-Ready buttons call (adminPanel.js) — so the
// order state machine has exactly one real implementation, not a second
// copy for this portal.
const ACTION_CLIENT_ERROR_FRAGMENTS = [
  "Illegal transition",
  "is not awaiting store acceptance",
];

function isActionClientError(message) {
  if (!message) return false;
  return ACTION_CLIENT_ERROR_FRAGMENTS.some((fragment) => message.includes(fragment));
}

// Pagination — never an unbounded list (CLAUDE.md's own scale rule). 25 per
// page by default, capped at 100 even if a caller asks for more.
function parsePagination(query) {
  const page  = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  return { page, limit, offset: (page - 1) * limit };
}

class StoreOrderController {
  static async listOrders(req, res) {
    const { status } = req.query;
    const { page, limit, offset } = parsePagination(req.query);
    try {
      const params = [req.storeId];
      let statusFilter = "";
      if (status) {
        params.push(status);
        statusFilter = `AND o.status = $${params.length}`;
      }
      params.push(limit, offset);
      const result = await db.query(
        // FI-313: updated_at is what the portal's accept-by countdown is built
        // from -- the cancel-store-acceptance-timeout cron measures its
        // 15-minute window from updated_at, not created_at, so created_at alone
        // would show a deadline that is wrong for any order that was paid later
        // than it was placed (every scheduled_for_morning order, for a start).
        `SELECT o.id, o.order_number, o.status, o.total, o.payment_method,
                o.created_at, o.updated_at, o.delivery_mode,
                u.name as customer_name, d.name as driver_name
         FROM orders o
         LEFT JOIN users u ON u.id = o.user_id
         LEFT JOIN drivers d ON d.id = o.driver_id
         WHERE o.store_id = $1 ${statusFilter}
         ORDER BY o.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      res.json({ orders: result.rows, page, limit });
    } catch (err) {
      console.error("[StoreOrder] listOrders error:", err.message);
      res.status(500).json({ error: "Failed to fetch orders" });
    }
  }

  // A real, honest timeline built only from timestamps that genuinely exist
  // (created_at, pickup_photo_at, dropoff_photo_at, delivered_at) — there is
  // no persisted per-transition event log anywhere in this codebase yet.
  // This does NOT fabricate an "accepted at"/"driver assigned at" entry
  // that isn't real data.
  static async getOrder(req, res) {
    try {
      const result = await db.query(
        `SELECT ${ORDER_DETAIL_COLUMNS},
                -- The stamped commission, read for the money block only. It is
                -- deleted from the response below for a role that may not see
                -- money, so it is never served to Sales Staff.
                o.store_commission, o.commission_rate_applied,
                u.name as customer_name,
                d.name as driver_name,
                json_agg(json_build_object(
                  'id', oi.id, 'product_name', oi.product_name, 'size', oi.size,
                  'quantity', oi.quantity, 'total_price', oi.total_price
                )) FILTER (WHERE oi.id IS NOT NULL) as items
         FROM orders o
         LEFT JOIN users u ON u.id = o.user_id
         LEFT JOIN drivers d ON d.id = o.driver_id
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE o.id = $1
         GROUP BY o.id, u.name, d.name`,
        [req.params.orderId],
      );
      if (!result.rows.length) return res.status(404).json({ error: "Order not found" });

      const order = result.rows[0];
      // 404, never 403: a compromised Store A account must not learn that a
      // given order id is real but somebody else's. The same anti-enumeration
      // convention Order.getByIdWithDetails uses, and the reason the money
      // block below is built only AFTER this check passes -- a store that
      // cannot see an order cannot see a single figure from it either.
      if (String(order.store_id) !== String(req.storeId)) {
        return res.status(404).json({ error: "Order not found" });
      }

      if (!MONEY_VISIBLE_ROLES.includes(req.storeRole)) {
        delete order.store_commission;
        delete order.commission_rate_applied;
        return res.json({ order });
      }

      res.json({ order, money: await StoreOrderController._moneyFor(order) });
    } catch (err) {
      console.error("[StoreOrder] getOrder error:", err.message);
      res.status(500).json({ error: "Failed to fetch order" });
    }
  }

  /**
   * "This week" and "this month" for one store, in SAST calendar terms.
   *
   * Two periods, two reads each, all four in parallel. Never throws: the rest
   * of the Analytics screen is useful without these, so a failure returns
   * nulls and the screen leaves the block out rather than showing a zero that
   * reads as "you sold nothing".
   */
  static async _periodSummaries(storeId) {
    const today = sastDateKey();
    const periods = {
      week: { from: weekStart(today), to: today },
      month: { from: monthStart(today), to: today },
    };
    const out = {};
    await Promise.all(Object.entries(periods).map(async ([key, range]) => {
      try {
        const [summaryRes, owedRes] = await Promise.all([
          db.query(storeOrderMoney.summarySql(), [storeId, range.from, range.to]),
          db.query(storeOrderMoney.owedSql(), [storeId, range.from, range.to]),
        ]);
        out[key] = {
          ...range,
          ...storeOrderMoney.buildSummary({
            summaryRow: summaryRes.rows[0] || {},
            owedRow: owedRes.rows[0] || {},
          }),
        };
      } catch (err) {
        // Ids and a date range only.
        console.error(`[StoreOrder] ${key} summary failed for store ${storeId}: ${err.message}`);
        out[key] = null;
      }
    }));
    return out;
  }

  /**
   * The money block for an order this store has already been proved to own.
   *
   * Never throws: a failed read becomes the `unavailable` state rather than a
   * 500, because the order screen itself is useful without it and an owner who
   * can see their order should not lose it to a payments hiccup.
   */
  static async _moneyFor(order) {
    try {
      const [paymentRes, recoveryRes] = await Promise.all([
        db.query(
          `SELECT metadata FROM payments
            WHERE order_id = $1 AND status = 'paid'
            ORDER BY created_at DESC LIMIT 1`,
          [order.id],
        ),
        db.query(
          `SELECT amount, status, cause FROM store_refund_recoveries
            WHERE order_id = $1 ORDER BY created_at ASC`,
          [order.id],
        ),
      ]);
      return storeOrderMoney.describeOrderMoney({
        order,
        payment: paymentRes.rows[0] || null,
        recoveries: recoveryRes.rows,
      });
    } catch (err) {
      // Ids only -- no amount, no store name, no customer.
      console.error(`[StoreOrder] money read failed for order ${order.id}: ${err.message}`);
      return { state: storeOrderMoney.STATES.UNAVAILABLE, refunds: { items: [], owedRand: 0 } };
    }
  }

  static async accept(req, res) {
    return StoreOrderController._runAction(req, res, {
      actionType: "order_accept",
      run: (orderId, context) => acceptOrder(orderId, context),
      successMessage: "Order accepted — now preparing.",
    });
  }

  static async reject(req, res) {
    return StoreOrderController._runAction(req, res, {
      actionType: "order_reject",
      run: (orderId, context) =>
        rejectPendingAcceptance(orderId, { ...context, reason: "Rejected by store via Store Admin Portal" }),
      successMessage: "Order rejected — customer refunded in full.",
    });
  }

  static async markReady(req, res) {
    return StoreOrderController._runAction(req, res, {
      actionType: "order_mark_ready_for_pickup",
      run: (orderId, context) => markReadyForPickup(orderId, context),
      successMessage: "Order marked ready — driver matching started.",
    });
  }

  // Shared ownership-check + call + audit-log shape for all three actions —
  // the only difference between them is which state-machine function runs.
  static async _runAction(req, res, { actionType, run, successMessage }) {
    const { orderId } = req.params;
    try {
      const orderResult = await db.query(`SELECT store_id FROM orders WHERE id = $1`, [orderId]);
      if (!orderResult.rows.length) return res.status(404).json({ error: "Order not found" });
      if (String(orderResult.rows[0].store_id) !== String(req.storeId)) {
        return res.status(404).json({ error: "Order not found" });
      }

      const io = req.app.get("io");
      const result = await run(orderId, { actorId: req.storeUserId, actorRole: "store", io });
      const updatedOrder = result?.order || result;

      StoreAction.log(req.storeUserId, req.storeId, actionType, "orders", orderId);
      res.json({ order: updatedOrder, message: successMessage });
    } catch (err) {
      console.error(`[StoreOrder] ${actionType} error:`, err.message);
      if (isActionClientError(err.message)) {
        return res.status(400).json({ error: err.message });
      }
      res.status(500).json({ error: "Failed to update order" });
    }
  }

  // Admin Platform Phase 3 — role-appropriate analytics
  // (FLASH_STORE_ADMIN_DESIGN.md §6.2's Analytics screen), the same real
  // aggregate-query shape as Admin.getDailyTrends/getFinancials, additively
  // WHERE-scoped to this store instead of platform-wide. Owner/Store
  // Manager/Finance only, per §5.3's RBAC table — enforced by
  // storeAnalyticsRoutes.js, not re-checked here.
  static async getAnalytics(req, res) {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 14));
    try {
      // SUM(subtotal), not SUM(total). `total` is subtotal + delivery_fee, so
      // reporting it here showed a store the DELIVERY FEE as part of its own
      // revenue — money that was never theirs. It belongs to the driver and to
      // Flash, and FINANCIAL_DOMAIN_SPECIFICATION.md §1 makes the rule
      // explicit: Delivery Fee and the store's own item revenue are two
      // distinct concepts that must never be combined or netted anywhere.
      //
      // This was not a cosmetic reporting error. Store Settlement pays out item
      // value less commission, so the figure a store watched here was
      // structurally larger than anything it could ever be paid — and the gap
      // would first become visible on the day real money started arriving,
      // which is the worst possible moment to discover it. Fixed ahead of
      // settlement deliberately, not alongside it.
      //
      // Note what is NOT changed: `payment_status = 'paid'` already excludes
      // refunded orders, since refundService moves a refunded order to
      // 'refunded' (and a failed one to 'refund_failed'). Commission is still
      // not deducted here — that arrives with the commission work, at which
      // point this becomes gross item value and a separate net-of-commission
      // figure sits beside it.
      const [summaryRes, dailyRes, popularRes] = await Promise.all([
        db.query(
          // FI-407: `AND is_return_order IS NOT TRUE`. A return's reverse-
          // delivery order is written with payment_status 'paid' and
          // subtotal 0 (Return.js), so every return was adding 1 to this
          // count at R0.00 -- a shop saw "13 orders" for 12 sales. A return
          // is not a sale. It stays visible in the Orders list and leaves the
          // counts and sums only, and the same clause is on the new week/month
          // summary below so the two can never disagree.
          `SELECT COUNT(*) as order_count, COALESCE(SUM(subtotal), 0) as revenue
           FROM orders WHERE store_id = $1 AND payment_status = 'paid'
             AND is_return_order IS NOT TRUE
             AND created_at >= NOW() - ($2 || ' days')::interval`,
          [req.storeId, days],
        ),
        db.query(
          // Same clause, same reason: the daily chart has to add up to the
          // tile above it.
          `SELECT TO_CHAR(created_at, 'YYYY-MM-DD') AS day, COUNT(*) AS orders, COALESCE(SUM(subtotal), 0) as revenue
           FROM orders
           WHERE store_id = $1 AND payment_status = 'paid'
             AND is_return_order IS NOT TRUE
             AND created_at >= NOW() - ($2 || ' days')::interval
           GROUP BY day ORDER BY day ASC`,
          [req.storeId, days],
        ),
        db.query(
          `SELECT oi.product_name, COUNT(*) as times_ordered, SUM(oi.quantity) as units_sold
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.store_id = $1 AND o.payment_status = 'paid' AND o.created_at >= NOW() - ($2 || ' days')::interval
           GROUP BY oi.product_name ORDER BY units_sold DESC LIMIT 10`,
          [req.storeId, days],
        ),
      ]);

      res.json({
        summary: {
          orderCount: parseInt(summaryRes.rows[0].order_count, 10),
          revenue: parseFloat(summaryRes.rows[0].revenue),
        },
        // Stage 0 PR 13. Calendar week and calendar month in SAST, which is a
        // different question from this screen's rolling "last N days" and
        // cannot be expressed by it. The week starts on MONDAY so that "this
        // week" means the same week as the Monday-morning shop email -- the
        // two are read by the same person and must not disagree.
        periods: await StoreOrderController._periodSummaries(req.storeId),
        daily: dailyRes.rows.map((r) => ({ day: r.day, orders: parseInt(r.orders, 10), revenue: parseFloat(r.revenue) })),
        popularItems: popularRes.rows.map((r) => ({
          productName: r.product_name,
          timesOrdered: parseInt(r.times_ordered, 10),
          unitsSold: parseInt(r.units_sold, 10),
        })),
      });
    } catch (err) {
      console.error("[StoreOrder] getAnalytics error:", err.message);
      res.status(500).json({ error: "Failed to fetch analytics" });
    }
  }
}

module.exports = StoreOrderController;
