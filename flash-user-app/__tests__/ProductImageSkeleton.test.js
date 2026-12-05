/**
 * UI skeletons PR, Product: a placeholder covers the photo's box until the
 * photo has loaded (or failed), then it goes away.
 */
import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { render, screen, fireEvent } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn() }),
  useRoute: () => ({ params: { product: { id: 'a', name: 'Velvet Tee', category: 'Men', price: 199, sizes: ['M'], image: 'https://x/a.jpg' } } }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
jest.mock('../context/FlashContext', () => ({ useFlash: () => ({ addToCart: jest.fn(), cart: [] }) }));

import ProductScreen from '../screens/ProductScreen';

jest.setTimeout(30000);

// The Skeleton's Reduce Motion read is covered in Skeleton.test.js; here it
// never answers, so placeholders stay static and cause no late updates.
beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
});

test('the image placeholder shows until the photo loads', () => {
  render(<ProductScreen />);

  expect(screen.getByTestId('product-image-skeleton', { includeHiddenElements: true })).toBeTruthy();
  fireEvent(screen.getByTestId('product-image'), 'loadEnd');
  expect(screen.queryByTestId('product-image-skeleton', { includeHiddenElements: true })).toBeNull();
  expect(screen.getByText('Velvet Tee')).toBeTruthy();
});
