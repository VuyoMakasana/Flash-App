// Partner stores Stage 0 PR 11 -- where each checklist step actually goes.
//
// The steps, their labels and their hints all come from the BACKEND
// (GET /api/store-agreement/status, whose wording the founder approved in
// PR 8). The only thing the portal decides is which of its own screens does
// the work, which is why this file holds routes and nothing else.
//
// WHY `test_order` HAS NO LINK: gate 5 is Flash's own mark. There is no screen
// an owner could open to satisfy it, and offering one would be a lie about who
// does it. The page says so in words instead.
//
// WHY `payout` CAN LOSE ITS LINK: the whole /api/store-payout router answers
// 503 FEATURE_OFF while the `partner_stores` switch is off, and PortalLayout
// hides the "Get paid" nav entry for the same reason. Linking a checklist item
// at a screen that cannot work would send an owner to an error; the page shows
// the founder's launch note instead (founder's instruction, 2026-12-29).

export const SETUP_LINKS = Object.freeze({
  location: '/shop',
  payout: '/payout',
  agreement: '/agreement',
  products: '/inventory',
  test_order: null,
});

/**
 * The route for a step, or null when the page must explain instead of link.
 *
 * @param {string} key                 a gate key as the backend sends it
 * @param {object} options
 * @param {boolean} options.partnerStoresOn  the switch, as the SERVER reported
 *        it -- never guessed here
 */
export function setupLinkFor(key, { partnerStoresOn = false } = {}) {
  if (key === 'payout' && !partnerStoresOn) return null;
  return SETUP_LINKS[key] ?? null;
}

// The three states that mean "not live yet, and there is something to see":
// an owner in any of them lands here after signing in, rather than on Orders
// (founder's decision, 2026-12-29). `live` and `exempt` keep landing on their
// role's usual screen, because for them this page is a status line and nothing
// more.
export const SETUP_LANDING_STATES = Object.freeze(['not_yet', 'waiting_for_flash', 'hidden']);
