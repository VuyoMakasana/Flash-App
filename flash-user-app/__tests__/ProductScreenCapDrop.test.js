/**
 * Cap drop, Product screen:
 * - a swipeable gallery of every photo, with page dots;
 * - exactly one size: chosen automatically, "One size · Adjustable", no buttons;
 * - "Only N left" when 3 or fewer, and quantity can't go past it;
 * - sold out: the button is disabled and says to wait for the next drop.
 */
import React from 'react';
import { AccessibilityInfo } from 'react-native';
import { render, screen, fireEvent } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
let mockProduct;
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn() }),
  useRoute: () => ({ params: { product: mockProduct } }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
const mockAddToCart = jest.fn();
jest.mock('../context/FlashContext', () => ({ useFlash: () => ({ addToCart: mockAddToCart, cart: [] }) }));

import { Alert } from 'react-native';
import ProductScreen, { SOLD_OUT_TEXT } from '../screens/ProductScreen';

jest.setTimeout(30000);

const PHOTOS = ['https://cdn/side.jpg', 'https://cdn/front.jpg', 'https://cdn/strap.jpg'];
function cap(overrides = {}) {
  return {
    id: 'cap', name: 'FLASH CORE', category: 'Casual', price: 220, description: 'Black cap',
    sizes: ['One Size'], image: PHOTOS[0], images: PHOTOS,
    stock: [{ size: 'One Size', inStock: true, left: null }], soldOut: false, badge: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

test('the gallery shows every photo, contained on white, with page dots that follow the swipe', () => {
  mockProduct = cap();
  render(<ProductScreen />);

  const first = screen.getByTestId('product-image');
  expect(first.props.source).toEqual({ uri: PHOTOS[0] });
  expect(first.props.resizeMode).toBe('contain');
  expect(screen.getByTestId('product-image-2').props.source).toEqual({ uri: PHOTOS[2] });
  expect(screen.getAllByTestId(/^gallery-dot/)).toHaveLength(3);

  const gallery = screen.getByTestId('product-gallery');
  expect(gallery.props.pagingEnabled).toBe(true);
  expect(gallery.props.horizontal).toBe(true);
  fireEvent(gallery, 'momentumScrollEnd', { nativeEvent: { contentOffset: { x: 750 * 2 } } });
  expect(screen.getByTestId('product-gallery-dots').props.accessibilityLabel).toBe('Photo 3 of 3');
});

test('one photo: no dots; an older product with only `image` still shows it', () => {
  mockProduct = cap({ images: undefined });
  render(<ProductScreen />);
  expect(screen.getByTestId('product-image').props.source).toEqual({ uri: PHOTOS[0] });
  expect(screen.queryByTestId('product-gallery-dots')).toBeNull();
});

test('exactly one size: "One size · Adjustable", no size buttons, and it adds straight to the cart', () => {
  mockProduct = cap();
  render(<ProductScreen />);

  expect(screen.getByTestId('single-size').props.children).toBe('One size · Adjustable');
  expect(screen.queryByText('Select Size')).toBeNull();
  fireEvent.press(screen.getByText('Add to Cart'));
  expect(mockAddToCart).toHaveBeenCalledWith(mockProduct, 'One Size', 1);
});

test('a single size that is not a one-size label is chosen too, and named as it is', () => {
  mockProduct = cap({ sizes: ['M'], stock: [{ size: 'M', inStock: true, left: null }] });
  render(<ProductScreen />);
  expect(screen.getByTestId('single-size').props.children).toBe('Size M');
  fireEvent.press(screen.getByText('Add to Cart'));
  expect(mockAddToCart).toHaveBeenCalledWith(mockProduct, 'M', 1);
});

test('"Only 2 left": quantity stops at 2', () => {
  mockProduct = cap({ stock: [{ size: 'One Size', inStock: true, left: 2 }] });
  render(<ProductScreen />);

  expect(screen.getByText('Only 2 left')).toBeTruthy();
  const plus = screen.getByTestId('qty-plus');
  fireEvent.press(plus);
  fireEvent.press(plus);
  fireEvent.press(plus);
  fireEvent.press(screen.getByText('Add to Cart'));
  expect(mockAddToCart).toHaveBeenCalledWith(mockProduct, 'One Size', 2);
});

test('sold out: disabled button with the next-drop message, nothing can be added', () => {
  mockProduct = cap({ soldOut: true, stock: [{ size: 'One Size', inStock: false, left: null }] });
  render(<ProductScreen />);

  const btn = screen.getByTestId('sold-out-button');
  expect(screen.getByText(SOLD_OUT_TEXT)).toBeTruthy();
  expect(SOLD_OUT_TEXT).toBe('Sold out — wait for the next drop');
  expect(btn.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
  fireEvent.press(btn);
  expect(mockAddToCart).not.toHaveBeenCalled();
  expect(screen.queryByText('Add to Cart')).toBeNull();
  expect(screen.queryByText('Only 0 left')).toBeNull();
});

test('several sizes: a sold-out size cannot be chosen, the others can', () => {
  mockProduct = cap({
    sizes: ['S', 'M'],
    stock: [{ size: 'S', inStock: false, left: null }, { size: 'M', inStock: true, left: 3 }],
  });
  render(<ProductScreen />);

  expect(screen.getByText('Select Size')).toBeTruthy();
  expect(screen.getByLabelText('S, sold out').props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
  fireEvent.press(screen.getByText('S'));
  fireEvent.press(screen.getByText('Add to Cart'));
  expect(mockAddToCart).not.toHaveBeenCalled();

  fireEvent.press(screen.getByText('M'));
  expect(screen.getByText('Only 3 left')).toBeTruthy();
  fireEvent.press(screen.getByText('Add to Cart'));
  expect(mockAddToCart).toHaveBeenCalledWith(mockProduct, 'M', 1);
});

test('no stock info (older backend): everything behaves as before', () => {
  mockProduct = cap({ stock: null });
  render(<ProductScreen />);
  expect(screen.getByText('Add to Cart')).toBeTruthy();
  expect(screen.queryByTestId('stock-left')).toBeNull();
});
