import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import AnalyticsPage, {
  PERIODS_TITLE, PERIOD_LABELS, PERIOD_NOTES, SHARE_NOTE, SHARE_NOTE_CHECKING, OWED_NOTE,
  PERIODS_UNAVAILABLE, checkingNote, shareNote,
} from './AnalyticsPage';
import { storeApi } from '../services/api';

/**
 * src/pages/AnalyticsPeriods.test.jsx -- partner stores Stage 0 PR 13.
 *
 * "This week and this month" on the Analytics screen.
 *
 * THE PROPERTIES THAT MATTER MOST:
 *
 *  - The figures are the SERVER's. This screen adds nothing up; it prints
 *    what storeOrderMoney.buildSummary decided, so the tile above it and this
 *    block are on one definition of a paid sale and cannot disagree.
 *
 *  - An order still being checked is said out loud, in a sentence that
 *    pluralises, because a share total quietly missing an order is worse than
 *    a share total that explains itself.
 *
 *  - A period that failed to load shows that it failed. It never shows R0.00,
 *    which a shop owner would read as "you sold nothing".
 */

vi.mock('../components/PortalLayout', () => ({ default: ({ children }) => <div>{children}</div> }));

const period = (over = {}) => ({
  from: '2026-12-28',
  to: '2026-12-29',
  orders: 4,
  checking: 0,
  itemSalesRand: 1000,
  commissionRand: 150,
  shareRand: 850,
  owedRand: 0,
  ...over,
});

const analytics = (over = {}) => ({
  summary: { orderCount: 4, revenue: 1000 },
  periods: { week: period(), month: period({ orders: 11, itemSalesRand: 3000, commissionRand: 450, shareRand: 2550 }) },
  daily: [],
  popularItems: [],
  ...over,
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getAnalytics').mockResolvedValue(analytics());
});

describe('the week and month block', () => {
  test('both periods, with the figures the server sent', async () => {
    render(<AnalyticsPage />);
    const block = await screen.findByTestId('period-summaries');
    expect(block).toHaveTextContent(PERIODS_TITLE);

    const week = screen.getByTestId('period-week');
    expect(week).toHaveTextContent(PERIOD_LABELS.week);
    expect(week).toHaveTextContent(PERIOD_NOTES.week);
    expect(screen.getByTestId('period-week-orders')).toHaveTextContent('4');
    expect(week).toHaveTextContent('R1000.00');
    expect(week).toHaveTextContent('R150.00');
    expect(screen.getByTestId('period-week-share')).toHaveTextContent('R850.00');
    expect(week).toHaveTextContent(SHARE_NOTE);

    const month = screen.getByTestId('period-month');
    expect(screen.getByTestId('period-month-orders')).toHaveTextContent('11');
    expect(screen.getByTestId('period-month-share')).toHaveTextContent('R2550.00');
    expect(month).toHaveTextContent(PERIOD_NOTES.month);
  });

  test("the share shown is the server's, never items minus commission worked out here", async () => {
    // A deliberately inconsistent payload: if this screen ever recomputed the
    // share, it would print R850.00 instead of the server's figure.
    storeApi.getAnalytics.mockResolvedValue(analytics({
      periods: { week: period({ shareRand: 777.77 }), month: period() },
    }));
    render(<AnalyticsPage />);
    expect(await screen.findByTestId('period-week-share')).toHaveTextContent('R777.77');
  });

  test('orders being checked are said out loud, singular and plural', async () => {
    storeApi.getAnalytics.mockResolvedValue(analytics({
      periods: { week: period({ checking: 1 }), month: period({ checking: 3 }) },
    }));
    render(<AnalyticsPage />);
    expect(await screen.findByTestId('period-week-checking')).toHaveTextContent(checkingNote(1));
    expect(screen.getByTestId('period-month-checking')).toHaveTextContent(checkingNote(3));
    expect(checkingNote(1)).toContain('1 order is still being checked');
    expect(checkingNote(3)).toContain('3 orders are still being checked');
    expect(checkingNote(0)).toBeNull();
  });

  // FOUNDER'S REVIEW, 2026-12-29: the share is now built from the SETTLED
  // orders only, so while anything is being checked "item sales less
  // commission" does not tie up on screen -- and the note must say which
  // orders the figure covers rather than leave an owner subtracting two
  // numbers and getting a third.
  test('the share note says "the orders that are settled" while anything is checked', async () => {
    storeApi.getAnalytics.mockResolvedValue(analytics({
      periods: { week: period({ checking: 1, settledItemSalesRand: 700, shareRand: 630 }), month: period() },
    }));
    render(<AnalyticsPage />);
    const week = await screen.findByTestId('period-week');

    expect(week).toHaveTextContent(SHARE_NOTE_CHECKING);
    expect(shareNote(1)).toBe(SHARE_NOTE_CHECKING);
    expect(shareNote(0)).toBe(SHARE_NOTE);
    // The month, with nothing checked, keeps the plain note.
    expect(screen.getByTestId('period-month')).toHaveTextContent(SHARE_NOTE);
  });

  test('nothing being checked says nothing', async () => {
    render(<AnalyticsPage />);
    await screen.findByTestId('period-week');
    expect(screen.queryByTestId('period-week-checking')).toBeNull();
  });

  test('an amount owed uses the agreed wording and promises no recovery method', async () => {
    storeApi.getAnalytics.mockResolvedValue(analytics({
      periods: { week: period({ owedRand: 120.5 }), month: period({ owedRand: 120.5 }) },
    }));
    render(<AnalyticsPage />);
    const owed = await screen.findByTestId('period-week-owed');
    expect(owed).toHaveTextContent('R120.50');
    expect(owed).toHaveTextContent(OWED_NOTE);
    const lower = OWED_NOTE.toLowerCase();
    for (const word of ['invoice', 'deduct', 'automatic', 'day', 'week']) {
      expect(lower).not.toContain(word);
    }
  });

  test('nothing owed, no line about it', async () => {
    render(<AnalyticsPage />);
    await screen.findByTestId('period-week');
    expect(screen.queryByTestId('period-week-owed')).toBeNull();
  });
});

describe('when a period cannot be worked out', () => {
  test('it says so instead of showing R0.00', async () => {
    storeApi.getAnalytics.mockResolvedValue(analytics({ periods: { week: null, month: period() } }));
    render(<AnalyticsPage />);
    const week = await screen.findByTestId('period-week');
    expect(week).toHaveTextContent(PERIODS_UNAVAILABLE);
    expect(week.textContent).not.toContain('R0.00');
    // The other period is unaffected.
    expect(screen.getByTestId('period-month-share')).toHaveTextContent('R850.00');
  });

  test('a response without the key leaves the whole block out', async () => {
    const body = analytics();
    delete body.periods;
    storeApi.getAnalytics.mockResolvedValue(body);
    render(<AnalyticsPage />);
    await waitFor(() => expect(screen.getByText('Daily breakdown')).toBeInTheDocument());
    expect(screen.queryByTestId('period-summaries')).toBeNull();
  });
});
