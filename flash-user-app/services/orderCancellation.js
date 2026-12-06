// FI-187: the words on the order screen for a cancelled order.
//
// The backend sends `cancellation_reason` (the latest reason recorded) and
// `late_payment_refunded` (a payment arrived that Flash refunds
// automatically) with each order. An order with no payment for 30 minutes is
// cancelled by the backend with one of the two reasons below. Older backends
// send neither field, so the general text stays the fallback.

export const UNPAID_TIMEOUT_REASONS = [
  'payment_never_initiated_timeout',
  'payment_not_completed_timeout',
];

export const UNPAID_CANCELLED_TEXT =
  "This order was cancelled because payment wasn't completed. You haven't been charged.";

export const LATE_PAYMENT_REFUNDED_TEXT =
  "This order was cancelled because payment wasn't completed in time. Your payment arrived afterwards and is being refunded to you in full automatically.";

export const GENERAL_CANCELLED_TEXT =
  'This order was cancelled. If you were charged, your refund will follow the policy in our Terms & Conditions.';

export function cancelledOrderText(order) {
  if (!order || !UNPAID_TIMEOUT_REASONS.includes(order.cancellation_reason)) {
    return GENERAL_CANCELLED_TEXT;
  }
  return order.late_payment_refunded ? LATE_PAYMENT_REFUNDED_TEXT : UNPAID_CANCELLED_TEXT;
}
