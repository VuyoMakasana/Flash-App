'use strict';

/**
 * adminStoreGateActions.js -- partner stores Stage 0 PR 8.
 *
 * The admin panel's three actions on a store for GATE 5, the test order:
 *
 *   openTestWindow        open a 60-minute window in which ONE named customer
 *                         account can see and order from a shop that passes
 *                         gates 1-4. Without it the test order could never be
 *                         placed at all -- the second deadlock, see
 *                         services/storeTestWindow.js.
 *   closeTestWindow       close it early.
 *   markTestOrderVerified GATE 5 itself: verify a real test order against five
 *                         named checks and record the mark that takes the shop
 *                         live.
 *
 * WHY THIS FILE EXISTS AT ALL. Two of the three need a typed value -- an email
 * address and an order number -- and an AdminJS record action with
 * `component: false` renders a plain confirm dialog with NO form, so
 * `request.payload` would always be empty and both actions would always fail.
 * That is the documented limitation this codebase already hit for
 * `rejectOrder`. The proven way round it is a registered component
 * (adminComponents/StoreGateAction.jsx) posting a FormData payload, exactly as
 * adminRefundAction.js and adminReturnActions.js do -- and, like them, the
 * actions live in their own module so they can be tested without AdminJS.
 *
 * Every handler returns early on a GET: that request only renders the form.
 */

const storeTestWindow = require('./services/storeTestWindow');
const storeGates = require('./services/storeGates');
const alertService = require('./services/alertService');

/** The gate actions only make sense on an accepted partner store. */
const isPartnerStore = ({ record }) => Boolean(record)
  && record.param('status') === 'approved'
  && record.param('is_flash_owned') !== true;

/** A TestWindowError says something useful; anything else must not leak. */
const niceError = (err, fallback) => (err instanceof storeTestWindow.TestWindowError
  ? err.message
  : fallback);

function openTestWindowAction(component) {
  return {
    actionType: 'record',
    icon: 'Clock',
    label: 'Open test window',
    component: component || false,
    guard: component
      ? undefined
      : 'Open a 60-minute test window? You will need the test account\u2019s email address.',
    isAccessible: isPartnerStore,
    handler: async (request, _response, context) => {
      const { record, currentAdmin } = context;
      if (request.method !== 'post') {
        return { record: record.toJSON(currentAdmin) };
      }
      const customerEmail = String(request.payload?.customer_email ?? '').trim();
      if (!customerEmail) {
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: 'Type the test account\u2019s email address first.', type: 'error' },
        };
      }
      try {
        const out = await storeTestWindow.openWindow({
          storeId: record.id(), adminId: currentAdmin.id, customerEmail,
        });
        // Ids and times only: the alert never carries the account's address.
        await alertService.raise({
          event: 'store_test_window_opened',
          title: 'A store test window was opened',
          lines: [
            `Store: ${record.id()}`,
            `Open for ${storeGates.TEST_WINDOW_MINUTES} minutes, until ${out.expiresAt.toISOString()}.`,
            'One named customer account can see and order from this shop. Nobody else can.',
            'The order is REAL and takes real money.',
          ],
        }).catch(() => null);
        return {
          record: record.toJSON(currentAdmin),
          notice: {
            message: `Test window open until ${out.expiresAt.toISOString()}. `
              + 'Place the order from that account now, then come back and confirm it.',
            type: 'success',
          },
        };
      } catch (err) {
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: niceError(err, 'Could not open a test window.'), type: 'error' },
        };
      }
    },
  };
}

function closeTestWindowAction() {
  return {
    actionType: 'record',
    icon: 'XCircle',
    label: 'Close test window',
    component: false,
    guard: 'Close the test window? The shop stops being visible to the test account.',
    isAccessible: isPartnerStore,
    handler: async (request, _response, context) => {
      const { record, currentAdmin } = context;
      try {
        const out = await storeTestWindow.closeWindow({
          storeId: record.id(), adminId: currentAdmin.id,
        });
        return {
          record: record.toJSON(currentAdmin),
          notice: {
            message: out.closed ? 'Test window closed.' : 'No test window was open.',
            type: 'success',
          },
        };
      } catch (err) {
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: niceError(err, 'Could not close the test window.'), type: 'error' },
        };
      }
    },
  };
}

function markTestOrderVerifiedAction(component) {
  return {
    actionType: 'record',
    icon: 'CheckCircle',
    label: 'Test order verified',
    component: component || false,
    guard: component
      ? undefined
      : 'Confirm the test order? You will need the order number.',
    isAccessible: isPartnerStore,
    handler: async (request, _response, context) => {
      const { record, currentAdmin } = context;
      if (request.method !== 'post') {
        return { record: record.toJSON(currentAdmin) };
      }
      const orderNumber = String(request.payload?.order_number ?? '').trim();
      if (!orderNumber) {
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: 'Type the test order\u2019s number first.', type: 'error' },
        };
      }
      try {
        await storeTestWindow.verifyTestOrder({
          storeId: record.id(), adminId: currentAdmin.id, orderNumber,
        });
        return {
          record: record.toJSON(currentAdmin),
          notice: {
            message: 'Test order verified. If the other four gates hold, this shop is now live to customers.',
            type: 'success',
          },
        };
      } catch (err) {
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: niceError(err, 'Could not verify that order.'), type: 'error' },
        };
      }
    },
  };
}

module.exports = {
  openTestWindowAction,
  closeTestWindowAction,
  markTestOrderVerifiedAction,
};
