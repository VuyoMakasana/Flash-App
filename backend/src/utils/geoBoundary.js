'use strict';

/**
 * geoBoundary.js
 *
 * Server-side enforcement that Flash only operates within Nelson Mandela Bay
 * (Gqeberha), Eastern Cape — the Play Store can restrict which countries can
 * install the app, but not which cities, so this has to be enforced in our
 * own code. Two callers, both refuse with OUTSIDE_SERVICE_AREA_MESSAGE:
 *   - orderController.createOrder: the order's drop-off point (400).
 *   - driverController.setOnlineStatus: the driver's position when going
 *     online (403).
 *
 * Shape (2026-12-18, founder-approved): a polygon, replacing the earlier box
 * (south -34.03, north -33.76, west 25.55, east 25.68). The box's west edge
 * left out the whole western city (Bethelsdorp, Missionvale, Fernglen,
 * KwaDwesi, Westering, Framesby and more) and its north edge took in the
 * Coega hamlet. A box cannot reach the west without also taking in Despatch
 * and Kariega, so the area is now a polygon.
 *
 * Every vertex says where it came from. Three kinds of source:
 *   - "box": a value from the earlier box, which the founder confirmed.
 *     The east (sea) side is deliberately unchanged (FI-280).
 *   - "OSM": an OpenStreetMap feature, looked up on Nominatim on
 *     2026-12-18. A boundary node or a street is real mapped geometry.
 *   - "approx: Nominatim place box": OSM records many suburbs only as a
 *     point. For those, Nominatim returns a fixed box around the point
 *     (±0.01° for a neighbourhood, ±0.02° for a suburb). The corner is
 *     reproducible, but it is a convention, not a surveyed boundary.
 * Map data © OpenStreetMap contributors, ODbL (openstreetmap.org/copyright).
 *
 * Kept OUT on purpose: Kariega (incl. KwaNobuhle), Despatch (vertices 11-15
 * are nodes of its own OSM boundary, so the area stops where Despatch
 * starts), the Coega hamlet, Kragga Kamma Game Park and the farmland west of
 * Greenbushes. A point exactly on an edge may fall either side (ray casting);
 * every edge runs over empty land, the sea or the Despatch boundary.
 *
 * To change the area: add or move a vertex WITH its source, then run
 * tests/unit/geoBoundary.test.js. It checks that every vertex has a source,
 * that no two edges cross, and a list of real places on each side.
 */
const SERVICE_AREA_POLYGON = Object.freeze([
  { lat: -33.7699753, lng: 25.68, source: 'lat: OSM way 1021989634 (Motherwell boundary), its northernmost node; lng: box east edge' },
  { lat: -34.03, lng: 25.68, source: 'box: south-east corner' },
  { lat: -34.03, lng: 25.55, source: 'box: south-west corner' },
  { lat: -34.0086111, lng: 25.5269444, source: 'approx: Nominatim place box (±0.01°), not a surveyed boundary: Mount Pleasant, OSM node 26659404, SW corner' },
  { lat: -34.0002883, lng: 25.5214759, source: 'approx: Nominatim place box (±0.01°), not a surveyed boundary: Lovemore Heights, OSM node 26761261, SW corner' },
  { lat: -33.9778905, lng: 25.4709681, source: 'OSM way 1118600233 (Theescombe Road), SW corner of the mapped street\'s bounding box' },
  { lat: -33.9693400, lng: 25.4661721, source: 'approx: Nominatim place box (±0.01°), not a surveyed boundary: Sherwood, OSM node 129944739, SW corner' },
  { lat: -33.9390005, lng: 25.4230152, source: 'approx: Nominatim place box (±0.02°), not a surveyed boundary: Greenbushes, OSM node 14201884150, SW corner' },
  { lat: -33.8990005, lng: 25.4230152, source: 'approx: Nominatim place box (±0.02°), not a surveyed boundary: Greenbushes, OSM node 14201884150, NW corner' },
  { lat: -33.8495063, lng: 25.4587809, source: 'approx: Nominatim place box (±0.01°), not a surveyed boundary: Booysen Park, OSM node 262719389, NW corner' },
  { lat: -33.8291847, lng: 25.4547283, source: 'OSM way 1020410004 (Despatch boundary), its southernmost node' },
  { lat: -33.8266432, lng: 25.4591292, source: 'OSM way 1020410004 (Despatch boundary), node' },
  { lat: -33.8213150, lng: 25.4641535, source: 'OSM way 1020410004 (Despatch boundary), node' },
  { lat: -33.8159598, lng: 25.4692619, source: 'OSM way 1020410004 (Despatch boundary), node' },
  { lat: -33.8159239, lng: 25.5047196, source: 'OSM way 1020410004 (Despatch boundary), its south-east node' },
  { lat: -33.8159239, lng: 25.55, source: 'lat: OSM way 1020410004 (Despatch boundary), south-east node; lng: box west edge' },
  { lat: -33.7699753, lng: 25.55, source: 'lat: OSM way 1021989634 (Motherwell boundary), its northernmost node; lng: box west edge' },
].map((v) => Object.freeze(v)));

/**
 * Even-odd ray casting: is (lat, lng) inside `polygon`, an array of
 * { lat, lng } whose last vertex joins the first? Treating degrees as flat
 * x/y is fine on a city-sized area: it never changes which side of an edge
 * a point is on.
 */
function pointInPolygon(lat, lng, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if ((a.lat > lat) !== (b.lat > lat)) {
      const lngOnEdge = a.lng + ((lat - a.lat) * (b.lng - a.lng)) / (b.lat - a.lat);
      if (lng < lngOnEdge) inside = !inside;
    }
  }
  return inside;
}

// The polygon's outer box: a quick first check, and a summary of the area.
const NMB_BOUNDS = Object.freeze({
  minLat: Math.min(...SERVICE_AREA_POLYGON.map((v) => v.lat)),
  maxLat: Math.max(...SERVICE_AREA_POLYGON.map((v) => v.lat)),
  minLng: Math.min(...SERVICE_AREA_POLYGON.map((v) => v.lng)),
  maxLng: Math.max(...SERVICE_AREA_POLYGON.map((v) => v.lng)),
});

function isWithinNelsonMandelaBay(lat, lng) {
  // Number(null) and Number('') are 0, which is far outside the area.
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return false;
  if (
    latNum < NMB_BOUNDS.minLat ||
    latNum > NMB_BOUNDS.maxLat ||
    lngNum < NMB_BOUNDS.minLng ||
    lngNum > NMB_BOUNDS.maxLng
  ) {
    return false;
  }
  return pointInPolygon(latNum, lngNum, SERVICE_AREA_POLYGON);
}

// Founder request (2026-12-18): log every refusal, so real suburbs the area
// still misses show up. Privacy: the point is rounded to 2 decimals (about
// 1 km, hundreds of homes), and the line carries no user id, driver id,
// name, phone or address. `kind` is always one of the fixed strings below,
// never request input, and the numbers are formatted, never echoed raw.
const REFUSAL_KINDS = Object.freeze({
  ORDER_DROPOFF: 'order dropoff',
  DRIVER_ONLINE: 'driver go-online',
});

function formatServiceAreaRefusal(kind, lat, lng) {
  const missing = (v) => v === null || v === undefined || v === '';
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (missing(lat) || missing(lng) || !Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
    return `[ServiceArea] refused ${kind} (no valid coordinates)`;
  }
  return `[ServiceArea] refused ${kind} ~${latNum.toFixed(2)},${lngNum.toFixed(2)}`;
}

function logServiceAreaRefusal(kind, lat, lng) {
  console.warn(formatServiceAreaRefusal(kind, lat, lng));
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
  SERVICE_AREA_POLYGON,
  pointInPolygon,
  isWithinNelsonMandelaBay,
  REFUSAL_KINDS,
  formatServiceAreaRefusal,
  logServiceAreaRefusal,
  OUTSIDE_SERVICE_AREA_MESSAGE,
  FLASH_STORE_LOCATION,
  FLASH_STORE_ADDRESS,
};
