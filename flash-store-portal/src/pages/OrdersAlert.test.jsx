import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render as rtlRender, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * src/pages/OrdersAlert.test.jsx
 *
 * FI-313 — the Orders page tells the owner a new order is waiting, and how
 * long is left to accept it.
 *
 * On 2026-12-23 a real R400 Flash Closet order was auto-cancelled and refunded
 * because nobody had this page open and nothing else told the store. The page
 * now shows the accept-by deadline on every pending order and can beep when one
 * the owner has not yet seen arrives.
 *
 *   - the deadline counts down from updated_at (not created_at) and turns
 *     urgent under 5 minutes, then Overdue;
 *   - the sound fires once per genuinely unseen order, and never again for the
 *     same one on a later poll;
 *   - off by default: with the sound off, no AudioContext is created at all;
 *   - a browser that blocks audio is reported, not pretended away.
 */

// Stage 0 PR 13: the Orders list now links each order number to its own
// screen, so these renders need a router context. Nothing else about
// these tests changed.
const render = (ui) => rtlRender(<MemoryRouter>{ui}</MemoryRouter>);

vi.mock('../components/PortalLayout', () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock('../hooks/useStoreSocket', () => ({ useStoreSocket: () => {} }));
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
import { NEW_ORDER_SOUND_STORAGE_KEY } from '../hooks/useNewOrderSound';

const PAID_AT = '2026-12-23T10:00:00.000Z';
const pending = (id, number, updatedAt = PAID_AT) => ({
  id,
  order_number: number,
  status: 'pending_store_acceptance',
  total: '400',
  created_at: '2026-12-23T09:00:00.000Z',
  updated_at: updatedAt,
});

// Counts oscillators so "did it beep" is a real assertion about audio output,
// not just "was a function called".
function installAudioStub({ state = 'running', failConstruct = false } = {}) {
  const started = [];
  class FakeAudioContext {
    constructor() {
      if (failConstruct) throw new Error('blocked');
      this.state = state;
      this.currentTime = 0;
      this.destination = {};
    }
    createOscillator() {
      const osc = {
        type: '', frequency: { value: 0 },
        connect: vi.fn(),
        start: vi.fn(() => started.push(osc.frequency.value)),
        stop: vi.fn(),
      };
      return osc;
    }
    createGain() {
      return {
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
      };
    }
    resume = vi.fn(async () => { this.state = 'running'; });
    close = vi.fn(async () => {});
  }
  window.AudioContext = FakeAudioContext;
  return { started };
}

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(new Date(PAID_AT));
  window.localStorage.clear();
  storeApi.getOrders.mockReset();
  delete window.AudioContext;
  delete window.webkitAudioContext;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the accept-by deadline', () => {
  test('counts down from updated_at, not created_at', async () => {
    storeApi.getOrders.mockResolvedValue({ orders: [pending('o1', 'FL-1')] });
    render(<OrdersPage />);
    await settle();

    const badge = screen.getByTestId('order-deadline');
    // updated_at 10:00 + 15 min. created_at was 09:00, which would read 09:15.
    expect(badge.textContent).toContain('15 min left');
    expect(badge.textContent).not.toContain('09:15');
    expect(badge.dataset.urgent).toBeUndefined();
  });

  test('turns urgent under 5 minutes, then Overdue, as the clock moves', async () => {
    storeApi.getOrders.mockResolvedValue({ orders: [pending('o1', 'FL-1')] });
    render(<OrdersPage />);
    await settle();

    await act(async () => { vi.advanceTimersByTime(11 * 60_000); });
    const urgent = screen.getByTestId('order-deadline');
    expect(urgent.dataset.urgent).toBe('true');
    expect(urgent.textContent).toContain('4 min left');

    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    expect(screen.getByTestId('order-deadline').textContent).toBe('Overdue');
  });

  test('an order with no updated_at shows no deadline rather than a wrong one', async () => {
    const noTimestamp = { ...pending('o1', 'FL-1'), updated_at: undefined };
    storeApi.getOrders.mockResolvedValue({ orders: [noTimestamp] });
    render(<OrdersPage />);
    await settle();

    expect(screen.queryByTestId('order-deadline')).toBeNull();
    expect(screen.getByText('FL-1')).toBeTruthy();
  });

  test('a non-pending order gets no deadline: its clock is not running', async () => {
    storeApi.getOrders.mockResolvedValue({
      orders: [{ ...pending('o1', 'FL-1'), status: 'preparing' }],
    });
    render(<OrdersPage />);
    await settle();

    expect(screen.queryByTestId('order-deadline')).toBeNull();
  });
});

describe('the new-order sound', () => {
  test('off by default: no AudioContext is created at all', async () => {
    const created = vi.fn();
    window.AudioContext = class { constructor() { created(); } };
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [] })
      .mockResolvedValue({ orders: [pending('o1', 'FL-1')] });

    render(<OrdersPage />);
    await settle();
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await settle();

    expect(screen.getByTestId('order-sound-toggle').textContent).toBe('Alert sound: off');
    expect(created).not.toHaveBeenCalled();
  });

  test('turned on, a newly unseen order beeps once', async () => {
    const { started } = installAudioStub();
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [] })
      .mockResolvedValue({ orders: [pending('o1', 'FL-1')] });

    render(<OrdersPage />);
    await settle();

    // The click is the user gesture that unlocks audio.
    await act(async () => { fireEvent.click(screen.getByTestId('order-sound-toggle')); });
    expect(screen.getByTestId('order-sound-toggle').textContent).toBe('Alert sound: on');
    // Turning it on plays nothing by itself.
    expect(started).toHaveLength(0);

    await act(async () => { vi.advanceTimersByTime(20_000); });
    await settle();

    // Two tones, one beep.
    expect(started).toEqual([880, 1320]);
  });

  test('a later poll returning the same order does not beep again', async () => {
    const { started } = installAudioStub();
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [] })
      .mockResolvedValue({ orders: [pending('o1', 'FL-1')] });

    render(<OrdersPage />);
    await settle();
    await act(async () => { fireEvent.click(screen.getByTestId('order-sound-toggle')); });

    await act(async () => { vi.advanceTimersByTime(20_000); });
    await settle();
    expect(started).toHaveLength(2);

    // Three more polls, same order.
    for (let i = 0; i < 3; i += 1) {
      await act(async () => { vi.advanceTimersByTime(20_000); });
      await settle();
    }
    expect(started).toHaveLength(2);
  });

  test('orders already pending at the first load never beep', async () => {
    const { started } = installAudioStub();
    window.localStorage.setItem(NEW_ORDER_SOUND_STORAGE_KEY, 'on');
    storeApi.getOrders.mockResolvedValue({ orders: [pending('o1', 'FL-1'), pending('o2', 'FL-2')] });

    render(<OrdersPage />);
    await settle();
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await settle();

    expect(started).toHaveLength(0);
  });

  test('the choice is remembered across a reload, but the audio permission is not', async () => {
    installAudioStub();
    window.localStorage.setItem(NEW_ORDER_SOUND_STORAGE_KEY, 'on');
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [] })
      .mockResolvedValue({ orders: [pending('o1', 'FL-1')] });

    render(<OrdersPage />);
    await settle();
    // Remembered as on...
    expect(screen.getByTestId('order-sound-toggle').textContent).toBe('Alert sound: on');
    expect(screen.queryByTestId('order-sound-blocked')).toBeNull();

    // ...but no gesture has happened this page load, so there is no context to
    // play through, and the page says so instead of staying quiet about it.
    await act(async () => { vi.advanceTimersByTime(20_000); });
    await settle();
    expect(screen.getByTestId('order-sound-blocked')).toBeTruthy();
  });

  test('a browser with no AudioContext is reported, and nothing throws', async () => {
    delete window.AudioContext;
    storeApi.getOrders.mockResolvedValue({ orders: [] });

    render(<OrdersPage />);
    await settle();
    await act(async () => { fireEvent.click(screen.getByTestId('order-sound-toggle')); });

    expect(screen.getByTestId('order-sound-toggle').textContent).toBe('Alert sound: on');
    expect(screen.getByTestId('order-sound-blocked')).toBeTruthy();
  });

  test('an AudioContext that refuses to construct is reported, and nothing throws', async () => {
    installAudioStub({ failConstruct: true });
    storeApi.getOrders.mockResolvedValue({ orders: [] });

    render(<OrdersPage />);
    await settle();
    await act(async () => { fireEvent.click(screen.getByTestId('order-sound-toggle')); });

    expect(screen.getByTestId('order-sound-blocked')).toBeTruthy();
  });

  test('turning it off again stops the beeps and clears the warning', async () => {
    const { started } = installAudioStub();
    storeApi.getOrders
      .mockResolvedValueOnce({ orders: [] })
      .mockResolvedValue({ orders: [pending('o1', 'FL-1')] });

    render(<OrdersPage />);
    await settle();
    await act(async () => { fireEvent.click(screen.getByTestId('order-sound-toggle')); });
    await act(async () => { fireEvent.click(screen.getByTestId('order-sound-toggle')); });
    expect(screen.getByTestId('order-sound-toggle').textContent).toBe('Alert sound: off');

    await act(async () => { vi.advanceTimersByTime(20_000); });
    await settle();

    expect(started).toHaveLength(0);
    expect(screen.queryByTestId('order-sound-blocked')).toBeNull();
    expect(window.localStorage.getItem(NEW_ORDER_SOUND_STORAGE_KEY)).toBe('off');
  });
});

describe('role access', () => {
  test('a role without order access sees no sound switch', async () => {
    const denied = Object.assign(new Error('forbidden'), { status: 403 });
    storeApi.getOrders.mockRejectedValue(denied);

    render(<OrdersPage />);
    await settle();

    expect(screen.getByText(/role doesn't have order access/i)).toBeTruthy();
    expect(screen.queryByTestId('order-sound-toggle')).toBeNull();
  });
});
