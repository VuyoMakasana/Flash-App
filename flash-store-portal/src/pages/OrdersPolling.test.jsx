import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render as rtlRender, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * src/pages/OrdersPolling.test.jsx
 *
 * E3 (pre-TestFlight): the Orders page keeps itself current even when the
 * socket has silently dropped.
 *   - polls every 20 s while visible, 60 s while hidden, and fetches at once
 *     when the tab becomes visible again;
 *   - never runs two loads at once (a refresh asked for meanwhile waits and
 *     runs once after);
 *   - a failed poll keeps the list and the next poll retries;
 *   - a new pending order is highlighted and counted in the tab title until
 *     the window gets focus or the order is accepted/rejected.
 */

// Stage 0 PR 13: the Orders list now links each order number to its own
// screen, so these renders need a router context. Nothing else about
// these tests changed.
const render = (ui) => rtlRender(<MemoryRouter>{ui}</MemoryRouter>);

vi.mock('../components/PortalLayout', () => ({ default: ({ children }) => <div>{children}</div> }));

let socketCallback = null;
vi.mock('../hooks/useStoreSocket', () => ({ useStoreSocket: (cb) => { socketCallback = cb; } }));

vi.mock('../services/api', () => ({
  storeApi: {
    getOrders: vi.fn(),
    acceptOrder: vi.fn(),
    rejectOrder: vi.fn(),
    markReady: vi.fn(),
  },
}));

import { storeApi } from '../services/api';
import OrdersPage from './OrdersPage';

const OLD = { id: 'o-old', order_number: 'FL-1', status: 'pending_store_acceptance', total: '100', created_at: '2026-12-08T08:00:00.000Z' };
const NEW = { id: 'o-new', order_number: 'FL-2', status: 'pending_store_acceptance', total: '200', created_at: '2026-12-08T08:05:00.000Z' };
const DONE = { id: 'o-done', order_number: 'FL-0', status: 'delivered', total: '50', created_at: '2026-12-08T07:00:00.000Z' };

let visibility = 'visible';
function setVisibility(v) {
  visibility = v;
  document.dispatchEvent(new Event('visibilitychange'));
}

// Let resolved promises and React updates settle without moving the clock.
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const rowOf = (orderNumber) => screen.getByText(orderNumber).closest('.order-row');

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  socketCallback = null;
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  document.title = 'Flash Store Portal';
});
afterEach(() => {
  vi.useRealTimers();
});

describe('polling pace', () => {
  test('loads once, then every 20 s while visible', async () => {
    storeApi.getOrders.mockResolvedValue({ orders: [DONE] });
    render(<OrdersPage />);
    await flush();
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);

    await advance(19_999);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(2);
    await advance(20_000);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(3);
  });

  test('every 60 s while hidden; fetches at once when visible again', async () => {
    storeApi.getOrders.mockResolvedValue({ orders: [DONE] });
    render(<OrdersPage />);
    await flush();
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);

    act(() => setVisibility('hidden'));
    await advance(59_999);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(2);

    await advance(10_000);
    act(() => setVisibility('visible'));
    await flush();
    expect(storeApi.getOrders).toHaveBeenCalledTimes(3);
    // ...and back to the 20 s pace from there.
    await advance(20_000);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(4);
  });

  test('stops polling when the page unmounts', async () => {
    storeApi.getOrders.mockResolvedValue({ orders: [] });
    const { unmount } = render(<OrdersPage />);
    await flush();
    unmount();
    await advance(120_000);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);
  });
});

describe('no overlapping requests', () => {
  test('socket events during a load wait, then ONE more load runs', async () => {
    let finishFirst;
    storeApi.getOrders
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = () => r({ orders: [DONE] }); }))
      .mockResolvedValue({ orders: [DONE] });
    render(<OrdersPage />);
    await flush();
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);

    act(() => { socketCallback(); socketCallback(); socketCallback(); });
    await flush();
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1); // still only the first

    await act(async () => { finishFirst(); });
    await flush();
    expect(storeApi.getOrders).toHaveBeenCalledTimes(2); // exactly one follow-up
  });

  test('a slow load never lets the timer start a second one', async () => {
    storeApi.getOrders.mockImplementation(() => new Promise(() => {})); // never answers
    render(<OrdersPage />);
    await flush();
    await advance(200_000);
    expect(storeApi.getOrders).toHaveBeenCalledTimes(1);
  });
});

test('a failed poll keeps the list, and the next poll retries', async () => {
  storeApi.getOrders
    .mockResolvedValueOnce({ orders: [DONE] })
    .mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 0 }))
    .mockResolvedValue({ orders: [DONE] });
  render(<OrdersPage />);
  await flush();
  expect(screen.getByText('FL-0')).toBeInTheDocument();

  await advance(20_000);
  expect(storeApi.getOrders).toHaveBeenCalledTimes(2);
  expect(screen.getByText('FL-0')).toBeInTheDocument(); // list kept

  await advance(20_000);
  expect(storeApi.getOrders).toHaveBeenCalledTimes(3); // retried
  expect(screen.getByText('FL-0')).toBeInTheDocument();
});

describe('new-order highlight and tab title', () => {
  test('orders present at first load are not highlighted', async () => {
    storeApi.getOrders.mockResolvedValue({ orders: [OLD, DONE] });
    render(<OrdersPage />);
    await flush();
    expect(rowOf('FL-1')).not.toHaveClass('order-row-new');
    expect(document.title).toBe('Flash Store Portal');
  });

  test('a new pending order is highlighted and counted; window focus clears both', async () => {
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [OLD, DONE] })
      .mockResolvedValue({ orders: [NEW, OLD, DONE] });
    render(<OrdersPage />);
    await flush();

    await advance(20_000);
    expect(rowOf('FL-2')).toHaveClass('order-row-new');
    expect(rowOf('FL-1')).not.toHaveClass('order-row-new');
    expect(document.title).toBe('(1) New order · Flash Store');

    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(rowOf('FL-2')).not.toHaveClass('order-row-new');
    expect(document.title).toBe('Flash Store Portal');

    // Still seen after the next poll.
    await advance(20_000);
    expect(rowOf('FL-2')).not.toHaveClass('order-row-new');
    expect(document.title).toBe('Flash Store Portal');
  });

  test('accepting the new order clears its highlight and the title, even if a stale poll still says pending', async () => {
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [OLD] })
      .mockResolvedValue({ orders: [NEW, OLD] }); // the server is slow to show the accept
    storeApi.acceptOrder.mockResolvedValue({});
    render(<OrdersPage />);
    await flush();
    await advance(20_000);
    expect(document.title).toBe('(1) New order · Flash Store');

    const acceptButtons = screen.getAllByText('Accept');
    // FL-2 is listed first (the server's order).
    await act(async () => { fireEvent.click(acceptButtons[0]); });
    await flush();
    expect(storeApi.acceptOrder).toHaveBeenCalledWith('o-new');
    expect(rowOf('FL-2')).not.toHaveClass('order-row-new');
    expect(document.title).toBe('Flash Store Portal');
  });

  test('a rejected order (server shows it gone) clears the title', async () => {
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [OLD] })
      .mockResolvedValueOnce({ orders: [NEW, OLD] })
      .mockResolvedValue({ orders: [{ ...NEW, status: 'cancelled' }, OLD] });
    storeApi.rejectOrder.mockResolvedValue({});
    render(<OrdersPage />);
    await flush();
    await advance(20_000);
    expect(document.title).toBe('(1) New order · Flash Store');

    await act(async () => { fireEvent.click(screen.getAllByText('Reject')[0]); });
    await flush();
    expect(storeApi.rejectOrder).toHaveBeenCalledWith('o-new');
    expect(document.title).toBe('Flash Store Portal');
  });

  // FI-212: tracked by order ID, not creation time.
  test('an order created BEFORE the newest one but paid (made pending) later IS highlighted and counted', async () => {
    const A_UNPAID = { id: 'o-a', order_number: 'FL-A', status: 'payment_pending', total: '90', created_at: '2026-12-08T08:00:00.000Z' };
    const B_LATER = { id: 'o-b', order_number: 'FL-B', status: 'preparing', total: '80', created_at: '2026-12-08T08:01:00.000Z' };
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [B_LATER, A_UNPAID] })
      .mockResolvedValue({ orders: [B_LATER, { ...A_UNPAID, status: 'pending_store_acceptance' }] });
    render(<OrdersPage />);
    await flush();
    expect(document.title).toBe('Flash Store Portal');

    await advance(20_000);
    expect(rowOf('FL-A')).toHaveClass('order-row-new');
    expect(document.title).toBe('(1) New order · Flash Store');
  });

  test('a seen order is not re-highlighted (seen on focus, then polled again and again)', async () => {
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [OLD] })
      .mockResolvedValue({ orders: [NEW, OLD] });
    render(<OrdersPage />);
    await flush();
    await advance(20_000);
    expect(rowOf('FL-2')).toHaveClass('order-row-new');

    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(rowOf('FL-2')).not.toHaveClass('order-row-new');

    await advance(20_000);
    await advance(20_000);
    expect(rowOf('FL-2')).not.toHaveClass('order-row-new');
    expect(rowOf('FL-1')).not.toHaveClass('order-row-new');
    expect(document.title).toBe('Flash Store Portal');
  });

  test('two unseen orders count as 2; accepting one leaves 1', async () => {
    const NEW2 = { ...NEW, id: 'o-new2', order_number: 'FL-3', created_at: '2026-12-08T07:59:00.000Z' };
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [OLD] })
      .mockResolvedValue({ orders: [NEW, NEW2, OLD] });
    storeApi.acceptOrder.mockResolvedValue({});
    render(<OrdersPage />);
    await flush();
    await advance(20_000);
    expect(document.title).toBe('(2) New order · Flash Store');

    await act(async () => { fireEvent.click(screen.getAllByText('Accept')[0]); }); // FL-2
    await flush();
    expect(storeApi.acceptOrder).toHaveBeenCalledWith('o-new');
    expect(rowOf('FL-2')).not.toHaveClass('order-row-new'); // stale poll still says pending
    expect(rowOf('FL-3')).toHaveClass('order-row-new');
    expect(document.title).toBe('(1) New order · Flash Store');
  });

  test('leaving the page restores the original title', async () => {
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [OLD] })
      .mockResolvedValue({ orders: [NEW, OLD] });
    const { unmount } = render(<OrdersPage />);
    await flush();
    await advance(20_000);
    expect(document.title).toBe('(1) New order · Flash Store');
    unmount();
    expect(document.title).toBe('Flash Store Portal');
  });
});
