/**
 * FI-265: Settings shows no notification switches. The two that were there
 * ("Order status updates", "Flash deals & promotions") were screen state
 * only and changed nothing, so they were removed (founder, 2026-12-12).
 * With Notification History hidden (D5) the NOTIFICATIONS section is gone.
 */
import React from 'react';
import { Switch } from 'react-native';
import { render, screen } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn() }),
}));
jest.mock('../context/FlashContext', () => ({ useFlash: () => ({ logout: jest.fn() }) }));
jest.mock('../services/api', () => ({ __esModule: true, default: { user: { deleteAccount: jest.fn() } } }));

import SettingsScreen from '../screens/SettingsScreen';

test('no notification switches and no NOTIFICATIONS section', () => {
  render(<SettingsScreen />);

  expect(screen.UNSAFE_queryAllByType(Switch)).toHaveLength(0);
  expect(screen.queryByText('Order status updates')).toBeNull();
  expect(screen.queryByText('Flash deals & promotions')).toBeNull();
  expect(screen.queryByText('NOTIFICATIONS')).toBeNull();
  expect(screen.queryByText('Notification History')).toBeNull();
});

test('the rest of Settings is still there', () => {
  render(<SettingsScreen />);

  expect(screen.getByText('APPEARANCE')).toBeTruthy();
  expect(screen.getByText('Saved Addresses')).toBeTruthy();
  expect(screen.getByText('Delete Account')).toBeTruthy();
});
