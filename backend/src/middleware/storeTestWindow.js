'use strict';

/**
 * storeTestWindow.js (middleware) -- partner stores Stage 0 PR 8, gate 5.
 *
 * The catalog and the storefront are PUBLIC and cached for 60 s
 * (routes/inventoryRoutes.js, routes/storefrontRoutes.js). They have no
 * `req.userId`, so the per-(store, user) test-window clause has nothing to
 * match on. This supplies it -- for the one account that has a window open,
 * and for nobody else.
 *
 * WHY NOT JUST ADD `authenticate` TO THOSE ROUTES. It would work (the customer
 * app sends its bearer token on every request, services/api.js), but it would
 * change two public endpoints for every customer: middleware/cache.js keys on
 * `req.userId`, so one shared catalog entry would become one entry per
 * signed-in customer -- a far lower hit rate and more database load, forever,
 * to serve a founder placing one test order. That is the wrong trade.
 *
 * SO IT SHORT-CIRCUITS ON A CACHED BOOLEAN. "Is any test window open
 * anywhere?" is normally false -- always, except in the hour the founder is
 * placing a test order. While it is false this returns immediately, without
 * parsing the token, and the request is byte-for-byte today's: same cache key,
 * same SQL, same cost.
 *
 * THE CACHE MAY ONLY SHORT-CIRCUIT, NEVER GRANT (founder's condition 3,
 * 2026-12-28). It decides whether to LOOK; whether a window is actually open
 * is then judged in SQL against now(), per store and per user, by
 * services/storeGates.js. A stale cache can therefore cost at most a 15-second
 * wait on a just-opened window. It can never keep an expired window alive.
 *
 * IT SETS ITS OWN REQUEST FIELD, NOT `req.userId`. `req.testWindowUserId` is
 * read by the controllers that pass it into the filter, and by cache.js when
 * it builds the key -- so a test user's private response gets its own cache
 * entry and can never be served to anyone else. Leaving `req.userId` alone
 * means nothing else on these public routes starts behaving as if the request
 * were authenticated.
 *
 * FAIL-CLOSED. A missing token, a bad signature, an expired token, a user with
 * no window, or any error at all leaves the request exactly as it was: no
 * window, nothing extra visible.
 */

const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const { getRequired } = require('../config/env');
const { ACCESS_TOKEN_ALGORITHMS } = require('../utils/helpers');
const storeGates = require('../services/storeGates');

const VERIFY_OPTIONS = Object.freeze({ algorithms: [...ACCESS_TOKEN_ALGORITHMS] });

/**
 * Only the customer secret is tried. A test window names a CUSTOMER account
 * (it has to -- the order goes through the customer app), so an admin or
 * store token is not a thing this can ever need to accept.
 */
function customerIdFromToken(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(header.slice(7), getRequired('JWT_SECRET', 'auth'), VERIFY_OPTIONS);
    // `id` and `role` are what authenticate() reads off a customer token
    // (middleware/auth.js). A token that claims any other role is not a
    // customer and cannot hold a window.
    if (!decoded || decoded.role !== 'user') return null;
    return { userId: storeGates.safeUuid(decoded.id || null), jti: decoded.jti || null };
  } catch (err) {
    return null;
  }
}

/**
 * The same revocation check every authenticated request makes
 * (middleware/auth.js). Without it a token the owner had logged out of would
 * still open their window -- a small hole, but this is the one place a token
 * is accepted outside `authenticate`, so it gets the same rule.
 */
async function tokenIsRevoked(jti) {
  if (!jti) return false;
  const result = await pool.query('SELECT 1 FROM revoked_tokens WHERE jti = $1', [jti]);
  return result.rows.length > 0;
}

/**
 * Does this user have an open window on ANY store? Judged in SQL against
 * now(), exactly as the filter's own clause is.
 */
async function userHasOpenWindow(userId) {
  const result = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM admin_actions w
        WHERE w.action_type = $1
          AND w.target_table = 'stores'
          AND (w.metadata ->> 'user_id') = $2
          AND (w.metadata ->> 'expires_at')::timestamptz > now()
          AND NOT EXISTS (
            SELECT 1 FROM admin_actions c
             WHERE c.action_type = $3
               AND (c.metadata ->> 'window_id') = w.id::text
          )
     ) AS open`,
    [storeGates.ACTION_WINDOW_OPENED, userId, storeGates.ACTION_WINDOW_CLOSED],
  );
  return result.rows[0]?.open === true;
}

/**
 * Mounted BEFORE cache() on the public catalog and storefront reads, so that
 * the cache key it influences is the one those responses are stored under.
 */
async function storeTestWindowContext(req, res, next) {
  try {
    if (!(await storeGates.anyTestWindowOpen())) return next();
    const claim = customerIdFromToken(req);
    if (!claim || !claim.userId) return next();
    if (await tokenIsRevoked(claim.jti)) return next();
    if (await userHasOpenWindow(claim.userId)) req.testWindowUserId = claim.userId;
  } catch (err) {
    // Never block a catalog read over this.
    console.warn('[TestWindow] context check failed:', err.message);
  }
  return next();
}

module.exports = {
  storeTestWindowContext, customerIdFromToken, userHasOpenWindow, tokenIsRevoked,
};
