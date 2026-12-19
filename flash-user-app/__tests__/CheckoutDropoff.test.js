/**
 * FI-278: checkout never uses the phone's GPS silently. The drop-off point is
 * a selected saved address's coordinates, or a point the customer confirmed on
 * a map pin (found from the typed address, or, when it can't be found and the
 * customer chooses it, their current location). Checkout shows no estimated
 * fee and passes no total on; PaymentScreen shows the server's.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react-native';
import { Alert } from 'react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, replace: jest.fn(), goBack: jest.fn() }),
  useFocusEffect: jest.fn(),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('expo-location', () => ({
  geocodeAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  requestForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));

// The map passes its props to a plain View so a test can "move" it.
jest.mock('react-native-maps', () => {
  const ReactLib = require('react');
  const { View } = require('react-native');
  const MapView = (props) => ReactLib.createElement(View, props);
  return { __esModule: true, default: MapView, PROVIDER_GOOGLE: 'google' };
});

jest.mock('../services/analytics', () => ({
  __esModule: true,
  default: { screenViewed: jest.fn() },
}));

jest.mock('../services/networkError', () => ({ alertActionFailed: jest.fn() }));

jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    user: { getAddresses: jest.fn() },
    drivers: { getAvailability: jest.fn(), getNearby: jest.fn() },
  },
}));

const mockFlash = {};
jest.mock('../context/FlashContext', () => ({ useFlash: () => mockFlash }));

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import api from '../services/api';
import CheckoutScreen, { FEE_TEXT, NOT_FOUND_TEXT } from '../screens/CheckoutScreen';
import { PIN_TEXT } from '../components/DropoffPinModal';

const WAIT = { timeout: 15000 };
jest.setTimeout(60000);

const HOME = { id: 'addr-home', label: 'Home', full_address: '12 Main Road, Walmer', lat: '-33.9790', lng: '25.5850', is_default: true };
const WORK = { id: 'addr-work', label: 'Work', full_address: '1 Park Drive, Central', lat: '-33.9610', lng: '25.6140', is_default: false };
const NO_COORDS = { id: 'addr-old', label: 'Other', full_address: '7 Old Street, Newton Park', lat: null, lng: null, is_default: false };

const GEOCODED = { latitude: -33.9500, longitude: 25.5800 };
const GPS = { latitude: -33.9000, longitude: 25.5600 };

let alertSpy;
// What the next Alert does: press the button with this text.
let alertChoice;

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockFlash, {
    cart: [{ productId: 'p1', name: 'Tee', size: 'M', price: 220, quantity: 1 }],
    profile: { name: 'Test Buyer', phone: '0820000000', email: 'buyer@example.test', address: '' },
    placeOrder: jest.fn().mockResolvedValue({ id: 'order-1' }),
    updateProfile: jest.fn().mockResolvedValue(undefined),
  });
  api.user.getAddresses.mockResolvedValue({ addresses: [] });
  api.drivers.getAvailability.mockResolvedValue({ anyOnline: true });
  api.drivers.getNearby.mockResolvedValue({ drivers: [] });
  AsyncStorage.getItem.mockResolvedValue(null);
  Location.geocodeAsync.mockResolvedValue([GEOCODED]);
  Location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
  Location.getCurrentPositionAsync.mockResolvedValue({ coords: GPS });
  alertChoice = null;
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_title, _msg, buttons) => {
    const b = (buttons || []).find(x => x.text === alertChoice);
    if (b && b.onPress) b.onPress();
  });
});
afterEach(() => alertSpy.mockRestore());

// fireEvent returns the handler's promise; checkout's handler waits for the
// customer (pin, alert), so it must not be awaited here.
const proceed = async () => {
  const button = await screen.findByText('Proceed to Payment', undefined, WAIT);
  fireEvent.press(button);
};
const typeAddress = (text) => fireEvent.changeText(screen.getByPlaceholderText('Delivery address'), text);
const noGps = () => {
  expect(Location.getForegroundPermissionsAsync).not.toHaveBeenCalled();
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();
};
// Let the last async step settle, then check nothing was ordered.
const expectNoOrder = async () => {
  await waitFor(() => expect(screen.getByText('Proceed to Payment')).toBeTruthy(), WAIT);
  expect(mockFlash.placeOrder).not.toHaveBeenCalled();
  expect(mockNavigate).not.toHaveBeenCalled();
};

test('no estimated fee or total is shown at checkout', async () => {
  render(<CheckoutScreen />);
  await screen.findByText(FEE_TEXT.delivery, undefined, WAIT);
  expect(screen.getByText(FEE_TEXT.total)).toBeTruthy();
  expect(screen.queryByText(/R90|R180/)).toBeNull();
  // The line item and the subtotal both read R220.
  expect(screen.getAllByText('R220')).toHaveLength(2);
});

test('default saved address with coordinates: used as is, no lookup, no GPS, no pin', async () => {
  api.user.getAddresses.mockResolvedValue({ addresses: [HOME, WORK] });
  render(<CheckoutScreen />);
  await waitFor(() => expect(screen.getByPlaceholderText('Delivery address').props.value).toBe(HOME.full_address), WAIT);
  await proceed();

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalled(), WAIT);
  expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffAddress: HOME.full_address, dropoffLat: -33.979, dropoffLng: 25.585,
  }));
  expect(Location.geocodeAsync).not.toHaveBeenCalled();
  noGps();
  expect(screen.queryByText(PIN_TEXT.title)).toBeNull();
});

test('location permission refused does not block an order to a saved address', async () => {
  // Permission is 'denied' in beforeEach; tapping a saved chip must still order.
  api.user.getAddresses.mockResolvedValue({ addresses: [{ ...HOME, is_default: false }, WORK] });
  render(<CheckoutScreen />);
  fireEvent.press(await screen.findByText('Work', undefined, WAIT));
  await proceed();

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffLat: -33.961, dropoffLng: 25.614,
  })), WAIT);
  noGps();
  expect(alertSpy).not.toHaveBeenCalled();
});

test('typed address: looked up with the city added, confirmed on the pin after moving it', async () => {
  render(<CheckoutScreen />);
  typeAddress('9 Kragga Kamma Road');
  await proceed();

  await screen.findByText(PIN_TEXT.title, undefined, WAIT);
  expect(Location.geocodeAsync).toHaveBeenCalledWith('9 Kragga Kamma Road, Gqeberha, South Africa');
  expect(screen.getByText(PIN_TEXT.fromAddress)).toBeTruthy();
  expect(mockFlash.placeOrder).not.toHaveBeenCalled(); // nothing until confirmed

  // The customer moves the map so the pin is on their door.
  fireEvent(screen.getByTestId('dropoff-map'), 'regionChangeComplete', {
    latitude: -33.9512, longitude: 25.5822, latitudeDelta: 0.004, longitudeDelta: 0.004,
  });
  fireEvent.press(screen.getByText(PIN_TEXT.confirm));

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalled(), WAIT);
  expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffAddress: '9 Kragga Kamma Road', dropoffLat: -33.9512, dropoffLng: 25.5822,
  }));
  // No fee or total goes to the server, and none to the payment screen.
  const sent = mockFlash.placeOrder.mock.calls[0][0];
  expect(sent).not.toHaveProperty('deliveryFee');
  expect(sent).not.toHaveProperty('total');
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('Payment', { orderId: 'order-1', requestedDriverId: null }), WAIT);
  noGps();
});

test('typed address confirmed without moving: the found point is used', async () => {
  render(<CheckoutScreen />);
  typeAddress('3 Heugh Road, Port Elizabeth');
  await proceed();
  fireEvent.press(await screen.findByText(PIN_TEXT.confirm, undefined, WAIT));

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffLat: GEOCODED.latitude, dropoffLng: GEOCODED.longitude,
  })), WAIT);
  // A city was typed, so nothing was added.
  expect(Location.geocodeAsync).toHaveBeenCalledWith('3 Heugh Road, Port Elizabeth');
});

test('cancel on the pin: no order', async () => {
  render(<CheckoutScreen />);
  typeAddress('9 Kragga Kamma Road');
  await proceed();
  fireEvent.press(await screen.findByText(PIN_TEXT.cancel, undefined, WAIT));

  await waitFor(() => expect(screen.queryByText(PIN_TEXT.title)).toBeNull(), WAIT);
  await expectNoOrder();
  noGps();
});

test('after a cancelled pin, the next lookup starts from its own point, not the old moved one', async () => {
  render(<CheckoutScreen />);
  typeAddress('9 Kragga Kamma Road');
  await proceed();
  await screen.findByText(PIN_TEXT.title, undefined, WAIT);
  fireEvent(screen.getByTestId('dropoff-map'), 'regionChangeComplete', { latitude: -33.9, longitude: 25.5 });
  fireEvent.press(screen.getByText(PIN_TEXT.cancel));
  await waitFor(() => expect(screen.queryByText(PIN_TEXT.title)).toBeNull(), WAIT);

  Location.geocodeAsync.mockResolvedValue([{ latitude: -33.9888, longitude: 25.6555 }]);
  typeAddress('2 Beach Road, Summerstrand');
  await proceed();
  fireEvent.press(await screen.findByText(PIN_TEXT.confirm, undefined, WAIT));

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalledTimes(1), WAIT);
  expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffAddress: '2 Beach Road, Summerstrand', dropoffLat: -33.9888, dropoffLng: 25.6555,
  }));
});

test('saved address without coordinates: its own text is looked up and confirmed', async () => {
  api.user.getAddresses.mockResolvedValue({ addresses: [NO_COORDS] });
  render(<CheckoutScreen />);
  fireEvent.press(await screen.findByText('Other', undefined, WAIT));
  await proceed();
  fireEvent.press(await screen.findByText(PIN_TEXT.confirm, undefined, WAIT));

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalled(), WAIT);
  expect(Location.geocodeAsync).toHaveBeenCalledWith('7 Old Street, Newton Park, Gqeberha, South Africa');
  noGps();
});

test('not found, customer chooses Edit address: no order and no GPS', async () => {
  Location.geocodeAsync.mockResolvedValue([]);
  alertChoice = NOT_FOUND_TEXT.edit;
  render(<CheckoutScreen />);
  typeAddress('zzz nowhere');
  await proceed();

  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith(
    NOT_FOUND_TEXT.title, NOT_FOUND_TEXT.message, expect.any(Array), expect.any(Object),
  ), WAIT);
  await expectNoOrder();
  noGps();
});

test('not found, alert dismissed: treated as Edit, no GPS', async () => {
  Location.geocodeAsync.mockResolvedValue([]);
  alertSpy.mockImplementation((_t, _m, _b, options) => { if (options && options.onDismiss) options.onDismiss(); });
  render(<CheckoutScreen />);
  typeAddress('zzz nowhere');
  await proceed();

  await waitFor(() => expect(alertSpy).toHaveBeenCalled(), WAIT);
  await expectNoOrder();
  noGps();
});

test('not found, customer chooses current location: asked for permission, confirms the pin', async () => {
  Location.geocodeAsync.mockRejectedValue(new Error('geocoder down'));
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
  alertChoice = NOT_FOUND_TEXT.useLocation;
  render(<CheckoutScreen />);
  typeAddress('zzz nowhere');
  await proceed();

  await screen.findByText(PIN_TEXT.fromLocation, undefined, WAIT);
  expect(Location.requestForegroundPermissionsAsync).toHaveBeenCalled();
  expect(Location.getCurrentPositionAsync).toHaveBeenCalled();
  expect(mockFlash.placeOrder).not.toHaveBeenCalled(); // still needs the pin
  fireEvent.press(screen.getByText(PIN_TEXT.confirm));

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffAddress: 'zzz nowhere', dropoffLat: GPS.latitude, dropoffLng: GPS.longitude,
  })), WAIT);
});

test('not found, current location chosen but permission refused: told why, no order', async () => {
  Location.geocodeAsync.mockResolvedValue([]);
  alertChoice = NOT_FOUND_TEXT.useLocation;
  render(<CheckoutScreen />);
  typeAddress('zzz nowhere');
  await proceed();

  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Location needed', expect.any(String)), WAIT);
  await expectNoOrder();
  expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();
});

test('not found, current location chosen but no fix: told why, no order', async () => {
  Location.geocodeAsync.mockResolvedValue([]);
  Location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
  Location.getCurrentPositionAsync.mockRejectedValue(new Error('no fix'));
  alertChoice = NOT_FOUND_TEXT.useLocation;
  render(<CheckoutScreen />);
  typeAddress('zzz nowhere');
  await proceed();

  await waitFor(() => expect(alertSpy).toHaveBeenCalledWith('Location unavailable', expect.any(String)), WAIT);
  await expectNoOrder();
});

test('restored draft that is exactly a saved address uses its coordinates again', async () => {
  // The draft holds Work's text; Home is the default but the draft wins.
  AsyncStorage.getItem.mockResolvedValue(JSON.stringify({ address: ' 1 PARK DRIVE, central ' }));
  api.user.getAddresses.mockResolvedValue({ addresses: [{ ...HOME, is_default: false }, WORK] });
  render(<CheckoutScreen />);
  await waitFor(() => expect(screen.getByPlaceholderText('Delivery address').props.value).toBe(' 1 PARK DRIVE, central '), WAIT);
  await proceed();

  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffLat: -33.961, dropoffLng: 25.614,
  })), WAIT);
  expect(Location.geocodeAsync).not.toHaveBeenCalled();
  noGps();
});

test('a draft restored after the default address was picked: the shown text is looked up, not the default coordinates', async () => {
  let releaseDraft;
  AsyncStorage.getItem.mockReturnValue(new Promise((r) => { releaseDraft = r; }));
  api.user.getAddresses.mockResolvedValue({ addresses: [HOME] });
  render(<CheckoutScreen />);
  await waitFor(() => expect(screen.getByPlaceholderText('Delivery address').props.value).toBe(HOME.full_address), WAIT);

  await act(async () => { releaseDraft(JSON.stringify({ address: '2 Beach Road, Summerstrand' })); });
  await waitFor(() => expect(screen.getByPlaceholderText('Delivery address').props.value).toBe('2 Beach Road, Summerstrand'), WAIT);
  await proceed();

  await screen.findByText(PIN_TEXT.title, undefined, WAIT);
  expect(Location.geocodeAsync).toHaveBeenCalledWith('2 Beach Road, Summerstrand, Gqeberha, South Africa');
  fireEvent.press(screen.getByText(PIN_TEXT.confirm));
  await waitFor(() => expect(mockFlash.placeOrder).toHaveBeenCalledWith(expect.objectContaining({
    dropoffAddress: '2 Beach Road, Summerstrand', dropoffLat: GEOCODED.latitude, dropoffLng: GEOCODED.longitude,
  })), WAIT);
});

test('editing the text after picking a saved address drops its coordinates', async () => {
  api.user.getAddresses.mockResolvedValue({ addresses: [HOME] });
  render(<CheckoutScreen />);
  await waitFor(() => expect(screen.getByPlaceholderText('Delivery address').props.value).toBe(HOME.full_address), WAIT);
  typeAddress('14 Main Road, Walmer');
  await proceed();

  await screen.findByText(PIN_TEXT.title, undefined, WAIT);
  expect(Location.geocodeAsync).toHaveBeenCalledWith('14 Main Road, Walmer, Gqeberha, South Africa');
});
