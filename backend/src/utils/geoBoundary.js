'use strict';

/**
 * geoBoundary.js
 *
 * Server-side enforcement that Flash only operates within Nelson Mandela Bay
 * (Gqeberha), Eastern Cape — the Play Store can restrict which countries can
 * install the app, but not which cities, so this has to be enforced in our
 * own code.
 *
 * Approach: a bounding box, not a radius or precise municipal polygon. NMB
 * is an elongated metro along the coast (Gqeberha/Port Elizabeth in the
 * east, Kariega/Despatch to the west, Coega to the northeast, ocean to the
 * south) — a radius wide enough to reach Kariega would also reach far out to
 * sea, and a precise polygon needs boundary data this environment has no way
 * to verify against a live map. A box is the simplest shape that's easy to
 * reason about and adjust.
 *
 * Bounds confirmed by user: urban Gqeberha box (south -34.03, north -33.83,
 * west 25.55, east 25.68) — covers Central, Summerstrand, Walmer, and the
 * surrounding urban area. Tighter than the original draft box (which also
 * reached out to Kariega/Despatch/Coega); replace/widen if delivery needs to
 * extend beyond urban Gqeberha.
 *
 * 2026-07-18: north bound widened -33.83 -> -33.76 to include Motherwell
 * (a real, requested delivery destination that fell just outside the
 * original box). Estimated from general knowledge of the area, not a
 * verified geocode of a specific address — worth sanity-checking against
 * a real order to that suburb rather than trusting this margin blindly.
 */
const NMB_BOUNDS = {
  minLat: -34.03,
  maxLat: -33.76,
  minLng: 25.55,
  maxLng: 25.68,
};

function isWithinNelsonMandelaBay(lat, lng) {
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return false;
  return (
    latNum >= NMB_BOUNDS.minLat &&
    latNum <= NMB_BOUNDS.maxLat &&
    lngNum >= NMB_BOUNDS.minLng &&
    lngNum <= NMB_BOUNDS.maxLng
  );
}

const OUTSIDE_SERVICE_AREA_MESSAGE =
  'Flash currently only delivers within Nelson Mandela Bay (Gqeberha). This location is outside our service area.';

// Flash's real pickup/warehouse coordinate: 12B Mkele Street, Kwazakhele,
// 6205. There is no "malls"/store-location table anywhere in this
// codebase — every order is currently treated as picking up from this one
// fixed location rather than trusting client-supplied pickup coordinates
// for something that never changes.
const FLASH_STORE_LOCATION = {
  lat: -33.8842210,
  lng: 25.5853185,
};

// The street address at FLASH_STORE_LOCATION. Order.create uses it for the
// driver's pickup text only when the store's own row has no address.
const FLASH_STORE_ADDRESS = '12B Mkele Street, Kwazakhele, 6205';

module.exports = {
  NMB_BOUNDS,
  isWithinNelsonMandelaBay,
  OUTSIDE_SERVICE_AREA_MESSAGE,
  FLASH_STORE_LOCATION,
  FLASH_STORE_ADDRESS,
};
