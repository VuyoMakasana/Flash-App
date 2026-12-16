const PLANS = {
  daily: { price: 25, days: 1, deliveries: 10, label: "Daily" },
  weekly: { price: 120, days: 7, deliveries: 60, label: "Weekly" },
  monthly: { price: 350, days: 30, deliveries: null, label: "Monthly" },
  quarterly: { price: 900, days: 90, deliveries: null, label: "Quarterly" },
};

// Free first month for drivers (founder, 2026-12-16). The marker stored in
// driver_subscriptions.paystack_reference for the R0 trial row, following
// the TEST_MODE_GRANT precedent (Driver.create). Neither marker is a Paystack
// charge, so neither is ever revenue: every money query excludes
// NON_REVENUE_DRIVER_PLAN_REFERENCES by name.
const FREE_TRIAL_REFERENCE = "FREE_TRIAL";
const TEST_MODE_GRANT_REFERENCE = "TEST_MODE_GRANT";
const NON_REVENUE_DRIVER_PLAN_REFERENCES = Object.freeze([
  FREE_TRIAL_REFERENCE,
  TEST_MODE_GRANT_REFERENCE,
]);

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
  FREE_TRIAL_REFERENCE,
  TEST_MODE_GRANT_REFERENCE,
  NON_REVENUE_DRIVER_PLAN_REFERENCES,
  REQUIRED_DRIVER_DOCS,
  UNPAID_ORDER_HOLD_MINUTES,
};
