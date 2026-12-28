'use strict';

/**
 * storeGateWatchJob.js -- partner stores Stage 0 PR 8.
 *
 * A store that was live and has stopped meeting a gate is HIDDEN from
 * customers automatically (founder decision 2, 2026-12-28, option (a)). That
 * happens by construction: services/storeGates.js's clause is evaluated on
 * every customer read, so a store that drops to two active products, or whose
 * subaccount is deactivated, simply stops appearing -- the same mechanism, in
 * the same clause, as a suspended store's products already use.
 *
 * WHICH IS EXACTLY WHY THIS JOB EXISTS. Hiding silently is the safe failure,
 * but it is also an invisible one: the owner sees no orders and nobody at
 * Flash knows why. This notices and says so.
 *
 * WHAT "WAS LIVE" MEANS: it has a `store_test_order_verified` mark, so Flash
 * once signed it off. A store that has never been live is not "losing" a gate,
 * it is still setting up, and alerting about that would make this noise.
 *
 * DE-DUPLICATION IS IN PROCESS MEMORY, NOT THE DATABASE. alertService does not
 * persist anything to de-duplicate against, and adding a table for it would be
 * a migration. So the key is `storeId:reasons` and it is remembered for 24
 * hours: the same store failing the same gates is reported once a day, and a
 * CHANGE in which gates fail reports again immediately. It resets on deploy,
 * which means a deploy can repeat one alert -- deliberate: a store that is
 * genuinely hidden is worth hearing about twice rather than never.
 */

const pool = require('../config/database');
const alertService = require('../services/alertService');
const storeGates = require('../services/storeGates');
const { partnerStoresLive } = require('../services/partnerStores');

const SUPPRESS_MS = 24 * 60 * 60 * 1000;
const announced = new Map();

function alreadyAnnounced(key, now) {
  const at = announced.get(key);
  if (at && now - at < SUPPRESS_MS) return true;
  announced.set(key, now);
  // Cheap bounded cleanup: this map only ever holds live partner stores.
  for (const [k, t] of announced) if (now - t >= SUPPRESS_MS) announced.delete(k);
  return false;
}

function resetAnnounced() {
  announced.clear();
}

/**
 * Returns the stores it alerted about, so the test can assert on it rather
 * than on the alert transport.
 */
async function checkStoreGates({ now = Date.now() } = {}) {
  // Nothing to watch while the partner side is off: no partner store is
  // visible to anyone, so none can be losing visibility.
  if (!(await partnerStoresLive())) return { checked: 0, alerted: [] };

  const live = await pool.query(
    `SELECT s.id
       FROM stores s
      WHERE s.status = 'approved'
        AND s.is_active = true
        AND NOT COALESCE((to_jsonb(s) ->> 'is_flash_owned')::boolean, true)
        AND EXISTS (
          SELECT 1 FROM admin_actions aa
           WHERE aa.action_type = $1 AND aa.target_table = 'stores' AND aa.target_id = s.id
        )`,
    [storeGates.ACTION_TEST_ORDER_VERIFIED],
  );

  const alerted = [];
  for (const row of live.rows) {
    let status;
    try {
      status = await storeGates.gateStatusForStore(row.id, { now });
    } catch (err) {
      console.error(`[GateWatch] could not check store ${row.id}: ${err.message}`);
      continue;
    }
    if (!status || status.sellable) continue;

    const key = `${row.id}:${status.missing.join(',')}`;
    if (alreadyAnnounced(key, now)) continue;

    try {
      await alertService.raise({
        event: 'store_gate_lost',
        title: 'A live shop has been hidden from customers',
        lines: [
          `Store: ${row.id}`,
          `Now missing: ${storeGates.describeMissing(status.missing)}`,
          'It is hidden from the catalog, the storefront, the Feed and checkout until this is fixed.',
          'Orders already placed with it are unaffected and carry on normally.',
        ],
        link: process.env.NODE_ENV === 'production'
          ? `https://api.flashdelivery.co.za/admin-panel/resources/stores/records/${row.id}/show`
          : null,
      });
      alerted.push({ storeId: row.id, missing: status.missing });
    } catch (err) {
      console.error(`[GateWatch] alert failed for store ${row.id}: ${err.message}`);
    }
  }

  return { checked: live.rows.length, alerted };
}

module.exports = { checkStoreGates, resetAnnounced, SUPPRESS_MS };
