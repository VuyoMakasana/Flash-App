'use strict';

/**
 * storeGates.js -- partner stores Stage 0 PR 8, the five approval gates.
 *
 * ONE DEFINITION, TWO CONSUMERS. The same five facts answer both questions:
 *
 *   "may a customer see and order from this store?"  -> partnerStoreSellableSql()
 *        used by services/partnerStores.js, and through it by the catalog,
 *        the storefront, checkout and the Feed -- the four reads PR 4 built.
 *
 *   "which gates does this store still fail?"        -> gateStatusForStore()
 *        used by the admin actions, and by the portal checklist (PR 11).
 *
 * They must never disagree, which is why they are derived from the same
 * constants in this one file. This is the pattern STORE_STATUS_TRANSITIONS
 * (models/Store.js) already established here, and for the same reason: the
 * suspension gap it was written to close was caused by a screen's rule and a
 * WHERE clause being written separately and drifting apart.
 *
 * THE DEADLOCK THIS DESIGN SOLVES. `authenticateStore` (middleware/auth.js)
 * refuses any store whose status is not 'approved', and an application's owner
 * account is deliberately inactive until approval (storeOnboardingController).
 * So a store owner CANNOT log into the portal before approval -- and four of
 * the five gates are owner actions. Gating APPROVAL on them would deadlock
 * every application. So (founder decision, 2026-12-28, option A):
 *
 *   - `approveStore` keeps its present meaning: "your application is accepted,
 *     come and set your shop up". It gains no new gate. The owner can log in.
 *   - ALL FIVE gates decide CUSTOMER VISIBILITY, enforced here.
 *   - Gate 5 (the test order) is the admin's own mark, so marking it IS the
 *     go-live decision. No new status, no new column, no migration.
 *
 * COST, WRITTEN DOWN. The sellable fragment is three correlated subqueries and
 * one count per store row. It is only ever emitted when the `partner_stores`
 * switch is ON; while it is off, services/partnerStores.js emits exactly
 * today's `is_flash_owned` check and nothing here runs at all. So the cost on
 * production today is zero. At thousands of stores the right answer is a
 * denormalised flag maintained on the few events that change it -- recorded as
 * an FI rather than built now, because at two stores it would be speculation.
 *
 * SQL LITERALS. These fragments are appended to queries whose positional
 * parameters the caller owns, so a new parameter cannot be added without
 * touching fifteen call sites. Values are therefore inlined -- and ONLY ever:
 *   (a) constants from this file and storeAgreement.js, never user input;
 *   (b) a viewer's user id that has passed UUID_RE below.
 * Exactly the justification models/Store.js's sourceStatesSql() already
 * carries for inlining status names. Anything that fails UUID_RE is dropped
 * and the clause degrades to "no test window", which is the closed direction.
 */

const pool = require('../config/database');
const { comingSoonSql } = require('./inventorySchema');
const storeAgreement = require('./storeAgreement');

// Founder decision 3 (2026-12-27): a shop needs three things for sale before
// customers see it. Fewer looks like an empty shop and wastes the trip.
const MIN_ACTIVE_PRODUCTS = 3;

// How long a test window lasts. Long enough to place one order and pay for it,
// short enough that forgetting to close it is not a hole.
const TEST_WINDOW_MINUTES = 60;

// admin_actions.action_type values this feature writes. action_type is
// varchar(50); the longest here is 25 characters.
const ACTION_TEST_ORDER_VERIFIED = 'store_test_order_verified';
const ACTION_WINDOW_OPENED = 'store_test_window_opened';
const ACTION_WINDOW_CLOSED = 'store_test_window_closed';

const GATE_KEYS = Object.freeze(['location', 'payout', 'agreement', 'products', 'test_order']);

// Plain words, for the admin guard and the portal. Deliberately the shop
// owner's language, not the schema's.
const GATE_LABELS = Object.freeze({
  location: 'where to collect from',
  payout: 'where you get paid',
  agreement: 'the partner agreement',
  products: `at least ${MIN_ACTIVE_PRODUCTS} items for sale`,
  test_order: 'one test order with Flash',
});

// Stage 0 PR 9: the same five gates in Flash's own language, for the admin
// review screen. The shop-facing words above read wrongly on a back-office
// screen ("where to collect from" as a checklist item an admin is auditing).
//
// LABELS, NOT RULES. Every condition still comes from gateSql below -- this is
// only how a passing or failing gate is NAMED. It lives in this file, beside
// the words it mirrors, so the two cannot be edited apart.
const GATE_ADMIN_LABELS = Object.freeze({
  location: 'Pickup pin set',
  payout: 'Bank account active',
  agreement: 'Agreement accepted',
  products: `${MIN_ACTIVE_PRODUCTS}+ products on sale`,
  test_order: 'Flash test order verified',
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID safe to inline, or null. Everything else degrades to "no window". */
function safeUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : null;
}

/** A SQL string literal from a code constant. Rejects anything surprising. */
function literal(value) {
  const s = String(value);
  if (!/^[A-Za-z0-9_.:-]+$/.test(s)) {
    throw new Error(`storeGates: refusing to inline an unexpected literal: ${s}`);
  }
  return `'${s}'`;
}

/**
 * "How many products has this store actually got on sale."
 *
 * One definition, three readers: gate 4 below, gateStatusForStore's count, and
 * PR 9's review list. "On sale" means active and not coming soon -- the same
 * two conditions the catalog applies, read the same way.
 */
function activeProductCountSql(ref) {
  return `(
      SELECT count(*) FROM flash_inventory fi
       WHERE fi.store_id = ${ref}.id
         AND fi.is_active = true
         AND NOT ${comingSoonSql('fi')}
    )`;
}

// ---------------------------------------------------------------------------
// The five gates, as SQL, each against a whole store row reference.
// ---------------------------------------------------------------------------

const gateSql = Object.freeze({
  // 1. A pin a driver can be sent to. PR 5 writes it; PR 2 made every order's
  //    pickup point come from it, which is why an order for a store without
  //    one is refused at creation.
  location: (ref) => `(${ref}.lat IS NOT NULL AND ${ref}.lng IS NOT NULL)`,

  // 2. An ACTIVE subaccount. v54's partial UNIQUE index guarantees at most one
  //    per store, so this cannot match two rows.
  payout: (ref) => `EXISTS (
      SELECT 1 FROM store_subaccounts sa
       WHERE sa.store_id = ${ref}.id AND sa.is_active
    )`,

  // 3. An acceptance of a version that still counts. While the current version
  //    is a draft the list is EMPTY -- and an empty IN-list is invalid SQL, so
  //    the gate is rendered as a literal FALSE instead. That is the intended
  //    reading: a draft satisfies nothing.
  agreement: (ref, { now }) => {
    const versions = storeAgreement.acceptableVersions(now);
    if (!versions.length) return 'FALSE';
    const list = versions.map(literal).join(', ');
    return `EXISTS (
      SELECT 1 FROM store_agreement_acceptances ag
       WHERE ag.store_id = ${ref}.id AND ag.version IN (${list})
    )`;
  },

  // 4. Three active products that are actually for sale. coming_soon is read
  //    through comingSoonSql so this is valid whether or not v49 is applied,
  //    the same way the catalog reads it.
  //
  //    The count itself is activeProductCountSql below, because three places
  //    need it: this gate, gateStatusForStore's "how many has it got", and
  //    PR 9's review list. Written out three times it would be three chances
  //    for "on sale" to come to mean something slightly different.
  products: (ref) => `${activeProductCountSql(ref)} >= ${MIN_ACTIVE_PRODUCTS}`,

  // 5. The admin's own mark that a real test order went through and the money
  //    reached the store's bank. Recorded in admin_actions, which is why this
  //    needs no column of its own. Written by services/storeTestWindow.js with
  //    a NON-swallowing insert, because AdminAction.log hides its errors --
  //    fine for an audit trail, wrong for a load-bearing gate.
  test_order: (ref) => `EXISTS (
      SELECT 1 FROM admin_actions aa
       WHERE aa.action_type = ${literal(ACTION_TEST_ORDER_VERIFIED)}
         AND aa.target_table = 'stores'
         AND aa.target_id = ${ref}.id
    )`,
});

/**
 * An OPEN test window for this store and this viewer.
 *
 * EXPIRY IS JUDGED HERE, IN SQL, AGAINST now() (founder's condition 3,
 * 2026-12-28). The cached "is any window open anywhere" boolean may only ever
 * SHORT-CIRCUIT this clause away; it can never grant visibility, because a
 * stale cache would then keep a store visible after its window had expired.
 *
 * A window is closed either by expiring or by an explicit
 * `store_test_window_closed` row naming it.
 */
function testWindowSql(ref, viewerId) {
  const viewer = safeUuid(viewerId);
  if (!viewer) return 'FALSE';
  return `EXISTS (
      SELECT 1 FROM admin_actions w
       WHERE w.action_type = ${literal(ACTION_WINDOW_OPENED)}
         AND w.target_table = 'stores'
         AND w.target_id = ${ref}.id
         AND (w.metadata ->> 'user_id') = ${literal(viewer)}
         AND (w.metadata ->> 'expires_at')::timestamptz > now()
         AND NOT EXISTS (
           SELECT 1 FROM admin_actions c
            WHERE c.action_type = ${literal(ACTION_WINDOW_CLOSED)}
              AND (c.metadata ->> 'window_id') = w.id::text
         )
    )`;
}

/**
 * "Is ANY test window open on this store, for anybody?" -- PR 9's review screen.
 *
 * DO NOT USE THIS IN A CUSTOMER FILTER. EVER. testWindowSql above is paired
 * with one viewer on purpose: a window makes a not-yet-live shop orderable, and
 * only by the one named account. This fragment drops that pairing, so a
 * customer filter built on it would show an unfinished shop to EVERY customer
 * for as long as any window was open -- the whole point of the mechanism,
 * inverted. It exists only to answer "is this shop mid-test" on a back-office
 * screen, which is why it is named for what it asks rather than for a gate.
 *
 * tests/unit/storeGates.test.js asserts partnerStoreSellableSql never contains
 * what this produces.
 */
function anyOpenWindowSql(ref) {
  return `EXISTS (
      SELECT 1 FROM admin_actions w
       WHERE w.action_type = ${literal(ACTION_WINDOW_OPENED)}
         AND w.target_table = 'stores'
         AND w.target_id = ${ref}.id
         AND (w.metadata ->> 'expires_at')::timestamptz > now()
         AND NOT EXISTS (
           SELECT 1 FROM admin_actions c
            WHERE c.action_type = ${literal(ACTION_WINDOW_CLOSED)}
              AND (c.metadata ->> 'window_id') = w.id::text
         )
    )`;
}

/**
 * "This partner store may be seen and ordered from."
 *
 * All four owner gates, AND (gate 5 OR an open test window for this viewer).
 * The window substitutes for gate 5 and for nothing else -- which is what
 * makes the test order possible at all: a store at gates 1-4 is invisible to
 * everyone, so without this the test order could never be placed, and gate 5
 * could never be satisfied.
 *
 * @param {string} ref        a store row reference (table name or alias)
 * @param {object} options    { viewerId, now, testWindows }
 *   viewerId     the signed-in customer, or null for an anonymous read
 *   now          millis, for the agreement grace window (tests pass it)
 *   testWindows  false when the cached boolean says no window is open
 *                anywhere, which removes the clause entirely
 */
function partnerStoreSellableSql(ref, { viewerId = null, now = Date.now(), testWindows = true } = {}) {
  const owner = [
    gateSql.location(ref),
    gateSql.payout(ref),
    gateSql.agreement(ref, { now }),
    gateSql.products(ref),
  ].join('\n      AND ');

  const fifth = testWindows
    ? `(${gateSql.test_order(ref)} OR ${testWindowSql(ref, viewerId)})`
    : gateSql.test_order(ref);

  return `(\n      ${owner}\n      AND ${fifth}\n    )`;
}

// ---------------------------------------------------------------------------
// "Is any test window open anywhere?" -- a cached boolean, SHORT-CIRCUIT ONLY.
// ---------------------------------------------------------------------------

const ANY_WINDOW_CACHE_MS = 15000;
let anyWindowCached = false;
let anyWindowCheckedAt = 0;

/**
 * Normally false, always, except while the founder is placing a test order.
 * When it is false the request middleware returns without even parsing a
 * token and the filter omits the window clause, so the code path is
 * byte-for-byte today's. A failure to read it resolves to FALSE -- the closed
 * direction, which costs at most a 15-second wait on a window that was just
 * opened, and never leaks a store.
 */
async function anyTestWindowOpen({ now = Date.now(), fresh = false } = {}) {
  if (!fresh && now - anyWindowCheckedAt < ANY_WINDOW_CACHE_MS) return anyWindowCached;
  try {
    const result = await pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM admin_actions w
          WHERE w.action_type = $1
            AND w.target_table = 'stores'
            AND (w.metadata ->> 'expires_at')::timestamptz > now()
            AND NOT EXISTS (
              SELECT 1 FROM admin_actions c
               WHERE c.action_type = $2
                 AND (c.metadata ->> 'window_id') = w.id::text
            )
       ) AS open`,
      [ACTION_WINDOW_OPENED, ACTION_WINDOW_CLOSED],
    );
    anyWindowCached = result.rows[0]?.open === true;
    anyWindowCheckedAt = now;
  } catch (err) {
    console.warn('[StoreGates] could not check for an open test window:', err.message);
    anyWindowCached = false;
    anyWindowCheckedAt = now;
  }
  return anyWindowCached;
}

/** Called when a window is opened or closed, so the founder does not wait 15 s. */
function resetTestWindowCache() {
  anyWindowCached = false;
  anyWindowCheckedAt = 0;
}

// ---------------------------------------------------------------------------
// "Which gates does this store still fail?"
// ---------------------------------------------------------------------------

/**
 * One row, one query, same definitions as the SQL above.
 *
 * Flash's own shop is exempt from every gate and is reported as such rather
 * than as "all five pass", so a caller cannot mistake an exemption for an
 * achievement.
 */
async function gateStatusForStore(storeId, { runner = pool, now = Date.now() } = {}) {
  const result = await runner.query(
    `SELECT s.id,
            COALESCE((to_jsonb(s) ->> 'is_flash_owned')::boolean, true) AS is_flash_owned,
            ${gateSql.location('s')}   AS gate_location,
            ${gateSql.payout('s')}     AS gate_payout,
            ${gateSql.agreement('s', { now })} AS gate_agreement,
            ${gateSql.products('s')}   AS gate_products,
            ${gateSql.test_order('s')} AS gate_test_order,
            ${activeProductCountSql('s')}::int AS active_products
       FROM stores s
      WHERE s.id = $1`,
    [storeId],
  );
  const row = result.rows[0];
  if (!row) return null;

  const gates = {
    location: row.gate_location === true,
    payout: row.gate_payout === true,
    agreement: row.gate_agreement === true,
    products: row.gate_products === true,
    test_order: row.gate_test_order === true,
  };
  const missing = GATE_KEYS.filter((k) => !gates[k]);

  return {
    storeId: row.id,
    isFlashOwned: row.is_flash_owned === true,
    // Flash Closet is exempt, never "passing".
    exempt: row.is_flash_owned === true,
    gates,
    missing,
    activeProducts: row.active_products,
    productsNeeded: Math.max(0, MIN_ACTIVE_PRODUCTS - row.active_products),
    sellable: row.is_flash_owned === true || missing.length === 0,
    agreement: {
      version: storeAgreement.CURRENT.version,
      isDraft: storeAgreement.isDraft(storeAgreement.CURRENT),
      graceDaysRemaining: storeAgreement.graceDaysRemaining(now),
    },
  };
}

/** The plain-words list the admin guard quotes back. */
function describeMissing(missing) {
  return missing.map((k) => GATE_LABELS[k] || k).join(', ');
}

module.exports = {
  MIN_ACTIVE_PRODUCTS,
  TEST_WINDOW_MINUTES,
  ACTION_TEST_ORDER_VERIFIED,
  ACTION_WINDOW_OPENED,
  ACTION_WINDOW_CLOSED,
  GATE_KEYS,
  GATE_LABELS,
  GATE_ADMIN_LABELS,
  gateSql,
  activeProductCountSql,
  testWindowSql,
  anyOpenWindowSql,
  partnerStoreSellableSql,
  anyTestWindowOpen,
  resetTestWindowCache,
  gateStatusForStore,
  describeMissing,
  safeUuid,
};
