import { useEffect, useState, useCallback } from 'react';
import { useParams, Link } from 'react-router-dom';
import { storeApi } from '../services/api';
import { statusInfo } from '../utils/orderStatus';
import PortalLayout from '../components/PortalLayout';

// Stage 0 PR 13 — the order screen GET /api/store-orders/:orderId was always
// meant to have. That endpoint and storeApi.getOrder both already existed and
// were called from NOWHERE, exactly as getShopStatus was before PR 11.
//
// THE MONEY RULES ARE NOT IN THIS FILE, and must never be. The server sends an
// already-decided `money` block with a `state`; this page renders the state it
// is given. A copy of "items minus commission" in React could not be tested
// against the split that actually ran, and would disagree with reality on
// exactly the orders that matter -- a mismatched split, a partial refund.
//
// A shop whose role may not see money (Sales Staff) gets no `money` key at
// all, and this page simply renders no money section. It does not ask, and it
// does not infer: absent means absent.

export const PAGE_TITLE = 'Order';
export const MONEY_TITLE = 'The money on this order';
export const REFUNDS_TITLE = 'Refunds on this order';
export const LOAD_ERROR = "We couldn't load this order. Try again in a moment.";
export const NOT_FOUND = "We couldn't find that order. It may belong to a different shop.";
export const BACK_LABEL = 'Back to orders';

// Every sentence the money block can say, as a constant, so the tests assert
// the real wording rather than a copy of it.
export const MONEY_LINES = {
  paid: 'Paid by card, split by Paystack.',
  // NO PAYOUT TIMING, in any state (founder's rule, 2026-12-29): Paystack's
  // settlement timing for a subaccount has never been confirmed in writing.
  // This sentence is the whole promise.
  payout: 'Paystack pays your share into your bank account.',
  checkingTitle: 'Flash is checking this payment',
  checking:
    "Paystack's record of this payment doesn't match what we expected, so we're not showing you "
    + "a share we can't stand behind yet. Nothing is wrong with your order — we'll sort this out "
    + 'and this page will update.',
  unpaid: "Not paid yet. The breakdown appears once the customer's card payment goes through.",
  // Founder's review, 2026-12-29. Each of these used to fall through to the
  // `unpaid` sentence above, so a refunded order told its shop the card
  // payment had not gone through yet -- directly above the refund block saying
  // it had, and had come back.
  refunded: 'This order was refunded to the customer.',
  // refund_failed and refund_pending. Its own sentence, never `checking`: that
  // one says Paystack's record does not match, which is untrue of a refund
  // that simply has not finished (founder, 2026-12-31).
  refundOpen: "There's a refund on this order that isn't finished yet. You don't need to do anything. This page will update.",
  returnOrder: "This is a return, not a sale. There's no money for your shop on this order.",
  noSplit: "Flash's own stock — there's no store split on this order.",
  unavailable: "We couldn't load the money on this order. Your order itself is fine.",
};

export const REFUND_STATUS_LINES = {
  // The recovery method is still an open agreement decision (founder,
  // 2026-12-29), so this promises NOTHING about how it gets settled -- no
  // invoice, and no claim that it is never deducted automatically.
  owed: "That's your share of a refunded order. Flash will contact you about settling it.",
  recovered: 'Already settled. Nothing to pay.',
  written_off: 'Written off by Flash. Nothing to pay.',
};

export const REFUND_STATUS_LABELS = {
  owed: 'owed to Flash',
  recovered: 'already settled',
  written_off: 'written off by Flash',
};

const rand = (value) => `R${Number(value || 0).toFixed(2)}`;
/** A rate as a whole percentage, or null when the order carries no rate. */
export function ratePercent(rate) {
  if (rate == null || Number.isNaN(Number(rate))) return null;
  return `${Math.round(Number(rate) * 1000) / 10}%`;
}

export default function OrderDetailPage() {
  const { orderId } = useParams();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await storeApi.getOrder(orderId));
    } catch (err) {
      // 404 is also what another shop's order returns, deliberately: the
      // server will not say whether the id is real. The wording therefore does
      // not claim the order does not exist.
      setError(err.status === 404 ? NOT_FOUND : LOAD_ERROR);
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  useEffect(() => { load(); }, [load]);

  const order = data && data.order;
  const money = data && data.money;

  return (
    <PortalLayout>
      <div className="inventory-header-row">
        <h1>{order ? `${PAGE_TITLE} ${order.order_number}` : PAGE_TITLE}</h1>
        <Link to="/orders">{BACK_LABEL}</Link>
      </div>

      {error && <p className="form-error" role="status">{error}</p>}

      {loading ? <p>Loading…</p> : !order ? null : (
        <>
          <section data-testid="order-summary">
            <p>
              <strong>{statusInfo(order.status).label}</strong>
              {order.is_return_order && <span data-testid="return-badge"> · Return</span>}
            </p>
            <p>{order.customer_name || 'Customer'}</p>
            {order.driver_name && <p>Driver: {order.driver_name}</p>}
          </section>

          {Array.isArray(order.items) && order.items.length > 0 && (
            <section data-testid="order-items">
              <h2>Items</h2>
              <ul>
                {order.items.map((item) => (
                  <li key={item.id}>
                    {item.quantity} × {item.product_name}
                    {item.size ? ` (${item.size})` : ''} — {rand(item.total_price)}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {money && <MoneyBlock money={money} />}
        </>
      )}
    </PortalLayout>
  );
}

function MoneyBlock({ money }) {
  const { state } = money;
  const refunds = money.refunds || { items: [], owedRand: 0 };

  return (
    <>
      <section data-testid="order-money" data-state={state}>
        <h2>{['checking', 'refund_open'].includes(state) ? MONEY_LINES.checkingTitle : MONEY_TITLE}</h2>

        {state === 'paid' && (
          <>
            <dl>
              <div><dt>Items</dt><dd data-testid="money-items">{rand(money.itemsRand)}</dd></div>
              <div>
                <dt>
                  {"Flash's commission"}
                  {ratePercent(money.commissionRate) && ` (${ratePercent(money.commissionRate)})`}
                </dt>
                <dd data-testid="money-commission">−{rand(money.commissionRand)}</dd>
              </div>
              <div><dt>Your share</dt><dd data-testid="money-share">{rand(money.shareRand)}</dd></div>
            </dl>
            <p>{MONEY_LINES.paid}</p>
            <p>{MONEY_LINES.payout}</p>
          </>
        )}

        {state === 'checking' && <p data-testid="money-checking">{MONEY_LINES.checking}</p>}
        {state === 'unpaid' && <p data-testid="money-unpaid">{MONEY_LINES.unpaid}</p>}
        {state === 'refunded' && <p data-testid="money-refunded">{MONEY_LINES.refunded}</p>}
        {state === 'refund_open' && <p data-testid="money-refund-open">{MONEY_LINES.refundOpen}</p>}
        {state === 'return' && <p data-testid="money-return">{MONEY_LINES.returnOrder}</p>}
        {state === 'no_split' && <p data-testid="money-no-split">{MONEY_LINES.noSplit}</p>}
        {state === 'unavailable' && <p data-testid="money-unavailable">{MONEY_LINES.unavailable}</p>}
      </section>

      {refunds.items.length > 0 && (
        <section data-testid="order-refunds">
          <h2>{REFUNDS_TITLE}</h2>
          {refunds.items.map((item, index) => (
            <p key={`${item.status}-${index}`} data-testid="refund-row" data-status={item.status}>
              <strong>
                {rand(item.amountRand)} — {REFUND_STATUS_LABELS[item.status] || item.status}
              </strong>
              <br />
              {REFUND_STATUS_LINES[item.status] || ''}
            </p>
          ))}
        </section>
      )}
    </>
  );
}
