const PLANS = {
  daily: { price: 25, days: 1, deliveries: 10, label: "Daily" },
  weekly: { price: 120, days: 7, deliveries: 60, label: "Weekly" },
  monthly: { price: 350, days: 30, deliveries: null, label: "Monthly" },
  quarterly: { price: 900, days: 90, deliveries: null, label: "Quarterly" },
};

const REQUIRED_DRIVER_DOCS = [
  "government_id",
  "drivers_license",
  "police_certified",
  "profile_photo",
  "vehicle_registration",
];

// FI-187 (founder decision, 2026-12-07): how long an unpaid order keeps the
// stock it reserved at checkout, counted from its last payment attempt
// (orders.updated_at). Used by both unpaid-order checks:
//   - payment never started: orderStateMachineService.cancelAbandonedPaymentPendingOrders
//   - payment started:       paymentReconciliationJob.cancelStalePendingPayments
// Both crons run every 5 minutes, so the real hold is 30 to 35 minutes.
const UNPAID_ORDER_HOLD_MINUTES = 30;

module.exports = {
  PLANS,
  REQUIRED_DRIVER_DOCS,
  UNPAID_ORDER_HOLD_MINUTES,
};
