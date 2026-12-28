'use strict';

// Partner stores, Stage 0 PR 4 (FI-312, FI-372). Two questions, one place:
//
//   1. "May a customer see this store's goods?"  -> customerStoreFilterSql()
//      While the `partner_stores` switch is OFF, a partner store's products
//      and posts are left out of every customer-facing read, exactly the way
//      a suspended store's already are (Inventory.js's STORE_IS_LIVE, the
//      rule this follows). The switch FAILS CLOSED, so no row, a cold start
//      or a failed check all mean "off" -- and "off" is today's behaviour.
//
//      STAGE 0 PR 8 ADDS THE FIVE GATES HERE, and nowhere else. When the
//      switch is ON, a partner store must ALSO have a pin, an active
//      subaccount, an accepted agreement of a version that still counts,
//      three things for sale, and Flash's own test-order mark
//      (services/storeGates.js). This is the single enforcement point for
//      "visible and orderable": the catalog, the storefront, checkout and
//      the Feed all call this function already, so none of them can be
//      forgotten and none of them had to change to gain the gates.
//
//      A STORE THAT LOSES A GATE THEREFORE HIDES ITSELF (founder decision,
//      2026-12-28, option (a)) -- the same mechanism, in the same clause, as
//      a suspended store. Orders ALREADY PLACED are untouched: this filter is
//      only ever consulted when a customer is READING a catalog or when
//      Order.create is validating a new basket. Nothing in assignment,
//      tracking, completion or refunds consults store visibility at all.
//      jobs/storeGateWatchJob.js exists so that hiding is never silent.
//
//   2. "Must this order be paid by card?"  -> orderIsCardOnly()
//      A partner store's goods are card-only, ALWAYS, whatever the switch
//      says (docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md §5.1).
//      Flash never receives, holds or pays out a partner store's money, and
//      cash hands the driver the store's item money to carry on its behalf.
//      Deliberately NOT conditional on the switch: with the switch off a
//      partner item cannot reach an order at all, so a condition could only
//      ever open a hole, never close one.
//
// WHICH STORE IS WHOSE: stores.is_flash_owned (v54), seeded true for Flash
// Closet, default false. Never read as a bare column -- isFlashOwnedSql()
// reads the row as JSON, so every query here is valid whether or not v54 is
// applied, with no cache, no retry and no deploy-order hazard. The same trick
// inventorySchema.comingSoonSql() uses for v49, with one difference that
// matters: an unknown value here means FLASH-OWNED, where coming_soon's means
// not-coming-soon. Both resolve to "behave exactly as today": before v54 no
// partner store can exist, so "every store is Flash's own" is the truthful
// answer, and the opposite default would empty the whole catalog and stop
// every checkout if v54 were ever rolled back.
//
// THE COST OF THAT DEFAULT, written down because it is a real one: if v54 were
// rolled back while a partner store existed and was approved, that store's
// orders would become cash-payable again. It cannot happen today (no partner
// store is approved, and the rollback drops store_subaccounts so none could be
// paid at all) and PR 7's split builder has its own independent requirement of
// an ACTIVE subaccount, so routing a partner store's money needs two separate
// facts to be true. Recorded in the design record §3 and KILL_SWITCHES.md.

const { featureSwitches } = require('./featureSwitches');
const storeGates = require('./storeGates');
const { featureIsOn } = require('../middleware/requireFeature');

const PARTNER_STORES = 'partner_stores';

// Founder-approved wording, 2026-12-27. Fixed in code, like every other
// customer message (docs/KILL_SWITCHES.md).
const CARD_ONLY_MESSAGE = 'This shop takes card payments only. Nothing has been charged \u2014 please pay by card.';
const CARD_ONLY_CODE = 'STORE_CARD_ONLY';

// Thrown by models/Payment.js's cash write, the second of the two card-only
// guards. The controller maps it to the same 409 its own check returns, so
// this can never surface as a bare 500. The store id is carried for logs; it
// is an id, never a name, address or bank detail.
class CardOnlyError extends Error {
  constructor(storeId = null) {
    super(CARD_ONLY_MESSAGE);
    this.name = 'CardOnlyError';
    this.code = CARD_ONLY_CODE;
    this.storeId = storeId;
  }
}

// "This store row is Flash's own stock", given a whole-row reference (a table
// name or an alias). See the header for why the fallback is `true`.
function isFlashOwnedSql(rowRef) {
  return `COALESCE((to_jsonb(${rowRef}) ->> 'is_flash_owned')::boolean, true)`;
}

// Is the partner-store side live for customers?
async function partnerStoresLive(switches = featureSwitches) {
  return featureIsOn(PARTNER_STORES, switches);
}

// The fragment to AND into a customer-facing "which stores may be seen"
// condition.
//
//   switch OFF -> " AND <is Flash's own>"             (exactly as before PR 8)
//   switch ON  -> " AND (<is Flash's own> OR <all five gates hold>)"
//
// Flash Closet is exempt by CONSTRUCTION rather than by a special case: it is
// the left side of the OR, so Postgres never evaluates a single gate subquery
// for it. That is also why the gates cost nothing on production today -- with
// the switch off they are not even emitted.
//
// `viewerId` is the signed-in customer, when the caller has one. It only ever
// WIDENS what that one person can see, and only to a store with an open test
// window naming them (services/storeTestWindow.js). Anonymous readers, and
// every other signed-in customer, pass null and see nothing extra.
//
// ALWAYS resolve this BEFORE opening a transaction and pass it in. Both reads
// it makes -- the switch and "is any test window open anywhere" -- are cached
// for 15 s, so they cost no query on the overwhelming majority of calls; but
// the one call in 15 s that does read would need a second pool connection,
// and asking for one while a transaction already holds one can exhaust the
// pool under load.
async function customerStoreFilterSql(rowRef, { switches = featureSwitches, viewerId = null } = {}) {
  if (!(await partnerStoresLive(switches))) return ` AND ${isFlashOwnedSql(rowRef)}`;

  // The cached boolean may only ever SHORT-CIRCUIT the window clause away
  // (founder's condition 3, 2026-12-28); whether a window is actually open is
  // judged in SQL against now(), per store and per user. A stale cache can
  // cost a 15-second wait on a just-opened window. It can never keep an
  // expired one alive.
  const testWindows = viewerId ? await storeGates.anyTestWindowOpen() : false;
  const sellable = storeGates.partnerStoreSellableSql(rowRef, { viewerId, testWindows });
  return ` AND (${isFlashOwnedSql(rowRef)} OR ${sellable})`;
}

// Must this order be paid by card? True when ANY store in it is a partner
// store, checked two independent ways:
//
//   (a) orders.store_id -- the order's own attribution, and the only answer
//       left if a product row has since been deleted from flash_inventory;
//   (b) every item's own store, through order_items -> flash_inventory.
//
// Today (b) can never find a store (a) does not: Order.create refuses a
// basket from more than one store (models/Order.js, `inventoryStoreIds.size
// > 1`) and derives store_id from the same locked reads the items come from,
// and Order.create is the only path that writes order_items. (b) is here so
// that Stage 1's multi-store cart cannot quietly reopen FI-312: the day an
// order carries two stores, this already refuses cash if either one is a
// partner store.
//
// `runner` must be the caller's own transaction client wherever one is open,
// so this adds no second connection and sees the same snapshot.
//
// `userId` scopes the read to that customer's own order, so this can never be
// used to probe whose shop somebody else's order id belongs to. A foreign or
// missing order answers "not card-only" and the caller's own ownership check
// (Payment.cashOnDelivery) then refuses it exactly as it does today.
async function orderIsCardOnly(orderId, runner, { userId = null } = {}) {
  const result = await runner.query(
    `SELECT (
       EXISTS (
         SELECT 1 FROM stores s
          WHERE s.id = o.store_id AND NOT ${isFlashOwnedSql('s')}
       )
       OR EXISTS (
         SELECT 1 FROM order_items oi
           JOIN flash_inventory fi ON fi.id::text = oi.product_id
           JOIN stores s2 ON s2.id = fi.store_id
          WHERE oi.order_id = o.id AND NOT ${isFlashOwnedSql('s2')}
       )
     ) AS card_only, o.store_id
       FROM orders o
      WHERE o.id = $1
        AND ($2::uuid IS NULL OR o.user_id = $2)`,
    [orderId, userId],
  );
  const row = result.rows[0];
  // No such order: not this guard's business. Every caller already answers
  // "order not found" on its own.
  if (!row) return { cardOnly: false, storeId: null };
  return { cardOnly: row.card_only === true, storeId: row.store_id || null };
}

module.exports = {
  PARTNER_STORES,
  CARD_ONLY_MESSAGE,
  CARD_ONLY_CODE,
  CardOnlyError,
  isFlashOwnedSql,
  partnerStoresLive,
  customerStoreFilterSql,
  orderIsCardOnly,
};
