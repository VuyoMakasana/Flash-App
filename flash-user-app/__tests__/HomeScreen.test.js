/**
 * UI skeletons PR, Home:
 * - the chip rows no longer grow into the free space when the list is empty
 *   (they stretched into tall bars and pushed "No results found" down);
 * - a skeleton grid while products load, "Couldn't load products" with Try
 *   again when the request failed, an empty-store message, and pull to
 *   refresh that keeps the current products on screen.
 */
import React from 'react';
import { AccessibilityInfo, StyleSheet } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));

let mockFlash;
jest.mock('../context/FlashContext', () => ({ useFlash: () => mockFlash }));

import HomeScreen from '../screens/HomeScreen';

jest.setTimeout(30000);

// The Skeleton's Reduce Motion read is covered in Skeleton.test.js; here it
// never answers, so placeholders stay static and cause no late updates.
beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
});

const PRODUCTS = [
  { id: 'a', name: 'Velvet Tee', category: 'Men', price: 199, sizes: ['M'], image: 'https://x/a.jpg', badge: null, storeId: null },
  { id: 'b', name: 'Linen Dress', category: 'Women', price: 499, sizes: ['S'], image: 'https://x/b.jpg', badge: 'New', storeId: null },
];

function flash(overrides) {
  return {
    products: [],
    productsStatus: 'loaded',
    reloadProducts: jest.fn().mockResolvedValue(true),
    cart: [],
    user: { name: 'Thandi M' },
    ...overrides,
  };
}

test('while loading: a skeleton grid, no demo products, no empty message', () => {
  mockFlash = flash({ productsStatus: 'loading' });
  render(<HomeScreen />);

  expect(screen.getAllByTestId('product-skeleton', { includeHiddenElements: true })).toHaveLength(6);
  expect(screen.queryByText('No results found')).toBeNull();
  expect(screen.queryByText('Velocity Windbreaker')).toBeNull();
});

test('request failed: a clear message, and Try again reloads', () => {
  mockFlash = flash({ productsStatus: 'error' });
  render(<HomeScreen />);

  expect(screen.getByText('Couldn’t load products')).toBeTruthy();
  expect(screen.queryAllByTestId('product-skeleton', { includeHiddenElements: true })).toHaveLength(0);
  fireEvent.press(screen.getByTestId('products-retry'));
  expect(mockFlash.reloadProducts).toHaveBeenCalledWith();
});

test('loaded but the store is empty: says so instead of "No results found"', () => {
  mockFlash = flash({ products: [] });
  render(<HomeScreen />);

  expect(screen.getByText('No products in store right now. Check back soon.')).toBeTruthy();
  expect(screen.queryByText('No results found')).toBeNull();
});

test('loaded: shows the real products', () => {
  mockFlash = flash({ products: PRODUCTS });
  render(<HomeScreen />);

  expect(screen.getByText('Velvet Tee')).toBeTruthy();
  expect(screen.getByText('Linen Dress')).toBeTruthy();
});

test('a search with no results: "No results found", and the chip row keeps its own height', () => {
  mockFlash = flash({ products: PRODUCTS });
  render(<HomeScreen />);

  fireEvent.changeText(screen.getByPlaceholderText('Search drops...'), 'zzz-nothing');

  expect(screen.getByText('No results found')).toBeTruthy();
  const chips = screen.getByTestId('category-chips');
  const chipStyle = StyleSheet.flatten(chips.props.style);
  expect(chipStyle.flexGrow).toBe(0);
  expect(chipStyle.flexShrink).toBe(0);
  expect(StyleSheet.flatten(chips.props.contentContainerStyle).alignItems).toBe('center');
  expect(StyleSheet.flatten(screen.getByTestId('product-grid').props.style).flex).toBe(1);
});

test('the store filter row uses the same fixed-height chip style', () => {
  mockFlash = flash({ products: [{ ...PRODUCTS[0], storeId: 'shop-1' }, { ...PRODUCTS[1], storeId: 'shop-2' }] });
  render(<HomeScreen />);

  const row = screen.getByTestId('store-chips');
  expect(StyleSheet.flatten(row.props.style).flexGrow).toBe(0);
  expect(StyleSheet.flatten(row.props.contentContainerStyle).alignItems).toBe('center');
});

test('pull to refresh reloads quietly and keeps the products on screen', async () => {
  mockFlash = flash({ products: PRODUCTS });
  render(<HomeScreen />);

  const { refreshControl } = screen.getByTestId('product-grid').props;
  await act(async () => { await refreshControl.props.onRefresh(); });

  expect(mockFlash.reloadProducts).toHaveBeenCalledWith({ quiet: true });
  expect(screen.getByText('Velvet Tee')).toBeTruthy();
});

test('cap drop: a sold-out product stays on Home, marked "Sold out" on its photo', () => {
  mockFlash = flash({ products: [{ ...PRODUCTS[0], soldOut: true }, PRODUCTS[1]] });
  render(<HomeScreen />);

  expect(screen.getByText('Velvet Tee')).toBeTruthy();
  expect(screen.getByTestId('sold-out-a')).toBeTruthy();
  expect(screen.queryByTestId('sold-out-b')).toBeNull();
});
