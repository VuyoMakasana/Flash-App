'use strict';
/**
 * tests/unit/geoBoundary.test.js
 *
 * The service area (2026-12-18): a polygon replacing the box whose west edge
 * (25.55) left out the western city, Fernglen included. Every place below
 * names its source: Wikipedia coordinates, an OpenStreetMap object (looked
 * up on Nominatim or Overpass on 2026-12-18), or the founder's brief. Map
 * data © OpenStreetMap contributors, ODbL. The second change (FI-281: homes
 * north of Motherwell; FI-282: the Despatch strip) added its own places.
 */
const {
  SERVICE_AREA_POLYGON,
  NMB_BOUNDS,
  pointInPolygon,
  isWithinNelsonMandelaBay,
  REFUSAL_KINDS,
  formatServiceAreaRefusal,
  logServiceAreaRefusal,
  FLASH_STORE_LOCATION,
} = require('../../src/utils/geoBoundary');

describe('pointInPolygon', () => {
  const square = [
    { lat: 0, lng: 0 }, { lat: 0, lng: 10 }, { lat: 10, lng: 10 }, { lat: 10, lng: 0 },
  ];
  // An L: the top-right quarter (lat 5-10, lng 5-10) is the notch.
  const lShape = [
    { lat: 0, lng: 0 }, { lat: 0, lng: 10 }, { lat: 5, lng: 10 },
    { lat: 5, lng: 5 }, { lat: 10, lng: 5 }, { lat: 10, lng: 0 },
  ];

  test('a square: inside and outside', () => {
    expect(pointInPolygon(5, 5, square)).toBe(true);
    expect(pointInPolygon(1, 9, square)).toBe(true);
    expect(pointInPolygon(11, 5, square)).toBe(false);
    expect(pointInPolygon(5, -1, square)).toBe(false);
  });

  test('a concave L: both arms are inside, the notch is outside', () => {
    expect(pointInPolygon(2, 8, lShape)).toBe(true);
    expect(pointInPolygon(8, 2, lShape)).toBe(true);
    expect(pointInPolygon(7, 7, lShape)).toBe(false);
  });

  test('a point beyond the outer box is outside', () => {
    expect(pointInPolygon(-3, -3, lShape)).toBe(false);
    expect(pointInPolygon(20, 20, lShape)).toBe(false);
  });
});

describe('the service-area polygon itself', () => {
  test('has at least 3 vertices, all finite numbers', () => {
    expect(SERVICE_AREA_POLYGON.length).toBeGreaterThanOrEqual(3);
    for (const v of SERVICE_AREA_POLYGON) {
      expect(Number.isFinite(v.lat)).toBe(true);
      expect(Number.isFinite(v.lng)).toBe(true);
    }
  });

  test('every vertex names its source, and every approximate one says so', () => {
    for (const v of SERVICE_AREA_POLYGON) {
      expect(typeof v.source).toBe('string');
      expect(v.source).toMatch(/^(box:|OSM |lat: OSM |lat: box |approx: Nominatim place box)/);
      if (v.source.startsWith('approx:')) expect(v.source).toMatch(/not a surveyed boundary/);
    }
  });

  test('no two edges cross (the polygon is simple)', () => {
    const P = SERVICE_AREA_POLYGON;
    const n = P.length;
    const orient = (a, b, c) => Math.sign((b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng));
    const crosses = (a, b, c, d) =>
      orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const adjacent = j === i + 1 || (i === 0 && j === n - 1);
        if (adjacent) continue;
        expect(crosses(P[i], P[(i + 1) % n], P[j], P[(j + 1) % n])).toBe(false);
      }
    }
  });

  test('cannot be changed at run time', () => {
    expect(Object.isFrozen(SERVICE_AREA_POLYGON)).toBe(true);
    expect(Object.isFrozen(SERVICE_AREA_POLYGON[0])).toBe(true);
    expect(Object.isFrozen(NMB_BOUNDS)).toBe(true);
  });

  test('NMB_BOUNDS is the polygon\'s outer box', () => {
    expect(NMB_BOUNDS).toEqual({ minLat: -34.03, maxLat: -33.76, minLng: 25.4230152, maxLng: 25.68 });
  });

  test('the Despatch edge is the 28 points of Despatch\'s own boundary, in order (FI-282)', () => {
    const despatch = SERVICE_AREA_POLYGON.filter((v) => v.source.startsWith('OSM way 1020410004'));
    expect(despatch).toHaveLength(28);
    expect(despatch.map((v) => Number(v.source.match(/ring point (\d+)/)[1])))
      .toEqual(Array.from({ length: 28 }, (_, i) => 35 + i));
  });
});

describe('inside the service area', () => {
  // [name, lat, lng, source]
  const INSIDE = [
    // The founder's seven points (re-checked against the named source).
    ['Bethelsdorp', -33.88333333, 25.5, 'Wikipedia "Bethelsdorp"'],
    ['Missionvale', -33.881, 25.549, 'founder brief; OSM Missionvale Care Centre way 1379649139 is -33.8776, 25.5494'],
    ['Gelvandale Stadium', -33.9142178, 25.5603772, 'OSM way 1541133658'],
    ['Ibhayi', -33.872, 25.571, 'Wikipedia "Ibhayi"'],
    ['Motherwell', -33.804, 25.58, 'Wikipedia "Motherwell, South Africa"'],
    ['Bluewater Bay', -33.8545509, 25.6259862, 'OSM node 30274143 (Wikipedia title redirects to Florida)'],
    ['St Georges Strand', -33.82361111, 25.65527778, 'Wikipedia "St Georges Strand"'],
    // The report that started this, and the places the founder had not verified.
    ['Fernglen', -33.9477778, 25.5475, 'OSM node 26155017'],
    ['Glenelg Road, Fernglen (centre)', -33.9531545, 25.5449951, 'OSM way 4431435'],
    // The street's bounding box runs from lng 25.5402222 to 25.5508398 and
    // lat -33.9548097 to -33.9516382; -33.9532 is its middle latitude.
    ['Glenelg Road, Fernglen (west end)', -33.9532, 25.5402222, 'OSM way 4431435 bounding box, west edge'],
    ['Glenelg Road, Fernglen (east end)', -33.9532, 25.5508398, 'OSM way 4431435 bounding box, east edge'],
    ['KwaDwesi', -33.84334, 25.5157, 'OSM node 262720895'],
    ['New KwaDwesi', -33.8353726, 25.5020805, 'OSM node 960403593'],
    ['Wells Estate', -33.8338305, 25.6497331, 'OSM way 47223334'],
    // The rest of the western city, all outside the old box.
    ['Joe Slovo', -33.82623, 25.50176, 'OSM node 960403587'],
    ['Booysen Park', -33.85951, 25.46878, 'OSM node 262719389'],
    ['Bloemendal Cemetery', -33.86811, 25.46913, 'OSM way 1025469010'],
    ['Chatty', -33.87264, 25.494, 'OSM node 2688711793'],
    ['Cleary Park', -33.89585, 25.52677, 'OSM node 2688711766'],
    ['Salt Lake', -33.89068, 25.53377, 'OSM node 2688711800'],
    ['Windvogel', -33.89785, 25.54004, 'OSM node 2688711787'],
    ['Helenvale', -33.90604, 25.54849, 'OSM node 2688711796'],
    ['Malabar', -33.9231, 25.53644, 'OSM node 35966809'],
    ['Westering', -33.93972, 25.52194, 'OSM node 35967688'],
    ['Framesby', -33.95153, 25.51844, 'OSM node 26315074'],
    ['Cotswold', -33.94375, 25.54872, 'OSM node 26315072'],
    ['Kabega Park Police Station', -33.94005, 25.4986, 'OSM node 453672763'],
    ['Rowallan Park', -33.93611, 25.46111, 'OSM node 262722063'],
    ['Sherwood', -33.95934, 25.47617, 'OSM node 129944739'],
    ['Theescombe halt', -33.96769, 25.48558, 'OSM node 14168698184'],
    ['Lorraine', -33.96806, 25.51444, 'OSM node 26315075'],
    ['Lovemore Heights', -33.99029, 25.53148, 'OSM node 26761261'],
    ['Mount Pleasant', -33.99861, 25.53694, 'OSM node 26659404'],
    ['Greenbushes', -33.919, 25.44302, 'OSM node 14201884150'],
    ['Kuyga Public Primary School', -33.92287, 25.44306, 'OSM way 1151187518'],
    // Inside before, still inside.
    ['Summerstrand', -33.99, 25.66167, 'OSM node 26151600'],
    ['Walmer', -33.97833, 25.5874, 'OSM node 21320911'],
    ['KwaZakhele', -33.87645, 25.57645, 'OSM node 30275281'],
    ['Redhouse', -33.83917, 25.56833, 'OSM node 30276744'],
    ['Swartkops', -33.86444, 25.60167, 'OSM node 30274173'],
    ['Amsterdamhoek', -33.85325, 25.6127, 'OSM way 314483017'],
    ['Markman Industrial Park', -33.79552, 25.63573, 'OSM way 86428741'],
    // FI-281: homes just north of Motherwell (Ward 56) that the first
    // polygon cut off. Building centres from Overpass.
    ['Ward 56 home, northernmost', -33.7666332, 25.5918999, 'OSM way 1487358766 (building)'],
    ['Ward 56 home, westernmost', -33.7698738, 25.5781981, 'OSM way 1487892465 (building)'],
    ['Ward 56 home, easternmost', -33.7697034, 25.592309, 'OSM way 1488822320 (building)'],
    // FI-282: the far ends of two streets on our side of Despatch, which the
    // first polygon left in a strip that was in neither.
    ['J. Ndwanya Drive, north end', -33.8158365, 25.485073, 'OSM node 6100976745 (way 650310669)'],
    ["Hlab'Ilawu Street, north end", -33.815871, 25.4842472, 'OSM node 6100976751 (way 650310671)'],
  ];

  test.each(INSIDE)('%s is inside', (name, lat, lng) => {
    expect(isWithinNelsonMandelaBay(lat, lng)).toBe(true);
  });

  test('the store (pickup) is inside', () => {
    expect(isWithinNelsonMandelaBay(FLASH_STORE_LOCATION.lat, FLASH_STORE_LOCATION.lng)).toBe(true);
  });

  test('numeric strings are accepted, as before', () => {
    expect(isWithinNelsonMandelaBay('-33.9477778', '25.5475')).toBe(true);
  });

  test('everything the old box covered is still covered, except the Coega corner', () => {
    // A grid over the old box (south -34.03, north -33.76, west 25.55,
    // east 25.68), kept off its edges. Only its north-east corner (north of
    // -33.7699753 and east of Motherwell, 25.6217171) is dropped, on purpose:
    // that is the Coega hamlet and Salnova (FI-281).
    let checked = 0;
    for (let lat = -34.0275; lat <= -33.7625; lat += 0.005) {
      for (let lng = 25.5525; lng <= 25.6775; lng += 0.005) {
        const coegaCorner = lat > -33.7705 && lng > 25.621;
        if (coegaCorner) continue;
        checked++;
        if (!isWithinNelsonMandelaBay(lat, lng)) throw new Error(`old-box point ${lat},${lng} is outside`);
      }
    }
    expect(checked).toBeGreaterThan(1300);
  });

  test('the Coega corner of the old box is out', () => {
    for (let lat = -33.7695; lat <= -33.7605; lat += 0.001) {
      for (let lng = 25.623; lng <= 25.679; lng += 0.004) {
        if (isWithinNelsonMandelaBay(lat, lng)) throw new Error(`Coega-corner point ${lat},${lng} is inside`);
      }
    }
  });
});

describe('outside the service area', () => {
  // [name, lat, lng, source]
  const OUTSIDE = [
    ['Kariega', -33.7678979, 25.3978174, 'OSM node 946025154'],
    ['KwaNobuhle (Kariega)', -33.808, 25.39455, 'OSM way 1020247683, centre'],
    ['Despatch', -33.798352, 25.4687529, 'OSM way 1020410004, centre'],
    // Inside Despatch, near the stretch where the edge now follows its
    // boundary (about 800 m in from it).
    ['Despatch, Holland Street', -33.8000557, 25.476398, 'OSM node 955982232 (way 81982734)'],
    ['Despatch, Church Street', -33.802244, 25.4712546, 'OSM node 955167864 (way 82084586)'],
    ['Coega hamlet (inside the old box)', -33.7602778, 25.6472222, 'OSM node 262704704'],
    ['Salnova (inside the old box)', -33.7661112, 25.6672221, 'OSM node 262715734'],
    ['Coega-area building (inside the old box)', -33.7604475, 25.6462952, 'OSM way 602668080 (building)'],
    ['Kragga Kamma Game Park', -33.98823, 25.45713, 'OSM way 414283439'],
    ['Greenbushes halt (farmland, west of the suburb)', -33.93541, 25.41987, 'OSM node 27244867'],
    ['Seaview', -34.01185, 25.35387, 'OSM node 26730447'],
    ['Colchester', -33.69083, 25.81944, 'OSM node 262704718'],
    ['Johannesburg', -26.2041, 28.0473, 'same point as driverPlanGate.test.js'],
  ];

  test.each(OUTSIDE)('%s is outside', (name, lat, lng) => {
    expect(isWithinNelsonMandelaBay(lat, lng)).toBe(false);
  });

  test('lat and lng swapped is outside', () => {
    expect(isWithinNelsonMandelaBay(25.5475, -33.9477778)).toBe(false);
  });

  test.each([
    ['null', null, null],
    ['undefined', undefined, undefined],
    ['empty strings', '', ''],
    ['text', 'abc', 'def'],
    ['NaN', NaN, NaN],
    ['Infinity', Infinity, -Infinity],
    ['0,0', 0, 0],
    ['one missing', -33.9477778, undefined],
  ])('%s is refused', (name, lat, lng) => {
    expect(isWithinNelsonMandelaBay(lat, lng)).toBe(false);
  });
});

describe('the refusal log line', () => {
  test('rounds to 2 decimals and says what was refused', () => {
    expect(formatServiceAreaRefusal(REFUSAL_KINDS.ORDER_DROPOFF, -33.9477778, 25.3954))
      .toBe('[ServiceArea] refused order dropoff ~-33.95,25.40');
    expect(formatServiceAreaRefusal(REFUSAL_KINDS.DRIVER_ONLINE, '-33.7678979', '25.3978174'))
      .toBe('[ServiceArea] refused driver go-online ~-33.77,25.40');
  });

  test.each([
    [null, null], [undefined, undefined], ['', ''], ['abc', 'x'], [NaN, 1], [-33.9, Infinity],
  ])('no usable point (%p, %p) is logged as such, never echoed', (lat, lng) => {
    expect(formatServiceAreaRefusal(REFUSAL_KINDS.ORDER_DROPOFF, lat, lng))
      .toBe('[ServiceArea] refused order dropoff (no valid coordinates)');
  });

  test('logServiceAreaRefusal writes exactly that one line', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logServiceAreaRefusal(REFUSAL_KINDS.DRIVER_ONLINE, -33.8, 25.4);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[ServiceArea] refused driver go-online ~-33.80,25.40');
    warn.mockRestore();
  });
});
