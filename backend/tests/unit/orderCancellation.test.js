'use strict';
/**
 * tests/unit/orderCancellation.test.js
 *
 * Production-readiness audit §2.9 (refund lifecycle) — OrderController.
 * cancelOrder previously computed refundMode/split and credited the
 * driver's wallet from a plain, UNLOCKED read taken before the transaction
 * even opened. Two concurrent cancelOrder calls for the same order (a
 * client retry after its own 20s timeout while the first attempt was still
 * running server-side -- the same reachable shape as the §2.8
 * initializePayment race, since this handler's own duration includes a
 * live Paystack refund submission -- or simply two sessions) could both
 * read the pre-cancellation state and both credit the driver's
 * cancellation compensation.
 *
 * The fix: the order is now looked up via SELECT ... FOR UPDATE as the
 * FIRST statement inside the transaction, and every decision (refundMode,
 * split, the cancellable-stage guard, the wallet credit) is made from that
 * fresh, locked read. These tests exercise that guard directly by
 * controlling exactly what each locked SELECT returns.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/services/orderStateMachineService');
jest.mock('../../src/models/DriverWallet');
jest.mock('../../src/services/refundService');
jest.mock('../../src/services/notificationService');

const db = require('../../src/config/database');
const { updateOrderStatus, normalizeState, emitOrderUpdate, notifyOrderStatusChange, releaseOrderRooms } = require('../../src/services/orderStateMachineService');
const DriverWallet = require('../../src/models/DriverWallet');
const RefundService = require('../../src/services/refundService');
const { notifyDriverOrderCancelled } = require('../../src/services/notificationService');
const OrderController = require('../../src/controllers/orderController');

normalizeState.mockImplementation((s) => s);

function mockRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() };
}

function mockReq(overrides = {}) {
  return {
    params: { orderId: 'order-1' },
    userId: 'user-1',
    body: {},
    app: { get: () => null },
    ...overrides,
  };
}

// Builds a pg client mock whose .query() inspects the SQL text and returns
// whatever `lockedRows` currently holds for the FOR UPDATE lookup -- tests
// can mutate `state.lockedRows` between/during calls to simulate a
// concurrently-committed change becoming visible once the lock is granted.
function makeClient(state) {
  return {
    query: jest.fn(async (sql) => {
      const s = sql.trim();
      if (s.startsWith('BEGIN') || s.startsWith('COMMIT') || s.startsWith('ROLLBACK')) {
        return { rows: [] };
      }
      if (/FROM orders\s+WHERE id = \$1 AND user_id = \$2\s+FOR UPDATE/i.test(s)) {
        return { rows: state.lockedRows };
      }
      if (/INSERT INTO order_cancellations/i.test(s)) {
        return { rows: [{ id: 'cancellation-1' }] };
      }
      if (/INSERT INTO order_cancellation_store_shares/i.test(s)) {
        return { rows: [] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  normalizeState.mockImplementation((s) => s);
});

describe('OrderController.cancelOrder — locked-read guard (§2.9)', () => {
  test('returns 404 when the order does not exist or is not owned by this user', async () => {
    const state = { lockedRows: [] };
    db.connect = jest.fn().mockResolvedValue(makeClient(state));

    const res = mockRes();
    await OrderController.cancelOrder(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(DriverWallet.creditAvailable).not.toHaveBeenCalled();
  });

  test('returns 409 and does not credit anything when already past a cancellable stage', async () => {
    const state = { lockedRows: [{ id: 'order-1', status: 'picked_up', payment_method: 'card', payment_status: 'paid' }] };
    db.connect = jest.fn().mockResolvedValue(makeClient(state));

    const res = mockRes();
    await OrderController.cancelOrder(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].error).toBe('Order cannot be cancelled at this stage');
    expect(DriverWallet.creditAvailable).not.toHaveBeenCalled();
    expect(updateOrderStatus).not.toHaveBeenCalled();
  });

  test('returns 409 with a distinct message when the order is already cancelled', async () => {
    const state = { lockedRows: [{ id: 'order-1', status: 'cancelled', payment_method: 'card', payment_status: 'refunded' }] };
    db.connect = jest.fn().mockResolvedValue(makeClient(state));

    const res = mockRes();
    await OrderController.cancelOrder(mockReq(), res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].error).toBe('Order has already been cancelled');
    expect(DriverWallet.creditAvailable).not.toHaveBeenCalled();
  });

  // PR G1 (#106): 'waiting_for_driver' now carries the Terms A9 10% store
  // charge (cancellationTermsA9.test.js); 'preparing' is still a full refund.
  test('full_refund mode: no driver credit, refunds the full payment', async () => {
    const state = {
      lockedRows: [{
        id: 'order-1', status: 'preparing', payment_method: 'card', payment_status: 'paid',
        subtotal: '100.00', delivery_fee: '30.00', driver_id: null,
      }],
    };
    db.connect = jest.fn().mockResolvedValue(makeClient(state));
    updateOrderStatus.mockResolvedValue({ id: 'order-1', user_id: 'user-1', status: 'cancelled' });
    RefundService.refundOrderPayment.mockResolvedValue({ status: 'processing', refund_reference: 'ref-1' });

    const res = mockRes();
    await OrderController.cancelOrder(mockReq(), res);

    expect(DriverWallet.creditAvailable).not.toHaveBeenCalled();
    expect(RefundService.refundOrderPayment).toHaveBeenCalledWith('order-1', 'user-1', 'customer_cancellation');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, refundMode: 'full_refund' }));
  });

  test('pre_pickup_split mode: credits the driver 5% and refunds only the customer share', async () => {
    const state = {
      lockedRows: [{
        id: 'order-1', status: 'driver_assigned', payment_method: 'card', payment_status: 'paid',
        subtotal: '100.00', delivery_fee: '30.00', driver_id: 'driver-1',
        delivery_payment_status: 'assigned', driver_paid: false, driver_payout: '25.00',
      }],
    };
    db.connect = jest.fn().mockResolvedValue(makeClient(state));
    updateOrderStatus.mockResolvedValue({ id: 'order-1', user_id: 'user-1', status: 'cancelled' });
    RefundService.refundOrderPayment.mockResolvedValue({ status: 'processing', refund_reference: 'ref-2' });

    const res = mockRes();
    await OrderController.cancelOrder(mockReq(), res);

    // 5% of R100 subtotal = R5 to the driver; reversePending for the pending payout too.
    expect(DriverWallet.reversePending).toHaveBeenCalledWith(expect.anything(), 'driver-1', 25, 'order-1', 'customer_cancelled');
    expect(DriverWallet.creditAvailable).toHaveBeenCalledWith(
      expect.anything(), 'driver-1', 5, 'order-1', 'pre_pickup_cancellation_compensation',
    );
    // customerItemRefund (95 - store 10%=10 -> 100-10-5=85) + full delivery fee (30) = 115
    // PR 7: the 5th argument tells RefundService how much of the store's
    // share the store already keeps, so a partner order's recovery row
    // records only the rest. Flash-owned orders are unaffected.
    expect(RefundService.refundOrderPayment).toHaveBeenCalledWith('order-1', 'user-1', 'customer_cancellation', 115, { storeKeeps: 10 });
  });

  // PR G1 (#106), Terms A9: the old 0%/8% "driver at the store" tier is
  // gone; the driver at the store is the same 10% store / 5% driver charge.
  test('driver at the store: the same 10% store / 5% driver charge as driver_assigned', async () => {
    const state = {
      lockedRows: [{
        id: 'order-1', status: 'driver_arrived_store', payment_method: 'card', payment_status: 'paid',
        subtotal: '100.00', delivery_fee: '30.00', driver_id: 'driver-1',
        delivery_payment_status: 'assigned', driver_paid: false, driver_payout: '25.00',
      }],
    };
    db.connect = jest.fn().mockResolvedValue(makeClient(state));
    updateOrderStatus.mockResolvedValue({ id: 'order-1', user_id: 'user-1', status: 'cancelled' });
    RefundService.refundOrderPayment.mockResolvedValue({ status: 'processing', refund_reference: 'ref-3' });

    const res = mockRes();
    await OrderController.cancelOrder(mockReq(), res);

    expect(DriverWallet.creditAvailable).toHaveBeenCalledWith(
      expect.anything(), 'driver-1', 5, 'order-1', 'pre_pickup_cancellation_compensation',
    );
    // 85% of 100 = 85 to customer + full 30 delivery fee = 115
    // PR 7: the 5th argument tells RefundService how much of the store's
    // share the store already keeps, so a partner order's recovery row
    // records only the rest. Flash-owned orders are unaffected.
    expect(RefundService.refundOrderPayment).toHaveBeenCalledWith('order-1', 'user-1', 'customer_cancellation', 115, { storeKeeps: 10 });
  });

  // ── Concurrency guard (the actual §2.9 fix) ────────────────────────────────
  test('a second call that only acquires the lock after the first commits sees the fresh state and never double-credits', async () => {
    // Simulates two concurrent cancelOrder calls for the same driver_assigned
    // order: the FIRST call's FOR UPDATE lock is granted immediately (row
    // still driver_assigned); the SECOND call's lock only becomes available
    // AFTER the first has committed -- by which point the row is already
    // 'cancelled'. Modeled here by having the second client's mocked FOR
    // UPDATE query return the POST-commit row directly (exactly what a real
    // row lock would produce once the first transaction releases it).
    const driverAssignedOrder = {
      id: 'order-1', status: 'driver_assigned', payment_method: 'card', payment_status: 'paid',
      subtotal: '100.00', delivery_fee: '30.00', driver_id: 'driver-1',
      delivery_payment_status: 'assigned', driver_paid: false, driver_payout: '25.00',
    };
    const alreadyCancelledOrder = { ...driverAssignedOrder, status: 'cancelled' };

    const firstClientState = { lockedRows: [driverAssignedOrder] };
    const secondClientState = { lockedRows: [alreadyCancelledOrder] };

    let connectCall = 0;
    db.connect = jest.fn(async () => {
      connectCall += 1;
      return makeClient(connectCall === 1 ? firstClientState : secondClientState);
    });
    updateOrderStatus.mockResolvedValue({ id: 'order-1', user_id: 'user-1', status: 'cancelled' });
    RefundService.refundOrderPayment.mockResolvedValue({ status: 'processing', refund_reference: 'ref-4' });

    const res1 = mockRes();
    const res2 = mockRes();

    await OrderController.cancelOrder(mockReq(), res1);
    await OrderController.cancelOrder(mockReq(), res2);

    // The first call is the one genuine cancellation: exactly one driver
    // credit, ever, across both calls -- not one per call.
    expect(DriverWallet.creditAvailable).toHaveBeenCalledTimes(1);
    expect(res1.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

    // The second call is rejected outright, before touching the wallet.
    expect(res2.status).toHaveBeenCalledWith(409);
    expect(res2.json.mock.calls[0][0].error).toBe('Order has already been cancelled');
  });
});

// G-C finding #6e: a customer cancelling an order that already has a driver
// now tells that driver (socket for an open app, push otherwise).
describe('OrderController.cancelOrder: the assigned driver is told', () => {
  function cancelWith(row) {
    db.connect = jest.fn().mockResolvedValue(makeClient({ lockedRows: [row] }));
    updateOrderStatus.mockResolvedValue({ id: 'order-1', user_id: 'user-1', status: 'cancelled' });
    RefundService.refundOrderPayment.mockResolvedValue({ status: 'processing', refund_reference: 'ref-9' });
    const emitted = [];
    const io = { to: jest.fn((room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) })) };
    return { emitted, req: mockReq({ app: { get: () => io } }) };
  }

  test('with a driver: socket event to that driver and a push', async () => {
    const { emitted, req } = cancelWith({
      id: 'order-1', status: 'driver_assigned', payment_method: 'card', payment_status: 'paid',
      subtotal: '100.00', delivery_fee: '30.00', driver_id: 'driver-1',
      delivery_payment_status: 'assigned', driver_paid: false, driver_payout: '25.00',
    });

    await OrderController.cancelOrder(req, mockRes());

    expect(emitted).toContainEqual({ room: 'driver:driver-1', event: 'order_cancelled', payload: { orderId: 'order-1' } });
    expect(notifyDriverOrderCancelled).toHaveBeenCalledWith('driver-1', 'order-1');
  });

  test('without a driver: no driver event or push', async () => {
    const { emitted, req } = cancelWith({
      id: 'order-1', status: 'preparing', payment_method: 'card', payment_status: 'paid',
      subtotal: '100.00', delivery_fee: '30.00', driver_id: null,
    });

    await OrderController.cancelOrder(req, mockRes());

    expect(emitted.filter((e) => e.event === 'order_cancelled')).toHaveLength(0);
    expect(notifyDriverOrderCancelled).not.toHaveBeenCalled();
  });
});

// ─── FI-329: the cancelled order's rooms are released ───────────────────────
//
// Found in the founder's review of PR #169. cancelOrder passes its own
// externalClient to updateOrderStatus, so updateOrderStatus's terminal-state
// release does NOT run — it belongs to this caller, exactly like the
// emitOrderUpdate above it. Without it, a customer cancelling pre-pickup left
// the assigned driver sitting in order:<id> and chat:<id> for a cancelled
// order: FI-329's exact case.

describe('OrderController.cancelOrder — FI-329 room release', () => {
  function cancelWith(row, { failUpdate = false } = {}) {
    db.connect = jest.fn().mockResolvedValue(makeClient({ lockedRows: [row] }));
    if (failUpdate) {
      updateOrderStatus.mockRejectedValue(new Error('injected failure before COMMIT'));
    } else {
      updateOrderStatus.mockResolvedValue({ id: 'order-1', user_id: 'user-1', status: 'cancelled' });
    }
    RefundService.refundOrderPayment.mockResolvedValue({ status: 'processing', refund_reference: 'ref-ev' });
    const io = { to: jest.fn(() => ({ emit: jest.fn() })), in: jest.fn(() => ({ socketsLeave: jest.fn() })) };
    return { io, req: mockReq({ app: { get: () => io } }) };
  }

  const ASSIGNED = {
    id: 'order-1', status: 'driver_assigned', payment_method: 'card', payment_status: 'paid',
    subtotal: '100.00', delivery_fee: '30.00', driver_id: 'driver-1',
    delivery_payment_status: 'assigned', driver_paid: false, driver_payout: '25.00',
  };

  test('with a driver assigned: that driver is released from the order\'s rooms', async () => {
    const { io, req } = cancelWith(ASSIGNED);

    await OrderController.cancelOrder(req, mockRes());

    expect(releaseOrderRooms).toHaveBeenCalledTimes(1);
    expect(releaseOrderRooms).toHaveBeenCalledWith(io, 'order-1', 'driver-1');
  });

  test('with no driver: still called, so the access cache for the order is invalidated', async () => {
    // releaseOrderRooms skips the eviction on a null driverId and invalidates
    // only — proved in tests/unit/orderRoomEviction.test.js. Calling it
    // unconditionally is what keeps this path from drifting from the rule.
    const { io, req } = cancelWith({
      id: 'order-1', status: 'preparing', payment_method: 'card', payment_status: 'paid',
      subtotal: '100.00', delivery_fee: '30.00', driver_id: null,
    });

    await OrderController.cancelOrder(req, mockRes());

    expect(releaseOrderRooms).toHaveBeenCalledWith(io, 'order-1', null);
  });

  test('releases nothing when the transaction rolls back', async () => {
    const { req } = cancelWith(ASSIGNED, { failUpdate: true });

    await OrderController.cancelOrder(req, mockRes());

    // Nothing was cancelled, so the driver still owns the order and must stay
    // in its rooms. An eviction here would strand them with no way back.
    expect(releaseOrderRooms).not.toHaveBeenCalled();
  });
});
