import { useEffect, useState, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { storeApi } from '../services/api';
import { statusInfo } from '../utils/orderStatus';
import PortalLayout from '../components/PortalLayout';
import { useStoreSocket } from '../hooks/useStoreSocket';
import { useOrderPolling } from '../hooks/useOrderPolling';
import { useNewOrderSound } from '../hooks/useNewOrderSound';
import { acceptDeadlineState } from '../utils/acceptDeadline';

const PENDING = 'pending_store_acceptance';
const pendingIdsOf = (rows) => rows.filter((o) => o.status === PENDING).map((o) => o.id);

export default function OrdersPage() {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [actioningId, setActioningId] = useState(null);
  // E3 / FI-212: pending orders the owner hasn't seen yet (highlighted,
  // counted in the tab title). Tracked by order ID, not creation time, so an
  // order created earlier but paid (made pending) later is still new.
  // "Seen" = pending at the first load, pending when the window gets focus,
  // or accepted/rejected here.
  const [newIds, setNewIds] = useState(() => new Set());
  // null until the first successful load.
  const seenIdsRef = useRef(null);
  const ordersRef = useRef([]);

  const loadOrders = useCallback(async () => {
    setError(null);
    try {
      const { orders: rows } = await storeApi.getOrders();
      ordersRef.current = rows;
      setOrders(rows);
      const pendingIds = pendingIdsOf(rows);
      if (seenIdsRef.current === null) {
        // First successful load: everything already pending counts as seen.
        seenIdsRef.current = new Set(pendingIds);
      } else {
        // Every pending order not seen yet. An order accepted/rejected here
        // is already in seenIds, so a poll that started before the action
        // and lands after it can't bring its highlight back (no flash-back).
        const fresh = pendingIds.filter((id) => !seenIdsRef.current.has(id));
        setNewIds((prev) => (
          fresh.length === prev.size && fresh.every((id) => prev.has(id)) ? prev : new Set(fresh)
        ));
      }
    } catch (err) {
      if (err.status === 403) {
        // A real, distinct state from "no orders exist" — an empty orders[]
        // here means "not authorized," not "this store has none," and must
        // never render alongside a misleading "No orders yet." (found live
        // while testing a real Finance-role account against this screen).
        setAccessDenied(true);
        setError("Your role doesn't have order access.");
      } else {
        setError('Failed to load orders.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  // E3: first load + polling (20 s visible / 60 s hidden), never overlapping.
  const refreshOrders = useOrderPolling(loadOrders);

  // Admin Platform Phase 3 — "stores receive their own orders in real-time"
  // (a new order reaching pending_store_acceptance, or any status change on
  // one already in the list) instead of only ever finding out on the next
  // manual page load. Goes through the same no-overlap refresh as polling.
  useStoreSocket(refreshOrders);

  // FI-313: a sound when a genuinely unseen order arrives. `newIds` already
  // excludes everything present at the first load and everything seen on window
  // focus, so a refresh cannot re-beep for an order the owner has looked at.
  const sound = useNewOrderSound();
  const { play: playNewOrderSound } = sound;
  const beepedForRef = useRef(new Set());
  useEffect(() => {
    let fresh = false;
    for (const id of newIds) {
      if (!beepedForRef.current.has(id)) {
        beepedForRef.current.add(id);
        fresh = true;
      }
    }
    if (fresh) playNewOrderSound();
  }, [newIds, playNewOrderSound]);

  // FI-313: one ticking clock for the whole page, so the countdowns move
  // without every row owning a timer. Only runs while something is pending.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasPending = orders.some((o) => o.status === PENDING);
  useEffect(() => {
    if (!hasPending) return undefined;
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [hasPending]);

  // E3: the owner is looking again: every pending order loaded so far counts
  // as seen.
  useEffect(() => {
    const onFocus = () => {
      if (seenIdsRef.current !== null) {
        pendingIdsOf(ordersRef.current).forEach((id) => seenIdsRef.current.add(id));
      }
      setNewIds((prev) => (prev.size ? new Set() : prev));
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // E3: "(N) New order · Flash Store" while there are unseen new orders.
  const baseTitleRef = useRef(document.title);
  useEffect(() => {
    document.title = newIds.size > 0 ? `(${newIds.size}) New order · Flash Store` : baseTitleRef.current;
  }, [newIds]);
  useEffect(() => () => { document.title = baseTitleRef.current; }, []);

  async function runAction(orderId, action) {
    setActioningId(orderId);
    setError(null);
    try {
      await action(orderId);
      // Seen for good: never re-highlighted, even by a stale poll.
      if (seenIdsRef.current !== null) seenIdsRef.current.add(orderId);
      setNewIds((prev) => {
        if (!prev.has(orderId)) return prev;
        const next = new Set(prev);
        next.delete(orderId);
        return next;
      });
      await refreshOrders();
    } catch (err) {
      setError(err.message || 'Action failed.');
    } finally {
      setActioningId(null);
    }
  }

  // New Orders is its own always-visible top section — store response
  // time is the real latency this workflow introduces, the 15-minute
  // timeout cron is the backstop, not the target (FLASH_STORE_ADMIN_
  // DESIGN.md §4.1).
  const newOrders = orders.filter((o) => o.status === 'pending_store_acceptance');
  const otherOrders = orders.filter((o) => o.status !== 'pending_store_acceptance');

  return (
    <PortalLayout>
      <h1>Orders</h1>
      {/* Not shown to a role that cannot see orders (a Finance login 403s
          here): a sound switch for orders they will never be shown is noise. */}
      {!accessDenied && <SoundControl sound={sound} />}
      {error && <p className="form-error">{error}</p>}
      {loading ? (
        <p>Loading…</p>
      ) : accessDenied ? null : (
        <>
          {newOrders.length > 0 && (
            <section className="new-orders-section">
              <h2>New Orders ({newOrders.length})</h2>
              {newOrders.map((order) => (
                <OrderRow
                  key={order.id}
                  order={order}
                  isNew={newIds.has(order.id)}
                  deadline={acceptDeadlineState(order.updated_at, nowMs)}
                  actioning={actioningId === order.id}
                  actions={
                    <>
                      <button
                        className="btn-accept"
                        disabled={actioningId === order.id}
                        onClick={() => runAction(order.id, storeApi.acceptOrder)}
                      >
                        Accept
                      </button>
                      <button
                        className="btn-reject"
                        disabled={actioningId === order.id}
                        onClick={() => runAction(order.id, storeApi.rejectOrder)}
                      >
                        Reject
                      </button>
                    </>
                  }
                />
              ))}
            </section>
          )}

          <section>
            <h2>All Orders</h2>
            {otherOrders.length === 0 && newOrders.length === 0 ? (
              <p>No orders yet.</p>
            ) : (
              otherOrders.map((order) => (
                <OrderRow
                  key={order.id}
                  order={order}
                  actioning={actioningId === order.id}
                  actions={
                    order.status === 'preparing' ? (
                      <button
                        className="btn-mark-ready"
                        disabled={actioningId === order.id}
                        onClick={() => runAction(order.id, storeApi.markReady)}
                      >
                        Mark Ready for Pickup
                      </button>
                    ) : null
                  }
                />
              ))
            )}
          </section>
        </>
      )}
    </PortalLayout>
  );
}

// FI-313: the owner's switch for the new-order sound, and the honest report of
// whether it can actually play. It is a real <button>, so the click that turns
// it on is the user gesture the browser needs to unlock audio (see
// useNewOrderSound) -- which is why this cannot be a checkbox toggled from
// code, or a preference set anywhere but here.
function SoundControl({ sound }) {
  const { enabled, blocked, toggle } = sound;
  return (
    <p className="order-sound-control">
      <button
        type="button"
        className="btn-sound-toggle"
        onClick={toggle}
        aria-pressed={enabled}
        data-testid="order-sound-toggle"
      >
        {enabled ? 'Alert sound: on' : 'Alert sound: off'}
      </button>
      {enabled && blocked && (
        <span className="order-sound-blocked" data-testid="order-sound-blocked">
          {' '}Your browser is blocking the sound — click the button again to allow it.
        </span>
      )}
    </p>
  );
}

function OrderRow({ order, actions, actioning, isNew = false, deadline = null }) {
  const { label, tone } = statusInfo(order.status);
  return (
    <div className={isNew ? 'order-row order-row-new' : 'order-row'} data-new={isNew ? 'true' : undefined}>
      <span className={`status-dot status-${tone}`} />
      <div className="order-row-main">
        {/* Stage 0 PR 13: the order number is the way in to the order's own
            screen, where the money on it lives. A Link, not an <a>: a store
            owner on a phone mid-shift must not lose the page (and its poll,
            socket and unseen-order state) to a full reload. */}
        <strong><Link to={`/orders/${order.id}`}>{order.order_number}</Link></strong>
        <span>{order.customer_name || 'Customer'}</span>
        <span className={`status-label status-${tone}`}>{label}</span>
        <span>R{Number(order.total).toFixed(2)}</span>
      </div>
      {deadline && (
        <span
          className={deadline.urgent ? 'order-deadline order-deadline-urgent' : 'order-deadline'}
          data-testid="order-deadline"
          data-urgent={deadline.urgent ? 'true' : undefined}
        >
          {deadline.overdue
            ? 'Overdue'
            : `Accept by ${deadline.clock} · ${deadline.label}`}
        </span>
      )}
      {actioning ? <span>Working…</span> : <div className="order-row-actions">{actions}</div>}
    </div>
  );
}
