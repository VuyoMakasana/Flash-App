/**
 * G-A2 (driver app): the Earnings history row had the same bug as the
 * customer Orders card: the order number's <View> had no flex, so with
 * Larger Text the payout amount and "Paid" were pushed off the card.
 *
 * The test renderer does no real layout, so these tests check the layout
 * rules that keep the payout on the card: at normal text the number shares
 * the row (flex: 1, minWidth: 0) and the payout never shrinks; at very large
 * text the payout stacks under the order number.
 */
import React from 'react';
import { StyleSheet } from 'react-native';
import { render, screen } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }) }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { earnings: { getSummary: jest.fn() } },
}));

// The font scale iOS reports (1 = default, about 3.1 = largest Larger Text).
let mockFontScale = 1;
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ width: 320, height: 568, scale: 2, fontScale: mockFontScale }),
}));

import driverApi from '../services/api';
import DriverEarningsScreen from '../app/driver/earnings';
import { isLargeFontScale } from '../hooks/useLargeText';

jest.setTimeout(30000);
const WAIT = { timeout: 15000 };

beforeEach(() => {
  driverApi.earnings.getSummary.mockResolvedValue({
    totalEarnings: '1234.50',
    orders: [{ order_number: 'FLASH-2026-123456', item_count: 2, driver_payout: '84.50', created_at: '2026-12-01T10:00:00Z' }],
  });
});

const style = (node) => StyleSheet.flatten(node.props.style) || {};
const row = () => screen.getByTestId('earnings-item-FLASH-2026-123456');
const payout = () => screen.getByText('R84.50');
const payoutColumn = () => payout().parent.parent;
const isInside = (child, parent) => {
  for (let n = child.parent; n; n = n.parent) if (n === parent) return true;
  return false;
};

test('large text starts just below iOS xxxLarge (about 1.35)', () => {
  expect(isLargeFontScale(1)).toBe(false);
  expect(isLargeFontScale(1.235)).toBe(false);
  expect(isLargeFontScale(1.353)).toBe(true);
  expect(isLargeFontScale(3.12)).toBe(true);
});

test('normal text: the order number shares the row and the payout never shrinks', async () => {
  mockFontScale = 1;
  render(<DriverEarningsScreen />);
  await screen.findByText('#FLASH-2026-123456', {}, WAIT);

  expect(style(row()).flexDirection).toBe('row');
  expect(isInside(payout(), row())).toBe(true);
  expect(style(payoutColumn()).flexShrink).toBe(0);
  const numberColumn = screen.getByText('#FLASH-2026-123456').parent.parent;
  expect(style(numberColumn)).toEqual(expect.objectContaining({ flex: 1, minWidth: 0 }));
});

test('largest Larger Text: the payout and "Paid" stack under the order number, on the card', async () => {
  mockFontScale = 3.12;
  render(<DriverEarningsScreen />);
  await screen.findByText('#FLASH-2026-123456', {}, WAIT);

  expect(style(row()).flexDirection).toBe('column');
  expect(isInside(payout(), row())).toBe(true);
  expect(isInside(screen.getByText('Paid'), row())).toBe(true);
  expect(style(payoutColumn()).alignItems).toBe('flex-start');
});
