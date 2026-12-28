'use strict';

// Partner stores Stage 0 PR 5 (FI-321): the shop's own profile — where it is,
// and how it looks to customers. The store journey's steps 1 and 2
// (docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md §4).
//
// Owner-only, like every other store setting (the portal's own rule: Settings
// is Owner-only, utils/roleNav.js). Every write is guarded by the
// `store_portal_writes` kill switch, writes a store_actions audit row, and
// clears the storefront's 60 s cache — storefrontRoutes.js asked for exactly
// that in a comment ("add clearCache() there if/when one is built"), and this
// is the endpoint it was waiting for.
//
// WHAT THIS DOES NOT TOUCH:
//   - `name`. It is the public brand, it appears on every product, and the
//     journey does not put it in step 1 or 2. Read-only here.
//   - the admin panel's stores resource, which is unchanged.
//   - any order already placed: orders.pickup_lat/lng are stamped at creation
//     (models/Order.js), so moving a pin never moves a delivery in flight.
//
// THE PICKUP POINT IS THE PIN (FI-094, PR 2). Everything below exists because
// orders.pickup_lat/lng now come from the serving store's own row: the pin
// decides the delivery fee, where the driver is sent, and which drivers
// auto-match offers the order to. That is why it is validated three ways and
// why Flash's own shop is locked.

const db = require('../config/database');
const StoreAction = require('../models/StoreAction');
const { clearCache } = require('../middleware/cache');
const s3Service = require('../services/s3Service');
const { detectRealMimeType } = require('../utils/fileSignature');
const { isValidCoordinate } = require('../utils/helpers');
const alertService = require('../services/alertService');
const storeReview = require('../services/storeReview');
const {
  isWithinNelsonMandelaBay, OUTSIDE_SERVICE_AREA_MESSAGE,
  REFUSAL_KINDS, logServiceAreaRefusal,
} = require('../utils/geoBoundary');

// Same two constants, and the same magic-byte gate, as the product-photo
// upload: multer only sees the type the client claims (middleware/upload.js's
// withOneImage), so the real check is the file's own bytes.
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png'];
const BAD_IMAGE_MESSAGE = 'File content does not match an allowed image type (JPG or PNG).';

// What the portal reads back, and the only columns any of this writes.
const PROFILE_COLUMNS = 'id, name, address, lat, lng, logo_url, banner_url, description, is_flash_owned';

// The founder's decision, 2026-12-27: Flash's own shop cannot have its pin
// moved from the portal, server-side and not merely hidden in the UI. Its
// coordinates are seeded (migrate.js v41) and every Flash Closet order's
// pickup point is read from them; a mistake here would send every driver to
// the wrong place at once. Address, logo, cover and description stay
// editable, because none of them decides where a driver goes.
const PIN_LOCKED = Object.freeze({
  error: "This is Flash's own shop. Its location can only be changed by Flash.",
  code: 'STORE_PIN_LOCKED',
});

// A location fix this rough is not a building, it is a neighbourhood. Desktop
// browsers position by Wi-Fi and can be kilometres out, and the driver has to
// find the door. Enforced here as well as in the portal, because the portal
// is not a boundary. An absent accuracy is allowed: a fix can legitimately
// arrive without one, and the service-area and coordinate checks still run.
const MAX_ACCURACY_M = 100;

const TEXT_LIMITS = Object.freeze({ address: 500, description: 500 });

function profileRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    logo_url: row.logo_url,
    banner_url: row.banner_url,
    description: row.description,
    // The portal needs this to show Flash's own shop a read-only pin instead
    // of a button that would always be refused.
    is_flash_owned: row.is_flash_owned === true,
    location_set: isValidCoordinate(row.lat, row.lng),
  };
}

// Every write ends the same way: audit, invalidate, answer. The cache pattern
// is the storefront's (`/api/stores`), which Store.listActive/findPublicById
// serve behind cache(60).
async function afterWrite(req, action, metadata, row, res) {
  await clearCache('cache:*/stores*');
  StoreAction.log(req.storeUserId, req.storeId, action, 'stores', req.storeId, metadata);
  return res.json({ profile: profileRow(row) });
}

class StoreProfileController {
  static async getProfile(req, res) {
    try {
      const result = await db.query(
        `SELECT ${PROFILE_COLUMNS} FROM stores WHERE id = $1`,
        [req.storeId],
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Store not found' });
      return res.json({ profile: profileRow(result.rows[0]) });
    } catch (err) {
      console.error('[StoreProfile] getProfile error:', err.message);
      return res.status(500).json({ error: 'Failed to load your shop details' });
    }
  }

  // Address and description. An absent key means "leave it alone" — the same
  // contract storeInventoryController.updateProduct already uses, so a form
  // that renders one field can never blank the other.
  static async updateProfile(req, res) {
    const fields = {};
    for (const key of ['address', 'description']) {
      if (!Object.prototype.hasOwnProperty.call(req.body, key)) continue;
      const value = typeof req.body[key] === 'string' ? req.body[key].trim() : '';
      if (!value) {
        return res.status(400).json({
          error: key === 'address'
            ? 'Please type your shop address.'
            : 'Please write a sentence about your shop.',
        });
      }
      if (value.length > TEXT_LIMITS[key]) {
        return res.status(400).json({
          error: `Please keep this to ${TEXT_LIMITS[key]} characters or fewer.`,
        });
      }
      fields[key] = value;
    }
    if (!Object.keys(fields).length) {
      return res.status(400).json({ error: 'Nothing to save.' });
    }

    try {
      const result = await db.query(
        `UPDATE stores
            SET address = COALESCE($2, address),
                description = COALESCE($3, description),
                updated_at = NOW()
          WHERE id = $1
          RETURNING ${PROFILE_COLUMNS}`,
        [req.storeId, fields.address ?? null, fields.description ?? null],
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Store not found' });
      // The values themselves are not logged: the address is the shop's own,
      // but there is no reason for an audit row to carry it when which fields
      // changed is the question an audit answers.
      return afterWrite(req, 'store_profile_update', { fields: Object.keys(fields) }, result.rows[0], res);
    } catch (err) {
      console.error('[StoreProfile] updateProfile error:', err.message);
      return res.status(500).json({ error: 'Failed to save your shop details' });
    }
  }

  // The pickup pin. Both coordinates together or neither: this endpoint never
  // writes NULL, so the blanking that FI-371 describes for the admin panel
  // cannot happen through the portal at all.
  static async updateLocation(req, res) {
    const { lat, lng, accuracy_m: accuracyM } = req.body || {};

    try {
      const store = await db.query(
        'SELECT is_flash_owned FROM stores WHERE id = $1',
        [req.storeId],
      );
      if (!store.rows.length) return res.status(404).json({ error: 'Store not found' });
      // First, before anything is validated: a locked shop gets the same
      // answer whatever it sent.
      if (store.rows[0].is_flash_owned === true) {
        return res.status(403).json(PIN_LOCKED);
      }

      if (!isValidCoordinate(lat, lng)) {
        return res.status(400).json({
          error: "That location doesn't look right. Please try again.",
          code: 'BAD_PIN',
        });
      }

      if (accuracyM !== undefined && accuracyM !== null && accuracyM !== '') {
        const accuracy = Number(accuracyM);
        if (!Number.isFinite(accuracy) || accuracy < 0) {
          return res.status(400).json({
            error: "That location doesn't look right. Please try again.",
            code: 'BAD_PIN',
          });
        }
        if (accuracy > MAX_ACCURACY_M) {
          return res.status(400).json({
            error: 'That location is too rough for a driver to find you. Try again from inside your shop, with Wi-Fi or mobile data on.',
            code: 'PIN_TOO_ROUGH',
          });
        }
      }

      if (!isWithinNelsonMandelaBay(lat, lng)) {
        // Rounded to about a kilometre and carrying no ids, by the same
        // formatter the order and driver refusals use.
        logServiceAreaRefusal(REFUSAL_KINDS.STORE_PIN, lat, lng);
        return res.status(400).json({
          error: OUTSIDE_SERVICE_AREA_MESSAGE,
          code: 'OUTSIDE_SERVICE_AREA',
        });
      }

      const result = await db.query(
        `UPDATE stores SET lat = $2, lng = $3, updated_at = NOW()
          WHERE id = $1 AND is_flash_owned = false
          RETURNING ${PROFILE_COLUMNS}`,
        [req.storeId, Number(lat), Number(lng)],
      );
      // is_flash_owned is re-checked in the UPDATE itself, so the lock holds
      // even if the flag changed between the read above and this write.
      if (!result.rows.length) return res.status(403).json(PIN_LOCKED);

      // FI-374 (Stage 0 PR 9): tell Flash. Since FI-094 this pin decides the
      // delivery fee, where the driver is sent and which drivers are offered
      // the job, and until now a shop could change all three with nobody told.
      //
      // Only approved shops can reach this at all -- authenticateStore refuses
      // any store whose status is not 'approved' and which is not active -- so
      // there is no status check to make here.
      //
      // NO COORDINATES IN THE BODY (founder, 2026-12-28): a small shop may be
      // trading from someone's home and an alert goes to an inbox. They are on
      // the review screen, behind the admin login, which is where checking
      // them is the job.
      alertService.raise({
        event: 'store_pin_moved',
        lines: [
          `Store: ${req.storeId}`,
          'It moved its pickup pin. Check it on the review screen.',
        ],
        link: storeReview.adminStoreLink(req.storeId),
      }).catch(() => null);

      return afterWrite(
        req,
        'store_location_set',
        // The pin IS the shop's business address, and PR 9's review screen
        // needs to see what it was set to. No personal data: a shop's own
        // trading location, the same kind of fact as stores.address.
        { lat: Number(lat), lng: Number(lng) },
        result.rows[0],
        res,
      );
    } catch (err) {
      console.error('[StoreProfile] updateLocation error:', err.message);
      return res.status(500).json({ error: 'Failed to save your shop location' });
    }
  }

  // The logo and the cover photo. One image per request, through the existing
  // withOneImage middleware (JPG/PNG, 10 MB, 400 BAD_PHOTO) and the existing
  // public-upload path. `column` is never request input: the two routes below
  // pass it literally.
  static async _setImage(req, res, { column, action, folder }) {
    if (!req.file) {
      return res.status(400).json({ error: 'Please choose a photo.', code: 'BAD_PHOTO' });
    }
    let uploadedPublicId = null;
    try {
      const realType = detectRealMimeType(req.file.buffer);
      if (!ALLOWED_IMAGE_TYPES.includes(realType)) {
        return res.status(400).json({ error: BAD_IMAGE_MESSAGE, code: 'BAD_PHOTO' });
      }
      const uploadResult = await s3Service.uploadPublicFile(req.file, folder);
      uploadedPublicId = uploadResult.publicId;

      const result = await db.query(
        `UPDATE stores SET ${column} = $2, updated_at = NOW() WHERE id = $1
          RETURNING ${PROFILE_COLUMNS}`,
        [req.storeId, uploadResult.url],
      );
      if (!result.rows.length) {
        // Attached to nothing, so it does not stay in Cloudinary.
        await StoreProfileController._discard(uploadedPublicId);
        return res.status(404).json({ error: 'Store not found' });
      }
      return afterWrite(req, action, {}, result.rows[0], res);
    } catch (err) {
      if (uploadedPublicId) await StoreProfileController._discard(uploadedPublicId);
      console.error(`[StoreProfile] ${action} error:`, err.message);
      return res.status(500).json({ error: 'The photo could not be saved. Please try again.' });
    }
  }

  static async _discard(publicId) {
    try {
      await s3Service.deletePublicFile(publicId);
    } catch (e) {
      console.warn('[StoreProfile] could not delete an unattached shop photo:', e.message);
    }
  }

  static updateLogo(req, res) {
    return StoreProfileController._setImage(req, res, {
      column: 'logo_url', action: 'store_logo_update', folder: 'flash-store-logos',
    });
  }

  static updateCover(req, res) {
    // The column is banner_url (v40) and keeps that name; "cover photo" is
    // what the owner is shown, because that is what it is.
    return StoreProfileController._setImage(req, res, {
      column: 'banner_url', action: 'store_cover_update', folder: 'flash-store-covers',
    });
  }
}

module.exports = StoreProfileController;
module.exports.MAX_ACCURACY_M = MAX_ACCURACY_M;
module.exports.PIN_LOCKED = PIN_LOCKED;
module.exports.TEXT_LIMITS = TEXT_LIMITS;
