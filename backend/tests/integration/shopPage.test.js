'use strict';
/**
 * tests/integration/shopPage.test.js -- partner stores Stage 0 PR 12.
 *
 * The two backend additions behind the customer app's shop page, against a
 * REAL local Postgres, because both are SQL and a mock would prove nothing:
 *
 *   1. the per-product `store` object -- which shop sells this, and ONLY the
 *      three fields a customer needs to recognise it;
 *   2. `?storeId=` -- one shop's products, and the proof that it NARROWS ONLY.
 *
 * The second one is the part that could do harm if it were wrong. A filter
 * that was ORed, or applied instead of the visibility rule rather than on top
 * of it, would turn a shop page into a way to read a hidden shop's catalog by
 * guessing its id. So two of these tests ask for a hidden shop BY ID and
 * assert an empty list, with that shop's products provably present in the
 * table at the time.
 *
 * Every row is tagged and deleted in afterAll. Skipped when DATABASE_URL is
 * not set (tests/setup/testEnv.js refuses anything that is not local).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('Stage 0 PR 12: the shop page\'s two backend additions', () => {
  let pool;
  let Inventory;
  let Store;
  const tag = `shop-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const stores = {};
  const products = {};

  const idsOf = (rows) => rows.map((r) => r.id);

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Inventory = require('../../src/models/Inventory');
    Store = require('../../src/models/Store');

    // Two live Flash-owned shops and one suspended one. Flash-owned because
    // `partner_stores` is off, which is production's state: a partner store's
    // products are absent from the catalog for a different reason, which
    // tests/integration/partnerStoreVisibility.test.js already covers. This
    // file is about the storeId filter, so its shops must be visible ones.
    const cases = {
      alpha: { status: 'approved', is_active: true },
      beta: { status: 'approved', is_active: true },
      hidden: { status: 'suspended', is_active: true },
    };
    for (const [key, s] of Object.entries(cases)) {
      const r = await pool.query(
        `INSERT INTO stores (name, status, is_active, is_flash_owned, lat, lng,
                             logo_url, banner_url, description, address,
                             owner_name, owner_email, owner_phone)
         VALUES ($1, $2, $3, true, -33.884221, 25.5853185,
                 $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          `${tag}-${key}`, s.status, s.is_active,
          `https://img.invalid/${key}-logo.png`,
          `https://img.invalid/${key}-banner.png`,
          `${key} sells things`,
          `${key} street, Gqeberha`,
          `${key} owner`, `${tag}-${key}@flash.invalid`, '0800000000',
        ],
      );
      stores[key] = r.rows[0].id;
      const p = await pool.query(
        `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
         VALUES ($1, $2, 50.00, '["M"]', '{"M": 5}', $3, true) RETURNING id`,
        [`${tag}-${key}-tee`, tag, stores[key]],
      );
      products[key] = p.rows[0].id;
    }

    // A second product for alpha, so "one shop's products" is a real subset
    // of more than one row rather than a coincidence of ordering.
    const extra = await pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, is_active)
       VALUES ($1, $2, 75.00, '["L"]', '{"L": 2}', $3, true) RETURNING id`,
      [`${tag}-alpha-cap`, tag, stores.alpha],
    );
    products.alphaCap = extra.rows[0].id;
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM stores WHERE name LIKE $1', [`${tag}-%`]);
    await pool.end();
  });

  // ---------------------------------------------------------------- the filter

  test('?storeId= returns that shop\'s products, and only that shop\'s', async () => {
    const alpha = await Inventory.getProducts(tag, 1, 100, { storeId: stores.alpha });
    expect(idsOf(alpha).sort()).toEqual([products.alpha, products.alphaCap].sort());

    const beta = await Inventory.getProducts(tag, 1, 100, { storeId: stores.beta });
    expect(idsOf(beta)).toEqual([products.beta]);
  });

  test('without it, the unfiltered list is unchanged: both live shops, never the suspended one', async () => {
    const all = await Inventory.getProducts(tag, 1, 100);
    expect(idsOf(all).sort()).toEqual([products.alpha, products.alphaCap, products.beta].sort());
    expect(idsOf(all)).not.toContain(products.hidden);
  });

  test('IT NARROWS ONLY: asking for a suspended shop by id returns nothing, though its product is in the table', async () => {
    // The row really is there -- so an empty answer is the filter refusing,
    // not the fixture having failed to create anything.
    const present = await pool.query('SELECT 1 FROM flash_inventory WHERE id = $1', [products.hidden]);
    expect(present.rows).toHaveLength(1);

    const hidden = await Inventory.getProducts(tag, 1, 100, { storeId: stores.hidden });
    expect(hidden).toEqual([]);
  });

  test('a storeId no shop has returns nothing rather than everything', async () => {
    const nobody = await Inventory.getProducts(tag, 1, 100, { storeId: crypto.randomUUID() });
    expect(nobody).toEqual([]);
  });

  test('the category and storeId filters combine, and their placeholders do not collide', async () => {
    // Both optional filters take a bound parameter. If their numbering ever
    // drifted, this is where it would show: the category would be compared
    // against the store id, or the other way round, and both would be empty.
    const both = await Inventory.getProducts(tag, 1, 100, { storeId: stores.alpha });
    expect(idsOf(both).sort()).toEqual([products.alpha, products.alphaCap].sort());

    const wrongCategory = await Inventory.getProducts(`${tag}-nope`, 1, 100, { storeId: stores.alpha });
    expect(wrongCategory).toEqual([]);
  });

  // ------------------------------------------------------------ the store object

  test('every product carries its shop: id, name and logo, and nothing else', async () => {
    const [row] = await Inventory.getProducts(tag, 1, 100, { storeId: stores.beta });
    expect(row.store).toEqual({
      id: stores.beta,
      name: `${tag}-beta`,
      logo_url: 'https://img.invalid/beta-logo.png',
    });
    // Exactly three keys. The shop's address and the owner's name, email and
    // phone are all on the row this subquery reads, and a customer must never
    // receive any of them -- a small shop's address may be someone's home.
    expect(Object.keys(row.store).sort()).toEqual(['id', 'logo_url', 'name']);
  });

  test('the single-product read carries it too, for the product page\'s "Sold by"', async () => {
    const product = await Inventory.getProduct(products.alphaCap);
    expect(product.store).toEqual({
      id: stores.alpha,
      name: `${tag}-alpha`,
      logo_url: 'https://img.invalid/alpha-logo.png',
    });
  });

  test('THE PAYLOAD LEAKS NOTHING: no owner contact, no address, on any product', async () => {
    const { toPublicProduct } = require('../../src/utils/productCatalog');
    const rows = await Inventory.getProducts(tag, 1, 100);
    const payload = JSON.stringify(rows.map(toPublicProduct));

    // The owner's details were deliberately written into every store above,
    // so each of these is a value that really exists on the row behind the
    // subquery and really would appear if the allowlist were widened.
    for (const forbidden of ['owner', '@flash.invalid', '0800000000', 'street, Gqeberha', 'banner']) {
      expect(payload).not.toContain(forbidden);
    }
    // And the thing it SHOULD carry is there, so this cannot pass by
    // looking at an empty list.
    expect(payload).toContain(`${tag}-alpha`);
  });

  test('every product HAS a shop by construction: store_id is NOT NULL, defaulted to Flash Closet', async () => {
    // Checked rather than assumed, because it is what makes the `store`
    // object dependable for the card: there is no such thing as a product
    // row without a shop, so the pill is never blank for a real product.
    const col = await pool.query(
      `SELECT is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'flash_inventory' AND column_name = 'store_id'`,
    );
    expect(col.rows[0].is_nullable).toBe('NO');
    expect(col.rows[0].column_default).toContain('::uuid');

    // And the constraint is real, not just declared.
    await expect(pool.query(
      `INSERT INTO flash_inventory (product_name, category, price, store_id, is_active)
       VALUES ($1, $2, 10.00, NULL, true)`,
      [`${tag}-orphan`, tag],
    )).rejects.toThrow(/not-null constraint/);
  });

  test('store is null, not missing, for a read that does not select it -- which is what the Feed does', async () => {
    // models/Feed.js embeds products through the same toPublicProduct, from
    // its own query, which does not select the subquery. Those products
    // therefore report store: null -- correct, and harmless, because the
    // POST already names the shop (Feed.toCustomerPost's own `store`).
    // Reaching the shop from the Feed is FI-398, deliberately not this PR.
    const { toPublicProduct } = require('../../src/utils/productCatalog');
    const shaped = toPublicProduct({ id: 'x', product_name: 'Tee', sizes: [] });
    expect(shaped.store).toBeNull();
    expect('store' in shaped).toBe(true);
  });

  // ------------------------------------------- the shop page's own store read

  test('the shop page needs no new endpoint: findPublicById already answers it, and hides a suspended shop', async () => {
    const shop = await Store.findPublicById(stores.alpha);
    expect(shop).toMatchObject({
      id: stores.alpha,
      name: `${tag}-alpha`,
      description: 'alpha sells things',
      logo_url: 'https://img.invalid/alpha-logo.png',
      banner_url: 'https://img.invalid/alpha-banner.png',
    });
    // It carries the address (the storefront's own existing contract) but
    // never the owner's details.
    expect(Object.keys(shop).sort()).toEqual(
      ['address', 'banner_url', 'description', 'id', 'logo_url', 'name'],
    );

    expect(await Store.findPublicById(stores.hidden)).toBeNull();
  });
});
