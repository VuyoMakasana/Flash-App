/**
 * Coming-soon products (PR B), the screens:
 * - Home: coming-soon products after the available ones, and a "Coming soon"
 *   chip only while there are some;
 * - Product screen: everything is shown (photos, description, sizes), but no
 *   size can be chosen, there is no quantity, and the button is a disabled
 *   "Coming soon". Once the store makes it available it is bought as before.
 * The service, card and cart parts are in ComingSoon.test.js.
 */
import React from 'react';
import { AccessibilityInfo, Alert } from 'react-native';
import { render, screen, fireEvent, within, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
let mockProduct;
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn() }),
  useRoute: () => ({ params: { product: mockProduct } }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
let mockFlash;
jest.mock('../context/FlashContext', () => ({ useFlash: () => mockFlash }));

import HomeScreen from '../screens/HomeScreen';
import ProductScreen, { COMING_SOON_TEXT } from '../screens/ProductScreen';

jest.setTimeout(30000);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

// ─── Home ───────────────────────────────────────────────────────────────────
describe('Home', () => {
  // Switching a chip changes the list, and FlatList renders the change in
  // batches on a timer. Let that finish inside act before the screen is torn
  // down, so it never fires outside act (no act() warnings).
  afterEach(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  });

  const product = (id, extra = {}) => ({
    id, name: `Item ${id}`, category: 'Men', price: 100, sizes: ['M'], image: `https://x/${id}.jpg`,
    images: [`https://x/${id}.jpg`], badge: null, storeId: null, comingSoon: false, soldOut: false, ...extra,
  });
  const flash = (products) => ({
    products, productsStatus: 'loaded', reloadProducts: jest.fn().mockResolvedValue(true), cart: [], user: { name: 'Thandi M' },
  });
  const cardOrder = () => screen.getAllByTestId(/^home-card-[a-z]+$/).map((el) => el.props.testID);
  const chips = () => within(screen.getByTestId('category-chips'));

  test('coming soon after the available ones, whatever order they arrive in', () => {
    mockFlash = flash([product('soon', { comingSoon: true }), product('tee'), product('cap')]);
    render(<HomeScreen />);
    expect(cardOrder()).toEqual(['home-card-tee', 'home-card-cap', 'home-card-soon']);
    expect(screen.getByTestId('coming-soon-soon')).toBeTruthy();
  });

  test('the Coming soon chip shows only coming-soon products; All shows everything again', () => {
    mockFlash = flash([product('soon', { comingSoon: true }), product('tee')]);
    render(<HomeScreen />);
    fireEvent.press(chips().getByText('Coming soon'));
    expect(cardOrder()).toEqual(['home-card-soon']);
    fireEvent.press(chips().getByText('All'));
    expect(cardOrder()).toEqual(['home-card-tee', 'home-card-soon']);
  });

  test('a category chip includes its coming-soon products, last', () => {
    mockFlash = flash([product('soon', { comingSoon: true }), product('tee'), product('dress', { category: 'Women' })]);
    render(<HomeScreen />);
    fireEvent.press(chips().getByText('Men'));
    expect(cardOrder()).toEqual(['home-card-tee', 'home-card-soon']);
  });

  test('no coming-soon products: no chip, and the chips are exactly as before', () => {
    mockFlash = flash([product('tee')]);
    render(<HomeScreen />);
    expect(chips().queryByText('Coming soon')).toBeNull();
    for (const c of ['All', 'Men', 'Women', 'Sports', 'Casual']) expect(chips().getByText(c)).toBeTruthy();
  });

  test('chip chosen, then the last coming-soon product becomes available: everything shows', () => {
    mockFlash = flash([product('soon', { comingSoon: true }), product('tee')]);
    const view = render(<HomeScreen />);
    fireEvent.press(chips().getByText('Coming soon'));
    mockFlash = flash([product('soon'), product('tee')]);
    view.rerender(<HomeScreen />);
    expect(cardOrder()).toEqual(['home-card-soon', 'home-card-tee']);
    expect(chips().queryByText('Coming soon')).toBeNull();
  });
});

// ─── Product screen ─────────────────────────────────────────────────────────
describe('Product screen', () => {
  const jacket = (extra = {}) => ({
    id: 'jacket', name: 'Rain Jacket', category: 'Men', price: 899, description: 'Arrives Friday',
    sizes: ['S', 'M'], image: 'https://cdn/j1.jpg', images: ['https://cdn/j1.jpg'],
    stock: [], soldOut: false, comingSoon: true, badge: null, ...extra,
  });
  beforeEach(() => { mockFlash = { addToCart: jest.fn(), cart: [] }; });

  test('shows the details and sizes, but nothing can be chosen or added', () => {
    mockProduct = jacket();
    render(<ProductScreen />);
    expect(screen.getByText('Arrives Friday')).toBeTruthy();
    const sizes = within(screen.getByTestId('coming-soon-sizes'));
    expect(sizes.getByText('S')).toBeTruthy();
    expect(sizes.getByText('M')).toBeTruthy();
    expect(screen.queryByText('Select Size')).toBeNull();
    expect(screen.queryByText('Quantity')).toBeNull();
    expect(screen.queryByText('Add to Cart')).toBeNull();
    const button = screen.getByTestId('coming-soon-button');
    expect(button.props.accessibilityState).toEqual({ disabled: true });
    expect(screen.getByText(COMING_SOON_TEXT)).toBeTruthy();
    fireEvent.press(button);
    expect(mockFlash.addToCart).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(screen.getByText('Price')).toBeTruthy();
    expect(screen.queryByText('Total')).toBeNull();
  });

  test('one size: shown, still not buyable, never "sold out"', () => {
    mockProduct = jacket({ sizes: ['One Size'] });
    render(<ProductScreen />);
    expect(screen.getByTestId('single-size')).toBeTruthy();
    expect(screen.getByTestId('coming-soon-button')).toBeTruthy();
    expect(screen.queryByTestId('sold-out-button')).toBeNull();
  });

  test('once available, the same product is bought as before', () => {
    mockProduct = jacket({ comingSoon: false, sizes: ['One Size'], stock: [{ size: 'One Size', inStock: true, left: null }] });
    render(<ProductScreen />);
    expect(screen.queryByTestId('coming-soon-button')).toBeNull();
    expect(screen.getByText('Total')).toBeTruthy();
    fireEvent.press(screen.getByText('Add to Cart'));
    expect(mockFlash.addToCart).toHaveBeenCalledWith(mockProduct, 'One Size', 1);
  });
});
