// Multi-tenant Stage 6 — the single real source of truth for which screens
// each role can reach, shared between PortalLayout.jsx (which links to
// show) and LoginPage.jsx (where to land after login) so the two can never
// drift apart. Mirrors DOMAIN_OWNERSHIP_AUTHORITY_SPECIFICATION.md §5.3's
// RBAC table literally: Store Manager does NOT get Settings (Owner-only,
// per both governing documents, confirmed against the founder's own
// audit-decision resolution); Marketing isn't listed at all (no login
// access yet); Finance has no real screen yet (Analytics remains blocked
// on the deferred settlement-calculation logic) and lands on a real,
// honest "not yet available" state instead of an empty or broken screen.
// Admin Platform Phase 3 — Analytics is now a real, built screen
// (storeOrderController.getAnalytics), not deferred pending settlement-
// calculation logic. Finance's real screen per FLASH_STORE_ADMIN_DESIGN.md
// §5.3 ("Financial/analytics screens only"); Owner and Store Manager also
// see it (the same RBAC table lists "financials" under both).
// PAYOUT / "Get paid" — partner stores Stage 0 PR 6. The owner's entry below
// carries feature: 'partner_stores' and is hidden until the backend says that
// switch is on (PortalLayout reads GET /api/status/features). The switch is
// off, and the backend refuses the whole /api/store-payout router while it is
// — this list is the UX half of that gate, never the enforcement.
//
// CORRECTION TO WHAT THIS COMMENT USED TO SAY. It claimed no payout screen
// could exist because "GET /api/store-banking/banks returns 502 on
// production's sk_test_ Paystack key". Both halves were wrong:
//   - production's key is LIVE (proven 23 December 2026 by a real R400 card
//     charge, taken and refunded);
//   - the bank list was empty because paystackService.getBankList() asked
//     Paystack for "south_africa" with an UNDERSCORE, which answers HTTP 200
//     with an empty list, not a 502. Proven against the real test API on
//     2026-12-27 and fixed in PR 6: the same call with "south africa" returns
//     33 South African banks.
// The retired page (/api/store-banking, store_transfer_recipients) is gone;
// a transfer recipient was the wrong shape anyway, because it is somewhere
// Flash SENDS money from its own balance. See
// docs/audits/STORES_STAGE0_DESIGN_RECORD_DEC_2026.md.
import { SETUP_LANDING_STATES } from './setupLinks';

export const ROLE_NAV = {
  // Feed phase 1, decision 1: owner and store_manager post to the Feed
  // (/api/store-feed refuses every other role with 403).
  owner: [
    { path: '/orders', label: 'Orders' },
    { path: '/inventory', label: 'Inventory' },
    { path: '/feed', label: 'Feed' },
    { path: '/analytics', label: 'Analytics' },
    // Partner stores Stage 0 PR 5 (FI-321): where the shop is, and how it
    // looks to customers. Owner only, like Settings and for the same reason
    // -- the backend's /api/store-profile refuses every other role with 403,
    // so this list and that router agree by construction.
    // Stage 0 PR 11: the five steps to going live, and the one place that
    // answers "can customers see me yet". Owner only, like /shop and
    // /agreement -- the backend refuses every other role with 403.
    //
    // NOT behind `partner_stores`, deliberately, for the same reason the
    // Agreement entry is not: four of the five steps are real work whether the
    // switch is on or off, and the page is written to say so (the "Get paid"
    // step shows the launch note instead of linking at a 503).
    { path: '/setup', label: 'Getting started' },
    { path: '/shop', label: 'My shop' },
    // Stage 0 PR 6: hidden until partner_stores is on (see the note above).
    { path: '/payout', label: 'Get paid', feature: 'partner_stores' },
    // Stage 0 PR 8: the partner-store agreement. Owner only, like Settings and
    // /shop, and for the same reason -- /api/store-agreement refuses every
    // other role with 403, so this list and that router agree by construction.
    //
    // NOT behind `partner_stores`, deliberately, unlike 'Get paid' above.
    // Accepting the agreement creates nothing at a payment provider; it writes
    // one row saying a person read something. It is also one of the five gates
    // the switch's own customer filter asks for, so hiding it behind the switch
    // would mean a store could never satisfy that gate.
    { path: '/agreement', label: 'Agreement' },
    { path: '/settings', label: 'Settings' },
  ],
  store_manager: [
    { path: '/orders', label: 'Orders' },
    { path: '/inventory', label: 'Inventory' },
    { path: '/feed', label: 'Feed' },
    { path: '/analytics', label: 'Analytics' },
  ],
  inventory_staff: [
    { path: '/inventory', label: 'Inventory' },
  ],
  sales_staff: [
    { path: '/orders', label: 'Orders' },
  ],
  finance: [
    { path: '/analytics', label: 'Analytics' },
  ],
};

// `features` is the { key: { enabled } } map from GET /api/status/features.
// An item with no `feature` is always listed. An item WITH one is listed only
// when that switch is known to be on -- so while the status call is still in
// flight, or if it failed, the entry stays hidden. That matches the backend,
// where partner_stores fails closed, and means the portal never offers a shop
// owner a screen the server would refuse.
export function getNavForRole(role, features = null) {
  return (ROLE_NAV[role] || []).filter(
    (item) => !item.feature || Boolean(features && features[item.feature] && features[item.feature].enabled),
  );
}

export function getDefaultRouteForRole(role) {
  const nav = getNavForRole(role);
  return nav.length > 0 ? nav[0].path : '/not-available';
}

/**
 * Where to land straight after signing in (Stage 0 PR 11, founder's decision
 * 2026-12-29).
 *
 * An OWNER whose shop is not_yet, waiting_for_flash or hidden lands on the
 * checklist: those are the three states where there is something to read or
 * something to do. `live` and `exempt` (Flash Closet) land on their role's
 * usual screen, because for them that page is a status line and nothing more.
 *
 * EVERY UNCERTAIN CASE FALLS BACK to the role's usual screen -- another role,
 * no status (the call failed, or a backend that predates the field), or a
 * state this build does not know. An owner must never be stranded on a
 * checklist because a status call timed out, and `live` is never inferred
 * here: this function only ever sends somebody TO the checklist, it cannot
 * keep them off their shop.
 *
 * @param {string} role
 * @param {object|null} shopStatus  the GET /api/store-agreement/status body
 */
export function getLandingRoute(role, shopStatus = null) {
  const fallback = getDefaultRouteForRole(role);
  if (role !== 'owner' || !shopStatus) return fallback;
  return SETUP_LANDING_STATES.includes(shopStatus.state) ? '/setup' : fallback;
}
