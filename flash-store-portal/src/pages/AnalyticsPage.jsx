import { useEffect, useState, useCallback } from 'react';
import { storeApi } from '../services/api';
import PortalLayout from '../components/PortalLayout';

// Admin Platform Phase 3 — "role-appropriate analytics (order volume,
// revenue, popular items) — genuinely useful, not a data dump" backed by
// storeOrderController.getAnalytics (a real, indexed, store-scoped
// aggregate query, the same shape as the internal admin panel's own
// Admin.getDailyTrends/getFinancials). Owner/Store Manager/Finance only —
// enforced server-side by storeAnalyticsRoutes.js; a 403 here is a real
// access-denied state, not an empty dashboard.
// ── Stage 0 PR 13: this week and this month ────────────────────────────────
//
// The figures come from the server's own summary (storeOrderMoney.summarySql),
// on the same definition of "a paid sale" as the Orders (paid) tile above --
// one definition, so the tile and this block cannot disagree. Nothing here
// recomputes a share.
//
// Every sentence is a constant so the tests assert the real wording rather
// than a copy of it.
export const PERIODS_TITLE = 'This week and this month';
export const PERIOD_LABELS = { week: 'This week', month: 'This month' };
// Monday, matching the Monday shop email -- see utils/sastWindow.js, which is
// the one place that decides where a week starts.
export const PERIOD_NOTES = { week: 'From Monday', month: 'From the 1st' };
export const SHARE_NOTE = "Item sales less Flash's commission.";
// When something is being checked, the share is built from the SETTLED orders
// only, so "item sales less commission" would not tie up on screen -- the
// checked order's items are in item sales and its commission is in nothing.
// Say which orders the share covers rather than leave an owner subtracting
// two figures and getting a third (founder's review, 2026-12-29).
export const SHARE_NOTE_CHECKING = "Item sales less Flash's commission, for the orders that are settled.";
/** The right share note for a period: plain, or qualified while anything is being checked. */
export function shareNote(checking) {
  return checking ? SHARE_NOTE_CHECKING : SHARE_NOTE;
}
// The recovery method is still an open agreement decision (founder,
// 2026-12-29), so this promises nothing about how it gets settled.
export const OWED_NOTE = "That's your share of a refunded order. Flash will contact you about settling it.";
export const PERIODS_UNAVAILABLE = "We couldn't work out this week's and this month's totals just now.";

/** "1 order is still being checked", in words that pluralise properly. */
export function checkingNote(count) {
  if (!count) return null;
  return count === 1
    ? '1 order is still being checked, so it is not in the commission or share totals.'
    : `${count} orders are still being checked, so they are not in the commission or share totals.`;
}

export default function AnalyticsPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [days, setDays] = useState(14);

  const load = useCallback(async (rangeDays) => {
    setLoading(true);
    setError(null);
    try {
      const result = await storeApi.getAnalytics(rangeDays);
      setData(result);
    } catch (err) {
      if (err.status === 403) {
        setAccessDenied(true);
        setError("Your role doesn't have analytics access.");
      } else {
        setError('Failed to load analytics.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(days); }, [load, days]);

  return (
    <PortalLayout>
      <div className="inventory-header-row">
        <h1>Analytics</h1>
        {!accessDenied && (
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        )}
      </div>
      {error && <p className="form-error">{error}</p>}
      {loading ? (
        <p>Loading…</p>
      ) : accessDenied || !data ? null : (
        <>
          <div className="analytics-summary">
            <div className="analytics-tile">
              <p className="tile-label">Orders (paid)</p>
              <p className="tile-value">{data.summary.orderCount}</p>
            </div>
            {/* "Item sales", not "Revenue". The backend now sums subtotal
                rather than total, so this is the value of goods sold and
                excludes the delivery fee, which was never the store's money.
                Labelled precisely because this figure will shortly sit next to
                real settlement amounts, and a store owner needs to be able to
                reconcile the two without guessing what either includes. */}
            <div className="analytics-tile">
              <p className="tile-label">Item sales</p>
              <p className="tile-value">R{data.summary.revenue.toFixed(2)}</p>
              <p className="tile-note">Excludes delivery fees</p>
            </div>
          </div>

          {/* Absent (an older backend) is not the same as failed: the block
              only appears when the server sent the key at all. */}
          {data.periods && (
            <PeriodSummaries periods={data.periods} />
          )}

          <h2>Daily breakdown</h2>
          <div className="analytics-table-wrap">
            <table className="analytics-table">
              <thead>
                <tr><th>Day</th><th>Orders</th><th>Item sales</th></tr>
              </thead>
              <tbody>
                {data.daily.length === 0 ? (
                  <tr><td colSpan={3}>No paid orders in this range yet.</td></tr>
                ) : (
                  data.daily.map((d) => (
                    <tr key={d.day}>
                      <td>{d.day}</td>
                      <td>{d.orders}</td>
                      <td>R{d.revenue.toFixed(2)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <h2>Popular items</h2>
          <div className="analytics-table-wrap">
            <table className="analytics-table">
              <thead>
                <tr><th>Product</th><th>Times ordered</th><th>Units sold</th></tr>
              </thead>
              <tbody>
                {data.popularItems.length === 0 ? (
                  <tr><td colSpan={3}>No items sold in this range yet.</td></tr>
                ) : (
                  data.popularItems.map((item) => (
                    <tr key={item.productName}>
                      <td>{item.productName}</td>
                      <td>{item.timesOrdered}</td>
                      <td>{item.unitsSold}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </PortalLayout>
  );
}

const rand = (value) => `R${Number(value || 0).toFixed(2)}`;

function PeriodSummaries({ periods }) {
  const keys = ['week', 'month'].filter((k) => k in periods);
  return (
    <section data-testid="period-summaries">
      <h2>{PERIODS_TITLE}</h2>
      <div className="analytics-summary">
        {keys.map((key) => (
          periods[key] ? (
            <div className="analytics-tile" key={key} data-testid={`period-${key}`}>
              <p className="tile-label">{PERIOD_LABELS[key]}</p>
              <p className="tile-note">{PERIOD_NOTES[key]}</p>
              <p>Orders: <strong data-testid={`period-${key}-orders`}>{periods[key].orders}</strong></p>
              <p>Item sales: <strong>{rand(periods[key].itemSalesRand)}</strong></p>
              <p>{"Flash's commission: "}<strong>{rand(periods[key].commissionRand)}</strong></p>
              <p>
                Your share:{' '}
                <strong data-testid={`period-${key}-share`}>{rand(periods[key].shareRand)}</strong>
              </p>
              <p className="tile-note">{shareNote(periods[key].checking)}</p>
              {checkingNote(periods[key].checking) && (
                <p className="tile-note" data-testid={`period-${key}-checking`}>
                  {checkingNote(periods[key].checking)}
                </p>
              )}
              {periods[key].owedRand > 0 && (
                <p data-testid={`period-${key}-owed`}>
                  Owed to Flash: <strong>{rand(periods[key].owedRand)}</strong>
                  <br />
                  {OWED_NOTE}
                </p>
              )}
            </div>
          ) : (
            <div className="analytics-tile" key={key} data-testid={`period-${key}`}>
              <p className="tile-label">{PERIOD_LABELS[key]}</p>
              <p className="form-error">{PERIODS_UNAVAILABLE}</p>
            </div>
          )
        ))}
      </div>
    </section>
  );
}
