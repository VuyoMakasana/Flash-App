/**
 * Coming-soon products (PR B), customer app. Home and the product screen are
 * in ComingSoonScreens.test.js (they need FlashContext mocked; this file uses
 * the real one for the cart).
 * - the app asks for coming-soon products (an older app never does) and up
 *   to 100 products; a coming-soon product is never "sold out";
 * - Home: a COMING SOON label on the card, coming-soon products after the
 *   available ones, and a "Coming soon" chip only while there are some;
 * - Product screen: everything is shown, but no size can be chosen, there is
 *   no quantity, and the button is a disabled "Coming soon";
 * - the cart never takes one (addToCart refuses it), and a checkout refusal
 *   for one reads "Coming soon" and can't be fixed by changing the quantity.
 */
import React from 'react';
import { AccessibilityInfo, Alert, Text } from 'react-native';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
let mockProduct;
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, goBack: jest.fn() }),
  useRoute: () => ({ params: { product: mockProduct } }),
  useFocusEffect: jest.fn(),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('expo-notifications', () => ({ requestPermissionsAsync: jest.fn(), getExpoPushTokenAsync: jest.fn() }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: {} } }));
jest.mock('../services/analytics', () => ({
  __esModule: true,
  default: { identify: jest.fn(), reset: jest.fn(), orderPlaced: jest.fn(), screenViewed: jest.fn() },
}));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { products: { getAll: jest.fn() }, orders: { getAll: jest.fn(), create: jest.fn() } },
  saveTokens: jest.fn(),
  clearTokens: jest.fn(),
}));

import api from '../services/api';
import { fetchProducts, normaliseProduct, comingSoonLast, matchesChip, COMING_SOON_CHIP } from '../services/products';
import { issueText, issuesAfterQuantityChange, issueKey, issuesFromError } from '../services/stockIssues';
import HomeProductCard from '../components/HomeProductCard';
import { FlashProvider, useFlash } from '../context/FlashContext';

jest.setTimeout(30000);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

const ROW = {
  id: 'jacket', product_name: 'Rain Jacket', category: 'Men', price: '899.00', sizes: ['S', 'M'],
  images: ['https://cdn/j1.jpg'], stock: [], sold_out: false, coming_soon: true, description: 'Arrives Friday',
};

// ─── products service ───────────────────────────────────────────────────────
describe('products service', () => {
  test('asks the server for coming-soon products and up to 100 products', async () => {
    api.products.getAll.mockResolvedValueOnce({ products: [ROW] });
    const [p] = await fetchProducts();
    expect(api.products.getAll).toHaveBeenCalledWith('?include_coming_soon=1&limit=100');
    expect(p).toMatchObject({ id: 'jacket', comingSoon: true, soldOut: false, description: 'Arrives Friday' });
  });

  test('coming_soon missing (older backend) or false: not coming soon, sold out as before', () => {
    expect(normaliseProduct({ ...ROW, coming_soon: undefined, sold_out: true })).toMatchObject({ comingSoon: false, soldOut: true });
    expect(normaliseProduct({ ...ROW, coming_soon: false })).toMatchObject({ comingSoon: false });
  });

  test('a coming-soon product is never sold out, even if the flag says so', () => {
    expect(normaliseProduct({ ...ROW, sold_out: true }).soldOut).toBe(false);
  });

  test('available first, then coming soon, each group keeping the server order', () => {
    const list = [{ id: 1, comingSoon: true }, { id: 2 }, { id: 3, comingSoon: true }, { id: 4 }];
    expect(comingSoonLast(list).map((p) => p.id)).toEqual([2, 4, 1, 3]);
  });

  test('chips: All, a category, or Coming soon', () => {
    const cs = { category: 'Men', comingSoon: true };
    const tee = { category: 'Men', comingSoon: false };
    expect(matchesChip(cs, 'All')).toBe(true);
    expect(matchesChip(cs, 'Men')).toBe(true);
    expect(matchesChip(tee, COMING_SOON_CHIP)).toBe(false);
    expect(matchesChip(cs, COMING_SOON_CHIP)).toBe(true);
  });
});

// ─── Home card ──────────────────────────────────────────────────────────────
describe('Home card', () => {
  const card = (overrides) => ({
    id: 'jacket', name: 'Rain Jacket', category: 'Men', price: 899, sizes: ['S'], image: 'https://cdn/j1.jpg',
    images: ['https://cdn/j1.jpg'], badge: null, comingSoon: true, soldOut: false, ...overrides,
  });

  test('a coming-soon product shows COMING SOON, not sold out', () => {
    render(<HomeProductCard product={card()} width={360} active={false} onOpen={jest.fn()} />);
    expect(screen.getByTestId('coming-soon-jacket')).toBeTruthy();
    expect(screen.getByText('Coming soon')).toBeTruthy();
    expect(screen.queryByTestId('sold-out-jacket')).toBeNull();
  });

  test('even with soldOut set, coming soon wins', () => {
    render(<HomeProductCard product={card({ soldOut: true })} width={360} active={false} onOpen={jest.fn()} />);
    expect(screen.queryByTestId('sold-out-jacket')).toBeNull();
  });

  test('an ordinary product has no coming-soon label (sold out unchanged)', () => {
    render(<HomeProductCard product={card({ comingSoon: false, soldOut: true })} width={360} active={false} onOpen={jest.fn()} />);
    expect(screen.queryByTestId('coming-soon-jacket')).toBeNull();
    expect(screen.getByTestId('sold-out-jacket')).toBeTruthy();
  });

  test('tapping it still opens the product, to see the details', () => {
    const onOpen = jest.fn();
    render(<HomeProductCard product={card()} width={360} active={false} onOpen={onOpen} />);
    fireEvent.press(screen.getByTestId('home-card-jacket'));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'jacket' }));
  });
});

// ─── Cart ───────────────────────────────────────────────────────────────────
describe('cart', () => {
  let ctx;
  function Probe() {
    ctx = useFlash();
    return <Text>{ctx.cart.length}</Text>;
  }

  test('addToCart refuses a coming-soon product, and still takes an ordinary one', async () => {
    api.products.getAll.mockResolvedValue({ products: [] });
    render(<FlashProvider><Probe /></FlashProvider>);
    await waitFor(() => expect(api.products.getAll).toHaveBeenCalledTimes(1));
    await act(async () => { ctx.addToCart({ id: 'jacket', name: 'Rain Jacket', price: 899, comingSoon: true }, 'M', 1); });
    expect(ctx.cart).toHaveLength(0);
    await act(async () => { ctx.addToCart({ id: 'tee', name: 'Tee', price: 199, comingSoon: false }, 'M', 1); });
    expect(ctx.cart).toHaveLength(1);
  });

  test('a checkout refusal for a coming-soon item reads "Coming soon" and stays until removed', () => {
    const issues = issuesFromError(Object.assign(new Error('x'), {
      code: 'ITEM_UNAVAILABLE',
      items: [{ productId: 'jacket', size: 'M', reason: 'coming_soon' }],
    }));
    const key = issueKey('jacket', 'M');
    expect(issues[key]).toEqual({ reason: 'coming_soon', available: null });
    expect(issueText(issues[key])).toBe('Coming soon');
    expect(issuesAfterQuantityChange(issues, 'jacket', 'M', 1)).toBe(issues);
  });
});
