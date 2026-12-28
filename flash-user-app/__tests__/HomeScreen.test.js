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
// One stable navigate, so a test can assert where a tap went. It used to be
// a fresh jest.fn() per call, which no test could see into.
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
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
  mockNavigate.mockClear();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
});

// Stage 0 PR 12: `storeId` (always null, never sent by the backend) is gone;
// `store` is the object a product now carries, and null here is the default
// so every existing test keeps covering the no-shop case.
const PRODUCTS = [
  { id: 'a', name: 'Velvet Tee', category: 'Men', price: 199, sizes: ['M'], image: 'https://x/a.jpg', badge: null, store: null },
  { id: 'b', name: 'Linen Dress', category: 'Women', price: 499, sizes: ['S'], image: 'https://x/b.jpg', badge: 'New', store: null },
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

// Stage 0 PR 12 replaced this test. The dormant shop-filter row it covered
// has been removed: every product's storeId was always null, so the row never
// rendered, and had it ever rendered it would have shown raw store ids as
// chips. The shop page is how a customer sees one shop's goods now.
test('there is no shop-filter row: the card\'s shop pill is the way into a shop', () => {
  mockFlash = flash({
    products: [
      { ...PRODUCTS[0], store: { id: 'shop-1', name: 'Flash Closet', logo: null } },
      { ...PRODUCTS[1], store: { id: 'shop-2', name: 'Thread Count', logo: null } },
    ],
  });
  render(<HomeScreen />);

  expect(screen.queryByTestId('store-chips')).toBeNull();
  // Both shops' products are listed -- nothing filters them out.
  expect(screen.getByText('Velvet Tee')).toBeTruthy();
  expect(screen.getByText('Linen Dress')).toBeTruthy();
  // And each card's pill names its shop and goes there.
  expect(screen.getByTestId('home-card-shop-a')).toBeTruthy();
  expect(screen.getByText('Thread Count')).toBeTruthy();
});

test('tapping a card\'s shop pill opens that shop\'s page', () => {
  mockFlash = flash({
    products: [{ ...PRODUCTS[0], store: { id: 'shop-1', name: 'Flash Closet', logo: null } }],
  });
  render(<HomeScreen />);

  fireEvent.press(screen.getByTestId('home-card-shop-a'));
  expect(mockNavigate).toHaveBeenCalledWith('Store', { storeId: 'shop-1', storeName: 'Flash Closet' });
});

test('a product with no shop keeps the brand pill, and it does not navigate', () => {
  // What every installed build sees until the backend sends `store`, and what
  // cached products look like after the update. The card must not change.
  mockFlash = flash({ products: [{ ...PRODUCTS[1] }] });
  render(<HomeScreen />);

  expect(screen.queryByTestId('home-card-shop-b')).toBeNull();
  const pill = screen.getByTestId('home-card-brand-b');
  expect(screen.getByText('New')).toBeTruthy();
  fireEvent.press(pill);
  expect(mockNavigate).not.toHaveBeenCalledWith('Store', expect.anything());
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
