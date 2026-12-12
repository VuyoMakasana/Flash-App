'use strict';
/**
 * tests/unit/pushTokenRegistration.test.js
 *
 * G-C: POST /api/users/push-token and POST /api/drivers/push-token store a
 * token only when it is a real string in Expo's format. Before, a
 * String(...) check let an array such as ["ExponentPushToken[x]"] through,
 * and the driver route used a handler with no format check at all.
 */
jest.mock('../../src/config/database');
jest.mock('../../src/services/notificationService', () => {
  const actual = jest.requireActual('../../src/services/notificationService');
  return {
    ...actual,
    saveUserPushToken: jest.fn().mockResolvedValue(),
    saveDriverPushToken: jest.fn().mockResolvedValue(),
  };
});

const { saveUserPushToken, saveDriverPushToken } = require('../../src/services/notificationService');
const UserController = require('../../src/controllers/userController');
const DriverController = require('../../src/controllers/driverController');

function res() {
  const r = {};
  r.status = jest.fn(() => r);
  r.json = jest.fn(() => r);
  return r;
}

const cases = [
  ['user', UserController.registerPushToken, saveUserPushToken],
  ['driver', DriverController.registerPushToken, saveDriverPushToken],
];

beforeEach(() => jest.clearAllMocks());

describe.each(cases)('%s push-token registration', (_role, handler, save) => {
  test.each([
    'ExponentPushToken[abc123]',
    'ExpoPushToken[abc123]',
  ])('accepts %s', async (token) => {
    const r = res();
    await handler({ userId: 'id-1', body: { push_token: token } }, r);
    expect(save).toHaveBeenCalledWith('id-1', token);
    expect(r.json).toHaveBeenCalledWith({ success: true });
  });

  test.each([
    ['missing', undefined],
    ['an array holding a token', ['ExponentPushToken[abc]']],
    ['an object', { $ne: null }],
    ['a different format', 'fcm-token-abc'],
    ['an empty bracket', 'ExponentPushToken[]'],
    ['an over-long token', `ExponentPushToken[${'a'.repeat(500)}]`],
  ])('refuses %s with 400 and stores nothing', async (_label, token) => {
    const r = res();
    await handler({ userId: 'id-1', body: { push_token: token } }, r);
    expect(r.status).toHaveBeenCalledWith(400);
    expect(save).not.toHaveBeenCalled();
  });
});
