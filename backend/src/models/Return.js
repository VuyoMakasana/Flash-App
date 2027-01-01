const BaseModel = require("./BaseModel");
const RefundService = require("../services/refundService");
// PR G2 (#108): the Terms Part B returns flow (v46), next to the pre-v46 one.
const policy = require("../services/returnPolicy");
// Called through the module object, so tests can replace it.
const returnsSchema = require("../services/returnsSchema");

function clientError(message, status = 400, code = undefined) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

const toBool = (v) => v === true || v === "true" || v === "1" || v === 1;

// Flat single-store return fee. Flash currently has exactly one live store
// (Flash Closet), so a per-store fee tier has nowhere to attach yet. Kept as
// a plain constant (not a DB column default) so a future multi-store fee
// calculation lives entirely in application code with zero schema change
// required. Founder decision 9 (2026-12-27): the R100 stands and partner
// stores pay nothing towards returns in Stage 0.
//
// A return's pickup/dropoff are NOT this constant and never were: the return
// collects at the customer and drops at the ORIGINAL order's pickup point,
// which since FI-094 is the serving store's own lat/lng rather than one fixed
// coordinate (models/Order.js). approveReturn simply swaps the original
// order's two ends, so it needed no change.
const RETURN_FEE = 100.0;
const ELIGIBILITY_WINDOW_HOURS = 48;

class Return extends BaseModel {
  // Item-level return request: customer selects specific order_items and a
  // quantity for each (capped at what was originally purchased), replacing
  // the old whole-order-only model. Eligibility is anchored to orders
  // .delivered_at (an order that reached 'delivered'/'completed' before this
  // column existed has delivered_at = NULL, and is treated as NOT eligible —
  // there's no way to verify its window, and silently allowing it through
  // would reintroduce the exact "no timestamp check" gap this column fixes).
  static async requestReturn(orderId, userId, items, reason, io) {
    const created = await this.transaction(async (client) => {
      const orderResult = await client.query(
        `SELECT id, status, user_id, delivered_at FROM orders WHERE id = $1`,
        [orderId],
      );

      if (!orderResult.rows.length) {
        throw new Error("Order not found");
      }

      const order = orderResult.rows[0];
      if (order.user_id !== userId) {
        throw new Error("Not your order");
      }

      if (!["delivered", "completed"].includes(order.status)) {
        throw new Error("Can only return delivered orders");
      }

      if (!order.delivered_at) {
        throw new Error("Return eligibility cannot be verified for this order");
      }

      // Blocked for the first ELIGIBILITY_WINDOW_HOURS after delivery, open
      // at and after that mark indefinitely — no upper bound. (Previously
      // inverted: allowed immediately at delivery, blocked after 48h. That
      // was backwards from the confirmed design and shipped live before
      // being caught.)
      const windowCheck = await client.query(
        `SELECT (NOW() - $1::timestamptz) >= INTERVAL '${ELIGIBILITY_WINDOW_HOURS} hours' AS window_open`,
        [order.delivered_at],
      );
      if (!windowCheck.rows[0].window_open) {
        throw new Error(`Returns open ${ELIGIBILITY_WINDOW_HOURS} hours after delivery`);
      }

      if (!Array.isArray(items) || items.length === 0) {
        throw new Error("At least one item must be selected for return");
      }

      // Validate every selected line belongs to this order and doesn't
      // exceed the originally-purchased quantity, snapshotting unit_price at
      // request time (not a live re-read later, so a price change after
      // this request doesn't silently alter what's owed).
      const orderItemIds = items.map((i) => i.order_item_id);
      const ownedItems = await client.query(
        `SELECT id, quantity, unit_price FROM order_items
         WHERE order_id = $1 AND id = ANY($2::uuid[])`,
        [orderId, orderItemIds],
      );
      const ownedById = new Map(ownedItems.rows.map((r) => [r.id, r]));

      let itemsSubtotal = 0;
      const lineItems = [];
      for (const { order_item_id, quantity_returned } of items) {
        const owned = ownedById.get(order_item_id);
        if (!owned) {
          throw new Error("One or more selected items do not belong to this order");
        }
        const qty = parseInt(quantity_returned, 10);
        if (!Number.isInteger(qty) || qty <= 0) {
          throw new Error("Quantity returned must be a positive whole number");
        }
        if (qty > owned.quantity) {
          throw new Error("Cannot return more than the originally purchased quantity");
        }
        const unitPrice = parseFloat(owned.unit_price);
        const lineRefund = Math.round(unitPrice * qty * 100) / 100;
        itemsSubtotal += lineRefund;
        lineItems.push({ order_item_id, quantity_returned: qty, unit_price: unitPrice, lineRefund });
      }

      if (itemsSubtotal < RETURN_FEE) {
        throw new Error(
          `Selected items must total at least R${RETURN_FEE.toFixed(2)} to submit a return`,
        );
      }

      const refundAmount = Math.round((itemsSubtotal - RETURN_FEE) * 100) / 100;

      const result = await client.query(
        `INSERT INTO return_requests (order_id, user_id, reason, fee_amount, refund_amount)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (order_id) DO NOTHING RETURNING *`,
        [orderId, userId, reason || null, RETURN_FEE, refundAmount],
      );

      if (!result.rows.length) {
        throw new Error("Return already requested");
      }

      const returnRow = result.rows[0];

      for (const line of lineItems) {
        await client.query(
          `INSERT INTO return_request_items (return_id, order_item_id, quantity_returned, unit_price, line_refund_amount)
           VALUES ($1, $2, $3, $4, $5)`,
          [returnRow.id, line.order_item_id, line.quantity_returned, line.unit_price, line.lineRefund],
        );
      }

      if (io) {
        io.to(`user:${userId}`).emit("return_requested", {
          returnId: returnRow.id,
          orderId,
          feeAmount: RETURN_FEE,
          refundAmount,
        });
      }

      return { ...returnRow, items: lineItems };
    });

    // Stage A PR 2: a return REQUEST alerted nobody (FI-346) -- only
    // "awaiting review" later in the flow did, so a request could sit unseen.
    // Raised AFTER the transaction commits, so a rolled-back request is never
    // announced, and at most once per order: return_requests has
    // UNIQUE(order_id) and the insert above is ON CONFLICT DO NOTHING, so a
    // second request throws before reaching here.
    //
    // The REASON IS DELIBERATELY NOT IN THE BODY: it is free text the
    // customer typed and can contain anything. No customer name or address
    // either -- the return's admin-panel page has all of it.
    require('../services/alertService').raise({
      event: 'return_requested',
      lines: [
        `Return: ${created.id}`,
        `Order: ${orderId}`,
        `Items: ${created.items.length}`,
        `Refund if approved: R${Number(created.refund_amount || 0).toFixed(2)} (after the R${Number(created.fee_amount || 0).toFixed(2)} return fee)`,
        'A customer asked to return part of an order. Approve or decline it in the admin panel.',
      ],
    }).catch((alertErr) => console.warn('[Return] Request alert rejected:', alertErr.message));

    return created;
  }

  // Admin authorizes pickup — creates the reverse-delivery order for a
  // driver to physically collect the item(s) and bring them back to the
  // store. This does NOT refund anything; refund only fires later, via
  // finalizeRefund, once the reverse order is independently confirmed
  // delivered. No order_items are created for the reverse order — item
  // detail lives in return_request_items, the single source of truth,
  // rather than being duplicated into a second table.
  static async approveReturn(returnId, adminId) {
    return await this.transaction(async (client) => {
      const returnResult = await client.query(
        `SELECT rr.*, o.user_id, o.store_id, o.delivery_fee,
                o.pickup_address, o.dropoff_address,
                o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
         FROM return_requests rr
         JOIN orders o ON o.id = rr.order_id
         WHERE rr.id = $1
         FOR UPDATE`,
        [returnId],
      );

      if (!returnResult.rows.length) {
        throw new Error("Return not found");
      }

      const ret = returnResult.rows[0];
      if (ret.status !== "requested") {
        throw new Error("Return request is not awaiting approval");
      }

      const originalOrder = await client.query(
        `SELECT order_number FROM orders WHERE id = $1`,
        [ret.order_id],
      );

      const source = originalOrder.rows[0];
      const returnOrderNumber = `${source.order_number}-RET-${Date.now().toString(36).toUpperCase()}`;
      const returnDeliveryFee = parseFloat(ret.delivery_fee || 90);
      const driverPayout = Math.round((returnDeliveryFee * 0.75 + 15) * 100) / 100;

      const createdOrder = await client.query(
        `INSERT INTO orders (
          order_number, user_id, status, delivery_mode, time_slot,
          subtotal, delivery_fee, total, driver_payout,
          store_id, payment_method, payment_status,
          delivery_payment_status, store_paid, driver_paid,
          is_return_order, parent_order_id,
          pickup_address, dropoff_address,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
        ) VALUES (
          $1, $2, 'waiting_for_driver', 'fleet', 'asap',
          0, $3, $3, $4,
          $5, 'store_account', 'paid',
          'pending_driver', true, false,
          true, $6,
          $7, $8,
          $9, $10, $11, $12
        ) RETURNING id, order_number, status`,
        [
          returnOrderNumber,
          ret.user_id,
          returnDeliveryFee,
          driverPayout,
          ret.store_id || null,
          ret.order_id,
          ret.dropoff_address,
          ret.pickup_address,
          ret.dropoff_lat,
          ret.dropoff_lng,
          ret.pickup_lat,
          ret.pickup_lng,
        ],
      );

      await client.query(
        `UPDATE return_requests
         SET status = 'approved',
             approved_at = NOW(),
             approved_by = $2,
             return_order_id = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [returnId, adminId || null, createdOrder.rows[0].id],
      );

      return {
        returnId,
        status: "approved",
        returnOrder: createdOrder.rows[0],
      };
    });
  }

  // Admin rejects the return — callable while still 'requested' (never
  // dispatched at all) or 'approved' (dispatched, with or without the
  // reverse order having been delivered yet). Deliberately does NOT touch
  // driver_wallets/driver_wallet_ledger under any circumstance — a driver
  // who completes the reverse-delivery leg is paid through the ordinary
  // order-completion path regardless of this decision (see
  // orderStateMachineService.js's delivered->completed handling, which
  // never reads return_requests.status).
  //
  // PR G2, second review of #109: a Terms Part B return (return_type set) can
  // be rejected here only BEFORE collection is dispatched ('requested'), with
  // a reason the customer is told. Once it's 'approved' (a driver is sent to
  // collect it), the only way to reject it is "Decide after inspection",
  // which records the inspection. Pre-v46 returns are unchanged.
  // `defaultReason` (admin panel) is used for a pre-v46 return when no reason
  // was typed, exactly as before; it never stands in for a Part B reason.
  static async rejectReturn(returnId, adminId, rejectionReason, { defaultReason = null } = {}) {
    const rejected = await this.transaction(async (client) => {
      const returnResult = await client.query(
        `SELECT * FROM return_requests WHERE id = $1 FOR UPDATE`,
        [returnId],
      );

      if (!returnResult.rows.length) {
        throw new Error("Return not found");
      }

      const ret = returnResult.rows[0];
      if (ret.return_type) {
        if (ret.status === "approved") {
          throw clientError(
            "This return has been sent for collection. Reject it with 'Decide after inspection' once the item is back.",
            409,
          );
        }
        if (ret.status === "requested") {
          rejectionReason = String(rejectionReason ?? "").trim().slice(0, 1000);
          if (!rejectionReason) throw clientError("Type why the return is rejected; the customer is told.", 400);
        }
      } else if (!rejectionReason && defaultReason) {
        rejectionReason = defaultReason;
      }
      if (!["requested", "approved"].includes(ret.status)) {
        throw new Error("Return request is not in a rejectable state");
      }

      const updated = await client.query(
        `UPDATE return_requests
         SET status = 'rejected',
             rejected_at = NOW(),
             rejected_by = $2,
             rejection_reason = $3,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [returnId, adminId || null, rejectionReason || null],
      );

      return updated.rows[0];
    });
    // Part B (B5 step 5): the customer is told, as after an inspection
    // decision; never holds up the admin. Pre-v46 returns: unchanged.
    if (rejected?.return_type) this.notifyCustomerLater(rejected);
    return rejected;
  }

  // Admin finalizes the refund — only reachable once the return is
  // 'approved' AND its reverse-delivery order has independently reached
  // 'completed' (the driver has physically brought the item back). This is
  // the "real confirmation step" the refund is gated on. Calls
  // RefundService.refundOrderPayment with the pre-computed, fee-netted
  // refund_amount as an override — never the full original payment.
  static async finalizeRefund(returnId, adminId) {
    const returnResult = await this.query(
      `SELECT rr.*, o.status AS return_order_status
       FROM return_requests rr
       JOIN orders o ON o.id = rr.return_order_id
       WHERE rr.id = $1`,
      [returnId],
    );

    if (!returnResult.rows.length) {
      throw new Error("Return not found");
    }

    const ret = returnResult.rows[0];
    // PR G2 (#108): a return made under the Terms Part B flow is decided with
    // decideAfterInspection (its refund follows B4, through adminRefund), never
    // with this pre-v46 path.
    if (ret.return_type) {
      throw clientError("Use 'Decide after inspection' for this return.", 409);
    }
    if (ret.status !== "approved") {
      throw new Error("Return request is not awaiting final review");
    }
    if (ret.return_order_status !== "completed") {
      throw new Error("Reverse-delivery order has not been completed yet");
    }

    const refund = await RefundService.refundOrderPayment(
      ret.order_id,
      ret.user_id,
      "return_refund",
      parseFloat(ret.refund_amount),
      // FI-412: the goods that came back are worth the refund plus the fee.
      { returnedGoods: parseFloat(ret.refund_amount) + parseFloat(ret.fee_amount || 0) },
    );

    await this.query(
      `UPDATE return_requests SET status = 'refunded', updated_at = NOW() WHERE id = $1`,
      [returnId],
    );

    return { returnId, status: "refunded", refund };
  }

  // ── PR G2 (#108): the Terms Part B flow (needs v46) ────────────────────
  //
  // The order a return is about, with the Part B time windows worked out in
  // Postgres (interval arithmetic handles month ends). Shared by the options
  // quote and the request.
  static async loadOrderForReturn(db, orderId, userId) {
    const r = await db.query(
      `SELECT o.id, o.user_id, o.status, o.delivered_at, o.delivery_fee,
              o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng,
              (NOW() <= o.delivered_at + INTERVAL '7 days')   AS change_of_mind_open,
              (NOW() <= o.delivered_at + INTERVAL '6 months') AS claim_open,
              (NOW() <= o.delivered_at + INTERVAL '48 hours') AS reported_soon,
              o.delivered_at + INTERVAL '7 days'   AS change_of_mind_deadline,
              o.delivered_at + INTERVAL '6 months' AS claim_deadline
       FROM orders o WHERE o.id = $1`,
      [orderId],
    );
    if (!r.rows.length) throw clientError("Order not found", 404);
    const order = r.rows[0];
    if (String(order.user_id) !== String(userId)) throw clientError("Not your order", 403);
    if (!["delivered", "completed"].includes(order.status)) throw clientError("Can only return delivered orders");
    if (!order.delivered_at) throw clientError("Return eligibility cannot be verified for this order");
    return order;
  }

  static async loadOrderItems(db, orderId) {
    const r = await db.query(
      `SELECT oi.id, oi.quantity, oi.unit_price, oi.product_name, oi.size, fi.category
       FROM order_items oi
       LEFT JOIN flash_inventory fi ON fi.id::text = oi.product_id
       WHERE oi.order_id = $1`,
      [orderId],
    );
    return r.rows;
  }

  // The collection fee for a change of mind: the same calculation as the
  // delivery fee (Order.calculateDeliveryFee), for the trip between the store
  // and the customer's delivery address.
  static distanceFee(order) {
    const Order = require("./Order");
    return Order.calculateDeliveryFee({
      pickupLat: order.pickup_lat, pickupLng: order.pickup_lng,
      dropoffLat: order.dropoff_lat, dropoffLng: order.dropoff_lng,
    });
  }

  // What the app shows before the customer confirms (B5 step 3): for each
  // return reason, whether it's open, until when, what can be asked for,
  // whether photos are needed, and the collection fee; and the items with
  // their B3 status. Read-only.
  static async getReturnOptions(orderId, userId) {
    const order = await this.loadOrderForReturn(this, orderId, userId);
    const available = await returnsSchema.hasReturnsPolicyColumns();
    const existing = await this.query(
      `SELECT id, status FROM return_requests WHERE order_id = $1`,
      [orderId],
    );
    const items = await this.loadOrderItems(this, orderId);
    const distanceFee = this.distanceFee(order);
    const windows = {
      changeOfMindOpen: order.change_of_mind_open,
      claimOpen: order.claim_open,
      reportedSoon: order.reported_soon,
    };

    const types = {};
    for (const type of policy.RETURN_TYPES) {
      const e = policy.eligibility(type, windows);
      types[type] = {
        allowed: e.allowed,
        reason: e.reason || null,
        reportedLate: Boolean(e.reportedLate),
        // Wrong / damaged have no outer limit (FI-155), so no deadline.
        deadline: type === "change_of_mind" ? order.change_of_mind_deadline
          : type === "faulty" ? order.claim_deadline : null,
        collectionFee: policy.collectionFeeFor(type, distanceFee),
        resolutions: policy.RESOLUTIONS_BY_TYPE[type],
        photosRequired: policy.PHOTOS_REQUIRED[type],
        deliveryFeeRefunded: type !== "change_of_mind",
      };
    }

    return {
      available,
      alreadyRequested: existing.rows.length ? { returnId: existing.rows[0].id, status: existing.rows[0].status } : null,
      deliveredAt: order.delivered_at,
      deliveryFee: parseFloat(order.delivery_fee || 0),
      maxPhotos: policy.MAX_PHOTOS,
      types,
      items: items.map((it) => {
        const h = policy.hygieneFor(it);
        return {
          order_item_id: it.id,
          product_name: it.product_name,
          size: it.size,
          quantity: it.quantity,
          unit_price: parseFloat(it.unit_price),
          changeOfMindExcluded: h.excluded,
          conditionNote: h.note,
        };
      }),
    };
  }

  // A return under Terms Part B. Photos are uploaded by the caller first; their
  // private storage ids arrive in photoKeys ([{ publicId, resourceType }]).
  static async requestReturnV46(orderId, userId, input, photoKeys = [], io = null) {
    const type = String(input.return_type || "");
    if (!policy.RETURN_TYPES.includes(type)) throw clientError("Choose why you're returning the item.");
    const resolution = type === "change_of_mind" ? "refund" : String(input.resolution || "");
    if (!policy.resolutionAllowed(type, resolution)) {
      throw clientError(`For this reason you can ask for: ${policy.RESOLUTIONS_BY_TYPE[type].join(", ")}.`);
    }
    if (policy.PHOTOS_REQUIRED[type] && photoKeys.length < 1) {
      throw clientError("Add at least one clear photo of the item.");
    }
    if (photoKeys.length > policy.MAX_PHOTOS) throw clientError(`Add at most ${policy.MAX_PHOTOS} photos.`);
    const conditionsConfirmed = toBool(input.conditions_confirmed);
    if (type === "change_of_mind" && !conditionsConfirmed) {
      throw clientError("Confirm the items are unworn, unwashed, with tags and in their packaging.");
    }

    return await this.transaction(async (client) => {
      const order = await this.loadOrderForReturn(client, orderId, userId);
      const e = policy.eligibility(type, {
        changeOfMindOpen: order.change_of_mind_open,
        claimOpen: order.claim_open,
        reportedSoon: order.reported_soon,
      });
      if (!e.allowed) throw clientError(e.reason);

      const items = Array.isArray(input.items) ? input.items : [];
      if (!items.length) throw clientError("At least one item must be selected for return");
      const owned = new Map((await this.loadOrderItems(client, orderId)).map((r) => [r.id, r]));

      let itemsSubtotal = 0;
      const lineItems = [];
      const seen = new Set();
      for (const { order_item_id, quantity_returned } of items) {
        const it = owned.get(order_item_id);
        if (!it) throw clientError("One or more selected items do not belong to this order");
        // Review of #109: each item once (its quantity says how many), so it
        // is never counted twice in the refund.
        if (seen.has(order_item_id)) throw clientError("Each item can be listed once; set its quantity instead.");
        seen.add(order_item_id);
        // Review of #109: whole numbers only ("1.5" is refused, not read as 1).
        const rawQty = String(quantity_returned ?? "").trim();
        const qty = /^\d+$/.test(rawQty) ? Number(rawQty) : NaN;
        if (!Number.isSafeInteger(qty) || qty <= 0) throw clientError("Quantity returned must be a positive whole number");
        if (qty > it.quantity) throw clientError("Cannot return more than the originally purchased quantity");
        if (type === "change_of_mind" && policy.hygieneFor(it).excluded) {
          throw clientError(
            `${it.product_name} can't be returned for a change of mind (for hygiene reasons). `
            + "Report it as wrong or faulty if that applies.",
          );
        }
        const unitPrice = parseFloat(it.unit_price);
        const lineRefund = Math.round(unitPrice * qty * 100) / 100;
        itemsSubtotal += lineRefund;
        lineItems.push({ order_item_id, quantity_returned: qty, unit_price: unitPrice, lineRefund });
      }
      itemsSubtotal = Math.round(itemsSubtotal * 100) / 100;

      const collectionFee = policy.collectionFeeFor(type, this.distanceFee(order));
      if (type === "change_of_mind" && itemsSubtotal <= collectionFee) {
        throw clientError(`Selected items must total more than the R${collectionFee.toFixed(2)} collection fee.`);
      }
      const refundAmount = policy.refundAmountFor({
        type, resolution, itemsSubtotal, deliveryFee: order.delivery_fee, collectionFee,
      });

      const result = await client.query(
        `INSERT INTO return_requests
           (order_id, user_id, reason, fee_amount, refund_amount, return_type, resolution, photo_keys, conditions_confirmed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         ON CONFLICT (order_id) DO NOTHING RETURNING *`,
        [orderId, userId, input.reason ? String(input.reason).slice(0, 1000) : null, collectionFee, refundAmount,
          type, resolution, JSON.stringify(photoKeys), conditionsConfirmed],
      );
      if (!result.rows.length) throw clientError("Return already requested", 409);
      const returnRow = result.rows[0];

      for (const line of lineItems) {
        await client.query(
          `INSERT INTO return_request_items (return_id, order_item_id, quantity_returned, unit_price, line_refund_amount)
           VALUES ($1, $2, $3, $4, $5)`,
          [returnRow.id, line.order_item_id, line.quantity_returned, line.unit_price, line.lineRefund],
        );
      }

      if (io) {
        io.to(`user:${userId}`).emit("return_requested", {
          returnId: returnRow.id, orderId, returnType: type, feeAmount: collectionFee, refundAmount,
        });
      }
      return { ...returnRow, items: lineItems, reportedLate: Boolean(e.reportedLate) };
    });
  }

  // B5 steps 5-6: after the item is back at the store and inspected, an admin
  // approves or rejects the return. Approving does what the customer asked
  // for: a refund through RefundService.adminRefund (capped at what's left of
  // what was paid, a payment_refunds row, the 3-failure alert), or a
  // replacement / repair (arranged by the team; no money moves). The return
  // is claimed ('refunding') under a row lock first, so two admins can never
  // refund the same return twice.
  static async decideAfterInspection(returnId, { decision, notes, adminId }) {
    if (!["approve", "reject"].includes(decision)) throw clientError("Choose approve or reject.");
    const text = String(notes ?? "").trim().slice(0, 1000);
    if (decision === "reject" && !text) throw clientError("Type why the return is rejected; the customer is told.");
    if (!(await returnsSchema.hasReturnsPolicyColumns())) {
      throw clientError("The new returns policy isn't active yet (migration v46).", 409);
    }

    let deliveryFee = null;
    const claimed = await this.transaction(async (client) => {
      const r = await client.query(
        `SELECT rr.*, ro.status AS return_order_status, o.delivery_fee AS order_delivery_fee
         FROM return_requests rr
         JOIN orders o ON o.id = rr.order_id
         LEFT JOIN orders ro ON ro.id = rr.return_order_id
         WHERE rr.id = $1
         FOR UPDATE OF rr`,
        [returnId],
      );
      if (!r.rows.length) throw clientError("Return not found", 404);
      const ret = r.rows[0];
      deliveryFee = ret.order_delivery_fee;
      if (!ret.return_type) {
        throw clientError("This return was made under the old flow; use Finalize refund or Reject.", 409);
      }
      if (ret.status === "refunding") return { recovered: await this.reconcileRefunding(client, ret) };
      if (ret.status !== "approved") throw clientError("This return isn't waiting for an inspection decision.", 409);
      if (ret.return_order_status !== "completed") {
        throw clientError("The item hasn't been collected and brought back yet.", 409);
      }

      let next;
      if (decision === "reject") next = "rejected";
      else if (ret.resolution === "refund") next = "refunding";
      else if (ret.resolution === "replacement") next = "replacement_approved";
      else next = "repair_approved";

      const updated = await client.query(
        `UPDATE return_requests
         SET status = $2::text,
             inspection_notes = $3::text, inspected_at = NOW(), inspected_by = $4::uuid,
             rejected_at = CASE WHEN $2::text = 'rejected' THEN NOW() ELSE rejected_at END,
             rejected_by = CASE WHEN $2::text = 'rejected' THEN $4::uuid ELSE rejected_by END,
             rejection_reason = CASE WHEN $2::text = 'rejected' THEN $3::text ELSE rejection_reason END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [returnId, next, text || null, adminId || null],
      );
      return updated.rows[0];
    });

    if (claimed.recovered) {
      const fixed = claimed.recovered;
      if (fixed.status === "refunded") this.notifyCustomerLater(fixed);
      return { returnId, status: fixed.status, returnRequest: fixed, recovered: true };
    }
    if (claimed.status !== "refunding") {
      this.notifyCustomerLater(claimed);
      return { returnId, status: claimed.status, returnRequest: claimed };
    }

    let refund;
    try {
      refund = await RefundService.adminRefund(claimed.order_id, {
        // FI-412: how much of it is goods, from the return's own figures.
        ...policy.refundPartsFor({
          type: claimed.return_type,
          refundAmount: claimed.refund_amount,
          collectionFee: claimed.fee_amount,
          deliveryFee,
        }),
        reason: `Return (${claimed.return_type}) approved after inspection${text ? `: ${text}` : ""}`,
        adminId,
      });
    } catch (err) {
      // Paystack accepted it but saving failed: the money is going back, so
      // the return is refunded; the admin sees the warning. Otherwise release
      // the claim so the decision can be made again.
      const status = err.code === "REFUND_ACCEPTED_NOT_SAVED" ? "refunded" : "approved";
      const moved = await this.query(
        `UPDATE return_requests SET status = $2::text, updated_at = NOW() WHERE id = $1 AND status = 'refunding' RETURNING *`,
        [returnId, status],
      );
      // Review of #109: the money is going back, so the customer is told.
      if (status === "refunded" && moved.rows?.length) this.notifyCustomerLater(moved.rows[0]);
      throw err;
    }
    // Second review of #109: never overwrite a decision made meanwhile (a
    // recovery that found no refund yet moves the return back to 'approved',
    // which this still completes). If another decision got there first, the
    // money is still going back: say so loudly instead of hiding it.
    const done = await this.query(
      `UPDATE return_requests SET status = 'refunded', updated_at = NOW()
       WHERE id = $1 AND status IN ('refunding', 'approved')
       RETURNING *`,
      [returnId],
    );
    if (!done.rows.length) {
      const now = await this.query(`SELECT * FROM return_requests WHERE id = $1`, [returnId]);
      const current = now.rows[0];
      if (current?.status !== "refunded") {
        console.error(
          `[Return] CRITICAL: refund ${refund?.id || "?"} for return ${returnId} was sent to Paystack, `
          + `but the return is now '${current?.status}' (another decision was saved meanwhile). Reconcile by hand.`,
        );
      }
      return { returnId, status: current?.status, refund, returnRequest: current, superseded: current?.status !== "refunded" };
    }
    this.notifyCustomerLater(done.rows[0]);
    return { returnId, status: "refunded", refund, returnRequest: done.rows[0] };
  }

  // Review of #109: a return can stay 'refunding' if the server stopped (or
  // the database failed) between claiming it and recording the outcome.
  // "Decide after inspection" on such a return never refunds again: it looks
  // for the refund this decision created (same order, made by adminRefund for
  // a return, after the claim) and settles the return from it:
  //   completed, or processing that Paystack accepted (its refund id, or
  //     the acceptedByPaystack marker, is saved) -> 'refunded';
  //   processing that never reached Paystack -> unchanged, with a message:
  //     the reconciliation job fails it after 5 minutes (review of #109),
  //     and the next check then moves the return back to 'approved';
  //   failed, or none        -> 'approved' (decide again; adminRefund caps the
  //                             amount and refuses while one is in flight).
  // Only after two minutes, so a decision still in progress is left alone.
  static async reconcileRefunding(client, ret) {
    const age = await client.query(
      `SELECT (inspected_at IS NULL OR inspected_at < NOW() - INTERVAL '2 minutes') AS stale
       FROM return_requests WHERE id = $1`,
      [ret.id],
    );
    if (!age.rows[0]?.stale) {
      throw clientError("This refund is still being sent. Wait a couple of minutes, then open the return again.", 409);
    }
    // Second review of #109: adminRefund holds this order's row lock until
    // its refund row is committed. If anything holds it now (that refund
    // still being written, or waiting), the refund may be about to appear:
    // don't read "no refund" into that; leave the return as it is.
    try {
      await client.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE NOWAIT", [ret.order_id]);
    } catch (err) {
      if (err.code === "55P03") {
        throw clientError("This refund is still being sent. Wait a couple of minutes, then open the return again.", 409);
      }
      throw err;
    }
    const r = await client.query(
      `SELECT id, status, refund_reference,
              (provider_response->>'acceptedByPaystack') = 'true' AS accepted_by_paystack
       FROM payment_refunds
       WHERE order_id = $1
         AND reason LIKE 'admin\\_%:Return (%) approved after inspection%'
         AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
       ORDER BY created_at DESC
       LIMIT 1`,
      [ret.order_id, ret.inspected_at],
    );
    const refund = r.rows[0];
    const reachedPaystack = Boolean(refund?.refund_reference) || refund?.accepted_by_paystack === true;
    if (refund?.status === "processing" && !reachedPaystack) {
      throw clientError(
        "This return's refund was saved but hasn't reached Paystack. It's checked automatically within about 5 minutes; open the return again after that. No second refund is sent.",
        409,
      );
    }
    const next = refund && (refund.status === "completed" || refund.status === "processing") ? "refunded" : "approved";
    const updated = await client.query(
      `UPDATE return_requests SET status = $2::text, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [ret.id, next],
    );
    return updated.rows[0];
  }

  // The customer notification never holds up the admin's answer (the push
  // helper has no timeout of its own). notifyCustomer never throws.
  static notifyCustomerLater(ret) {
    Promise.resolve().then(() => this.notifyCustomer(ret)).catch(() => {});
  }

  // B5 step 5: the customer is told the outcome in the app (push; best effort).
  static async notifyCustomer(ret) {
    const messages = {
      refunded: "Your return was approved after inspection. Your refund has been started.",
      replacement_approved: "Your return was approved. We'll be in touch to arrange your replacement.",
      repair_approved: "Your return was approved. We'll be in touch to arrange the repair.",
      rejected: `${ret.inspected_at ? "Your return wasn't approved after inspection" : "Your return request wasn't approved"}`
        + `${ret.rejection_reason ? `: ${ret.rejection_reason}` : "."}`,
    };
    const body = messages[ret.status];
    if (!body) return;
    try {
      const { notifyUserReturnUpdate } = require("../services/notificationService");
      await notifyUserReturnUpdate(ret.user_id, ret.order_id, ret.status, body);
    } catch (err) {
      console.warn("[Return] could not notify the customer:", err.message);
    }
  }

  // There is no admin dashboard/app anywhere in this codebase — this is
  // currently the only way to discover a return exists and needs action at
  // all. Covers both stages of the loop: brand-new 'requested' returns
  // still needing an initial approve/reject (dispatch) decision, and
  // already-'approved' ones awaiting final review — distinguished via
  // return_order_status (null until dispatched, then in-transit vs
  // 'completed' and ready for the final refund/reject call).
  static async getPendingForAdmin() {
    const result = await this.query(
      `SELECT rr.*, o.order_number, ro.status AS return_order_status, ro.order_number AS return_order_number
       FROM return_requests rr
       JOIN orders o ON o.id = rr.order_id
       LEFT JOIN orders ro ON ro.id = rr.return_order_id
       WHERE rr.status IN ('requested', 'approved')
       ORDER BY rr.created_at ASC`,
    );
    return result.rows;
  }

  static async getCredits(userId) {
    const result = await this.query(
      `SELECT id, amount, balance, reason, expires_at, created_at
       FROM store_credits
       WHERE user_id=$1 AND balance > 0 AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC`,
      [userId],
    );

    const total = result.rows.reduce(
      (sum, c) => sum + parseFloat(c.balance),
      0,
    );
    return { credits: result.rows, totalBalance: total.toFixed(2) };
  }

  static async getUserReturns(userId) {
    const result = await this.query(
      `SELECT rr.*, o.order_number, o.subtotal,
              json_agg(json_build_object(
                'order_item_id', rri.order_item_id,
                'quantity_returned', rri.quantity_returned,
                'unit_price', rri.unit_price,
                'line_refund_amount', rri.line_refund_amount
              )) FILTER (WHERE rri.id IS NOT NULL) AS items
       FROM return_requests rr
       JOIN orders o ON o.id = rr.order_id
       LEFT JOIN return_request_items rri ON rri.return_id = rr.id
       WHERE rr.user_id=$1
       GROUP BY rr.id, o.order_number, o.subtotal
       ORDER BY rr.created_at DESC`,
      [userId],
    );
    return result.rows;
  }
}

module.exports = Return;
