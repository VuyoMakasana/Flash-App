'use strict';

const {
  formatRand, formatPercent, formatDay, formatLongDay, formatDayRange,
} = require('../../src/utils/format');

describe('utils/format', () => {
  test('rand: thousands spaced, always two decimals', () => {
    expect(formatRand(3480)).toBe('R3 480.00');
    expect(formatRand('1234567.5')).toBe('R1 234 567.50');
    expect(formatRand(null)).toBe('R0.00');
  });

  test('percent: a half percent survives, float noise does not', () => {
    expect(formatPercent(0.1)).toBe('10%');
    expect(formatPercent('0.125')).toBe('12.5%');
    expect(formatPercent(0.07)).toBe('7%');
  });

  test('days, from a date key', () => {
    expect(formatDay('2027-01-02')).toBe('2 January');
    expect(formatLongDay('2026-12-28')).toBe('Monday 28 December');
    expect(formatLongDay('2027-01-03')).toBe('Sunday 3 January');
    expect(() => formatDay('not-a-date')).toThrow('not a date key');
  });

  test('a range names the month once, unless it changes', () => {
    expect(formatDayRange('2026-12-07', '2026-12-13')).toBe('7\u201313 December');
    expect(formatDayRange('2026-12-28', '2027-01-03')).toBe('28 December \u2013 3 January');
  });
});
