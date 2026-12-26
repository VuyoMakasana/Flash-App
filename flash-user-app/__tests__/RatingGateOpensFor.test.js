/**
 * Which orders open the rating pop-up — App.js's checkUnratedOrder (FI-367).
 *
 * The founder's video showed the pop-up returning for FLASH-MXUQK7V8-7B59 on
 * every launch, an order already rated 5 stars on 2026-12-20. Two separate
 * faults in one predicate:
 *
 *   1. `!o.has_rating` — the orders list did not select has_rating at all, so
 *      the field arrived undefined and "not undefined" was true for every
 *      completed order. Forever, on every launch and every foreground.
 *   2. `['delivered', 'completed'].includes(o.status)` — Rating.submitRating
 *      refuses anything that is not 'completed', so a delivered-but-not-yet-
 *      completed order raised a pop-up whose Submit could never succeed.
 *
 * App.js is a whole navigator and cannot be rendered in isolation here, so this
 * follows the same approach as StartupSplash.test.js and reads the source. It
 * does not re-implement the rule: it extracts the REAL predicate text from
 * App.js and runs it. If the predicate is reshaped, the extraction fails loudly
 * rather than passing against a stale copy.
 */
const fs = require('fs');
const path = require('path');

const APP = fs.readFileSync(path.join(__dirname, '..', 'App.js'), 'utf8');

/** The arrow passed to .find() inside checkUnratedOrder, as it really ships. */
function predicateSource() {
  const fn = APP.slice(APP.indexOf('const checkUnratedOrder'), APP.indexOf('setUnratedOrder('));
  const m = fn.match(/\.find\(\s*\n?\s*(o => [^\n]*?),?\s*\n?\s*\);/);
  if (!m) throw new Error('checkUnratedOrder no longer has a one-line .find() predicate — update this test deliberately');
  return m[1];
}

const PREDICATE = predicateSource();
// eslint-disable-next-line no-new-func
const opensGate = new Function(`return (${PREDICATE});`)();

const order = (over = {}) => ({
  id: 'o1',
  status: 'completed',
  driver_id: 'd1',
  has_rating: false,
  ...over,
});

describe('the pop-up opens only for an order the server will accept a rating for', () => {
  test('a completed, driver-served, unrated order opens it', () => {
    expect(opensGate(order())).toBe(true);
  });

  test('an order already rated does NOT open it (the reported bug)', () => {
    expect(opensGate(order({ has_rating: true }))).toBe(false);
  });

  test('a missing has_rating does NOT open it — an older server means "do not nag"', () => {
    // The backend fix adds the field, but an app can meet a server that has not
    // deployed it yet. Before FI-367 this was the loop: undefined read as
    // unrated. Treating only an explicit false as "unrated" ends it for good.
    expect(opensGate(order({ has_rating: undefined }))).toBe(false);
    const { has_rating, ...withoutTheField } = order();
    expect(opensGate(withoutTheField)).toBe(false);
  });

  test('a delivered-but-not-completed order does NOT open it', () => {
    // Rating.submitRating: "You can only rate a delivery after it is
    // completed". A pop-up here could never be submitted.
    expect(opensGate(order({ status: 'delivered' }))).toBe(false);
  });

  test.each([
    'created', 'payment_pending', 'paid', 'pending_store_acceptance',
    'preparing', 'waiting_for_driver', 'driver_assigned', 'driver_arrived_store',
    'picked_up', 'in_transit', 'cancelled',
  ])('a %s order does not open it', (status) => {
    expect(opensGate(order({ status }))).toBe(false);
  });

  test('an order with no driver does not open it', () => {
    // toBeFalsy, not toBe(false): `a && b && c` yields the falsy operand
    // itself (here null), which Array.find treats as no match just the same.
    expect(opensGate(order({ driver_id: null }))).toBeFalsy();
  });
});

describe('the predicate as it ships', () => {
  // Asserted on the predicate itself, not the surrounding block: the comment
  // above it in App.js explains what was dropped and so names 'delivered'.
  test('tests has_rating for an explicit false, never just falsiness', () => {
    expect(PREDICATE).toMatch(/o\.has_rating === false/);
    expect(PREDICATE).not.toMatch(/!o\.has_rating/);
  });

  test("asks for 'completed' only, not the delivered/completed pair", () => {
    expect(PREDICATE).toMatch(/o\.status === 'completed'/);
    expect(PREDICATE).not.toMatch(/'delivered'/);
    expect(PREDICATE).not.toMatch(/includes\(/);
  });

  test('still re-checks on foreground, which is what made the loop so visible', () => {
    // Unchanged behaviour, pinned because it is the multiplier: with the old
    // predicate this meant a pop-up on every single foreground.
    expect(APP).toMatch(/AppState\.addEventListener/);
    expect(APP).toMatch(/checkUnratedOrder\(\)/);
  });
});
