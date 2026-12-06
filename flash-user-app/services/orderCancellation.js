// FI-187: the words on the order screen for a cancelled order.
//
// The backend sends `cancellation_reason` (the latest reason recorded) and
// `late_payment_refunded` (a payment arrived that Flash refunds
// automatically; still true once the refund has completed) with each order.
// An order with no payment for 30 minutes is cancelled by the backend with
// one of the two reasons below. Older backends send neither field, so the
// general text stays the fallback.

export const UNPAID_TIMEOUT_REASONS = [
  'payment_never_initiated_timeout',
  'payment_not_completed_timeout',
];

export const UNPAID_CANCELLED_TEXT =
  "This order was cancelled because payment wasn't completed. You haven't been charged.";

// True both while the refund is on its way and after it has completed.
export const LATE_PAYMENT_REFUNDED_TEXT =
  "This order was cancelled because payment wasn't completed in time. A payment for it arrived afterwards, and Flash refunds it to you in full.";

export const GENERAL_CANCELLED_TEXT =
  'This order was cancelled. If you were charged, your refund will follow the policy in our Terms & Conditions.';

export function cancelledOrderText(order) {
  if (!order || !UNPAID_TIMEOUT_REASONS.includes(order.cancellation_reason)) {
    return GENERAL_CANCELLED_TEXT;
  }
  return order.late_payment_refunded ? LATE_PAYMENT_REFUNDED_TEXT : UNPAID_CANCELLED_TEXT;
}
