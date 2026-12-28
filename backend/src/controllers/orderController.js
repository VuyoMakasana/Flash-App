// backend/src/controllers/orderController.js
//
// CHANGE FROM ORIGINAL:
//   createOrder now returns HTTP 400 (not 500) when Order.create() throws
//   a price-validation error. Previously, any throw from the model became
//   a 500 Internal Server Error, hiding the real cause from the client and
//   making it look like a server fault rather than a bad request.
//   The fix: inspect err.message for known validation strings and downgrade
//   to 400 so the user app can surface a meaningful error message.

const Order = require('../models/Order');
const Rating = require('../models/Rating');
const db = require('../config/database');
const DriverWallet = require('../models/DriverWallet');
const {
  updateOrderStatus,
  assignDriver,
  normalizeState,
  emitOrderUpdate,
  releaseOrderRooms,
  notifyOrderStatusChange,
} = require('../services/orderStateMachineService');
const RefundService = require('../services/refundService');
const storeGates = require('../services/storeGates');
const storeTestWindow = require('../services/storeTestWindow');
const { notifyDriverOrderCancelled } = require('../services/notificationService');
const { clearCache } = require('../middleware/cache');

// Cap drop: refreshing the cached product list is best effort and never
// delays the checkout answer (a slow or reconnecting Redis must not hold the
// response after the order has committed). A refusal changes no stock, so
// refusals refresh the list at most once every 10 s: any customer can cause
// one, and each refresh scans Redis keys and evicts every catalog entry.
const INVENTORY_CACHE = 'cache:*/inventory*';
const REFUSAL_REFRESH_MS = 10_000;
let lastRefusalRefresh = 0;
function refreshInventoryCache({ refusal = false, now = Date.now() } = {}) {
  if (refusal) {
    if (now - lastRefusalRefresh < REFUSAL_REFRESH_MS) return;
    lastRefusalRefresh = now;
  }
  Promise.resolve(clearCache(INVENTORY_CACHE)).catch(() => {});
}
const s3Service = require('../services/s3Service');
const {
  isWithinNelsonMandelaBay, OUTSIDE_SERVICE_AREA_MESSAGE, logServiceAreaRefusal, REFUSAL_KINDS,
} = require('../utils/geoBoundary');
const alertService = require('../services/alertService');

// A store whose coordinates are missing fails EVERY checkout from that store
// (Order.create, FI-094), so the alert must be raised once and then stop:
// without this, one cleared coordinate would spend the whole daily alert-email
// budget on the same message and silence every other alert. Per process, so a
// restart re-arms it -- the same shape alertService uses for its own
// announcedMissingChannel set.
const alertedStoreLocations = new Set();

// Partner stores Stage 0 PR 8. Raises store_test_order_placed when an order
// was placed by the very account a store's open test window names -- the one
// case in which a customer can order from a store that is not yet live.
async function noteTestOrderIfInWindow(order, userId) {
  if (!order || !order.store_id || !userId) return;
  if (!(await storeGates.anyTestWindowOpen())) return;
  const window = await storeTestWindow.openWindowFor(order.store_id);
  if (!window || (window.metadata || {}).user_id !== userId) return;
  await storeTestWindow.alertTestOrderPlaced({
    storeId: order.store_id,
    order: { id: order.id, orderNumber: order.order_number },
  });
}

// Errors thrown by Order.create's item checks (an item that is not a real,
// active product of an approved store, C3/H4 #94) and inventory stock checks
// contain one of these fragments. Treat them as client errors (400) rather
// than server errors (500).
//
// BUG FIX: the out-of-stock message is `${itemName} size ${size} is out of
// stock` (Order.js) — the item name comes BEFORE "is out of stock", so this
// message never actually starts with it. With .startsWith(), every real
// out-of-stock order create returned a generic 500 instead of a clean 400,
// confirmed live. The other four entries are either true prefixes or exact
// messages with no dynamic content before them, so switching the whole
// check to .includes() fixes this one case without changing behavior for
// the rest (a substring match and a startsWith match are identical for a
// string with nothing dynamic in front of it).
const CLIENT_ERROR_FRAGMENTS = [
  'Invalid price for',
  'Invalid quantity for',
  'is out of stock',
  'Order must have items',
  'Order total must be positive',
  'more than one store',
  'is no longer available',
  'Please choose a size for',
  "isn't available in size",
  'You can order at most',
];

function isClientError(message) {
  if (!message) return false;
  return CLIENT_ERROR_FRAGMENTS.some((fragment) => message.includes(fragment));
}

// PR G1 (#106): the cancellation charge (Terms A9) lives in
// services/cancellationPolicy.js, shared by cancelOrder and its preview.
const { cancellationTermsFor } = require('../services/cancellationPolicy');

// What the customer is shown before cancelling (and what the app sends back
// as expectedChargePct). One builder for the preview and the 409 below.
function cancellationPreviewFor(terms, state) {
  if (terms.refundMode === 'full_refund') {
    return { hasDriverAssigned: terms.hasDriverAssigned, fullRefund: true, stage: state, chargePct: 0 };
  }
  return { hasDriverAssigned: terms.hasDriverAssigned, fullRefund: false, stage: state, ...terms.split };
}

// PR G1 (#106): the charge changed between the preview and the confirm
// (e.g. the store marked the order ready meanwhile). Nothing is written.
class CancellationTermsChangedError extends Error {
  constructor(preview) {
    super('The cancellation charge has changed because your order moved on. Please check the new amounts and confirm again.');
    this.preview = preview;
  }
}

class OrderController {
  static async createOrder(req, res) {
    const {
      items,
      delivery_mode,
      time_slot,
      subtotal,
      preferred_driver_id,
      requested_driver_id,
      pickup_mall_id,
      dropoff_mall_id,
      pickup_address,
      dropoff_address,
      dropoff_lat,
      dropoff_lng,
    } = req.body;

    if (!items?.length) {
      return res.status(400).json({ error: 'Order must have items' });
    }

    // Flash only operates within Nelson Mandela Bay — the Play Store can
    // restrict which countries install the app, but not which cities, so
    // this has to be enforced here. The pickup point is never client-supplied:
    // it is the serving store's own lat/lng, read inside Order.create from the
    // same store the basket's items were derived from (FI-094). This used to
    // be the one fixed FLASH_STORE_LOCATION constant, passed from here.
    // Dropoff (the customer's actual delivery point) must be freshly
    // supplied and inside the boundary; missing coordinates are rejected
    // rather than silently allowed through unchecked.
    if (!isWithinNelsonMandelaBay(dropoff_lat, dropoff_lng)) {
      // Rounded to ~1 km, no user id or address (geoBoundary.js explains why).
      logServiceAreaRefusal(REFUSAL_KINDS.ORDER_DROPOFF, dropoff_lat, dropoff_lng);
      return res.status(400).json({ error: OUTSIDE_SERVICE_AREA_MESSAGE });
    }

    // Coalesce — preferred_driver_id (admin/backend) > requested_driver_id (user app)
    const resolvedPreferredDriverId = preferred_driver_id || requested_driver_id || null;

    try {
      const order = await Order.create({
        userId: req.userId,
        items,
        delivery_mode,
        time_slot,
        subtotal,
        // store_id is intentionally NOT passed. Order.create derives it from
        // the items' own flash_inventory rows, inside the same FOR UPDATE reads
        // that validate price and decrement stock. Passing a guess from here
        // was only ever correct while exactly one store existed.
        preferred_driver_id: resolvedPreferredDriverId,
        pickup_mall_id,
        dropoff_mall_id,
        pickup_address,
        dropoff_address,
        // pickup_lat/pickup_lng are intentionally NOT passed, for the same
        // reason store_id is not: Order.create reads them off the serving
        // store's own row (FI-094).
        dropoff_lat,
        dropoff_lng,
      });

      // Cap drop: the product list is cached for 60s; a sale changes what it
      // should say ("Only 2 left", "Sold out"), so it is refreshed now.
      refreshInventoryCache();
      res.status(201).json({ order, orderNumber: order.order_number });

      // Partner stores Stage 0 PR 8: was this the test order (gate 5)?
      //
      // After the response, and never in its way. Guarded by the cached
      // "is any test window open anywhere" boolean, which is false in normal
      // operation -- always, except in the hour the founder is placing a test
      // order -- so an ordinary checkout pays nothing for this check.
      //
      // The order itself carries no test flag: `orders` has no such column and
      // adding one would be a migration, so this alert and the admin_actions
      // rows ARE the audit trail (accepted by the founder, 2026-12-28).
      noteTestOrderIfInWindow(order, req.userId).catch((err) => {
        console.warn('[Order] test-window check failed:', err.message);
      });
    } catch (err) {
      // Cap drop: stock and availability problems name the basket lines
      // (code + items), so the app can mark each one. Checkout's answer
      // always wins over the cached list, and the list is refreshed so the
      // app's next look at it agrees.
      if (err.code === 'OUT_OF_STOCK' || err.code === 'ITEM_UNAVAILABLE') {
        refreshInventoryCache({ refusal: true });
        return res.status(400).json({ error: err.message, code: err.code, items: err.items });
      }
      // FI-094: the serving store has no pickup coordinates, so the order was
      // refused rather than sent to a guessed location. Nothing the customer
      // did caused this and nothing they can do will fix it, so it is a 400
      // they can read AND an instant alert: in production this can only mean
      // a store's coordinates were removed in the admin panel, and until they
      // are put back every checkout from that store fails the same way.
      if (err.code === 'STORE_NO_LOCATION') {
        if (err.storeId && !alertedStoreLocations.has(err.storeId)) {
          alertedStoreLocations.add(err.storeId);
          // Built exactly as sosController builds its admin link: the API's
          // own public host in production (the admin panel is served by the
          // BACKEND at /admin-panel, never APP_URL, which is the public
          // site), and no link at all anywhere else. @adminjs/sql names the
          // resource after its table, so "stores"; "edit" is the action with
          // the lat/lng fields on it. No new env var.
          const adminLink = process.env.NODE_ENV === 'production'
            ? `https://api.flashdelivery.co.za/admin-panel/resources/stores/records/${err.storeId}/edit`
            : null;
          alertService.raise({
            event: 'store_location_missing',
            lines: [
              `Store ID: ${err.storeId}`,
              'This store has no pickup coordinates saved, so checkout fails for every',
              'basket of its products — the delivery fee cannot be priced, the driver has',
              'nowhere to collect from, and no driver can be matched to it.',
              'Save the shop location on the store record to clear it.',
            ],
            link: adminLink,
          }).catch((alertErr) => console.error('[Order] store-location alert failed:', alertErr.message));
        }
        return res.status(400).json({ error: err.message, code: err.code });
      }
      // Price validation and stock errors are client mistakes — return 400.
      // Everything else is an unexpected server fault — return 500.
      if (isClientError(err.message)) {
        return res.status(400).json({ error: err.message });
      }
      console.error('[Order] createOrder unexpected error:', err);
      res.status(500).json({ error: 'Failed to create order' });
    }
  }

  static async getOrder(req, res) {
    try {
      const order = await Order.getByIdWithDetails(
        req.params.orderId,
        req.userRole === 'user'   ? req.userId : null,
        req.userRole === 'driver' ? req.userId : null,
      );

      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }

      res.json({ order });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch order' });
    }
  }

  // Package protection: pickup/drop-off photos are never returned as
  // permanent URLs — only public_id/resource_type are ever stored (see
  // driverController.submitPickupPhoto/submitDropoffPhoto), and a
  // short-lived signed URL is generated here on demand, same pattern
  // Admin.getDriverById already uses for driver documents.
  static async getOrderPhotos(req, res) {
    try {
      const result = await db.query(
        `SELECT user_id, driver_id,
                pickup_photo_public_id, pickup_photo_resource_type, pickup_photo_at,
                dropoff_photo_public_id, dropoff_photo_resource_type, dropoff_photo_at
         FROM orders WHERE id = $1`,
        [req.params.orderId],
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Order not found' });

      const order = result.rows[0];
      // ADMIN-ACCESS FIX (ADMIN_PANEL_AUDIT_AND_VISION.md, Addendum 3 §2):
      // neither guard below ever matched req.userRole === 'admin', so an
      // admin token previously passed straight through by omission -- never
      // denied, but never a deliberate decision either, the same class of
      // gap already found and closed once this engagement for the
      // unauthenticated /api/drivers/nearby endpoint. Rewritten as an
      // explicit allow-list: exactly three cases are allowed (the order's
      // own customer, its own driver, or any admin) and everything else is
      // denied on purpose, rather than "whatever isn't user-or-driver falls
      // through unchecked."
      const isOwnCustomer = req.userRole === 'user' && order.user_id === req.userId;
      const isOwnDriver = req.userRole === 'driver' && order.driver_id === req.userId;
      const isAdmin = req.userRole === 'admin';
      if (!isOwnCustomer && !isOwnDriver && !isAdmin) {
        return res.status(403).json({ error: 'Not your order' });
      }

      const [pickupPhotoUrl, dropoffPhotoUrl] = await Promise.all([
        order.pickup_photo_public_id
          ? s3Service.getSignedUrl(order.pickup_photo_public_id, order.pickup_photo_resource_type || 'image')
          : null,
        order.dropoff_photo_public_id
          ? s3Service.getSignedUrl(order.dropoff_photo_public_id, order.dropoff_photo_resource_type || 'image')
          : null,
      ]);

      res.json({
        pickupPhotoUrl,
        pickupPhotoAt:  order.pickup_photo_at,
        dropoffPhotoUrl,
        dropoffPhotoAt: order.dropoff_photo_at,
      });
    } catch (err) {
      console.error('[Order] getOrderPhotos error:', err.message);
      res.status(500).json({ error: 'Failed to fetch order photos' });
    }
  }

  // Read-only — computes the exact split cancelOrder would apply, without
  // changing anything, so the customer sees real numbers before confirming.
  static async getCancellationPreview(req, res) {
    try {
      const result = await db.query(
        `SELECT * FROM orders WHERE id = $1 AND user_id = $2`,
        [req.params.orderId, req.userId],
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Order not found' });

      const order = result.rows[0];
      const state = normalizeState(order.status);
      const terms = cancellationTermsFor({ ...order, status: state });

      if (!terms.cancellable) {
        return res.status(409).json({ error: 'Order cannot be cancelled at this stage' });
      }

      return res.json(cancellationPreviewFor(terms, state));
    } catch (err) {
      console.error('[Order] getCancellationPreview error:', err.message);
      res.status(500).json({ error: 'Failed to compute cancellation preview' });
    }
  }

  static async getUserOrders(req, res) {
    const page  = Math.max(1, parseInt(req.query.page  || '1'));
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20')));

    try {
      const orders = await Order.getUserOrders(req.userId, page, limit);
      res.json({ orders, page, limit, hasMore: orders.length === limit });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch orders' });
    }
  }

  static async updateOrderStatus(req, res) {
    const { status } = req.body;
    const io = req.app.get('io');

    try {
      const order = await Order.getByIdWithDetails(req.params.orderId);
      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }

      if (order.driver_id !== req.userId) {
        return res.status(403).json({ error: 'Not your order' });
      }

      // PACKAGE PROTECTION FIX: a driver could reach 'completed' directly
      // through this generic endpoint, bypassing the OTP-based delivery
      // confirmation entirely for card orders — confirmed live, this exact
      // bypass worked before this fix. Cash orders already had their own
      // block for this (updateOrderStatus's 'completed' branch throws
      // unless payment_status is already 'paid'), but nothing equivalent
      // existed for card. Reverse-delivery return orders are excluded —
      // they're dropped off at Flash's own store, not a customer, so there
      // is no OTP participant on the receiving end and this is still their
      // only legitimate way to complete.
      if (normalizeState(status) === 'completed' && !order.is_return_order) {
        return res.status(409).json({
          error: 'Use the delivery confirmation OTP to complete this order.',
        });
      }

      // Production-readiness audit, §2.4 — the exact same class of bug as
      // the 'completed'/OTP bypass above, undiscovered until now: both
      // driver_arrived_store->picked_up and in_transit->delivered are real,
      // ALLOWED_TRANSITIONS-valid targets this generic endpoint had no
      // awareness are supposed to require a real photo first
      // (submitPickupPhoto/submitDropoffPhoto, driverRoutes.js) — confirmed
      // by reading the code, this endpoint let a driver reach either state
      // directly with zero photo evidence, fully defeating the
      // package-protection mechanism those two endpoints exist for. No
      // return-order exception here (unlike 'completed' above) — a return
      // order has no OTP participant on the receiving end, but still needs
      // real proof it was picked up from the customer and dropped at
      // Flash's own store.
      if (['picked_up', 'delivered'].includes(normalizeState(status))) {
        return res.status(409).json({
          error: 'Use the pickup/drop-off photo capture to advance this order.',
        });
      }

      // FI-020 (#49): ALLOWED_TRANSITIONS lets driver_assigned /
      // driver_arrived_store go to 'cancelled', so through this endpoint a
      // driver could cancel a paid order with no refund, no
      // order_cancellations row and no wallet reversal. A driver who can't do
      // the delivery hands it back with POST /api/drivers/orders/:orderId/cancel
      // (DriverController.cancelAssignedOrder), which re-queues the order for
      // another driver, reverses the pending payout and records the penalty in
      // one transaction. Only the customer, the store or Flash cancel an order.
      if (normalizeState(status) === 'cancelled') {
        return res.status(409).json({
          error: "Drivers can't cancel an order here. To hand it back, use POST /api/drivers/orders/:orderId/cancel.",
          code: 'USE_DRIVER_CANCEL',
        });
      }

      const updated = await updateOrderStatus(req.params.orderId, status, {
        actorId: req.userId,
        actorRole: 'driver',
        io,
      });

      res.json({ success: true, status: normalizeState(updated.status) });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to update status' });
    }
  }

  static async cancelOrder(req, res) {
    const { orderId } = req.params;

    try {
      // Wallet reversal, the driver's split compensation (if any), the
      // order_cancellations record, and the order-status transition to
      // 'cancelled' all share a single transaction — a crash partway
      // through must never leave the driver compensated without a record
      // of why, or the order cancelled without the compensation it implies.
      //
      // CONCURRENCY FIX (§2.9 audit): the order is looked up via
      // SELECT ... FOR UPDATE as the FIRST statement inside this
      // transaction, and refundMode/split/the cancellable-stage guard are
      // all computed from THIS fresh, locked read. Previously, that lookup
      // was a plain unlocked SELECT taken *before* the transaction opened,
      // and the driver's wallet was credited from that same stale
      // snapshot -- so two concurrent cancelOrder calls for the same order
      // (a client retry after its own 20s timeout while the first attempt
      // was still running server-side -- the same reachable shape as the
      // §2.8 initializePayment race, since this handler's own duration
      // includes a live Paystack refund submission -- or simply two
      // sessions) could both read 'driver_assigned' and both credit the
      // driver's cancellation compensation, even though updateOrderStatus
      // itself was already correctly idempotent on re-entry (it locks the
      // row itself and returns early if the order is already in the
      // target state, before ever running a side effect like restock).
      // Locking here first means a second concurrent call blocks until the
      // first commits, then sees the order already 'cancelled' and is
      // rejected below before crediting anything -- which does mean a
      // literal double-cancel now correctly fails instead of silently
      // no-op-succeeding a second time (the previous behavior was an
      // accident of the race, not a designed idempotent-success case).
      const client = await db.connect();
      let cancelledOrder;
      let refundMode = 'none';
      let split = null;
      let order;
      try {
        await client.query('BEGIN');

        const lockedResult = await client.query(
          `SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [orderId, req.userId],
        );
        if (!lockedResult.rows.length) {
          throw new Error('Order not found');
        }
        order = lockedResult.rows[0];
        const state = normalizeState(order.status);
        const terms = cancellationTermsFor({ ...order, status: state });

        if (!terms.cancellable) {
          throw new Error(
            state === 'cancelled'
              ? 'Order has already been cancelled'
              : 'Order cannot be cancelled at this stage',
          );
        }

        // PR G1 (#106), Terms A9 (services/cancellationPolicy.js): full
        // refund before the store accepts and while it prepares; once the
        // order is ready, the items less 10% (store) and 5% (driver, once
        // one is assigned), plus the full delivery fee. The old 0%/8%
        // "driver at the store" tier is gone: the Terms have one charge.
        refundMode = terms.refundMode;
        split = terms.split;

        // The app sends the charge it showed (expectedChargePct). If the
        // order moved on since (preparing -> ready, or a driver was
        // assigned), refuse before anything is written, so nobody is
        // charged terms they didn't see. Older apps that don't send it are
        // unaffected.
        const expected = req.body?.expectedChargePct;
        if (expected !== undefined && expected !== null) {
          const preview = cancellationPreviewFor(terms, state);
          if (!Number.isFinite(Number(expected)) || Math.abs(Number(expected) - preview.chargePct) > 0.0001) {
            throw new CancellationTermsChangedError(preview);
          }
        }

        if (order.driver_id && ['assigned', 'held'].includes(order.delivery_payment_status || '') && !order.driver_paid) {
          const payout = parseFloat(order.driver_payout || order.delivery_fee || 0);
          if (payout > 0) {
            await DriverWallet.reversePending(client, order.driver_id, payout, order.id, 'customer_cancelled');
          }
        }

        if (split && order.driver_id && split.driverAmount > 0) {
          await DriverWallet.creditAvailable(
            client, order.driver_id, split.driverAmount, order.id, 'pre_pickup_cancellation_compensation',
          );
        }

        cancelledOrder = await updateOrderStatus(orderId, 'cancelled', {
          actorId: req.userId,
          actorRole: 'user',
          externalClient: client,
        });

        const cancellationRow = await client.query(
          `INSERT INTO order_cancellations (
             order_id, cancelled_by_id, cancelled_by_role, reason, refund_mode,
             item_value_at_cancellation, store_amount, driver_amount, customer_item_refund, delivery_fee_refunded
           ) VALUES ($1, $2, 'user', $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [
            orderId,
            req.userId,
            req.body?.reason || null,
            refundMode,
            split?.itemValue          || 0,
            split?.storeAmount        || 0,
            split?.driverAmount       || 0,
            split?.customerItemRefund || 0,
            split?.deliveryFeeRefund  || 0,
          ],
        );

        if (split && split.storeAmount > 0) {
          await client.query(
            `INSERT INTO order_cancellation_store_shares (order_cancellation_id, store_id, amount)
             VALUES ($1, $2, $3)`,
            [cancellationRow.rows[0].id, order.store_id || null, split.storeAmount],
          );
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Side effects (socket emit, push notification, and the actual
      // payment-provider refund call) only fire after the transaction
      // above has actually committed.
      emitOrderUpdate(req.app.get('io'), orderId, cancelledOrder.user_id, cancelledOrder.status);
      // FI-329 (founder review of #169) — this call site joins its own
      // transaction, so updateOrderStatus's terminal-state release did not
      // run and it is ours to fire, after COMMIT. A customer cancelling
      // pre-pickup with a driver already assigned is FI-329's exact case:
      // without this the driver stays in order:<id> and chat:<id> for a
      // cancelled order. order.driver_id is NULL when nobody was assigned,
      // and releaseOrderRooms then only invalidates.
      releaseOrderRooms(req.app.get('io'), orderId, order.driver_id);
      await notifyOrderStatusChange(cancelledOrder, 'cancelled');

      // G-C finding #6e: the assigned driver hears about it too (socket for
      // an open app, push otherwise). Before, nothing told them.
      if (order.driver_id) {
        const io = req.app.get('io');
        if (io) io.to(`driver:${order.driver_id}`).emit('order_cancelled', { orderId });
        notifyDriverOrderCancelled(order.driver_id, orderId); // never rejects
      }

      // CRITICAL FIX: the cancellation itself (status, wallet credit, split
      // record) has already committed by this point — a failure submitting
      // the refund to Paystack (e.g. locally with no PAYSTACK_SECRET_KEY
      // configured, confirmed live) must not make the response look like
      // the whole cancellation failed. It didn't: the order is genuinely
      // cancelled and the driver genuinely compensated regardless of
      // whether the refund submission itself succeeds. This wraps only the
      // refund attempt so its failure surfaces as a degraded but still-
      // successful response, not a 400 that contradicts what the database
      // already committed. Pre-existing gap, not unique to the new split
      // path — 'full_refund' had the exact same unguarded call before this.
      let refund = null;
      let refundError = null;
      const isCardPaid = order.payment_method === 'card' && order.payment_status === 'paid';
      try {
        if (refundMode === 'full_refund' && isCardPaid) {
          refund = await RefundService.refundOrderPayment(
            orderId,
            req.userId,
            req.body?.reason || 'customer_cancellation',
          );
        } else if (refundMode === 'pre_pickup_split' && isCardPaid && split.totalCustomerRefund > 0) {
          refund = await RefundService.refundOrderPayment(
            orderId,
            req.userId,
            req.body?.reason || 'customer_cancellation',
            split.totalCustomerRefund,
            // Partner stores Stage 0 PR 7: on a pre-pickup cancellation the
            // store KEEPS this much of the item value for work already done
            // (computeCancellationSplit). On a partner order that money is
            // already in the store's own bank account, so only the rest of
            // its share is recorded as owed back to Flash.
            { storeKeeps: split.storeAmount },
          );
        }
      } catch (err) {
        console.error('[Order] cancelOrder refund submission failed (order already cancelled):', err.message);
        refundError = err.message;
      }

      return res.json({
        success: true,
        status: 'cancelled',
        refundMode,
        refundStatus:    refund?.status           || null,
        refundReference: refund?.refund_reference || null,
        refundError,
        split,
      });
    } catch (err) {
      if (err instanceof CancellationTermsChangedError) {
        return res.status(409).json({ error: err.message, code: 'CANCELLATION_TERMS_CHANGED', preview: err.preview });
      }
      if (err.message === 'Order not found') {
        return res.status(404).json({ error: err.message });
      }
      if (err.message === 'Order cannot be cancelled at this stage' || err.message === 'Order has already been cancelled') {
        return res.status(409).json({ error: err.message });
      }
      return res.status(400).json({ error: err.message || 'Failed to cancel order' });
    }
  }

  static async selectDriver(req, res) {
    const { orderId } = req.params;
    const { driverId } = req.body;
    const io = req.app.get('io');

    if (!driverId) {
      return res.status(400).json({ error: 'driverId is required' });
    }

    try {
      const order = await Order.getByIdWithDetails(orderId, req.userId);
      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }

      if (normalizeState(order.status) !== 'waiting_for_driver') {
        return res.status(409).json({
          error: 'Order must be waiting for a driver before assignment',
        });
      }

      if (order.driver_id) {
        return res.status(409).json({ error: 'Order already assigned' });
      }

      const driverResult = await Order.query(
        `SELECT id, name, phone, vehicle_type, vehicle_plate, rating,
                total_deliveries, profile_photo_url, is_online, status,
                EXISTS(
                  SELECT 1 FROM orders o2
                  WHERE o2.driver_id = drivers.id
                    AND o2.status IN ('driver_assigned','driver_arrived_store','picked_up','in_transit')
                ) as is_busy
         FROM drivers
         WHERE id = $1`,
        [driverId],
      );

      const driver = driverResult.rows[0];
      if (!driver) {
        return res.status(404).json({ error: 'Driver not found' });
      }
      if (!driver.is_online || driver.status !== 'approved' || driver.is_busy) {
        return res.status(409).json({
          error: 'Selected driver is not currently available',
        });
      }

      await assignDriver(orderId, driverId, { io });

      if (io) {
        io.to(`driver:${driverId}`).emit('new_order_available', {
          orderId,
          isCashDelivery: order.is_cash_delivery,
          preferredAssignment: true,
        });
        io.to(`user:${req.userId}`).emit('order_update', {
          orderId,
          status: 'driver_assigned',
          driver: {
            id:           driver.id,
            name:         driver.name,
            phone:        driver.phone,
            vehicle_type: driver.vehicle_type,
            vehicle_plate: driver.vehicle_plate,
            total_deliveries: driver.total_deliveries,
            profile_photo_url: driver.profile_photo_url,
            rating:       driver.rating,
          },
        });
        io.to(`order:${orderId}`).emit('order_update', {
          orderId,
          status: 'driver_assigned',
          driver: {
            id:           driver.id,
            name:         driver.name,
            phone:        driver.phone,
            vehicle_type: driver.vehicle_type,
            vehicle_plate: driver.vehicle_plate,
            total_deliveries: driver.total_deliveries,
            profile_photo_url: driver.profile_photo_url,
            rating:       driver.rating,
          },
          timestamp: new Date().toISOString(),
        });
      }

      return res.json({
        success: true,
        orderId,
        status: 'driver_assigned',
        driver: {
          id:           driver.id,
          name:         driver.name,
          phone:        driver.phone,
          vehicle_type: driver.vehicle_type,
          vehicle_plate: driver.vehicle_plate,
          total_deliveries: driver.total_deliveries,
          profile_photo_url: driver.profile_photo_url,
          rating:       driver.rating,
        },
      });
    } catch (err) {
      console.error('[Order] Driver selection error:', err.message);
      return res.status(400).json({ error: err.message || 'Failed to assign selected driver' });
    }
  }

  static async rateDriver(req, res) {
    const { orderId } = req.params;
    const { rating, comment } = req.body;

    try {
      const orderResult = await db.query(
        `SELECT driver_id FROM orders WHERE id = $1 AND user_id = $2`,
        [orderId, req.userId],
      );
      if (!orderResult.rows.length) {
        return res.status(404).json({ error: 'Order not found' });
      }
      const driverId = orderResult.rows[0].driver_id;
      if (!driverId) {
        return res.status(400).json({ error: 'This order has no assigned driver to rate' });
      }

      const result = await Rating.submitRating(orderId, req.userId, driverId, rating, comment);
      return res.status(201).json({ success: true, ...result });
    } catch (err) {
      // FI-367: the already-rated case gets a distinct, machine-readable
      // answer. It used to come back as a generic 400 with only a sentence in
      // it, which the app's rating pop-up could not tell apart from a real
      // failure -- so it swallowed it and left the customer stuck with a
      // pop-up that would not close on an order they had already rated.
      // ALREADY_RATED is not an error for the customer: the app treats it as
      // success and closes. driver_ratings.order_id is uniquely indexed, so
      // this is also the answer a genuine double submit races into.
      //
      // Matched on the message Rating.submitRating throws, which is the
      // smallest change -- no new error class, and every other case below
      // keeps exactly the status and message it answers with today.
      if (err.message === 'You have already rated this delivery') {
        return res.status(409).json({ error: err.message, code: 'ALREADY_RATED' });
      }
      return res.status(400).json({ error: err.message || 'Failed to submit rating' });
    }
  }
}

module.exports = OrderController;