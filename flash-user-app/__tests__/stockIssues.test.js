/**
 * Cap drop: checkout's per-line stock answer becomes a mark on each cart line
 * with a clear reason, never a generic error.
 */
import {
  isStockError, issuesFromError, issueText, issueSummary, issueKey,
  issuesAfterQuantityChange, issuesForCart,
} from '../services/stockIssues';

const CAP = { productId: 'cap', name: 'FLASH CORE', size: 'One Size', quantity: 2 };
const TEE = { productId: 'tee', name: 'Tee', size: 'M', quantity: 1 };

function stockError(items, code = 'OUT_OF_STOCK') {
  return Object.assign(new Error('x'), { code, items });
}

test('only OUT_OF_STOCK / ITEM_UNAVAILABLE with items count as a stock answer', () => {
  expect(isStockError(stockError([{ productId: 'cap', size: 'One Size', reason: 'sold_out' }]))).toBe(true);
  expect(isStockError(stockError([{ productId: 'cap', reason: 'unavailable' }], 'ITEM_UNAVAILABLE'))).toBe(true);
  expect(isStockError(stockError([]))).toBe(false);
  expect(isStockError(new Error('Request timed out'))).toBe(false);
  expect(isStockError(null)).toBe(false);
});

test('each refused line gets its reason, and a count only when the server gave one', () => {
  const issues = issuesFromError(stockError([
    { productId: 'cap', size: 'One Size', requested: 2, available: 1, reason: 'not_enough' },
    { productId: 'tee', size: 'M', requested: 1, reason: 'sold_out' },
  ]));
  expect(issues).toEqual({
    [issueKey('cap', 'One Size')]: { reason: 'not_enough', available: 1 },
    [issueKey('tee', 'M')]: { reason: 'sold_out', available: null },
  });
});

test.each([
  [{ reason: 'sold_out', available: null }, 'Sold out'],
  [{ reason: 'not_enough', available: 2 }, 'Only 2 left'],
  [{ reason: 'not_enough', available: null }, 'Not enough left for this quantity'],
  [{ reason: 'unavailable', available: null }, 'No longer available'],
])('%j reads "%s"', (issue, text) => {
  expect(issueText(issue)).toBe(text);
});

test('the checkout summary names each refused item', () => {
  const issues = { [issueKey('cap', 'One Size')]: { reason: 'not_enough', available: 1 } };
  expect(issueSummary([CAP, TEE], issues)).toBe('FLASH CORE (One Size): Only 1 left');
});

test('lowering to what is left clears the mark; still too many keeps it; sold out stays until removed', () => {
  const issues = {
    [issueKey('cap', 'One Size')]: { reason: 'not_enough', available: 1 },
    [issueKey('tee', 'M')]: { reason: 'sold_out', available: null },
  };
  expect(issuesAfterQuantityChange(issues, 'cap', 'One Size', 2)).toBe(issues);
  expect(issuesAfterQuantityChange(issues, 'cap', 'One Size', 1)).toEqual({ [issueKey('tee', 'M')]: issues[issueKey('tee', 'M')] });
  expect(issuesAfterQuantityChange(issues, 'tee', 'M', 1)).toBe(issues);
});

test('a removed line takes its mark with it', () => {
  const issues = { [issueKey('cap', 'One Size')]: { reason: 'sold_out', available: null } };
  expect(issuesForCart(issues, [TEE])).toEqual({});
  expect(issuesForCart(issues, [CAP])).toEqual(issues);
});
