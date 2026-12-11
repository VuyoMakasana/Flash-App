/**
 * G-A2: on a real iPhone with Larger Text the status badge was pushed off the
 * right edge of each order card (the order number's <View> had no flex, so a
 * long "Order #FLASH-XXXX-XXXX" took the whole width).
 *
 * The test renderer does no real layout, so these tests check the layout
 * rules that keep the badge and the total on the card: at normal text the
 * number shares the row (flex: 1, minWidth: 0) and the badge / total never
 * shrink; at very large text the badge and total stack under the text.
 */
import React from 'react';
import { AccessibilityInfo, StyleSheet } from 'react-native';
import { render, screen } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));

// The font scale iOS reports (1 = default, about 3.1 = largest Larger Text).
let mockFontScale = 1;
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ width: 320, height: 568, scale: 2, fontScale: mockFontScale }),
}));

let mockFlash;
jest.mock('../context/FlashContext', () => ({ useFlash: () => mockFlash }));

import OrdersScreen from '../screens/OrdersScreen';

jest.setTimeout(30000);
// The first render in a cold test file can take over a second here.
const WAIT = { timeout: 15000 };

const ORDERS = [
  { id: 'o1', order_number: 'FLASH-2026-123456', status: 'cancelled', total: '1249.00', items: [{}, {}] },
  { id: 'o2', order_number: 'FLASH-2026-654321', status: 'payment_pending', total: '310.00', items: [{}] },
];

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
  mockFlash = { orders: ORDERS, fetchOrders: jest.fn().mockResolvedValue(true) };
});

const style = (node) => StyleSheet.flatten(node.props.style) || {};
// The host View that carries a testID (the test renderer's host node).
const host = (id) => screen.getByTestId(id, { includeHiddenElements: true });
const isInside = (child, parent) => {
  for (let n = child.parent; n; n = n.parent) if (n === parent) return true;
  return false;
};

test('the status shows in plain words, not the raw code', async () => {
  mockFontScale = 1;
  render(<OrdersScreen />);
  expect(await screen.findByText('Cancelled', {}, WAIT)).toBeTruthy();
  expect(screen.getByText('Awaiting payment')).toBeTruthy();
  expect(screen.queryByText('PAYMENT PENDING')).toBeNull();
  expect(screen.queryByText('CANCELLED')).toBeNull();
});

test('normal text: the order number shares the row and the badge and total never shrink', async () => {
  mockFontScale = 1;
  render(<OrdersScreen />);
  await screen.findByText('Order #FLASH-2026-123456', {}, WAIT);

  const header = host('order-card-header-o1');
  const badge = host('order-status-o1');
  expect(style(header).flexDirection).toBe('row');
  expect(isInside(badge, header)).toBe(true);

  // The column beside the badge takes only the room that is left, and wraps.
  const numberColumn = header.children.find((c) => c !== badge && typeof c === 'object');
  expect(style(numberColumn)).toEqual(expect.objectContaining({ flex: 1, minWidth: 0 }));
  expect(style(badge)).toEqual(expect.objectContaining({ flexShrink: 0, alignSelf: 'flex-start' }));
  // The order number is never cut to one line.
  expect(screen.getByText('Order #FLASH-2026-123456').props.numberOfLines).toBeUndefined();

  const totalRow = host('order-card-total-o1');
  expect(style(totalRow).flexDirection).toBe('row');
  expect(style(screen.getByText('R1249.00')).flexShrink).toBe(0);
  expect(style(screen.getAllByText(/item\(s\)/)[0]).flexShrink).toBe(1);
});

test('largest Larger Text on an iPhone SE: the badge and the total stack under, still on the card', async () => {
  mockFontScale = 3.12;
  render(<OrdersScreen />);
  await screen.findByText('Order #FLASH-2026-123456', {}, WAIT);

  for (const id of ['o1', 'o2']) {
    const header = host(`order-card-header-${id}`);
    const badge = host(`order-status-${id}`);
    expect(style(header).flexDirection).toBe('column');
    expect(isInside(badge, header)).toBe(true);
    expect(style(badge).flexShrink).toBe(0);
    expect(style(host(`order-card-total-${id}`)).flexDirection).toBe('column');
  }
  expect(screen.getByText('Cancelled')).toBeTruthy();
  expect(screen.getByText('Awaiting payment')).toBeTruthy();
});

test('the layout follows the text size on every render (a size change re-renders it)', async () => {
  mockFontScale = 1;
  const view = render(<OrdersScreen />);
  await screen.findByText('Order #FLASH-2026-123456', {}, WAIT);
  expect(style(host('order-card-header-o1')).flexDirection).toBe('row');

  mockFontScale = 1.4;
  view.rerender(<OrdersScreen />);
  expect(style(host('order-card-header-o1')).flexDirection).toBe('column');
});
