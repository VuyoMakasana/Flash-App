'use strict';
/**
 * tests/unit/driverRouteGating.test.js
 *
 * FI-025 (#54): drivers who are still onboarding now hold a session, so every
 * order, earnings, wallet, online and delivery route a driver can reach must
 * run requireApprovedDriver, and the onboarding routes (profile, documents,
 * push token, account deletion) must not. Reads the real Express routers, so
 * a route added or changed later without the gate fails here.
 */
jest.mock('../../src/config/database');

const { requireApprovedDriver } = require('../../src/middleware/auth');

function chain(router, method, path) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
  return layer.route.stack.map((s) => s.handle);
}
const gated = (router, method, path) => chain(router, method, path).includes(requireApprovedDriver);

const driverRoutes = require('../../src/routes/driverRoutes');
const orderRoutes = require('../../src/routes/orderRoutes');
const paymentRoutes = require('../../src/routes/paymentRoutes');
const subscriptionRoutes = require('../../src/routes/subscriptionRoutes');
const trustedDriverRoutes = require('../../src/routes/trustedDriverRoutes');
const router = (m) => m.router || m;

describe('approved drivers only', () => {
  test.each([
    [driverRoutes, 'post', '/online'],
    [driverRoutes, 'post', '/location'],
    [driverRoutes, 'get', '/available-orders'],
    [driverRoutes, 'post', '/orders/:orderId/accept'],
    [driverRoutes, 'post', '/orders/:orderId/cancel'],
    [driverRoutes, 'post', '/orders/:orderId/pickup-photo'],
    [driverRoutes, 'post', '/orders/:orderId/dropoff-photo'],
    [driverRoutes, 'get', '/earnings'],
    [driverRoutes, 'get', '/wallet'],
    [driverRoutes, 'post', '/wallet/payout-request'],
    [driverRoutes, 'get', '/active-order'],
    [driverRoutes, 'post', '/bank/verify'],
    [driverRoutes, 'post', '/bank/save'],
    [driverRoutes, 'get', '/bank/account'],
    [orderRoutes, 'put', '/:orderId/status'],
    [paymentRoutes, 'post', '/cash/send-otp'],
    [paymentRoutes, 'post', '/cash/confirm'],
    [paymentRoutes, 'post', '/cash/fail'],
    [subscriptionRoutes, 'post', '/driver/increment'],
    [trustedDriverRoutes, 'get', '/requests'],
    [trustedDriverRoutes, 'patch', '/:requestId/respond'],
  ])('%#: %s %s is gated', (mod, method, path) => {
    expect(gated(router(mod), method, path)).toBe(true);
  });
});

describe('open to a driver who is still onboarding', () => {
  test.each([
    [driverRoutes, 'get', '/me'],
    [driverRoutes, 'put', '/me'],
    [driverRoutes, 'post', '/documents/upload'],
    [driverRoutes, 'post', '/push-token'],
    [driverRoutes, 'delete', '/account'],
  ])('%#: %s %s is not gated', (mod, method, path) => {
    expect(gated(router(mod), method, path)).toBe(false);
  });
});
