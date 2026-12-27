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
 * 2026-12-18, second change (FI-281, FI-282):
 *   - North: the first polygon's north edge (-33.7699753, Motherwell's
 *     northernmost point) cut off homes just north of Motherwell (Ward 56)
 *     that the old box covered. From the west edge to Motherwell's
 *     easternmost point (25.6217171) the edge is back at the old box's
 *     -33.76; east of that it stays at -33.7699753, so the Coega hamlet and
 *     Salnova stay out.
 *   - Despatch: vertices 11-38 are the 28 consecutive points of Despatch's
 *     own OSM boundary (ring points 35-62), so the area stops exactly where
 *     Despatch starts. The first polygon cut straight across a northward
 *     bulge, leaving a strip that was in neither, where two streets on our
 *     side end.
 *
 * Kept OUT on purpose: Kariega (incl. KwaNobuhle), Despatch, the Coega
 * hamlet and Salnova, Kragga Kamma Game Park and the farmland west of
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
  { lat: -33.8291847, lng: 25.4547283, source: 'OSM way 1020410004 (Despatch boundary), ring point 35 (Nominatim geometry, counted from 0), its southernmost vertex' },
  { lat: -33.8266432, lng: 25.4591292, source: 'OSM way 1020410004 (Despatch boundary), ring point 36 (Nominatim geometry, counted from 0)' },
  { lat: -33.8213150, lng: 25.4641535, source: 'OSM way 1020410004 (Despatch boundary), ring point 37 (Nominatim geometry, counted from 0)' },
  { lat: -33.8159598, lng: 25.4692619, source: 'OSM way 1020410004 (Despatch boundary), ring point 38 (Nominatim geometry, counted from 0)' },
  { lat: -33.8135196, lng: 25.4715121, source: 'OSM way 1020410004 (Despatch boundary), ring point 39 (Nominatim geometry, counted from 0)' },
  { lat: -33.8144518, lng: 25.4728198, source: 'OSM way 1020410004 (Despatch boundary), ring point 40 (Nominatim geometry, counted from 0)' },
  { lat: -33.8144168, lng: 25.4747102, source: 'OSM way 1020410004 (Despatch boundary), ring point 41 (Nominatim geometry, counted from 0)' },
  { lat: -33.8140300, lng: 25.4750352, source: 'OSM way 1020410004 (Despatch boundary), ring point 42 (Nominatim geometry, counted from 0)' },
  { lat: -33.8085324, lng: 25.4753707, source: 'OSM way 1020410004 (Despatch boundary), ring point 43 (Nominatim geometry, counted from 0)' },
  { lat: -33.8083721, lng: 25.4761977, source: 'OSM way 1020410004 (Despatch boundary), ring point 44 (Nominatim geometry, counted from 0)' },
  { lat: -33.8080854, lng: 25.4771768, source: 'OSM way 1020410004 (Despatch boundary), ring point 45 (Nominatim geometry, counted from 0)' },
  { lat: -33.8076751, lng: 25.4783804, source: 'OSM way 1020410004 (Despatch boundary), ring point 46 (Nominatim geometry, counted from 0)' },
  { lat: -33.8072921, lng: 25.4795293, source: 'OSM way 1020410004 (Despatch boundary), ring point 47 (Nominatim geometry, counted from 0)' },
  { lat: -33.8069639, lng: 25.4807056, source: 'OSM way 1020410004 (Despatch boundary), ring point 48 (Nominatim geometry, counted from 0)' },
  { lat: -33.8068271, lng: 25.4818545, source: 'OSM way 1020410004 (Despatch boundary), ring point 49 (Nominatim geometry, counted from 0)' },
  { lat: -33.8067450, lng: 25.4831402, source: 'OSM way 1020410004 (Despatch boundary), ring point 50 (Nominatim geometry, counted from 0)' },
  { lat: -33.8067177, lng: 25.4842343, source: 'OSM way 1020410004 (Despatch boundary), ring point 51 (Nominatim geometry, counted from 0)' },
  { lat: -33.8069092, lng: 25.4854653, source: 'OSM way 1020410004 (Despatch boundary), ring point 52 (Nominatim geometry, counted from 0)' },
  { lat: -33.8072101, lng: 25.4867783, source: 'OSM way 1020410004 (Despatch boundary), ring point 53 (Nominatim geometry, counted from 0)' },
  { lat: -33.8076204, lng: 25.4877084, source: 'OSM way 1020410004 (Despatch boundary), ring point 54 (Nominatim geometry, counted from 0)' },
  { lat: -33.8077061, lng: 25.4878798, source: 'OSM way 1020410004 (Despatch boundary), ring point 55 (Nominatim geometry, counted from 0)' },
  { lat: -33.8080581, lng: 25.4885837, source: 'OSM way 1020410004 (Despatch boundary), ring point 56 (Nominatim geometry, counted from 0)' },
  { lat: -33.8087419, lng: 25.4898694, source: 'OSM way 1020410004 (Despatch boundary), ring point 57 (Nominatim geometry, counted from 0)' },
  { lat: -33.8094531, lng: 25.4913739, source: 'OSM way 1020410004 (Despatch boundary), ring point 58 (Nominatim geometry, counted from 0)' },
  { lat: -33.8100276, lng: 25.4925775, source: 'OSM way 1020410004 (Despatch boundary), ring point 59 (Nominatim geometry, counted from 0)' },
  { lat: -33.8122079, lng: 25.4968269, source: 'OSM way 1020410004 (Despatch boundary), ring point 60 (Nominatim geometry, counted from 0)' },
  { lat: -33.8138610, lng: 25.5002470, source: 'OSM way 1020410004 (Despatch boundary), ring point 61 (Nominatim geometry, counted from 0)' },
  { lat: -33.8159239, lng: 25.5047196, source: 'OSM way 1020410004 (Despatch boundary), ring point 62 (Nominatim geometry, counted from 0), its south-east vertex' },
  { lat: -33.8159239, lng: 25.55, source: 'lat: OSM way 1020410004 (Despatch boundary), south-east node; lng: box west edge' },
  { lat: -33.76, lng: 25.55, source: 'box: north-west corner (restored, FI-281)' },
  { lat: -33.76, lng: 25.6217171, source: 'lat: box north edge; lng: OSM way 1021989634 (Motherwell boundary), its easternmost vertex (FI-281)' },
  { lat: -33.7699753, lng: 25.6217171, source: 'lat: OSM way 1021989634 (Motherwell boundary), its northernmost vertex; lng: its easternmost vertex (FI-281)' },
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
  // Partner stores Stage 0 PR 5: a shop owner setting their own pickup pin
  // from the store portal. Logged through the same rounded, id-free format
  // as the other two, so a shop in a suburb the polygon still misses shows up
  // in the logs the same way an order or a driver would.
  STORE_PIN: 'store pin',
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

// Flash's own shop coordinate: 12B Mkele Street, Kwazakhele, 6205. The
// `stores` row for Flash Closet carries exactly these numbers (migrate.js
// v41 seeds them).
//
// NO LONGER THE PICKUP POINT OF AN ORDER (FI-094, 2026-12-27). Every order
// used to be stamped with this constant whichever store the goods came from;
// orders.pickup_lat/pickup_lng now come from the serving store's own row
// (models/Order.js), and a store without coordinates has its orders refused.
// Kept because it is still the documented location of Flash's own shop and
// the address below pairs with it; it is read by tests only.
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
