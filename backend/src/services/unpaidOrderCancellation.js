'use strict';

/**
 * unpaidOrderCancellation.js — FI-187
 *
 * What happens after an unpaid order is cancelled for running out of time
 * (UNPAID_ORDER_HOLD_MINUTES), once the cancel has committed. Shared by the
 * two unpaid-order checks so the customer always gets the same words:
 *   - payment never started: orderStateMachineService.cancelAbandonedPaymentPendingOrders
 *   - payment started:       paymentReconciliationJob.cancelStalePendingPayments
 *
 * Both cancel through updateOrderStatus with their own transaction
 * (externalClient), which leaves the socket event and push to the caller.
 * They record 'payment_never_initiated_timeout' / 'payment_not_completed_timeout'
 * in order_cancellations; the order API returns the latest reason
 * (cancellation_reason) so the app can show the right words.
 *
 * Everything here is best effort and never throws: the cancel and its
 * restock are already committed.
 */

const UNPAID_CANCEL_MESSAGE =
  "Your order was cancelled because payment wasn't completed. You haven't been charged.";

// Same Redis pattern as orderController's INVENTORY_CACHE: the cached
// customer product list (GET /api/inventory, 60 s). Clearing it lets the
// returned stock show at once instead of up to a minute later (FI-191).
const INVENTORY_CACHE = 'cache:*/inventory*';

function afterUnpaidOrderCancelled({ orderId, userId, io = null }) {
  try {
    if (io && userId) {
      io.to(`user:${userId}`).emit('order_update', {
        orderId,
        status: 'cancelled',
        message: UNPAID_CANCEL_MESSAGE,
      });
    }
  } catch (err) {
    console.warn(`[UnpaidCancel] socket event failed for order ${orderId}:`, err.message);
  }

  if (userId) {
    try {
      const { notifyUserOrderUpdate } = require('./notificationService');
      Promise.resolve(notifyUserOrderUpdate(userId, orderId, 'cancelled', UNPAID_CANCEL_MESSAGE)).catch(() => {});
    } catch (err) {
      console.warn(`[UnpaidCancel] push failed for order ${orderId}:`, err.message);
    }
  }

  try {
    const { clearCache } = require('../middleware/cache');
    Promise.resolve(clearCache(INVENTORY_CACHE)).catch(() => {});
  } catch (err) {
    console.warn('[UnpaidCancel] product list refresh failed:', err.message);
  }
}

module.exports = { afterUnpaidOrderCancelled, UNPAID_CANCEL_MESSAGE };
