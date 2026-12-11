// G-A2: the order status in plain words for the customer, instead of the raw
// code ("PAYMENT_PENDING"). Display only; nothing decides anything from it.
// Covers every state in backend orderStateMachineService.ORDER_STATES plus
// the legacy 'en_route' (normalised there to driver_arrived_store).
export const ORDER_STATUS_LABELS = {
  created: 'Awaiting payment',
  payment_pending: 'Awaiting payment',
  paid: 'Confirmed',
  scheduled_for_morning: 'Scheduled for morning',
  pending_store_acceptance: 'Waiting for the store',
  preparing: 'Being prepared',
  waiting_for_driver: 'Finding a driver',
  driver_assigned: 'Driver assigned',
  driver_arrived_store: 'Driver at the store',
  en_route: 'Driver at the store',
  picked_up: 'Picked up',
  in_transit: 'On the way',
  delivered: 'Delivered',
  completed: 'Delivered',
  cancelled: 'Cancelled',
};

// An unknown future status still reads as words: 'some_new_state' ->
// 'Some new state'. No status -> ''.
export function orderStatusLabel(status) {
  if (!status) return '';
  const known = ORDER_STATUS_LABELS[status];
  if (known) return known;
  const words = String(status).replace(/_/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
