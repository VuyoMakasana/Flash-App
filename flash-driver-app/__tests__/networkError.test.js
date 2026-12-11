/**
 * G1 (driver app): connection failures read as one calm message, never stack alerts and
 * never surface 'SESSION_EXPIRED'.
 */
import { Alert } from 'react-native';
import {
  CONNECTION_MESSAGE, isConnectionError, friendlyMessage,
  alertOnce, alertActionFailed, __resetAlertOnce,
} from '../services/networkError';

beforeEach(() => {
  __resetAlertOnce();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const netErr = (code) => Object.assign(new Error('Network request failed'), { code });

test('isConnectionError: tagged codes and raw fetch text', () => {
  expect(isConnectionError(netErr('NETWORK'))).toBe(true);
  expect(isConnectionError(netErr('TIMEOUT'))).toBe(true);
  expect(isConnectionError(new Error('Network request failed'))).toBe(true);
  expect(isConnectionError(new Error('Request timed out. Check your connection.'))).toBe(true);
  expect(isConnectionError(new Error('Invalid email or password'))).toBe(false);
  expect(isConnectionError(null)).toBe(false);
});

test('friendlyMessage: connection text, server text, and SESSION_EXPIRED hidden', () => {
  expect(friendlyMessage(netErr('TIMEOUT'))).toBe(CONNECTION_MESSAGE);
  expect(friendlyMessage(new Error('Out of stock'))).toBe('Out of stock');
  expect(friendlyMessage(new Error('SESSION_EXPIRED'), 'Fallback')).toBe('Fallback');
  expect(friendlyMessage(new Error(''), 'Fallback')).toBe('Fallback');
});

test('two quick failures show at most one alert; the next shows after it is closed', () => {
  expect(alertOnce('A', 'one')).toBe(true);
  expect(alertOnce('B', 'two')).toBe(false);
  expect(Alert.alert).toHaveBeenCalledTimes(1);

  // Close the first alert with its OK button.
  const buttons = Alert.alert.mock.calls[0][2];
  buttons[0].onPress();

  expect(alertOnce('C', 'three')).toBe(true);
  expect(Alert.alert).toHaveBeenCalledTimes(2);
});

test('closing with onDismiss (Android) also frees the next alert', () => {
  alertOnce('A', 'one');
  Alert.alert.mock.calls[0][3].onDismiss();
  expect(alertOnce('B', 'two')).toBe(true);
});

test("a button's own onPress still runs", () => {
  const onPress = jest.fn();
  alertOnce('A', 'one', [{ text: 'Go', onPress }]);
  Alert.alert.mock.calls[0][2][0].onPress();
  expect(onPress).toHaveBeenCalledTimes(1);
});

test('alertActionFailed: connection title, server message, and no alert for SESSION_EXPIRED', () => {
  alertActionFailed(netErr('NETWORK'), 'Order Failed');
  expect(Alert.alert.mock.calls[0][0]).toBe("Couldn't connect");
  expect(Alert.alert.mock.calls[0][1]).toBe(CONNECTION_MESSAGE);
  __resetAlertOnce();

  alertActionFailed(new Error('Out of stock'), 'Order Failed');
  expect(Alert.alert.mock.calls[1][0]).toBe('Order Failed');
  expect(Alert.alert.mock.calls[1][1]).toBe('Out of stock');
  __resetAlertOnce();

  expect(alertActionFailed(new Error('SESSION_EXPIRED'), 'Order Failed')).toBe(false);
  expect(Alert.alert).toHaveBeenCalledTimes(2);
});
