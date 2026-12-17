'use strict';
/**
 * Cap drop: the backend ships before v47 is applied (PROD_MIGRATIONS rule 5).
 * hasProductPhotosColumn answers from the catalog, caches for a minute, and a
 * failed check is "not applied" for readers but an error for writers.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const { hasProductPhotosColumn, resetInventorySchemaCache, CACHE_MS } = require('../../src/services/inventorySchema');

beforeEach(() => {
  jest.clearAllMocks();
  resetInventorySchemaCache();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => console.warn.mockRestore());

test('reads pg_attribute (never information_schema)', async () => {
  pool.query.mockResolvedValue({ rows: [{ n: 1 }] });
  await expect(hasProductPhotosColumn()).resolves.toBe(true);
  const [sql] = pool.query.mock.calls[0];
  expect(sql).toMatch(/pg_attribute/);
  expect(sql).toMatch(/image_urls/);
  expect(sql).not.toMatch(/information_schema/);
});

test('column missing: false', async () => {
  pool.query.mockResolvedValue({ rows: [{ n: 0 }] });
  await expect(hasProductPhotosColumn()).resolves.toBe(false);
});

test('the answer is cached for a minute, then checked again', async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ n: 0 }] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });
  const t0 = 1_000_000;
  expect(await hasProductPhotosColumn({ now: t0 })).toBe(false);
  expect(await hasProductPhotosColumn({ now: t0 + CACHE_MS - 1 })).toBe(false);
  expect(pool.query).toHaveBeenCalledTimes(1);
  expect(await hasProductPhotosColumn({ now: t0 + CACHE_MS })).toBe(true);
});

test('a failed check: readers get false, writers get the error, nothing is cached', async () => {
  pool.query.mockRejectedValueOnce(new Error('db down')).mockRejectedValueOnce(new Error('db down'));
  await expect(hasProductPhotosColumn()).resolves.toBe(false);
  await expect(hasProductPhotosColumn({ throwOnError: true })).rejects.toThrow('db down');
  pool.query.mockResolvedValueOnce({ rows: [{ n: 1 }] });
  await expect(hasProductPhotosColumn()).resolves.toBe(true);
});

describe('cap drop review: v47 rolled back while "applied" is still cached', () => {
  const Inventory = require('../../src/models/Inventory');

  test('the catalog reads again without image_urls instead of failing', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ n: 1 }] }) // cached as applied
      .mockRejectedValueOnce(Object.assign(new Error('column "image_urls" does not exist'), { code: '42703' }))
      .mockResolvedValueOnce({ rows: [{ id: 'p1' }] });
    await expect(Inventory.getProducts(null, 1, 20)).resolves.toEqual([{ id: 'p1' }]);
    const sqls = pool.query.mock.calls.map(([q]) => String(q));
    expect(sqls[1]).toMatch(/image_urls/);
    expect(sqls[2]).not.toMatch(/image_urls/);
    // The cached answer was dropped: the next read checks the catalog again.
    pool.query.mockResolvedValueOnce({ rows: [{ n: 0 }] }).mockResolvedValueOnce({ rows: [] });
    await Inventory.getProduct('p1');
    expect(String(pool.query.mock.calls[3][0])).toMatch(/pg_attribute/);
  });

  test('any other error still fails', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { code: '57014' }));
    await expect(Inventory.getProduct('p1')).rejects.toThrow('boom');
  });
});

test('fresh: true skips the cached answer', async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ n: 0 }] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });
  expect(await hasProductPhotosColumn()).toBe(false);
  expect(await hasProductPhotosColumn({ fresh: true })).toBe(true);
  expect(pool.query).toHaveBeenCalledTimes(2);
});

// Coming-soon products (v49): the same check, with its own cache.
describe('hasComingSoonColumn (v49)', () => {
  const { hasComingSoonColumn, comingSoonSql } = require('../../src/services/inventorySchema');

  test('reads pg_attribute for coming_soon', async () => {
    pool.query.mockResolvedValue({ rows: [{ n: 1 }] });
    await expect(hasComingSoonColumn()).resolves.toBe(true);
    const [sql] = pool.query.mock.calls[0];
    expect(sql).toMatch(/pg_attribute/);
    expect(sql).toMatch(/'coming_soon'/);
    expect(sql).not.toMatch(/information_schema/);
  });

  test('cached separately from the v47 answer', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ n: 1 }] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });
    const t0 = 2_000_000;
    expect(await hasProductPhotosColumn({ now: t0 })).toBe(true);
    expect(await hasComingSoonColumn({ now: t0 })).toBe(false);
    expect(await hasComingSoonColumn({ now: t0 + 1 })).toBe(false);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  test('fresh: true skips the cache (every write asks)', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ n: 1 }] }).mockResolvedValueOnce({ rows: [{ n: 0 }] });
    expect(await hasComingSoonColumn()).toBe(true);
    expect(await hasComingSoonColumn({ fresh: true })).toBe(false);
  });

  test('a failed check: readers get false, writers get the error, nothing cached', async () => {
    pool.query.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ rows: [{ n: 1 }] });
    expect(await hasComingSoonColumn()).toBe(false);
    await expect(hasComingSoonColumn({ throwOnError: true })).rejects.toThrow('down');
    expect(await hasComingSoonColumn()).toBe(true);
  });

  test('resetInventorySchemaCache forgets it too', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ n: 0 }] }).mockResolvedValueOnce({ rows: [{ n: 1 }] });
    expect(await hasComingSoonColumn()).toBe(false);
    resetInventorySchemaCache();
    expect(await hasComingSoonColumn()).toBe(true);
  });

  test('comingSoonSql reads the row as JSON, so it works with or without the column', () => {
    expect(comingSoonSql('fi')).toBe("COALESCE((to_jsonb(fi) ->> 'coming_soon')::boolean, false)");
  });
});
