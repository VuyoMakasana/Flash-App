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

// Exactly the words the founder approved for the checklist (2026-12-28). Kept
// here, next to the gate keys, so the screen cannot invent its own wording.
const CHECKLIST_LABELS = Object.freeze({
  location: 'Where to collect from',
  payout: 'Where you get paid',
  agreement: 'The partner agreement',
  products: `At least ${storeGates.MIN_ACTIVE_PRODUCTS} items for sale`,
  test_order: 'One test order with Flash',
});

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
        live: status.sellable,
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
