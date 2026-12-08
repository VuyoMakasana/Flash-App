import { useEffect, useState, useCallback, useRef } from 'react';
import { storeApi } from '../services/api';
import { statusInfo } from '../utils/orderStatus';
import PortalLayout from '../components/PortalLayout';
import { useStoreSocket } from '../hooks/useStoreSocket';
import { useOrderPolling } from '../hooks/useOrderPolling';

const PENDING = 'pending_store_acceptance';
const createdAtMs = (order) => {
  const t = Date.parse(order?.created_at);
  return Number.isFinite(t) ? t : 0;
};
const latestCreatedAt = (rows) => rows.reduce((max, o) => Math.max(max, createdAtMs(o)), 0);

export default function OrdersPage() {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [actioningId, setActioningId] = useState(null);
  // E3: new orders that arrived since the owner last looked (highlighted,
  // counted in the tab title). "Looked" = the first load, or the window
  // getting focus. Accepting/rejecting an order also clears its highlight.
  const [newIds, setNewIds] = useState(() => new Set());
  const seenUpToRef = useRef(null);
  const ordersRef = useRef([]);
  // Orders the owner already accepted/rejected here: never re-highlighted,
  // even by a poll that started before the action and lands after it.
  const actedOnRef = useRef(new Set());

  const loadOrders = useCallback(async () => {
    setError(null);
    try {
      const { orders: rows } = await storeApi.getOrders();
      ordersRef.current = rows;
      setOrders(rows);
      if (seenUpToRef.current === null) {
        // First successful load: everything already here counts as seen.
        seenUpToRef.current = latestCreatedAt(rows);
      } else {
        const pendingIds = new Set(rows.filter((o) => o.status === PENDING).map((o) => o.id));
        const fresh = rows.filter((o) => o.status === PENDING
          && createdAtMs(o) > seenUpToRef.current
          && !actedOnRef.current.has(o.id));
        setNewIds((prev) => {
          const next = new Set([...prev].filter((id) => pendingIds.has(id)));
          fresh.forEach((o) => next.add(o.id));
          return next.size === prev.size && [...next].every((id) => prev.has(id)) ? prev : next;
        });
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

  // E3: the owner is looking again: everything loaded so far counts as seen.
  useEffect(() => {
    const onFocus = () => {
      if (seenUpToRef.current !== null) {
        seenUpToRef.current = Math.max(seenUpToRef.current, latestCreatedAt(ordersRef.current));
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
      actedOnRef.current.add(orderId);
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

function OrderRow({ order, actions, actioning, isNew = false }) {
  const { label, tone } = statusInfo(order.status);
  return (
    <div className={isNew ? 'order-row order-row-new' : 'order-row'} data-new={isNew ? 'true' : undefined}>
      <span className={`status-dot status-${tone}`} />
      <div className="order-row-main">
        <strong>{order.order_number}</strong>
        <span>{order.customer_name || 'Customer'}</span>
        <span className={`status-label status-${tone}`}>{label}</span>
        <span>R{Number(order.total).toFixed(2)}</span>
      </div>
      {actioning ? <span>Working…</span> : <div className="order-row-actions">{actions}</div>}
    </div>
  );
}
