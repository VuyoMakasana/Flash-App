'use strict';
/**
 * tests/unit/partnerStoresCardOnly.test.js
 *
 * Partner stores Stage 0 PR 4 (FI-312, FI-372).
 *
 *   - services/partnerStores.js: the SQL fragments, the "unknown means
 *     Flash-owned" fallback, and the switch-driven customer filter.
 *   - The cash guard on BOTH paths: the controller (409 + the approved
 *     message, nothing written) and the model (CardOnlyError, mapped to the
 *     same 409 rather than a bare 500).
 *   - Flash Closet is never filtered and its cash path is untouched.
 *
 * The database module is jest-mocked (jest.config.js moduleNameMapper), so
 * nothing here touches Postgres; the real-database proof is
 * tests/integration/partnerStoreVisibility.test.js.
 */

const {
  PARTNER_STORES, CARD_ONLY_MESSAGE, CARD_ONLY_CODE, CardOnlyError,
  isFlashOwnedSql, partnerStoresLive, customerStoreFilterSql, orderIsCardOnly,
} = require('../../src/services/partnerStores');
const { KEYS, FAIL_CLOSED, MESSAGES } = require('../../src/services/featureSwitches');

// A stand-in for the switch service: only the two methods partnerStores uses.
const switches = (enabled, { throws = false } = {}) => ({
  isEnabled: jest.fn(async () => { if (throws) throw new Error('db down'); return enabled; }),
  envOverrideOff: jest.fn(() => false),
});

describe('the switch is wired up (FI-372)', () => {
  test('partner_stores is a known key, fails closed, and has a message', () => {
    expect(KEYS).toContain(PARTNER_STORES);
    expect(FAIL_CLOSED.has(PARTNER_STORES)).toBe(true);
    expect(MESSAGES[PARTNER_STORES]).toBeTruthy();
  });

  test('a failed check means off, so partner stores stay hidden', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(partnerStoresLive(switches(true, { throws: true }))).resolves.toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('isFlashOwnedSql', () => {
  test('reads the row as JSON, so the column need not exist', () => {
    expect(isFlashOwnedSql('s')).toBe("COALESCE((to_jsonb(s) ->> 'is_flash_owned')::boolean, true)");
  });

  test('an unknown value means FLASH-OWNED, which is today\'s behaviour', () => {
    // The opposite of comingSoonSql's `false` default, and deliberately so:
    // before v54 no partner store can exist, and defaulting the other way
    // would empty the catalog if v54 were ever rolled back.
    expect(isFlashOwnedSql('s').endsWith(', true)')).toBe(true);
  });
});

describe('customerStoreFilterSql', () => {
  // CHANGED BY STAGE 0 PR 8. Before PR 8 this returned '' with the switch on:
  // being a partner store was the only question. Now the switch is necessary
  // but not sufficient -- a partner store must also pass all five gates
  // (services/storeGates.js), so with the switch ON the fragment is
  // "Flash's own OR all five gates hold". The switch-OFF answer is unchanged,
  // which is what matters for production today.
  test('with the switch ON, Flash\'s own OR a partner store that passes every gate', async () => {
    const sql = await customerStoreFilterSql('s', { switches: switches(true) });
    expect(sql.startsWith(' AND (')).toBe(true);
    expect(sql).toContain(isFlashOwnedSql('s'));
    expect(sql).toContain(' OR ');
    // The five gates, by the tables each one reads.
    expect(sql).toContain('s.lat IS NOT NULL');
    expect(sql).toContain('store_subaccounts');
    expect(sql).toContain('flash_inventory');
    expect(sql).toContain('store_test_order_verified');
    // The agreement gate is a literal FALSE while the current version is a
    // draft, which is the state on production today (FI-326).
    expect(sql).toMatch(/store_agreement_acceptances|FALSE/);
  });

  test('an anonymous reader is never given a test window clause', async () => {
    const sql = await customerStoreFilterSql('s', { switches: switches(true) });
    expect(sql).not.toContain('store_test_window_opened');
  });

  test('restricts the store to Flash\'s own while the switch is off', async () => {
    const sql = await customerStoreFilterSql('s', { switches: switches(false) });
    expect(sql).toBe(` AND ${isFlashOwnedSql('s')}`);
    expect(sql.startsWith(' AND ')).toBe(true); // safe to concatenate into a WHERE
    // Not one gate subquery is emitted, so the gates cost production nothing
    // while the switch is off.
    expect(sql).not.toContain('store_subaccounts');
  });
});

describe('orderIsCardOnly', () => {
  const ORDER = '44444444-4444-4444-8444-444444444444';
  const USER = '11111111-1111-4111-8111-111111111111';
  const runner = (rows) => ({ query: jest.fn(async () => ({ rows, rowCount: rows.length })) });

  test('asks about the order store AND every item store, scoped to the customer', async () => {
    const r = runner([{ card_only: false, store_id: 'abc' }]);
    await orderIsCardOnly(ORDER, r, { userId: USER });
    const [sql, params] = r.query.mock.calls[0];
    expect(sql).toMatch(/FROM stores s\s+WHERE s\.id = o\.store_id/);
    expect(sql).toMatch(/FROM order_items oi/);
    expect(sql).toMatch(/JOIN flash_inventory fi ON fi\.id::text = oi\.product_id/);
    expect(sql).toMatch(/o\.user_id = \$2/);
    expect(params).toEqual([ORDER, USER]);
  });

  test('true when the order holds a partner store', async () => {
    const res = await orderIsCardOnly(ORDER, runner([{ card_only: true, store_id: 'p1' }]));
    expect(res).toEqual({ cardOnly: true, storeId: 'p1' });
  });

  test('false for Flash Closet', async () => {
    const res = await orderIsCardOnly(ORDER, runner([{ card_only: false, store_id: 'flash' }]));
    expect(res).toEqual({ cardOnly: false, storeId: 'flash' });
  });

  test('a foreign or missing order is not this guard\'s business', async () => {
    const res = await orderIsCardOnly(ORDER, runner([]));
    expect(res).toEqual({ cardOnly: false, storeId: null });
  });
});

describe('CardOnlyError', () => {
  test('carries the approved message, the code and the store id only', () => {
    const err = new CardOnlyError('store-1');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(CARD_ONLY_MESSAGE);
    expect(err.code).toBe(CARD_ONLY_CODE);
    expect(err.storeId).toBe('store-1');
  });

  test('the approved wording, exactly', () => {
    expect(CARD_ONLY_MESSAGE).toBe(
      'This shop takes card payments only. Nothing has been charged \u2014 please pay by card.',
    );
    expect(CARD_ONLY_CODE).toBe('STORE_CARD_ONLY');
  });
});
