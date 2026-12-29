'use strict';

/**
 * storeReview.js -- partner stores Stage 0 PR 9.
 *
 * The READ MODEL behind the admin panel's store review screen. It answers two
 * questions and nothing else:
 *
 *   listForReview()   "which shops need me?"   -- ONE set-based query over
 *                     every store, bucketed in JS from the same five gate
 *                     columns the customer filter uses.
 *   detailForStore()  "what is the state of this one shop?" -- the gates from
 *                     storeGates.gateStatusForStore(), plus the surrounding
 *                     facts that function does not carry: the pin, the bank
 *                     summary, the agreement acceptance, the test window and
 *                     the recent events.
 *
 * TWO RULES THIS FILE IS BUILT AROUND.
 *
 * 1. IT NEVER RESTATES A GATE. Every gate condition comes from
 *    services/storeGates.js's own SQL fragments. A second copy of "what makes
 *    a shop sellable" that drifted from the customer filter would mean the
 *    screen cheerfully reporting five green ticks for a shop no customer can
 *    see -- the exact class of bug the single enforcement point exists to make
 *    impossible.
 *
 * 2. IT SELECTS AN EXPLICIT ALLOWLIST, NEVER `*`. The things this screen must
 *    never render are all one `SELECT *` away:
 *      - store_subaccounts.subaccount_code  (whoever holds it can build a
 *        split; it is the store's money)
 *      - any full account number (none is persisted anywhere -- only
 *        account_last4 -- but the allowlist is what keeps it that way)
 *      - payment_refunds.provider_response  (FI-382)
 *      - any token or password column
 *    tests/unit/storeReviewNoLeak.test.js asserts the serialised payload
 *    carries none of those keys.
 *
 * WHY NOT N CALLS TO gateStatusForStore(). It runs one query per store. The
 * list needs every store, so that is an N+1 on a screen the founder opens
 * repeatedly. The fragments compose over a whole table just as well as over
 * one row, so the list is one query and the detail is the per-row function.
 */

// config/database does `module.exports = pool`, so this is the WHOLE module,
// not a named export. It was written as `const { pool } = require(...)` in
// PR 9, which made the default `runner` below undefined and threw
// "Cannot read properties of undefined (reading 'query')" on every call that
// did not pass a runner -- which is both of the production callers, in
// adminPanel.js's storeReview page handler. Every test passed a runner
// explicitly, so all 32 of them passed while the screen itself was down.
// tests/integration/storeReview.test.js now calls listForReview() with no
// runner at all, so the default is exercised at least once (FI-400).
const pool = require('../config/database');
const storeGates = require('./storeGates');

// The three buckets, by the founder's own words for them.
const BUCKETS = Object.freeze({
  NEW_APPLICATION: 'new_application',
  READY_FOR_TEST_ORDER: 'ready_for_test_order',
  LOST_A_GATE: 'lost_a_gate',
});

const BUCKET_LABELS = Object.freeze({
  [BUCKETS.NEW_APPLICATION]: 'New applications',
  [BUCKETS.READY_FOR_TEST_ORDER]: 'Ready for a test order',
  [BUCKETS.LOST_A_GATE]: 'Lost a gate -- hidden from customers',
});

// A store is "applied" while nobody has decided it yet. Deliberately read from
// Store's own transition table rather than written out again here: the states
// an application can be in are exactly the states `approve` may act FROM.
const Store = require('../models/Store');
const APPLIED_STATES = Store.STORE_STATUS_TRANSITIONS.approve;

/**
 * Where an alert should send the founder for a store.
 *
 * The review screen, not the record page: every alert this PR adds is about
 * something the screen is built to show in context (which gate was lost, what
 * the pin and the bank now are, whether a window is open).
 */
function adminStoreLink(storeId) {
  if (process.env.NODE_ENV !== 'production') return null;
  return `https://api.flashdelivery.co.za/admin-panel/pages/storeReview?storeId=${storeId}`;
}

/**
 * Which bucket, if any, this row falls in.
 *
 * "Lost a gate" is deliberately the SAME condition jobs/storeGateWatchJob.js
 * alerts on -- gate 5 signed off, something else now failing -- so the screen
 * and the alert can never disagree about which shops are hidden.
 */
function bucketFor(row) {
  if (APPLIED_STATES.includes(row.status)) return BUCKETS.NEW_APPLICATION;
  // Flash's own shop is exempt from every gate, so it is never in a bucket.
  if (row.is_flash_owned === true) return null;
  if (row.status !== 'approved') return null;

  const ownerGatesPass = row.gate_location && row.gate_payout
    && row.gate_agreement && row.gate_products;

  if (row.gate_test_order === true) {
    // Signed off, and now failing something: it is hidden right now.
    return ownerGatesPass ? null : BUCKETS.LOST_A_GATE;
  }
  // Not signed off yet. It is waiting on Flash only once the owner is done.
  if (ownerGatesPass && row.has_open_window !== true) {
    return BUCKETS.READY_FOR_TEST_ORDER;
  }
  return null;
}

/** The five gate booleans, from the one definition, as list columns. */
function gateColumns(now) {
  return [
    `${storeGates.gateSql.location('s')}            AS gate_location`,
    `${storeGates.gateSql.payout('s')}              AS gate_payout`,
    `${storeGates.gateSql.agreement('s', { now })}  AS gate_agreement`,
    `${storeGates.gateSql.products('s')}            AS gate_products`,
    `${storeGates.gateSql.test_order('s')}          AS gate_test_order`,
    `${storeGates.anyOpenWindowSql('s')}            AS has_open_window`,
    `${storeGates.activeProductCountSql('s')}       AS active_products`,
  ].join(',\n            ');
}

/**
 * Every store, with its gates, bucketed.
 *
 * is_flash_owned is read through to_jsonb so this works whether or not v54 is
 * applied, exactly as gateStatusForStore does, and defaults to TRUE when the
 * column is absent -- "treat it as Flash's own, which is exempt" is the safe
 * reading, since the alternative would bucket every pre-v54 store as a partner
 * shop failing five gates.
 */
async function listForReview({ runner = pool, now = Date.now() } = {}) {
  const result = await runner.query(
    `SELECT s.id,
            s.name,
            s.status,
            s.is_active,
            s.owner_name,
            s.owner_email,
            s.created_at,
            COALESCE((to_jsonb(s) ->> 'is_flash_owned')::boolean, true) AS is_flash_owned,
            ${gateColumns(now)}
       FROM stores s
      ORDER BY s.created_at DESC`,
  );

  const stores = result.rows.map((row) => {
    const gates = {
      location: row.gate_location === true,
      payout: row.gate_payout === true,
      agreement: row.gate_agreement === true,
      products: row.gate_products === true,
      test_order: row.gate_test_order === true,
    };
    const missing = storeGates.GATE_KEYS.filter((k) => !gates[k]);
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      is_active: row.is_active === true,
      owner_name: row.owner_name,
      owner_email: row.owner_email,
      created_at: row.created_at,
      is_flash_owned: row.is_flash_owned === true,
      exempt: row.is_flash_owned === true,
      gates,
      missing,
      active_products: Number(row.active_products || 0),
      has_open_window: row.has_open_window === true,
      // Flash Closet is exempt, never "passing" -- the same distinction
      // gateStatusForStore draws, for the same reason: an exemption must not
      // be mistakable for an achievement.
      sellable: row.is_flash_owned === true || missing.length === 0,
      bucket: bucketFor(row),
    };
  });

  const attention = {};
  for (const key of Object.values(BUCKETS)) {
    attention[key] = stores.filter((s) => s.bucket === key).map((s) => s.id);
  }

  return { stores, attention };
}

/**
 * One store's full review payload.
 *
 * Five reads, each with its own allowlist. They are deliberately separate
 * queries rather than one joined monster: a store has at most one active
 * subaccount and many superseded ones, many acceptances, and many events, so
 * joining them would multiply rows and the de-duplication would be the only
 * interesting part of the SQL.
 */
async function detailForStore(storeId, { runner = pool, now = Date.now() } = {}) {
  const storeResult = await runner.query(
    `SELECT s.id, s.name, s.status, s.is_active, s.address, s.description,
            s.logo_url, s.banner_url,
            s.owner_name, s.owner_email, s.owner_phone,
            s.lat, s.lng,
            s.created_at, s.reviewed_at, s.rejection_reason,
            COALESCE((to_jsonb(s) ->> 'is_flash_owned')::boolean, true) AS is_flash_owned
       FROM stores s
      WHERE s.id = $1`,
    [storeId],
  );
  const store = storeResult.rows[0];
  if (!store) return null;

  const gateStatus = await storeGates.gateStatusForStore(storeId, { runner, now });

  // THE BANK, AS MUCH OF IT AS MAY EVER BE SHOWN: the bank's name, the last
  // four digits, and the holder's name. NOT subaccount_code -- see the header.
  const bankResult = await runner.query(
    `SELECT sa.bank_name, sa.bank_code, sa.account_last4, sa.account_name,
            sa.is_active, sa.created_at
       FROM store_subaccounts sa
      WHERE sa.store_id = $1
      ORDER BY sa.is_active DESC, sa.created_at DESC
      LIMIT 1`,
    [storeId],
  );

  const agreementResult = await runner.query(
    `SELECT ag.version, ag.accepted_at
       FROM store_agreement_acceptances ag
      WHERE ag.store_id = $1
      ORDER BY ag.accepted_at DESC
      LIMIT 1`,
    [storeId],
  );

  // The window: whether one is open and when it expires. Deliberately NOT who
  // it is paired with -- PR 8 stores only the account's id, and the admin who
  // opened it typed the address themselves. "One account is paired" is all the
  // screen needs to say.
  const windowResult = await runner.query(
    `SELECT w.created_at,
            (w.metadata ->> 'expires_at')::timestamptz AS expires_at,
            ((w.metadata ->> 'expires_at')::timestamptz > now()) AS still_open
       FROM admin_actions w
      WHERE w.action_type = $2
        AND w.target_table = 'stores'
        AND w.target_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM admin_actions c
           WHERE c.action_type = $3
             AND (c.metadata ->> 'window_id') = w.id::text
        )
      ORDER BY w.created_at DESC
      LIMIT 1`,
    [storeId, storeGates.ACTION_WINDOW_OPENED, storeGates.ACTION_WINDOW_CLOSED],
  );

  // The gate-5 mark, with the order number a human recognises rather than the
  // uuid the metadata holds.
  const verifiedResult = await runner.query(
    `SELECT aa.created_at,
            aa.metadata ->> 'order_id' AS order_id,
            o.order_number,
            (aa.metadata -> 'checks') AS checks,
            (aa.metadata ->> 'store_share_cents') AS store_share_cents
       FROM admin_actions aa
       LEFT JOIN orders o ON o.id = (aa.metadata ->> 'order_id')::uuid
      WHERE aa.action_type = $2
        AND aa.target_table = 'stores'
        AND aa.target_id = $1
      ORDER BY aa.created_at DESC
      LIMIT 1`,
    [storeId, storeGates.ACTION_TEST_ORDER_VERIFIED],
  );

  const events = await recentEvents(storeId, { runner });

  const bank = bankResult.rows[0] || null;
  const agreement = agreementResult.rows[0] || null;
  const window = windowResult.rows[0] || null;
  const verified = verifiedResult.rows[0] || null;

  return {
    store: {
      id: store.id,
      name: store.name,
      status: store.status,
      is_active: store.is_active === true,
      is_flash_owned: store.is_flash_owned === true,
      address: store.address,
      description: store.description,
      logo_url: store.logo_url,
      banner_url: store.banner_url,
      owner_name: store.owner_name,
      owner_email: store.owner_email,
      owner_phone: store.owner_phone,
      created_at: store.created_at,
      reviewed_at: store.reviewed_at,
      rejection_reason: store.rejection_reason,
    },
    // The pin, and the link that answers "is that actually the shop?".
    location: {
      lat: store.lat,
      lng: store.lng,
      maps_url: (store.lat != null && store.lng != null)
        ? `https://www.google.com/maps?q=${store.lat},${store.lng}`
        : null,
    },
    gates: gateStatus,
    bank: bank
      ? {
        bank_name: bank.bank_name,
        bank_code: bank.bank_code,
        account_last4: bank.account_last4,
        account_name: bank.account_name,
        is_active: bank.is_active === true,
        set_at: bank.created_at,
      }
      : null,
    agreement: {
      version: agreement ? agreement.version : null,
      accepted_at: agreement ? agreement.accepted_at : null,
      current_version: gateStatus ? gateStatus.agreement.version : null,
      current_is_draft: gateStatus ? gateStatus.agreement.isDraft : null,
    },
    test_window: window
      ? {
        opened_at: window.created_at,
        expires_at: window.expires_at,
        open: window.still_open === true,
      }
      : null,
    test_order: verified
      ? {
        verified_at: verified.created_at,
        order_number: verified.order_number,
        store_share_cents: verified.store_share_cents,
        checks: verified.checks,
      }
      : null,
    events,
  };
}

/**
 * The last ten things that happened to this shop's door or its money.
 *
 * Two tables, because the store's own actions and Flash's are audited
 * separately: store_actions (the owner moved the pin, changed the bank) and
 * admin_actions (Flash opened a window, signed the shop off, suspended it).
 * Both are timestamptz, so the UNION orders correctly -- the naive/timestamptz
 * trap recorded as FI-395 does not apply here, and this query is the reason to
 * state that rather than assume it.
 */
async function recentEvents(storeId, { runner = pool, limit = 10 } = {}) {
  const result = await runner.query(
    `(
       SELECT sa.action_type, sa.created_at, sa.metadata, 'store' AS actor
         FROM store_actions sa
        WHERE sa.store_id = $1
          AND sa.action_type IN ('store_location_set', 'store_subaccount_set',
                                 'agreement_accepted')
     )
     UNION ALL
     (
       SELECT aa.action_type, aa.created_at, aa.metadata, 'flash' AS actor
         FROM admin_actions aa
        WHERE aa.target_table = 'stores'
          AND aa.target_id = $1
     )
     ORDER BY created_at DESC
     LIMIT $2`,
    [storeId, limit],
  );
  return result.rows.map((row) => ({
    action_type: row.action_type,
    created_at: row.created_at,
    actor: row.actor,
    // The metadata of these rows is deliberately small and non-personal by
    // construction (PR 5 and PR 6 chose what goes in): coordinates, a bank
    // code, four digits. It is passed through as-is rather than reshaped here,
    // so that what the screen shows is what was actually audited.
    metadata: row.metadata || null,
  }));
}

module.exports = {
  BUCKETS,
  BUCKET_LABELS,
  APPLIED_STATES,
  adminStoreLink,
  bucketFor,
  listForReview,
  detailForStore,
  recentEvents,
};
