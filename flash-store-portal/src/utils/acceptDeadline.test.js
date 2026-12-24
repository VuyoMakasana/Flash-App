import { describe, test, expect } from 'vitest';
import { acceptDeadlineState, formatAcceptByClock, ACCEPT_WINDOW_MS } from './acceptDeadline';

/**
 * src/utils/acceptDeadline.test.js
 *
 * FI-313 — the accept-by countdown on a pending order.
 *
 * The backend cancels and refunds an order left pending_store_acceptance for
 * more than 15 minutes, measured from orders.updated_at. The window shown here
 * is deliberately the conservative 15 (the cron's cadence means the real life
 * of an order is 15-30 minutes), so the countdown can only under-promise.
 */

const START = '2026-12-23T10:00:00.000Z';
const startMs = new Date(START).getTime();

describe('acceptDeadlineState', () => {
  test('the window is 15 minutes from updated_at', () => {
    expect(ACCEPT_WINDOW_MS).toBe(15 * 60 * 1000);
    const state = acceptDeadlineState(START, startMs);
    expect(state.deadline.toISOString()).toBe('2026-12-23T10:15:00.000Z');
  });

  test('fresh order: not urgent, full window left', () => {
    const state = acceptDeadlineState(START, startMs);
    expect(state.overdue).toBe(false);
    expect(state.urgent).toBe(false);
    expect(state.label).toBe('15 min left');
  });

  test('turns urgent at 5 minutes left, not before', () => {
    expect(acceptDeadlineState(START, startMs + 9 * 60_000).urgent).toBe(false);
    expect(acceptDeadlineState(START, startMs + 10 * 60_000).urgent).toBe(true);
  });

  test('minutes are rounded up, so a store is never told to give up early', () => {
    // 90 seconds left reads as 2, never 1 or 0.
    expect(acceptDeadlineState(START, startMs + 13 * 60_000 + 30_000).label).toBe('2 min left');
    // 1 second left still reads as a minute, not "Overdue".
    const nearlyOut = acceptDeadlineState(START, startMs + 15 * 60_000 - 1000);
    expect(nearlyOut.overdue).toBe(false);
    expect(nearlyOut.label).toBe('1 min left');
  });

  test('exactly at the deadline, and past it, is Overdue', () => {
    for (const offset of [15 * 60_000, 15 * 60_000 + 1, 40 * 60_000]) {
      const state = acceptDeadlineState(START, startMs + offset);
      expect(state.overdue).toBe(true);
      expect(state.urgent).toBe(true);
      expect(state.label).toBe('Overdue');
      expect(state.msLeft).toBe(0);
    }
  });

  test('no timestamp, or an unparseable one: null, so the row shows nothing rather than a guess', () => {
    expect(acceptDeadlineState(null)).toBeNull();
    expect(acceptDeadlineState(undefined)).toBeNull();
    expect(acceptDeadlineState('')).toBeNull();
    expect(acceptDeadlineState('not-a-date')).toBeNull();
  });
});

describe('formatAcceptByClock', () => {
  test('zero-pads to HH:MM', () => {
    const early = new Date(2026, 11, 23, 9, 5);
    expect(formatAcceptByClock(early)).toBe('09:05');
  });

  test('refuses an invalid date rather than printing one', () => {
    expect(formatAcceptByClock(new Date('nope'))).toBeNull();
    expect(formatAcceptByClock('2026-12-23')).toBeNull();
    expect(formatAcceptByClock(null)).toBeNull();
  });
});
