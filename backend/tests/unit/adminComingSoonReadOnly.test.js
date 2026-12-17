'use strict';
/**
 * tests/unit/adminComingSoonReadOnly.test.js
 *
 * Coming-soon products, founder decision D5 (2026-12-17): the admin panel
 * shows flash_inventory.coming_soon but can NEVER change it. Only the store
 * portal's PATCH /api/store-inventory/:id/coming-soon switches it, because
 * that endpoint refuses while the product is in an unpaid order; an admin
 * write would skip that check (and could let a coming-soon item be paid for).
 *
 * Proven on the real resource config from buildResources: the field is not in
 * any form, and the real edit and create hook chains drop it from whatever a
 * form (or a hand-made request) posts, so the UPDATE / INSERT AdminJS builds
 * never names the column.
 */
const knex = require('knex')({ client: 'pg' });
const {
  buildResources,
  INVENTORY_FIELDS_NOT_EDITABLE,
  INVENTORY_FIELDS_NOT_SETTABLE_ON_CREATE,
} = require('../../src/adminPanel');

const fakeDb = { table: (tableName) => ({ tableName, properties: [] }) };
const inventory = buildResources(fakeDb).find((r) => r.resource.tableName === 'flash_inventory');

// Runs an action's real `before` hooks in order, exactly as AdminJS does.
async function runBefore(action, payload) {
  let request = { method: 'post', payload: { ...payload } };
  for (const hook of inventory.options.actions[action].before) {
    request = await hook(request, { currentAdmin: { id: 'admin-1' } });
  }
  return request.payload;
}

// What an admin (or a hand-made POST) could send, including the flag.
const POSTED = {
  product_name: 'Linen dress',
  category: 'Dresses',
  price: '450',
  cost_price: '',
  sizes: '["S","M"]',
  stock_by_size: '{"S":2,"M":0}',
  coming_soon: 'true',
};

describe('D5: coming_soon is read-only in the admin panel', () => {
  test('it is shown in the list and on the product page, but never in a form', () => {
    expect(inventory.options.properties.coming_soon.isVisible).toEqual({ list: true, show: true, edit: false, filter: true });
    expect(inventory.options.listProperties).toContain('coming_soon');
  });

  test('both write actions drop it', () => {
    expect(INVENTORY_FIELDS_NOT_EDITABLE).toEqual(expect.arrayContaining(['is_active', 'coming_soon']));
    expect(INVENTORY_FIELDS_NOT_SETTABLE_ON_CREATE).toEqual(['coming_soon']);
  });

  test.each(['true', 'false', true, false])('edit: coming_soon=%p is dropped; the other fields still save', async (value) => {
    const out = await runBefore('edit', { ...POSTED, coming_soon: value });
    expect(out).not.toHaveProperty('coming_soon');
    expect(out.product_name).toBe('Linen dress');
    const sql = knex('flash_inventory').update(out).where('id', 'x').toString();
    expect(sql).not.toMatch(/coming_soon/);
    expect(sql).toMatch(/"product_name" = 'Linen dress'/);
  });

  test('create: coming_soon is dropped, so a new admin product is always available (the column default)', async () => {
    const out = await runBefore('new', POSTED);
    expect(out).not.toHaveProperty('coming_soon');
    const sql = knex('flash_inventory').insert(out).toString();
    expect(sql).not.toMatch(/coming_soon/);
  });

  test('the admin panel has no other action that could set it', () => {
    const actions = Object.keys(inventory.options.actions);
    expect(actions.sort()).toEqual(['bulkDelete', 'deactivateProduct', 'delete', 'edit', 'list', 'new', 'show'].sort());
    expect(inventory.options.actions.delete.isAccessible).toBe(false);
    expect(inventory.options.actions.bulkDelete.isAccessible).toBe(false);
  });
});
