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
