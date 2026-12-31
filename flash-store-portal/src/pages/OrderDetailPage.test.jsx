import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import OrderDetailPage, {
  MONEY_LINES, REFUND_STATUS_LINES, REFUNDS_TITLE, LOAD_ERROR, NOT_FOUND, ratePercent,
} from './OrderDetailPage';
import { storeApi } from '../services/api';

/**
 * src/pages/OrderDetailPage.test.jsx -- partner stores Stage 0 PR 13.
 *
 * One order, with the money on it.
 *
 * THE PROPERTIES THAT MATTER MOST:
 *
 *  1. The screen renders the state the SERVER decided. It never computes a
 *     share, and in the `checking` state it shows no figures at all -- a shop
 *     owner cannot tell a settled number from a disputed one, so a disputed
 *     one is not shown. A mutation that renders the paid breakdown in the
 *     checking state fails here.
 *
 *  2. It promises no payout TIMING, in any state. One sentence is the whole
 *     promise. The timing scan below reads every constant, so a helpful
 *     "within 2 business days" added later fails without anyone remembering
 *     this rule.
 *
 *  3. Nothing private reaches the page. The server already refuses to send
 *     the subaccount code, the customer's address or the driver's pay; this
 *     test proves the screen would not print them even if a future response
 *     carried them, because it names every field it renders.
 *
 *  4. A role that may not see money (Sales Staff) gets no `money` key, and
 *     then there is no money section. Absent means absent -- the page does
 *     not ask again and does not infer.
 */

vi.mock('../components/PortalLayout', () => ({ default: ({ children }) => <div>{children}</div> }));

const ORDER = {
  id: 'ord-1',
  order_number: 'FL-1001',
  status: 'delivered',
  payment_status: 'paid',
  payment_method: 'card',
  subtotal: '400.00',
  delivery_fee: '45.00',
  total: '445.00',
  created_at: '2026-12-29T08:00:00.000Z',
  customer_name: 'Thandi',
  driver_name: 'Sipho',
  is_return_order: false,
  items: [
    { id: 'it-1', product_name: 'Blue hoodie', size: 'M', quantity: 2, total_price: '400.00' },
  ],
};

const PAID_MONEY = {
  state: 'paid',
  itemsRand: 400,
  commissionRand: 60,
  commissionRate: 0.15,
  shareRand: 340,
  refunds: { items: [], owedRand: 0 },
};

const renderPage = () => render(
  <MemoryRouter initialEntries={['/orders/ord-1']}>
    <Routes>
      <Route path="/orders/:orderId" element={<OrderDetailPage />} />
    </Routes>
  </MemoryRouter>,
);

const mockOrder = (body) => vi.spyOn(storeApi, 'getOrder').mockResolvedValue(body);

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('the money block, state by state', () => {
  test('paid: items, the commission with its rate, the share, and the two sentences', async () => {
    mockOrder({ order: ORDER, money: PAID_MONEY });
    renderPage();

    const block = await screen.findByTestId('order-money');
    expect(block).toHaveAttribute('data-state', 'paid');
    expect(screen.getByTestId('money-items')).toHaveTextContent('R400.00');
    expect(screen.getByTestId('money-commission')).toHaveTextContent('R60.00');
    expect(screen.getByTestId('money-share')).toHaveTextContent('R340.00');
    expect(block).toHaveTextContent('15%');
    expect(block).toHaveTextContent(MONEY_LINES.paid);
    expect(block).toHaveTextContent(MONEY_LINES.payout);
  });

  test('checking: the explanation, and NOT ONE FIGURE', async () => {
    mockOrder({ order: ORDER, money: { state: 'checking', refunds: { items: [], owedRand: 0 } } });
    renderPage();

    const block = await screen.findByTestId('order-money');
    expect(block).toHaveAttribute('data-state', 'checking');
    expect(screen.getByTestId('money-checking')).toHaveTextContent(MONEY_LINES.checking);
    expect(block).toHaveTextContent(MONEY_LINES.checkingTitle);
    // The whole point of the state: no share, no commission, no items total.
    expect(screen.queryByTestId('money-share')).toBeNull();
    expect(screen.queryByTestId('money-commission')).toBeNull();
    expect(screen.queryByTestId('money-items')).toBeNull();
    // and no rand figure of any kind inside the block.
    expect(block.textContent).not.toMatch(/R\d/);
  });

  test('unpaid: the breakdown is promised, not shown', async () => {
    mockOrder({ order: ORDER, money: { state: 'unpaid', refunds: { items: [], owedRand: 0 } } });
    renderPage();
    expect(await screen.findByTestId('money-unpaid')).toHaveTextContent(MONEY_LINES.unpaid);
    expect(screen.queryByTestId('money-share')).toBeNull();
  });

  test("no split: Flash's own stock says so plainly", async () => {
    mockOrder({ order: ORDER, money: { state: 'no_split', itemsRand: 400, refunds: { items: [], owedRand: 0 } } });
    renderPage();
    expect(await screen.findByTestId('money-no-split')).toHaveTextContent(MONEY_LINES.noSplit);
    expect(screen.queryByTestId('money-share')).toBeNull();
  });

  test('unavailable: the money failed, the order did not', async () => {
    mockOrder({ order: ORDER, money: { state: 'unavailable', refunds: { items: [], owedRand: 0 } } });
    renderPage();
    expect(await screen.findByTestId('money-unavailable')).toHaveTextContent(MONEY_LINES.unavailable);
    // The order itself is still on the screen.
    expect(screen.getByText('Blue hoodie', { exact: false })).toBeInTheDocument();
  });
});

// ── FOUNDER'S REVIEW, 2026-12-29 ───────────────────────────────────────────
// Both of these used to show the `unpaid` sentence: a refunded order told its
// shop the card payment had not gone through yet, with the refund block
// directly beneath it saying it had.
describe('a refunded order and a return', () => {
  test('refunded says so, and shows no figures', async () => {
    mockOrder({ order: ORDER, money: { state: 'refunded', refunds: { items: [], owedRand: 0 } } });
    renderPage();

    const block = await screen.findByTestId('order-money');
    expect(screen.getByTestId('money-refunded')).toHaveTextContent(MONEY_LINES.refunded);
    expect(screen.queryByTestId('money-unpaid')).toBeNull();
    expect(screen.queryByTestId('money-share')).toBeNull();
    expect(block.textContent).not.toMatch(/R\d/);
  });

  test('an unfinished refund has its own sentence and never the split-mismatch one', async () => {
    mockOrder({ order: ORDER, money: { state: 'refund_open', refunds: { items: [], owedRand: 0 } } });
    renderPage();

    const block = await screen.findByTestId('order-money');
    expect(screen.getByTestId('money-refund-open')).toHaveTextContent(
      "There's a refund on this order that isn't finished yet. You don't need to do anything. This page will update.",
    );
    expect(block).toHaveTextContent(MONEY_LINES.checkingTitle);
    expect(block).not.toHaveTextContent(MONEY_LINES.checking);
    expect(block).not.toHaveTextContent("Paystack's record of this payment doesn't match");
    expect(screen.queryByTestId('money-checking')).toBeNull();
    expect(screen.queryByTestId('money-unpaid')).toBeNull();
    expect(block.textContent).not.toMatch(/R\d/);
  });

  test('a return says there is no money on it for the shop', async () => {
    mockOrder({
      order: { ...ORDER, is_return_order: true, subtotal: '0.00' },
      money: { state: 'return', refunds: { items: [], owedRand: 0 } },
    });
    renderPage();

    expect(await screen.findByTestId('money-return')).toHaveTextContent(MONEY_LINES.returnOrder);
    expect(screen.queryByTestId('money-unpaid')).toBeNull();
    expect(screen.queryByTestId('money-share')).toBeNull();
    // The order itself still shows it is a return.
    expect(screen.getByTestId('return-badge')).toBeInTheDocument();
  });

  test('a refunded order still shows what is owed, if anything is', async () => {
    mockOrder({
      order: ORDER,
      money: {
        state: 'refunded',
        refunds: { items: [{ amountRand: 340, status: 'owed', cause: 'refund' }], owedRand: 340 },
      },
    });
    renderPage();
    expect(await screen.findByTestId('refund-row')).toHaveTextContent(REFUND_STATUS_LINES.owed);
  });
});

describe('what the screen never promises', () => {
  // Founder's rule (2026-12-29): no payout timing, anywhere, in any state.
  // Paystack's settlement timing for a subaccount has never been confirmed in
  // writing, so the screen must not imply one.
  test('no sentence anywhere promises when the money arrives', () => {
    const every = [...Object.values(MONEY_LINES), ...Object.values(REFUND_STATUS_LINES)].join(' ').toLowerCase();
    for (const word of ['day', 'hour', 'week', 'within', 'immediately', 'instantly', 't+', '24', '48', '72']) {
      expect(every).not.toContain(word);
    }
  });

  test('the refund sentence makes no promise about how it is settled', () => {
    const owed = REFUND_STATUS_LINES.owed.toLowerCase();
    // The recovery method is an open agreement decision. Neither an invoice
    // nor an automatic deduction may be implied.
    for (const word of ['invoice', 'deduct', 'automatic', 'taken out', 'withhold']) {
      expect(owed).not.toContain(word);
    }
    expect(REFUND_STATUS_LINES.owed)
      .toBe("That's your share of a refunded order. Flash will contact you about settling it.");
  });
});

describe('refunds on an order', () => {
  test('an owed amount is shown with the agreed wording', async () => {
    mockOrder({
      order: ORDER,
      money: { ...PAID_MONEY, refunds: { items: [{ amountRand: 340, status: 'owed', cause: 'refund' }], owedRand: 340 } },
    });
    renderPage();

    const section = await screen.findByTestId('order-refunds');
    expect(section).toHaveTextContent(REFUNDS_TITLE);
    expect(screen.getByTestId('refund-row')).toHaveTextContent('R340.00');
    expect(screen.getByTestId('refund-row')).toHaveTextContent(REFUND_STATUS_LINES.owed);
  });

  test('settled and written-off rows say there is nothing to pay', async () => {
    mockOrder({
      order: ORDER,
      money: {
        ...PAID_MONEY,
        refunds: {
          items: [
            { amountRand: 10, status: 'recovered', cause: 'refund' },
            { amountRand: 20, status: 'written_off', cause: 'refund' },
          ],
          owedRand: 0,
        },
      },
    });
    renderPage();

    const rows = await screen.findAllByTestId('refund-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(REFUND_STATUS_LINES.recovered);
    expect(rows[1]).toHaveTextContent(REFUND_STATUS_LINES.written_off);
  });

  test('no refunds, no section', async () => {
    mockOrder({ order: ORDER, money: PAID_MONEY });
    renderPage();
    await screen.findByTestId('order-money');
    expect(screen.queryByTestId('order-refunds')).toBeNull();
  });
});

describe('who sees money', () => {
  test('a response with no money key renders no money section at all', async () => {
    mockOrder({ order: ORDER });
    renderPage();
    await waitFor(() => expect(screen.getByTestId('order-summary')).toBeInTheDocument());
    expect(screen.queryByTestId('order-money')).toBeNull();
    expect(screen.queryByTestId('order-refunds')).toBeNull();
    // The order is still fully usable without it.
    expect(screen.getByText('Blue hoodie', { exact: false })).toBeInTheDocument();
  });
});

describe('nothing private reaches the screen', () => {
  test('a response carrying private fields still prints none of them', async () => {
    mockOrder({
      order: {
        ...ORDER,
        dropoff_address: '99 Customer Road, Gqeberha',
        dropoff_lat: '-33.9608',
        dropoff_lng: '25.6022',
        customer_phone: '0820000001',
        driver_phone: '0820000002',
        driver_payout: '67.50',
        cancellation_penalty: '12.34',
      },
      money: { ...PAID_MONEY, subaccount_code: 'ACCT_pr7integration01' },
    });
    const { container } = renderPage();
    await screen.findByTestId('order-money');

    const text = container.textContent;
    // Values, by their full text -- FI-406's lesson: never a fragment a uuid
    // or a rand amount could contain by accident.
    for (const value of [
      '99 Customer Road, Gqeberha', '-33.9608', '25.6022',
      '0820000001', '0820000002', 'ACCT_pr7integration01', 'R67.50', 'R12.34',
    ]) {
      expect(text).not.toContain(value);
    }
  });
});

describe('loading and failure', () => {
  test("404 does not claim the order doesn't exist -- it may be another shop's", async () => {
    const err = new Error('Order not found');
    err.status = 404;
    vi.spyOn(storeApi, 'getOrder').mockRejectedValue(err);
    renderPage();
    expect(await screen.findByText(NOT_FOUND)).toBeInTheDocument();
    expect(screen.queryByTestId('order-money')).toBeNull();
  });

  test('any other failure asks the owner to try again', async () => {
    const err = new Error('boom');
    err.status = 500;
    vi.spyOn(storeApi, 'getOrder').mockRejectedValue(err);
    renderPage();
    expect(await screen.findByText(LOAD_ERROR)).toBeInTheDocument();
  });
});

describe('ratePercent', () => {
  test('a rate becomes a percentage, and a missing one becomes nothing', () => {
    expect(ratePercent(0.15)).toBe('15%');
    expect(ratePercent(0.125)).toBe('12.5%');
    expect(ratePercent(null)).toBeNull();
    expect(ratePercent(undefined)).toBeNull();
  });
});
