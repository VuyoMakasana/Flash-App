'use strict';

/**
 * storeTestWindow.js -- partner stores Stage 0 PR 8, gate 5.
 *
 * THE SECOND DEADLOCK. Gate 5 is "a real test order went through and the
 * money reached the store's bank". But a store is invisible and unorderable
 * until all five gates hold, gate 5 included -- so the test order could never
 * be placed, and gate 5 could never be satisfied.
 *
 * THE WAY OUT (founder-approved, 2026-12-28): a named, time-boxed TEST WINDOW
 * recorded in `admin_actions`, whose `metadata` is jsonb -- so this needs no
 * schema change, no environment variable and no new table. Neither mechanism
 * the founder first suggested exists: `users` has no staff or test flag, and
 * `feature_switches` is (key, enabled) with a CHECK on the key, so both would
 * have been migrations.
 *
 * While a window is open, ONE named customer account can see and order from
 * ONE store that passes gates 1-4. Nobody else can -- the clause matches on
 * the (store, user) PAIR, so another signed-in customer sees nothing.
 * services/storeGates.js holds the read side.
 *
 * ONE OPEN WINDOW PER STORE, AND A SECOND IS REFUSED rather than replacing the
 * first (founder's condition 4; this file chooses refusal). Replacing it
 * silently would hand visibility to a different account while the founder is
 * mid-test, and leave two "opened" rows whose order in the audit trail decides
 * who could see what. Refusing means the admin must close the first window
 * deliberately, which is one more click and one less way to be wrong.
 *
 * THE ORDER IS A REAL ORDER. It goes through the normal app, the normal
 * checkout and PR 7's real split -- no special payment path, by instruction.
 * `orders` has no test flag and adding one would be a migration, so the audit
 * trail lives here, in admin_actions, and in the two alerts. That is accepted
 * and deliberate, not an oversight.
 *
 * WHY THE INSERTS HERE DO NOT USE AdminAction.log: that helper swallows its
 * errors (models/AdminAction.js). Fine for an audit trail. Wrong for a
 * load-bearing gate -- a failed insert would tell an admin "marked" while the
 * store stayed hidden, with nothing to show why. Every insert below throws.
 */

const pool = require('../config/database');
const storeGates = require('./storeGates');
const alertService = require('./alertService');

const {
  ACTION_WINDOW_OPENED, ACTION_WINDOW_CLOSED, ACTION_TEST_ORDER_VERIFIED,
  TEST_WINDOW_MINUTES,
} = storeGates;

class TestWindowError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TestWindowError';
    this.code = code;
  }
}

/** The open, unexpired window for a store, or null. Expiry judged in SQL. */
async function openWindowFor(storeId, { runner = pool } = {}) {
  const result = await runner.query(
    `SELECT w.id, w.created_at, w.metadata
       FROM admin_actions w
      WHERE w.action_type = $1
        AND w.target_table = 'stores'
        AND w.target_id = $2
        AND (w.metadata ->> 'expires_at')::timestamptz > now()
        AND NOT EXISTS (
          SELECT 1 FROM admin_actions c
           WHERE c.action_type = $3
             AND (c.metadata ->> 'window_id') = w.id::text
        )
      ORDER BY w.created_at DESC
      LIMIT 1`,
    [ACTION_WINDOW_OPENED, storeId, ACTION_WINDOW_CLOSED],
  );
  return result.rows[0] || null;
}

/**
 * Open a window on a store for one customer account.
 *
 * Refuses unless gates 1-4 already hold: the window substitutes for gate 5
 * and for nothing else, so opening one on a store with no pin, no subaccount,
 * no accepted agreement or too few products would let the test order prove
 * nothing.
 */
async function openWindow({ storeId, adminId, customerEmail }) {
  const status = await storeGates.gateStatusForStore(storeId);
  if (!status) throw new TestWindowError('no_store', 'That store no longer exists.');
  if (status.isFlashOwned) {
    throw new TestWindowError('flash_owned', "Flash's own shop needs no test order.");
  }

  const stillMissing = status.missing.filter((k) => k !== 'test_order');
  if (stillMissing.length) {
    throw new TestWindowError(
      'gates_unmet',
      `This shop still needs: ${storeGates.describeMissing(stillMissing)}.`,
    );
  }
  if (status.gates.test_order) {
    throw new TestWindowError('already_verified', 'This shop\u2019s test order is already verified.');
  }

  const existing = await openWindowFor(storeId);
  if (existing) {
    throw new TestWindowError(
      'already_open',
      'A test window is already open for this shop. Close it before opening another.',
    );
  }

  // The account is resolved to an id here and ONLY the id is stored: an
  // admin_actions row must not carry a customer's email address.
  const email = String(customerEmail || '').trim().toLowerCase();
  if (!email) throw new TestWindowError('no_email', 'Enter the test account\u2019s email address.');
  const userResult = await pool.query('SELECT id FROM users WHERE lower(email) = $1', [email]);
  if (!userResult.rows.length) {
    throw new TestWindowError('no_user', 'No customer account has that email address.');
  }
  const userId = userResult.rows[0].id;

  const expiresAt = new Date(Date.now() + TEST_WINDOW_MINUTES * 60 * 1000);
  const inserted = await pool.query(
    `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
     VALUES ($1, $2, 'stores', $3, $4::jsonb)
     RETURNING id, created_at`,
    [adminId, ACTION_WINDOW_OPENED, storeId,
      JSON.stringify({ user_id: userId, expires_at: expiresAt.toISOString(), minutes: TEST_WINDOW_MINUTES })],
  );

  storeGates.resetTestWindowCache();
  return { windowId: inserted.rows[0].id, userId, expiresAt, openedAt: inserted.rows[0].created_at };
}

/** Close a window early. Idempotent: no open window is not an error. */
async function closeWindow({ storeId, adminId }) {
  const existing = await openWindowFor(storeId);
  if (!existing) {
    storeGates.resetTestWindowCache();
    return { closed: false };
  }
  await pool.query(
    `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
     VALUES ($1, $2, 'stores', $3, $4::jsonb)`,
    [adminId, ACTION_WINDOW_CLOSED, storeId, JSON.stringify({ window_id: existing.id })],
  );
  storeGates.resetTestWindowCache();
  return { closed: true, windowId: existing.id };
}

/**
 * The checks "Test order verified" runs before it will record anything
 * (founder's condition 2, 2026-12-28). It VERIFIES the order rather than
 * taking an admin's word for a number.
 *
 * Every check is reported, pass or fail, so the metadata records what was
 * actually proven rather than only that somebody clicked.
 */
async function checkTestOrder({ storeId, orderNumber, runner = pool }) {
  // The window is read FIRST, because whether the order was placed inside it
  // is judged in SQL, not in JavaScript.
  //
  // WHY THAT MATTERS: `orders.created_at` is `timestamp WITHOUT time zone`
  // while `admin_actions.created_at` is `timestamptz`. Comparing those two as
  // JavaScript Dates silently shifts the naive one by the Node process's own
  // UTC offset -- zero on Render, two hours on a South African laptop -- so a
  // JS comparison would pass in production and fail locally for no visible
  // reason. Postgres converts the naive value using the SAME session TimeZone
  // that wrote it, so the comparison below is self-consistent whatever that
  // zone is. A window that has already expired still proves the order was
  // placed inside one, so the most recent window counts, not only an open one.
  const window = (await openWindowFor(storeId, { runner }))
    || (await lastWindowFor(storeId, { runner }));
  const windowOpenedAt = window ? window.created_at : null;
  const windowExpiresAt = window ? (window.metadata || {}).expires_at || null : null;

  const result = await runner.query(
    `SELECT o.id, o.order_number, o.store_id, o.user_id, o.payment_status, o.created_at,
            (
              $2::timestamptz IS NOT NULL
              AND $3::timestamptz IS NOT NULL
              AND o.created_at >= $2::timestamptz
              AND o.created_at <= $3::timestamptz
            ) AS placed_in_window,
            p.id   AS payment_id,
            p.status AS payment_status_row,
            (p.metadata ->> 'split_mismatch')                  AS split_mismatch,
            (p.metadata -> 'split'    ->> 'store_share_c')     AS expected_store_share_c,
            (p.metadata -> 'observed' ->> 'subaccount_c')      AS observed_subaccount_c,
            (p.metadata -> 'split'    ->> 'subaccount_code')   AS split_subaccount_code
       FROM orders o
       LEFT JOIN LATERAL (
         SELECT * FROM payments pp
          WHERE pp.order_id = o.id AND pp.status = 'paid'
          ORDER BY pp.created_at DESC LIMIT 1
       ) p ON true
      WHERE o.order_number = $1 OR o.id::text = $1`,
    [String(orderNumber || '').trim(), windowOpenedAt, windowExpiresAt],
  );
  const row = result.rows[0];
  if (!row) return { ok: false, notFound: true, checks: {}, order: null };

  const expectedC = row.expected_store_share_c === null ? null : Number(row.expected_store_share_c);
  const observedC = row.observed_subaccount_c === null ? null : Number(row.observed_subaccount_c);

  const checks = {
    store_matches: row.store_id === storeId,
    user_matches: Boolean(window) && row.user_id === (window.metadata || {}).user_id,
    placed_in_window: row.placed_in_window === true,
    paid: row.payment_status === 'paid' && row.payment_status_row === 'paid',
    split_applied: row.split_mismatch === 'false'
      && expectedC !== null && observedC !== null && expectedC === observedC,
  };

  const failed = Object.keys(checks).filter((k) => !checks[k]);
  return {
    ok: failed.length === 0,
    notFound: false,
    checks,
    failed,
    order: {
      id: row.id,
      orderNumber: row.order_number,
      paymentId: row.payment_id,
      expectedStoreShareC: expectedC,
      observedSubaccountC: observedC,
      subaccountCode: row.split_subaccount_code,
    },
  };
}

/** The most recent window for a store, open or not. */
async function lastWindowFor(storeId, { runner = pool } = {}) {
  const result = await runner.query(
    `SELECT id, created_at, metadata FROM admin_actions
      WHERE action_type = $1 AND target_table = 'stores' AND target_id = $2
      ORDER BY created_at DESC LIMIT 1`,
    [ACTION_WINDOW_OPENED, storeId],
  );
  return result.rows[0] || null;
}

/**
 * Record gate 5, but only if checkTestOrder passes every check.
 *
 * The insert does NOT swallow its error: a failure here must surface, because
 * the admin would otherwise be told the shop is live while it stays hidden.
 */
async function verifyTestOrder({ storeId, adminId, orderNumber }) {
  const verdict = await checkTestOrder({ storeId, orderNumber });
  if (verdict.notFound) {
    throw new TestWindowError('no_order', 'No order with that number.');
  }
  if (!verdict.ok) {
    throw new TestWindowError(
      'checks_failed',
      `That order does not prove this shop works. Failed: ${verdict.failed.join(', ')}.`,
    );
  }

  await pool.query(
    `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
     VALUES ($1, $2, 'stores', $3, $4::jsonb)`,
    [adminId, ACTION_TEST_ORDER_VERIFIED, storeId, JSON.stringify({
      order_id: verdict.order.id,
      order_number: verdict.order.orderNumber,
      payment_id: verdict.order.paymentId,
      checks: verdict.checks,
      store_share_c: verdict.order.expectedStoreShareC,
      observed_subaccount_c: verdict.order.observedSubaccountC,
    })],
  );

  // The window has done its job; leaving it open would keep one account's
  // private view of a store that is now public to everyone anyway.
  await closeWindow({ storeId, adminId });
  return verdict;
}

/** A test order was placed inside a window. Cents and ids only. */
async function alertTestOrderPlaced({ storeId, order }) {
  try {
    await alertService.raise({
      event: 'store_test_order_placed',
      title: 'A test order was placed in a store test window',
      lines: [
        `Order: ${order.orderNumber || order.id}`,
        `Store: ${storeId}`,
        'This is a REAL order with real money, placed to prove the split reaches the store\u2019s bank.',
        'Confirm the bank receipt, then mark "Test order verified" on the store in the admin panel.',
      ],
    });
  } catch (err) {
    console.error(`[TestWindow] test-order alert failed for store ${storeId}: ${err.message}`);
  }
}

module.exports = {
  TestWindowError,
  openWindowFor,
  lastWindowFor,
  openWindow,
  closeWindow,
  checkTestOrder,
  verifyTestOrder,
  alertTestOrderPlaced,
};
