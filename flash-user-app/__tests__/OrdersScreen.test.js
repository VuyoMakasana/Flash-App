/**
 * UI skeletons PR, Orders: skeleton cards while the list loads; a failed load
 * says so with Try again (it used to look exactly like "No orders yet");
 * an empty history still shows "No orders yet".
 */
import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));

let mockFlash;
jest.mock('../context/FlashContext', () => ({ useFlash: () => mockFlash }));

import OrdersScreen from '../screens/OrdersScreen';

jest.setTimeout(30000);

// The Skeleton's Reduce Motion read is covered in Skeleton.test.js; here it
// never answers, so placeholders stay static and cause no late updates.
beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
});

test('while loading: skeleton cards, not the empty state', async () => {
  let finish;
  mockFlash = { orders: [], fetchOrders: jest.fn(() => new Promise(r => { finish = r; })) };

  render(<OrdersScreen />);

  expect(screen.getAllByTestId('order-skeleton', { includeHiddenElements: true })).toHaveLength(3);
  expect(screen.queryByText('No orders yet')).toBeNull();
  await act(async () => { finish(true); });
});

test('a failed load: a message and Try again, which loads again', async () => {
  mockFlash = { orders: [], fetchOrders: jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true) };

  render(<OrdersScreen />);

  expect(await screen.findByText('Couldn’t load your orders')).toBeTruthy();
  expect(screen.queryByText('No orders yet')).toBeNull();

  await act(async () => { fireEvent.press(screen.getByTestId('orders-retry')); });

  expect(mockFlash.fetchOrders).toHaveBeenCalledTimes(2);
  expect(screen.getByText('No orders yet')).toBeTruthy();
});

test('no orders: the empty state', async () => {
  mockFlash = { orders: [], fetchOrders: jest.fn().mockResolvedValue(true) };
  render(<OrdersScreen />);
  expect(await screen.findByText('No orders yet')).toBeTruthy();
});

test('loaded: the order cards', async () => {
  mockFlash = {
    orders: [{ id: 'o1', order_number: 'FL-1', status: 'paid', total: '250.00', items: [{}] }],
    fetchOrders: jest.fn().mockResolvedValue(true),
  };
  render(<OrdersScreen />);
  expect(await screen.findByText('Order #FL-1')).toBeTruthy();
  expect(screen.queryAllByTestId('order-skeleton', { includeHiddenElements: true })).toHaveLength(0);
});
