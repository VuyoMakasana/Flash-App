/**
 * Cap drop: when checkout refuses the basket because of stock, the server
 * answers 400 with a code (OUT_OF_STOCK or ITEM_UNAVAILABLE) and one entry
 * per refused cart line:
 *   { productId, size, reason: 'sold_out' | 'not_enough' | 'unavailable' | 'coming_soon',
 *     requested?, available? }   // `available` only when 3 or fewer are left
 * ('coming_soon': the store moved the item to coming soon after it was added
 * to the cart; it can't be bought until the store makes it available.)
 * These helpers turn that into what the cart shows next to each line. The
 * server's answer always wins over the (up to a minute old) product list.
 */

export const STOCK_ERROR_CODES = ['OUT_OF_STOCK', 'ITEM_UNAVAILABLE'];

export function issueKey(productId, size) {
  return `${productId}::${size ?? ''}`;
}

export function isStockError(err) {
  return Boolean(err && STOCK_ERROR_CODES.includes(err.code) && Array.isArray(err.items) && err.items.length);
}

// { [issueKey]: { reason, available } } for the lines the server refused.
export function issuesFromError(err) {
  if (!isStockError(err)) return {};
  const issues = {};
  for (const item of err.items) {
    if (!item || !item.productId) continue;
    issues[issueKey(item.productId, item.size)] = {
      reason: item.reason || 'unavailable',
      available: Number.isInteger(item.available) && item.available > 0 ? item.available : null,
    };
  }
  return issues;
}

// The short reason shown under a cart line.
export function issueText(issue) {
  if (!issue) return null;
  if (issue.reason === 'sold_out') return 'Sold out';
  if (issue.reason === 'coming_soon') return 'Coming soon';
  if (issue.reason === 'not_enough') {
    return issue.available ? `Only ${issue.available} left` : 'Not enough left for this quantity';
  }
  return 'No longer available';
}

// One line per refused item, for the checkout alert.
export function issueSummary(cart, issues) {
  return cart
    .filter((line) => issues[issueKey(line.productId, line.size)])
    .map((line) => `${line.name} (${line.size}): ${issueText(issues[issueKey(line.productId, line.size)])}`)
    .join('\n');
}

// After the customer changes a flagged line's quantity: the mark goes away
// once the line fits what the server said is left. A sold-out line stays
// marked (only removing it fixes it). When the server gave no count, the next
// checkout decides, so the mark goes away.
export function issuesAfterQuantityChange(issues, productId, size, quantity) {
  const key = issueKey(productId, size);
  const issue = issues[key];
  if (!issue) return issues;
  if (issue.reason === 'sold_out' || issue.reason === 'unavailable' || issue.reason === 'coming_soon') return issues;
  if (issue.available && quantity > issue.available) return issues;
  const next = { ...issues };
  delete next[key];
  return next;
}

// Only the marks for lines still in the cart.
export function issuesForCart(issues, cart) {
  const keys = new Set(cart.map((line) => issueKey(line.productId, line.size)));
  const visible = {};
  for (const [key, issue] of Object.entries(issues)) {
    if (keys.has(key)) visible[key] = issue;
  }
  return visible;
}
