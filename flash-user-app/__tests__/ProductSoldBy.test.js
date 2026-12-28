/**
 * Stage 0 PR 12, the product page: who the customer is buying from.
 *
 * Two things together. The BRAND pill moved here from the card (where the
 * shop's name took its place) and was not deleted -- founder's decision,
 * 2026-12-28. And a "Sold by <shop>" line, which opens that shop.
 *
 * The line is absent, silently, for a product with no shop: a build running
 * against a backend that has not shipped the `store` object, or products
 * cached before this update. That is what makes the OTA safe to publish in
 * either order relative to the backend deploy.
 */
import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { render, screen, fireEvent } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
let mockProduct;
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, goBack: jest.fn() }),
  useRoute: () => ({ params: { product: mockProduct } }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
jest.mock('../context/FlashContext', () => ({ useFlash: () => ({ addToCart: jest.fn(), cart: [] }) }));

import ProductScreen from '../screens/ProductScreen';

jest.setTimeout(30000);

const product = (overrides = {}) => ({
  id: 'p1', name: 'Velvet Tee', category: 'Men', price: 199, description: 'Cotton',
  sizes: ['S', 'M'], image: 'https://cdn/a.jpg', images: ['https://cdn/a.jpg'],
  stock: [{ size: 'S', inStock: true, left: null }, { size: 'M', inStock: true, left: null }],
  soldOut: false, badge: null, store: null,
  ...overrides,
});

beforeEach(() => {
  mockNavigate.mockClear();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
});

test('"Sold by <shop>" is shown when the product carries a shop', () => {
  mockProduct = product({ store: { id: 'shop-1', name: 'Flash Closet', logo: null } });
  render(<ProductScreen />);

  expect(screen.getByTestId('product-sold-by')).toBeTruthy();
  expect(screen.getByText('Sold by')).toBeTruthy();
  expect(screen.getByText('Flash Closet')).toBeTruthy();
});

test('tapping it opens that shop\'s page, with the name for the header', () => {
  mockProduct = product({ store: { id: 'shop-1', name: 'Flash Closet', logo: null } });
  render(<ProductScreen />);

  fireEvent.press(screen.getByTestId('product-sold-by'));

  expect(mockNavigate).toHaveBeenCalledWith('Store', { storeId: 'shop-1', storeName: 'Flash Closet' });
});

test('its accessibility label says both the shop and what tapping does', () => {
  mockProduct = product({ store: { id: 'shop-1', name: 'Flash Closet', logo: null } });
  render(<ProductScreen />);

  expect(screen.getByTestId('product-sold-by').props.accessibilityLabel)
    .toBe('Sold by Flash Closet. Visit this shop.');
});

test('NO SHOP: the line is simply absent, and the page reads as it does today', () => {
  mockProduct = product({ store: null });
  render(<ProductScreen />);

  expect(screen.queryByTestId('product-sold-by')).toBeNull();
  expect(screen.queryByText('Sold by')).toBeNull();
  // Everything else is still there (the price appears twice: the heading and
  // the Add-to-bag button).
  expect(screen.getByText('Velvet Tee')).toBeTruthy();
  expect(screen.getAllByText(/R199/).length).toBeGreaterThan(0);
});

test('a product from before the update (no `store` key at all) does not crash', () => {
  const { store, ...withoutStore } = product();
  mockProduct = withoutStore;
  render(<ProductScreen />);

  expect(screen.queryByTestId('product-sold-by')).toBeNull();
  expect(screen.getByText('Velvet Tee')).toBeTruthy();
});

test('the BRAND keeps its pill here: it moved off the card, it was not deleted', () => {
  mockProduct = product({ badge: 'Nike', store: { id: 'shop-1', name: 'Flash Closet', logo: null } });
  render(<ProductScreen />);

  // Both, and they are different things: the brand of the garment, and the
  // shop selling it.
  expect(screen.getByText('Nike')).toBeTruthy();
  expect(screen.getByText('Flash Closet')).toBeTruthy();
});

test('a shop with no name is not shown as "Sold by undefined"', () => {
  mockProduct = product({ store: { id: 'shop-1', name: null, logo: null } });
  render(<ProductScreen />);

  // normaliseStore already answers null for this, so it should never reach
  // the screen; if it ever does, the line must still not render nonsense.
  const line = screen.queryByTestId('product-sold-by');
  if (line) expect(screen.queryByText('undefined')).toBeNull();
});
