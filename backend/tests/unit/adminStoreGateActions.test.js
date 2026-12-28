'use strict';
/**
 * tests/unit/adminStoreGateActions.test.js
 *
 * Partner stores Stage 0 PR 8 -- the admin panel's three store gate actions.
 *
 * The point of this file is the plumbing that is easy to get wrong and
 * invisible when it is:
 *
 *   - OPENING THE FORM MUST DO NOTHING. AdminJS renders a component with a
 *     GET; a handler that acted on it would try to open a window with an
 *     empty email every time the page loaded.
 *   - THE TYPED VALUE MUST REACH THE SERVICE, trimmed, and an empty one must
 *     be refused with a message rather than passed on.
 *   - A REFUSAL MUST EXPLAIN ITSELF. A TestWindowError's own message is shown
 *     (it names the missing gate); anything else is replaced with a generic
 *     line, so an internal error cannot leak into the panel.
 *   - THE ACTIONS ARE ONLY OFFERED on an accepted partner store, never on
 *     Flash's own shop and never on an application still under review.
 *   - THE "window opened" ALERT CARRIES NO EMAIL ADDRESS, and a failed alert
 *     never fails the action.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/storeTestWindow');
jest.mock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({}) }));

const storeTestWindow = require('../../src/services/storeTestWindow');
const alertService = require('../../src/services/alertService');
const storeGates = require('../../src/services/storeGates');
const {
  openTestWindowAction, closeTestWindowAction, markTestOrderVerifiedAction,
} = require('../../src/adminStoreGateActions');

const STORE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// jest.mock of the service replaces the class too, so the real one is needed
// for the `instanceof` branch the handlers use.
class TestWindowError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
storeTestWindow.TestWindowError = TestWindowError;

const record = (over = {}) => {
  const params = { status: 'approved', is_flash_owned: false, name: 'Thandi Boutique', ...over };
  return { id: () => STORE_ID, param: (k) => params[k], toJSON: () => ({ params }) };
};
const context = (over = {}) => ({ record: record(over), currentAdmin: { id: 'admin-1' } });

beforeEach(() => jest.clearAllMocks());

describe('when the three actions are offered', () => {
  const actions = {
    open: openTestWindowAction(null),
    close: closeTestWindowAction(),
    verify: markTestOrderVerifiedAction(null),
  };

  test('only on an accepted partner store', () => {
    for (const action of Object.values(actions)) {
      expect(action.isAccessible({ record: record() })).toBe(true);
      expect(action.isAccessible({ record: record({ is_flash_owned: true }) })).toBe(false);
      for (const status of ['pending', 'under_review', 'rejected', 'suspended']) {
        expect(action.isAccessible({ record: record({ status }) })).toBe(false);
      }
      expect(action.isAccessible({ record: null })).toBe(false);
    }
  });

  test('without a registered component each still guards with a confirm', () => {
    for (const action of Object.values(actions)) {
      expect(action.component).toBe(false);
      expect(typeof action.guard).toBe('string');
    }
  });

  test('with the component, the confirm is replaced by the form', () => {
    const withForm = openTestWindowAction('StoreGateAction');
    expect(withForm.component).toBe('StoreGateAction');
    expect(withForm.guard).toBeUndefined();
  });
});

describe('Open test window', () => {
  const action = openTestWindowAction(null);

  test('opening the form does nothing at all', async () => {
    await action.handler({ method: 'get' }, {}, context());
    expect(storeTestWindow.openWindow).not.toHaveBeenCalled();
    expect(alertService.raise).not.toHaveBeenCalled();
  });

  test('an empty email is refused before the service is called', async () => {
    const out = await action.handler({ method: 'post', payload: { customer_email: '   ' } }, {}, context());
    expect(storeTestWindow.openWindow).not.toHaveBeenCalled();
    expect(out.notice).toEqual({ message: expect.stringMatching(/email address/i), type: 'error' });
  });

  test('the trimmed email reaches the service, and the alert carries no address', async () => {
    const expiresAt = new Date('2026-12-28T13:00:00.000Z');
    storeTestWindow.openWindow.mockResolvedValue({ windowId: 'w-1', userId: 'u-1', expiresAt });
    const out = await action.handler(
      { method: 'post', payload: { customer_email: '  Tester@Example.test ' } }, {}, context(),
    );

    expect(storeTestWindow.openWindow).toHaveBeenCalledWith({
      storeId: STORE_ID, adminId: 'admin-1', customerEmail: 'Tester@Example.test',
    });
    expect(out.notice.type).toBe('success');
    expect(out.notice.message).toContain(expiresAt.toISOString());

    const alert = alertService.raise.mock.calls[0][0];
    expect(alert.event).toBe('store_test_window_opened');
    expect(alert.lines[0]).toBe(`Store: ${STORE_ID}`);
    expect(alert.lines[1]).toContain(String(storeGates.TEST_WINDOW_MINUTES));
    expect(JSON.stringify(alert)).not.toMatch(/Tester|example\.test|@/);
  });

  test('a refusal shows the reason the service gave', async () => {
    storeTestWindow.openWindow.mockRejectedValue(
      new TestWindowError('gates_unmet', 'This shop still needs: where you get paid.'),
    );
    const out = await action.handler({ method: 'post', payload: { customer_email: 'a@b.test' } }, {}, context());
    expect(out.notice).toEqual({
      message: 'This shop still needs: where you get paid.', type: 'error',
    });
  });

  test('an unexpected error is not leaked into the panel', async () => {
    storeTestWindow.openWindow.mockRejectedValue(new Error('relation "admin_actions" does not exist'));
    const out = await action.handler({ method: 'post', payload: { customer_email: 'a@b.test' } }, {}, context());
    expect(out.notice).toEqual({ message: 'Could not open a test window.', type: 'error' });
  });

  test('a failed alert never fails the action', async () => {
    storeTestWindow.openWindow.mockResolvedValue({ windowId: 'w-2', userId: 'u-1', expiresAt: new Date() });
    alertService.raise.mockRejectedValue(new Error('Resend is down'));
    const out = await action.handler({ method: 'post', payload: { customer_email: 'a@b.test' } }, {}, context());
    expect(out.notice.type).toBe('success');
  });
});

describe('Close test window', () => {
  const action = closeTestWindowAction();

  test('says what it actually did', async () => {
    storeTestWindow.closeWindow.mockResolvedValue({ closed: true, windowId: 'w-1' });
    const closed = await action.handler({ method: 'post' }, {}, context());
    expect(closed.notice).toEqual({ message: 'Test window closed.', type: 'success' });

    storeTestWindow.closeWindow.mockResolvedValue({ closed: false });
    const none = await action.handler({ method: 'post' }, {}, context());
    expect(none.notice).toEqual({ message: 'No test window was open.', type: 'success' });
  });
});

describe('Test order verified (gate 5)', () => {
  const action = markTestOrderVerifiedAction(null);

  test('opening the form verifies nothing', async () => {
    await action.handler({ method: 'get' }, {}, context());
    expect(storeTestWindow.verifyTestOrder).not.toHaveBeenCalled();
  });

  test('an empty order number is refused before the service is called', async () => {
    const out = await action.handler({ method: 'post', payload: {} }, {}, context());
    expect(storeTestWindow.verifyTestOrder).not.toHaveBeenCalled();
    expect(out.notice).toEqual({ message: expect.stringMatching(/number/i), type: 'error' });
  });

  test('the order number reaches the service, trimmed', async () => {
    storeTestWindow.verifyTestOrder.mockResolvedValue({ ok: true, checks: {} });
    const out = await action.handler(
      { method: 'post', payload: { order_number: ' FL-2026-000123 ' } }, {}, context(),
    );
    expect(storeTestWindow.verifyTestOrder).toHaveBeenCalledWith({
      storeId: STORE_ID, adminId: 'admin-1', orderNumber: 'FL-2026-000123',
    });
    expect(out.notice).toEqual({
      message: expect.stringMatching(/now live to customers/), type: 'success',
    });
  });

  test('a failed check is reported in the service\u2019s own words', async () => {
    storeTestWindow.verifyTestOrder.mockRejectedValue(
      new TestWindowError('checks_failed', 'That order does not prove this shop works. Failed: split_applied.'),
    );
    const out = await action.handler({ method: 'post', payload: { order_number: 'x' } }, {}, context());
    expect(out.notice.message).toContain('split_applied');
    expect(out.notice.type).toBe('error');
  });

  test('an unexpected error is not leaked into the panel', async () => {
    storeTestWindow.verifyTestOrder.mockRejectedValue(new Error('deadlock detected'));
    const out = await action.handler({ method: 'post', payload: { order_number: 'x' } }, {}, context());
    expect(out.notice).toEqual({ message: 'Could not verify that order.', type: 'error' });
  });
});
