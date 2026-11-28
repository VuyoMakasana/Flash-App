// PR G2 (#108): the preview a customer sees before confirming a return
// (Terms, Part B4). Mirrors backend/src/services/returnPolicy.js
// refundAmountFor; the server recomputes everything and its amount is the one
// that counts (it is shown after submitting).
//
//   change of mind: the item price, less the collection fee; the delivery
//     fee is not refunded;
//   wrong / damaged / faulty with a refund: the item price plus the
//     delivery fee, no collection fee;
//   replacement or repair: no money (the item is replaced or repaired).

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const RETURN_TYPE_LABELS = {
  change_of_mind: 'Changed my mind',
  wrong_item: 'Wrong item delivered',
  damaged: 'Arrived damaged',
  faulty: 'Faulty',
};

export const RESOLUTION_LABELS = {
  refund: 'Refund',
  replacement: 'Replacement',
  repair: 'Repair',
};

// { [order_item_id]: quantity } and the options' items -> the item total.
export function selectedSubtotal(items, selected) {
  let total = 0;
  for (const item of items || []) {
    const qty = Number(selected?.[item.order_item_id]) || 0;
    if (qty > 0) total += Number(item.unit_price) * qty;
  }
  return round2(total);
}

export function quoteReturn({ type, resolution, itemsSubtotal, deliveryFee, collectionFee }) {
  const items = round2(itemsSubtotal);
  const fee = type === 'change_of_mind' ? round2(collectionFee) : 0;
  let refund = 0;
  if (type === 'change_of_mind') refund = round2(Math.max(0, items - fee));
  else if (resolution === 'refund') refund = round2(items + (Number(deliveryFee) || 0));
  return { collectionFee: fee, refund, deliveryFeeRefunded: type !== 'change_of_mind' && resolution === 'refund' };
}
