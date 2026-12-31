'use strict';
/**
 * tests/unit/storeOrderController.test.js
 *
 * The Store Admin Portal's Orders backend: the list/detail reads a store owner
 * sees, and the three real state-machine actions they can take (accept, reject,
 * mark ready). This is the file Phase 2's payouts will build on, and it carries
 * the per-request tenant-isolation checks for anything keyed by :orderId --
 * requireOwnStore cannot help there, because the id in the URL is an order id,
 * not a store id. So the isolation has to live here, and it has to be tested
 * here.
 *
 * Every assertion is against what the controller actually sends to the database
 * or returns to the client -- not a re-implementation of its logic.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/orderStateMachineService', () => ({
  acceptOrder: jest.fn(),
  rejectPendingAcceptance: jest.fn(),
  markReadyForPickup: jest.fn(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));

const db = require('../../src/config/database');
const StoreAction = require('../../src/models/StoreAction');
const {
  acceptOrder,
  rejectPendingAcceptance,
  markReadyForPickup,
} = require('../../src/services/orderStateMachineService');
const StoreOrderController = require('../../src/controllers/storeOrderController');

const MY_STORE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_STORE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function mockReq(overrides = {}) {
  return {
    storeId: MY_STORE,
    storeUserId: 'user-1',
    query: {},
    params: {},
    app: { get: jest.fn(() => null) },
    ...overrides,
  };
}

beforeEach(() => jest.clearAllMocks());

describe('listOrders', () => {
  test('scopes the query to the token\'s store, never a client-supplied one', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await StoreOrderController.listOrders(mockReq({ query: { storeId: OTHER_STORE } }), mockRes());

    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/WHERE o\.store_id = \$1/);
    expect(params[0]).toBe(MY_STORE);
    expect(params).not.toContain(OTHER_STORE);
  });

  test('applies a status filter as a bound parameter, not string interpolation', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await StoreOrderController.listOrders(mockReq({ query: { status: 'delivered' } }), mockRes());

    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/AND o\.status = \$2/);
    expect(params).toContain('delivered');
  });

  test('clamps pagination rather than trusting the client', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    await StoreOrderController.listOrders(mockReq({ query: { page: '-5', limit: '9999' } }), res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ page: 1, limit: 100 }));
  });

  test('a garbage limit falls back to the default instead of becoming NaN', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    await StoreOrderController.listOrders(mockReq({ query: { limit: 'abc' } }), res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ limit: 25 }));
  });

  test('a database failure is a 500, not an unhandled rejection', async () => {
    db.query.mockRejectedValue(new Error('connection lost'));
    const res = mockRes();
    await StoreOrderController.listOrders(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('getOrder — tenant isolation', () => {
  test('returns another store\'s order as 404, never its contents', async () => {
    db.query.mockResolvedValue({ rows: [{ id: ORDER_ID, store_id: OTHER_STORE, total: '500.00' }] });
    const res = mockRes();
    await StoreOrderController.getOrder(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    // 404 rather than 403 deliberately: a 403 would confirm the order exists.
    expect(res.json).toHaveBeenCalledWith({ error: 'Order not found' });
    const returned = res.json.mock.calls[0][0];
    expect(returned.order).toBeUndefined();
  });

  test('returns the order when it does belong to this store', async () => {
    const order = { id: ORDER_ID, store_id: MY_STORE, total: '500.00' };
    db.query.mockResolvedValue({ rows: [order] });
    const res = mockRes();
    await StoreOrderController.getOrder(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.json).toHaveBeenCalledWith({ order });
  });

  test('a genuinely missing order is also 404', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    await StoreOrderController.getOrder(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('accept / reject / markReady — ownership is checked before anything runs', () => {
  test.each([
    ['accept', 'accept', acceptOrder],
    ['reject', 'reject', rejectPendingAcceptance],
    ['markReady', 'markReady', markReadyForPickup],
  ])('%s refuses to act on another store\'s order', async (_label, method, stateMachineFn) => {
    db.query.mockResolvedValue({ rows: [{ store_id: OTHER_STORE }] });
    const res = mockRes();

    await StoreOrderController[method](mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    // The critical assertion: the state machine must never be reached at all,
    // so a cross-tenant call cannot mutate another store's order even partially.
    expect(stateMachineFn).not.toHaveBeenCalled();
    expect(StoreAction.log).not.toHaveBeenCalled();
  });

  test('accept runs the state machine and audit-logs when the order is ours', async () => {
    db.query.mockResolvedValue({ rows: [{ store_id: MY_STORE }] });
    acceptOrder.mockResolvedValue({ order: { id: ORDER_ID, status: 'preparing' } });
    const res = mockRes();

    await StoreOrderController.accept(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(acceptOrder).toHaveBeenCalledWith(
      ORDER_ID,
      expect.objectContaining({ actorId: 'user-1', actorRole: 'store' }),
    );
    expect(StoreAction.log).toHaveBeenCalledWith(
      'user-1', MY_STORE, 'order_accept', 'orders', ORDER_ID,
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Order accepted — now preparing.' }),
    );
  });

  test('reject passes a reason through to the state machine', async () => {
    db.query.mockResolvedValue({ rows: [{ store_id: MY_STORE }] });
    rejectPendingAcceptance.mockResolvedValue({ id: ORDER_ID, status: 'cancelled' });
    await StoreOrderController.reject(mockReq({ params: { orderId: ORDER_ID } }), mockRes());

    expect(rejectPendingAcceptance).toHaveBeenCalledWith(
      ORDER_ID,
      expect.objectContaining({ reason: expect.stringMatching(/Store Admin Portal/) }),
    );
  });

  test('an order that no longer exists is 404 and never reaches the state machine', async () => {
    db.query.mockResolvedValue({ rows: [] });
    const res = mockRes();
    await StoreOrderController.accept(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(acceptOrder).not.toHaveBeenCalled();
  });

  // A state-machine refusal is the store owner's mistake (they clicked Accept
  // on an order that already moved on), not a server fault, and must read as
  // one. These two fragments are the real ones the controller classifies on --
  // asserting against invented wording would pass while proving nothing.
  test.each([
    ['Illegal transition from delivered to preparing'],
    ['Order is not awaiting store acceptance'],
  ])('a state-machine refusal (%s) surfaces as 400, not 500', async (message) => {
    db.query.mockResolvedValue({ rows: [{ store_id: MY_STORE }] });
    acceptOrder.mockRejectedValue(new Error(message));
    const res = mockRes();

    await StoreOrderController.accept(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  test('an unexpected fault is still a 500', async () => {
    db.query.mockResolvedValue({ rows: [{ store_id: MY_STORE }] });
    acceptOrder.mockRejectedValue(new Error('connection terminated unexpectedly'));
    const res = mockRes();

    await StoreOrderController.accept(mockReq({ params: { orderId: ORDER_ID } }), res);

    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('getAnalytics', () => {
  test('every aggregate query is scoped to this store', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await StoreOrderController.getAnalytics(mockReq({ query: {} }), mockRes());

    expect(db.query).toHaveBeenCalled();
    for (const [sql, params] of db.query.mock.calls) {
      expect(sql).toMatch(/store_id = \$1/);
      expect(params[0]).toBe(MY_STORE);
    }
  });

  test('a database failure is a 500', async () => {
    db.query.mockRejectedValue(new Error('boom'));
    const res = mockRes();
    await StoreOrderController.getAnalytics(mockReq({ query: {} }), res);

    expect(res.status).toHaveBeenCalledWith(500);
  });

  // Regression guard. This reported SUM(total) — subtotal PLUS delivery_fee —
  // as the store's revenue, showing a store money that was never its own and
  // that Store Settlement will never pay it. The gap would have first become
  // visible on the day real settlement money arrived, which is the worst
  // possible moment to find it. FINANCIAL_DOMAIN_SPECIFICATION.md §1 forbids
  // combining Delivery Fee with the store's item revenue anywhere.
  test('revenue sums subtotal only — never total, which includes the delivery fee', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await StoreOrderController.getAnalytics(mockReq({ query: {} }), mockRes());

    const revenueQueries = db.query.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /as revenue/i.test(sql));

    // Both the summary tile and the daily breakdown compute it.
    expect(revenueQueries).toHaveLength(2);
    for (const sql of revenueQueries) {
      expect(sql).toMatch(/SUM\(subtotal\)/);
      expect(sql).not.toMatch(/SUM\(total\)/);
      // delivery_fee must not sneak back in by another route either.
      expect(sql).not.toMatch(/delivery_fee/);
    }
  });

  test('refunded orders stay excluded from revenue', async () => {
    // refundService moves a refunded order to payment_status 'refunded' (and a
    // failed refund to 'refund_failed'), so filtering on 'paid' is what keeps
    // reversed money out of the figure. Asserted so the filter is not loosened
    // later without someone noticing it also re-admits refunds.
    db.query.mockResolvedValue({ rows: [] });
    await StoreOrderController.getAnalytics(mockReq({ query: {} }), mockRes());

    for (const [sql] of db.query.mock.calls.filter(([s]) => /as revenue/i.test(s))) {
      expect(sql).toMatch(/payment_status = 'paid'/);
    }
  });
});

// ── Stage 0 PR 13: the money on an order, and FI-409's allow-list ──────────
//
// The response-level guard lives in tests/integration/storeOrderMoney.test.js,
// where Postgres returns the real columns. What is checkable HERE, and what
// actually prevents the leak, is the SQL: a column that is never selected can
// never be serialized. Both guards exist deliberately -- the integration one
// catches a column arriving some other way, this one catches `o.*` coming back.
describe('getOrder — FI-409: the store-safe column allow-list', () => {
  // Full field names, as the founder asked. Not fragments: a short needle is
  // how FI-406 happened.
  const FORBIDDEN_COLUMNS = [
    'dropoff_address',
    'dropoff_lat',
    'dropoff_lng',
    'customer_phone',
    'driver_phone',
    'driver_payout',
    'cancellation_penalty',
  ];

  test('the detail query selects no forbidden column, and no o.* either', async () => {
    db.query.mockResolvedValue({ rows: [{ id: ORDER_ID, store_id: MY_STORE }] });
    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: 'owner' }), mockRes(),
    );

    const [sql] = db.query.mock.calls[0];
    for (const column of FORBIDDEN_COLUMNS) {
      expect(sql).not.toContain(column);
    }
    // `o.*` is what used to hand a shop all 60 columns of the orders row.
    expect(sql).not.toMatch(/o\.\*/);
    expect(sql).not.toMatch(/u\.phone/);
    expect(sql).not.toMatch(/d\.phone/);
  });

  test('the list query selects no forbidden column either', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await StoreOrderController.listOrders(mockReq(), mockRes());

    const [sql] = db.query.mock.calls[0];
    for (const column of FORBIDDEN_COLUMNS) {
      expect(sql).not.toContain(column);
    }
    expect(sql).not.toMatch(/o\.\*/);
  });

  test('driver_name is kept — a shop needs to know who collected', async () => {
    db.query.mockResolvedValue({ rows: [{ id: ORDER_ID, store_id: MY_STORE }] });
    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: 'owner' }), mockRes(),
    );
    expect(db.query.mock.calls[0][0]).toMatch(/d\.name as driver_name/);
  });
});

describe('getOrder — who may see the money (founder, 2026-12-29)', () => {
  function orderRow() {
    return {
      id: ORDER_ID, store_id: MY_STORE, payment_status: 'paid',
      subtotal: '100.00', store_commission: '10.00', commission_rate_applied: '0.1',
    };
  }

  test.each(['owner', 'store_manager'])('%s gets a money block', async (role) => {
    db.query
      .mockResolvedValueOnce({ rows: [orderRow()] })   // the order
      .mockResolvedValueOnce({ rows: [] })             // the payment
      .mockResolvedValueOnce({ rows: [] });            // the recoveries
    const res = mockRes();

    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: role }), res,
    );

    const body = res.json.mock.calls[0][0];
    expect(body.money).toBeDefined();
    expect(body.money.state).toBe('unpaid');
  });

  test('sales_staff gets NO money block and no stamped commission', async () => {
    db.query.mockResolvedValue({ rows: [orderRow()] });
    const res = mockRes();

    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: 'sales_staff' }), res,
    );

    const body = res.json.mock.calls[0][0];
    expect(body.money).toBeUndefined();
    expect(body.order.store_commission).toBeUndefined();
    expect(body.order.commission_rate_applied).toBeUndefined();
    // The order itself is still theirs to see and action.
    expect(body.order.id).toBe(ORDER_ID);
  });

  test('a role this build does not know gets no money', async () => {
    db.query.mockResolvedValue({ rows: [orderRow()] });
    const res = mockRes();

    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: 'marketing' }), res,
    );

    expect(res.json.mock.calls[0][0].money).toBeUndefined();
  });

  test("another store's order is 404 with no money block at all", async () => {
    db.query.mockResolvedValue({ rows: [{ id: ORDER_ID, store_id: OTHER_STORE }] });
    const res = mockRes();

    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: 'owner' }), res,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    const body = res.json.mock.calls[0][0];
    expect(body).toEqual({ error: 'Order not found' });
    // Only the order read ran: the money reads are never even attempted for an
    // order this store does not own.
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('a failed money read is a state, not a 500 — the order still loads', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [orderRow()] })
      .mockRejectedValue(new Error('payments unavailable'));
    const res = mockRes();

    await StoreOrderController.getOrder(
      mockReq({ params: { orderId: ORDER_ID }, storeRole: 'owner' }), res,
    );

    expect(res.status).not.toHaveBeenCalledWith(500);
    const body = res.json.mock.calls[0][0];
    expect(body.order.id).toBe(ORDER_ID);
    expect(body.money.state).toBe('unavailable');
  });
});

describe('getAnalytics — FI-407 and the week/month summary', () => {
  test('returns are excluded from every count and sum', async () => {
    db.query.mockResolvedValue({ rows: [{ order_count: '0', revenue: '0' }] });
    await StoreOrderController.getAnalytics(mockReq({ query: {} }), mockRes());

    const counting = db.query.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /as revenue|AS orders|AS item_sales/i.test(sql));

    expect(counting.length).toBeGreaterThan(0);
    for (const sql of counting) {
      expect(sql).toMatch(/is_return_order IS NOT TRUE/);
    }
  });

  test('this week and this month are both reported, with their date ranges', async () => {
    db.query.mockResolvedValue({
      // settled_item_sales is the column the share is built from after the
      // founder's review of 2026-12-29 -- a checked order stays in item_sales
      // and leaves this one, so the two are deliberately separate.
      rows: [{
        order_count: '1', revenue: '10',
        orders: 1, item_sales: '10', settled_item_sales: '10', commission: '1',
        checking: 0, owed: '0',
      }],
    });
    const res = mockRes();

    await StoreOrderController.getAnalytics(mockReq({ query: {} }), res);

    const { periods } = res.json.mock.calls[0][0];
    expect(Object.keys(periods).sort()).toEqual(['month', 'week']);
    expect(periods.week.from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(periods.month.from).toMatch(/-01$/);
    expect(periods.week.shareRand).toBe(9);
  });

  test('the week starts on a Monday, so it matches the Monday shop email', async () => {
    db.query.mockResolvedValue({ rows: [{ order_count: '0', revenue: '0' }] });
    const res = mockRes();

    await StoreOrderController.getAnalytics(mockReq({ query: {} }), res);

    const { periods } = res.json.mock.calls[0][0];
    const day = new Date(`${periods.week.from}T00:00:00Z`).getUTCDay();
    expect(day).toBe(1);
  });

  test('a failing period read leaves the rest of the screen working', async () => {
    let call = 0;
    db.query.mockImplementation(async (sql) => {
      call += 1;
      if (/AS item_sales/i.test(sql)) throw new Error('summary down');
      return { rows: [{ order_count: '2', revenue: '20', owed: '0' }] };
    });
    const res = mockRes();

    await StoreOrderController.getAnalytics(mockReq({ query: {} }), res);

    const body = res.json.mock.calls[0][0];
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(body.summary.orderCount).toBe(2);
    expect(body.periods.week).toBeNull();
    expect(call).toBeGreaterThan(3);
  });
});
