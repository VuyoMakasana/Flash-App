'use strict';

/**
 * storeAgreementController.js -- partner stores Stage 0 PR 8.
 *
 * The owner reads the partner-store agreement and accepts it. Which version
 * they accepted, when, and who they are, is recorded in
 * `store_agreement_acceptances` (v54) -- not a boolean on the store, because
 * publishing a new version must ask again rather than silently inherit.
 *
 * OWNER ONLY, like every other store setting, and the store comes from the
 * login token. Nothing is ever accepted on a store's behalf: there is no
 * admin path that writes an acceptance, by design -- a signature somebody
 * else made is not a signature.
 *
 * THE CHECKLIST LIVES HERE TOO. `GET /api/store-agreement/status` answers the
 * five gates in plain words. PR 8 builds the answer; PR 11 builds the screen
 * that renders it (the approved plan puts the checklist there so it is not
 * written three times across PRs 5, 6 and 8).
 */

const db = require('../config/database');
const StoreAction = require('../models/StoreAction');
const storeAgreement = require('../services/storeAgreement');
const storeGates = require('../services/storeGates');
const storeReview = require('../services/storeReview');
const { partnerStoresLive } = require('../services/partnerStores');

// Exactly the words the founder approved for the checklist (2026-12-28). Kept
// here, next to the gate keys, so the screen cannot invent its own wording.
const CHECKLIST_LABELS = Object.freeze({
  location: 'Where to collect from',
  payout: 'Where you get paid',
  agreement: 'The partner agreement',
  products: `At least ${storeGates.MIN_ACTIVE_PRODUCTS} items for sale`,
  test_order: 'One test order with Flash',
});

// ── WHAT THE OWNER IS ACTUALLY TOLD (Stage 0 PR 11) ────────────────────────
//
// The five gates answer "have I finished my side". They do NOT answer "can a
// customer see me", because while the `partner_stores` switch is off NO
// partner shop is visible whatever its gates say: partnerStores.js's
// customerStoreFilterSql emits only the is-Flash's-own check. A screen reading
// the gates alone would tell a shop that finished today it was live, and no
// customer could see it -- the screen lying about the one thing it exists to
// answer.
//
// So the state is computed HERE, server-side, from the gates AND the switch,
// and the portal renders what it is told rather than ANDing the two itself.
// A copy of that rule in a React page could not be tested against the filter
// it has to agree with, and would drift.
const STATES = Object.freeze({
  EXEMPT: 'exempt',                         // Flash's own shop
  LIVE: 'live',                             // five gates, switch on
  WAITING_FOR_FLASH: 'waiting_for_flash',   // five gates, switch off
  HIDDEN: 'hidden',                         // signed off once, now failing
  NOT_YET: 'not_yet',                       // still setting up
});

/**
 * Which of the five the owner is in.
 *
 * HIDDEN IS NOT DECIDED HERE. "Flash signed this shop off and it is now
 * failing something" is already defined once, in storeReview.bucketFor(), and
 * it is the same condition jobs/storeGateWatchJob.js alerts on. Asking that
 * function keeps the owner's screen, the founder's review screen and the alert
 * unable to disagree about which shops are hidden; writing the condition again
 * here would be a third copy, free to drift from both.
 */
function visibilityState(status, partnerStoresOn) {
  if (status.exempt) return STATES.EXEMPT;
  if (status.sellable) return partnerStoresOn ? STATES.LIVE : STATES.WAITING_FOR_FLASH;

  // 'approved' is a FACT here, not an assumption: authenticateStore refuses
  // any store whose status is not 'approved' with 403 STORE_SUSPENDED, so an
  // owner cannot reach this endpoint otherwise. has_open_window is false
  // because a test window is Flash's business, not a thing the owner's
  // checklist reports -- and bucketFor only reads it for the bucket this
  // function does not use.
  const bucket = storeReview.bucketFor({
    status: 'approved',
    is_flash_owned: false,
    gate_location: status.gates.location,
    gate_payout: status.gates.payout,
    gate_agreement: status.gates.agreement,
    gate_products: status.gates.products,
    gate_test_order: status.gates.test_order,
    has_open_window: false,
  });
  return bucket === storeReview.BUCKETS.LOST_A_GATE ? STATES.HIDDEN : STATES.NOT_YET;
}

const CHECKLIST_HINTS = Object.freeze({
  location: 'Set the pin where a driver collects from',
  payout: 'Add the bank account your sales are paid into',
  agreement: 'Read it and accept',
  products: null, // filled in with the real count below
  test_order: "We'll do this with you and tick it off",
});

class StoreAgreementController {
  /** The text, the version, and whether this store has accepted it. */
  static async getAgreement(req, res) {
    try {
      const accepted = await db.query(
        `SELECT version, accepted_at FROM store_agreement_acceptances
          WHERE store_id = $1 ORDER BY accepted_at DESC`,
        [req.storeId],
      );
      const current = storeAgreement.CURRENT.version;
      const rows = accepted.rows;
      return res.json({
        agreement: storeAgreement.agreementPayload(),
        acceptedCurrent: rows.some((r) => r.version === current),
        acceptedVersions: rows.map((r) => ({ version: r.version, acceptedAt: r.accepted_at })),
        graceDaysRemaining: storeAgreement.graceDaysRemaining(),
      });
    } catch (err) {
      console.error('[StoreAgreement] getAgreement error:', err.message);
      return res.status(500).json({ error: 'Could not load the agreement' });
    }
  }

  /**
   * Accept the CURRENT version. The version is never taken from the request:
   * a client cannot accept a version it was not shown, and cannot accept one
   * that does not exist.
   *
   * ON CONFLICT DO NOTHING against v54's UNIQUE (store_id, version), so a
   * double tap or a retried request is not an error -- it is the same
   * acceptance.
   */
  static async accept(req, res) {
    if (req.body?.accepted !== true) {
      return res.status(400).json({
        error: 'Please tick the box to say you have read and accept the agreement.',
      });
    }
    try {
      const version = storeAgreement.CURRENT.version;
      const result = await db.query(
        `INSERT INTO store_agreement_acceptances (store_id, accepted_by, version)
         VALUES ($1, $2, $3)
         ON CONFLICT (store_id, version) DO NOTHING
         RETURNING id, accepted_at`,
        [req.storeId, req.storeUserId, version],
      );
      const fresh = result.rows[0] || null;

      await StoreAction.log(
        req.storeUserId, req.storeId, 'agreement_accepted',
        'store_agreement_acceptances', fresh ? fresh.id : null, { version },
      );

      return res.json({
        accepted: true,
        version,
        acceptedAt: fresh ? fresh.accepted_at : null,
        alreadyAccepted: !fresh,
        // Said plainly rather than implied: ticking a draft changes nothing
        // about whether customers can see the shop.
        countsTowardsGoingLive: !storeAgreement.isDraft(storeAgreement.CURRENT),
      });
    } catch (err) {
      console.error('[StoreAgreement] accept error:', err.message);
      return res.status(500).json({ error: 'Could not record your acceptance. Please try again.' });
    }
  }

  /** The five gates, in the owner's own words. Rendered by PR 11. */
  static async getStatus(req, res) {
    try {
      const status = await storeGates.gateStatusForStore(req.storeId);
      if (!status) return res.status(404).json({ error: 'Store not found' });

      // Fail-closed, and isolated: if the switch cannot be read, the shop is
      // treated as not-yet-open rather than live. The checklist itself still
      // renders -- a switch read must not cost an owner their steps.
      let partnerStoresOn = false;
      try {
        partnerStoresOn = await partnerStoresLive();
      } catch (err) {
        console.warn('[StoreAgreement] could not read the partner_stores switch:', err.message);
      }

      const steps = storeGates.GATE_KEYS.map((key) => ({
        key,
        label: CHECKLIST_LABELS[key],
        done: status.gates[key],
        hint: key === 'products' && !status.gates.products
          ? `you have ${status.activeProducts}, so ${status.productsNeeded} to go`
          : CHECKLIST_HINTS[key],
      }));

      return res.json({
        exempt: status.exempt,
        // `live` IS THE GATES' ANSWER ONLY -- "my side is finished" -- and is
        // kept exactly as PR 8 shipped it so nothing reading it breaks. It is
        // NOT "customers can see me": that is `state`, below, which is the one
        // the screen renders. Keeping both is deliberate; the comment is here
        // so the next reader cannot mistake one for the other.
        live: status.sellable,
        state: visibilityState(status, partnerStoresOn),
        partnerStoresOn,
        steps,
        missing: status.missing.map((k) => storeGates.GATE_LABELS[k]),
        agreement: status.agreement,
      });
    } catch (err) {
      console.error('[StoreAgreement] getStatus error:', err.message);
      return res.status(500).json({ error: 'Could not load your shop status' });
    }
  }
}

module.exports = StoreAgreementController;
module.exports.CHECKLIST_LABELS = CHECKLIST_LABELS;
module.exports.CHECKLIST_HINTS = CHECKLIST_HINTS;
module.exports.STATES = STATES;
module.exports.visibilityState = visibilityState;
