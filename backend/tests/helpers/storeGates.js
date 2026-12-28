'use strict';

/**
 * tests/helpers/storeGates.js -- partner stores Stage 0 PR 8.
 *
 * Since PR 8, `partner_stores` being ON is necessary but NOT sufficient: a
 * partner store is only visible to customers once all five gates hold
 * (src/services/storeGates.js). Tests whose subject is something else -- the
 * switch itself, the location pin, checkout -- should not each have to
 * re-derive those five facts, and must not drift from them. Hence this.
 *
 * `publishTestAgreement()` stands in for the two-line publish described in
 * docs/STORE_AGREEMENT_PLACEHOLDER.md. It is needed because the real current
 * version is a DRAFT and a draft satisfies no gate (FI-326) -- which is the
 * production state today, and has its own tests in
 * tests/unit/storeAgreement.test.js and tests/integration/storeGates.test.js.
 * Nothing else about the gates is stubbed anywhere: every other gate is
 * satisfied here with real rows.
 */

const TEST_AGREEMENT_VERSION = 'test-v1';
const HELPER_OWNER_EMAIL = 'gates-helper-owner';

const storeAgreement = require('../../src/services/storeAgreement');
const storeGates = require('../../src/services/storeGates');

/** Make acceptances of TEST_AGREEMENT_VERSION count. Undo with mockRestore(). */
function publishTestAgreement() {
  return jest.spyOn(storeAgreement, 'acceptableVersions').mockReturnValue([TEST_AGREEMENT_VERSION]);
}

/**
 * Give a partner store all five gates, with real rows.
 *
 * @param pool            the test's own pool
 * @param storeId         the store
 * @param adminId         who "verified" the test order (gate 5)
 * @param ownerUserId     an existing store_users owner, or null to make one
 * @param tag             the test file's row tag, for anything created here
 * @param category        the category its own cleanup deletes products by
 */
async function satisfyStoreGates(pool, storeId, { adminId, ownerUserId = null, tag, category = null }) {
  // Gate 1: a pin. Only set if the test has not set one already.
  await pool.query(
    `UPDATE stores SET lat = COALESCE(lat, -33.9480), lng = COALESCE(lng, 25.6050) WHERE id = $1`,
    [storeId],
  );

  let ownerId = ownerUserId;
  if (!ownerId) {
    const owner = await pool.query(
      `INSERT INTO store_users (store_id, name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'x', 'owner', true) RETURNING id`,
      [storeId, `${tag} gates owner`, `${tag}-${HELPER_OWNER_EMAIL}@flash.invalid`],
    );
    ownerId = owner.rows[0].id;
  }

  // Gate 2: an ACTIVE subaccount. v54's partial UNIQUE index allows only one.
  const active = await pool.query(
    'SELECT 1 FROM store_subaccounts WHERE store_id = $1 AND is_active',
    [storeId],
  );
  if (!active.rows.length) {
    await pool.query(
      `INSERT INTO store_subaccounts (store_id, subaccount_code, bank_code, bank_name,
                                      account_last4, account_name, is_active, created_by)
       VALUES ($1, $2, '058', 'Standard Bank', '4321', 'Test Shop', true, $3)`,
      [storeId, `ACCT_${storeId.slice(0, 8)}_${Date.now().toString(36)}`, ownerId],
    );
  }

  // Gate 3: an acceptance of a version that counts (see publishTestAgreement).
  await pool.query(
    `INSERT INTO store_agreement_acceptances (store_id, accepted_by, version)
     VALUES ($1, $2, $3) ON CONFLICT (store_id, version) DO NOTHING`,
    [storeId, ownerId, TEST_AGREEMENT_VERSION],
  );

  // Gate 4: three active, non-coming-soon products. Only the shortfall is
  // added, so a test's own products are what the catalog shows.
  const counted = await pool.query(
    `SELECT count(*)::int AS n FROM flash_inventory fi
      WHERE fi.store_id = $1 AND fi.is_active = true
        AND NOT COALESCE((to_jsonb(fi) ->> 'coming_soon')::boolean, false)`,
    [storeId],
  );
  for (let n = counted.rows[0].n; n < storeGates.MIN_ACTIVE_PRODUCTS; n += 1) {
    await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
       VALUES ($1, $2, 150.00, '["M"]', '{"M": 9}', $3, true)`,
      [`${tag} gate filler ${n}`, category || tag, storeId],
    );
  }

  // Gate 5: Flash's own sign-off.
  const marked = await pool.query(
    `SELECT 1 FROM admin_actions WHERE action_type = $1 AND target_table = 'stores' AND target_id = $2`,
    [storeGates.ACTION_TEST_ORDER_VERIFIED, storeId],
  );
  if (!marked.rows.length) {
    await pool.query(
      `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
       VALUES ($1, $2, 'stores', $3, '{"by":"tests/helpers/storeGates.js"}'::jsonb)`,
      [adminId, storeGates.ACTION_TEST_ORDER_VERIFIED, storeId],
    );
  }

  return { ownerId };
}

/** Remove everything satisfyStoreGates may have created. Call before the stores go. */
async function cleanupStoreGates(pool, storeIds) {
  const ids = [].concat(storeIds).filter(Boolean);
  if (!ids.length) return;
  await pool.query('DELETE FROM store_agreement_acceptances WHERE store_id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM store_subaccounts WHERE store_id = ANY($1::uuid[])', [ids]);
  await pool.query(
    `DELETE FROM admin_actions WHERE target_table = 'stores' AND target_id = ANY($1::uuid[])
       AND action_type = ANY($2::text[])`,
    [ids, [storeGates.ACTION_TEST_ORDER_VERIFIED, storeGates.ACTION_WINDOW_OPENED, storeGates.ACTION_WINDOW_CLOSED]],
  );
  await pool.query(
    `DELETE FROM store_users WHERE store_id = ANY($1::uuid[]) AND email LIKE $2`,
    [ids, `%${HELPER_OWNER_EMAIL}%`],
  );
}

module.exports = {
  TEST_AGREEMENT_VERSION,
  publishTestAgreement,
  satisfyStoreGates,
  cleanupStoreGates,
};
