// FI-028 (G-C, decision D4): a customer sees their driver's phone number and
// live position only while that driver has the order: from assignment to
// delivery (delivered included: the cash code is handed over at the door).
// Before, every customer-facing read returned both at any status, so a
// customer could follow a past driver's position, and keep their number,
// long after the order was done.
//
// Applied to the customer's reads only (Order.getByIdWithDetails with a
// userId, Order.getUserOrders, User.getOrders, Tracking.getOrderLocation for
// role 'user'). The driver's own reads and admin reads are unchanged.

const DRIVER_CONTACT_STATUSES = new Set([
  'driver_assigned',
  'driver_arrived_store',
  'en_route', // legacy name for driver_arrived_store, still in old rows
  'picked_up',
  'in_transit',
  'delivered',
]);

function driverContactVisible(status) {
  return DRIVER_CONTACT_STATUSES.has(status);
}

// Nulls the given fields on `row` unless its order status allows them.
function hideDriverContactUnlessActive(row, { statusField = 'status', fields }) {
  if (!row || driverContactVisible(row[statusField])) return row;
  for (const field of fields) {
    if (field in row) row[field] = null;
  }
  return row;
}

// The field names the order queries use.
const ORDER_ROW_FIELDS = ['driver_phone', 'driver_lat', 'driver_lng', 'driver_location_updated_at'];

module.exports = {
  DRIVER_CONTACT_STATUSES,
  driverContactVisible,
  hideDriverContactUnlessActive,
  ORDER_ROW_FIELDS,
};
