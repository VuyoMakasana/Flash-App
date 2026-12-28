'use strict';

/**
 * tests/unit/storeGates.test.js -- partner stores Stage 0 PR 8.
 *
 * The SHAPE of the five-gate rule, with no database: that the fragment asks
 * for the right five things, that a draft agreement renders as a flat FALSE
 * rather than invalid SQL, that the test-window clause can only ever be
 * widened by a real UUID, and that nothing user-supplied can be inlined.
 *
 * What the gates DO against real rows is tests/integration/storeGates.test.js.
 */

jest.mock('../../src/config/database');

const storeGates = require('../../src/services/storeGates');
const storeAgreement = require('../../src/services/storeAgreement');

const STORE_A = '11111111-2222-3333-4444-555555555555';

describe('the five gates are all asked for', () => {
  // The agreement gate is FALSE while the shipped version is a draft, so the
  // other four are what is visible in the fragment today. Both states are
  // covered below.
  test('the fragment names a pin, a subaccount, products and the test-order mark', () => {
    const sql = storeGates.partnerStoreSellableSql('s');
    expect(sql).toMatch(/s\.lat IS NOT NULL AND s\.lng IS NOT NULL/);
    expect(sql).toMatch(/FROM store_subaccounts sa[\s\S]*sa\.is_active/);
    expect(sql).toMatch(/FROM flash_inventory fi[\s\S]*>= 3/);
    expect(sql).toMatch(/action_type = 'store_test_order_verified'/);
  });

  test('the product count excludes inactive and coming-soon items', () => {
    const sql = storeGates.gateSql.products('s');
    expect(sql).toMatch(/fi\.is_active = true/);
    expect(sql).toMatch(/NOT COALESCE\(\(to_jsonb\(fi\) ->> 'coming_soon'\)/);
  });

  test('three is the number, and it comes from one constant', () => {
    expect(storeGates.MIN_ACTIVE_PRODUCTS).toBe(3);
    expect(storeGates.gateSql.products('s')).toContain(`>= ${storeGates.MIN_ACTIVE_PRODUCTS}`);
  });
});

describe('the agreement gate while the current version is a draft', () => {
  test('renders as a flat FALSE, not as an empty IN-list', () => {
    // An empty IN () is a syntax error. This is the case that would take the
    // whole catalog down if it were got wrong, so it is pinned explicitly.
    expect(storeAgreement.acceptableVersions()).toEqual([]);
    expect(storeGates.gateSql.agreement('s', { now: Date.now() })).toBe('FALSE');
    expect(storeGates.partnerStoreSellableSql('s')).toContain('FALSE');
    expect(storeGates.partnerStoreSellableSql('s')).not.toMatch(/IN \(\)/);
  });
});

describe('the test-window clause', () => {
  test('is FALSE for an anonymous reader', () => {
    expect(storeGates.testWindowSql('s', null)).toBe('FALSE');
    expect(storeGates.testWindowSql('s', undefined)).toBe('FALSE');
  });

  test('is FALSE for anything that is not a UUID -- including an injection attempt', () => {
    for (const bad of ["' OR '1'='1", '1; DROP TABLE stores', 'not-a-uuid', '', 42, {}]) {
      expect(storeGates.testWindowSql('s', bad)).toBe('FALSE');
    }
  });

  test('a real UUID is inlined, and expiry is judged in SQL against now()', () => {
    const sql = storeGates.testWindowSql('s', STORE_A);
    expect(sql).toContain(`'${STORE_A}'`);
    // The founder's condition 3: the cached boolean may only short-circuit.
    expect(sql).toMatch(/\(w\.metadata ->> 'expires_at'\)::timestamptz > now\(\)/);
    // A window closed by hand stops counting too.
    expect(sql).toMatch(/action_type = 'store_test_window_closed'/);
  });

  test('the window can only ever substitute for gate 5, never for the other four', () => {
    const withWindow = storeGates.partnerStoreSellableSql('s', { viewerId: STORE_A });
    // The four owner gates are ANDed outside the OR.
    expect(withWindow).toMatch(/s\.lat IS NOT NULL[\s\S]*AND \(EXISTS[\s\S]*store_test_order_verified[\s\S]*OR EXISTS/);
    // And the OR contains only the mark and the window.
    expect(withWindow.match(/OR EXISTS/g)).toHaveLength(1);
  });

  test('with no window open anywhere, the clause is left out entirely', () => {
    const sql = storeGates.partnerStoreSellableSql('s', { viewerId: STORE_A, testWindows: false });
    expect(sql).not.toContain('store_test_window_opened');
    expect(sql).toContain('store_test_order_verified');
  });
});

describe('what may be inlined', () => {
  test('safeUuid accepts a UUID and lower-cases it, and rejects everything else', () => {
    expect(storeGates.safeUuid(STORE_A.toUpperCase())).toBe(STORE_A);
    expect(storeGates.safeUuid("x' OR 1=1 --")).toBeNull();
    expect(storeGates.safeUuid(null)).toBeNull();
  });
});

describe('the plain words the admin guard and the portal use', () => {
  test('every gate key has a label', () => {
    for (const key of storeGates.GATE_KEYS) {
      expect(typeof storeGates.GATE_LABELS[key]).toBe('string');
      expect(storeGates.GATE_LABELS[key].length).toBeGreaterThan(0);
    }
  });

  test('describeMissing reads as a sentence, not as column names', () => {
    expect(storeGates.describeMissing(['payout', 'products']))
      .toBe('where you get paid, at least 3 items for sale');
  });

  test('the five keys are the five gates, in the order the owner meets them', () => {
    expect(storeGates.GATE_KEYS).toEqual(
      ['location', 'payout', 'agreement', 'products', 'test_order'],
    );
  });
});
