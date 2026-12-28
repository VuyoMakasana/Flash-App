/**
 * The shop page (Stage 0 PR 12).
 *
 * The thing worth testing hardest is the difference between "this shop isn't
 * available" and "your connection dropped". A 404 is the server's final
 * answer -- the shop is suspended, has lost a gate, or never existed -- and
 * offering "Try again" there would be a lie. Anything else is worth retrying.
 */
import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

const mockNavigate = jest.fn();
const mockGoBack = jest.fn();
const mockSetOptions = jest.fn();
let mockRouteParams = { storeId: 'shop-1', storeName: 'Flash Closet' };
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, goBack: mockGoBack, setOptions: mockSetOptions }),
  useRoute: () => ({ params: mockRouteParams }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { stores: { getById: jest.fn() }, products: { getAll: jest.fn() } },
}));

import api from '../services/api';
import StoreScreen, {
  UNAVAILABLE_TITLE, UNAVAILABLE_MESSAGE, EMPTY_TITLE,
} from '../screens/StoreScreen';

jest.setTimeout(30000);

const STORE = {
  id: 'shop-1',
  name: 'Flash Closet',
  description: 'Same-day drops from Gqeberha.',
  logo_url: 'https://x/logo.png',
  banner_url: 'https://x/banner.png',
  address: '12 Somewhere Street',
};

const productRow = (id, name) => ({
  id, product_name: name, category: 'Men', price: '199.00', sizes: ['M'],
  image_url: `https://x/${id}.jpg`, images: [`https://x/${id}.jpg`],
  stock: [{ size: 'M', in_stock: true }],
  store: { id: 'shop-1', name: 'Flash Closet', logo_url: 'https://x/logo.png' },
});

const notFound = () => Object.assign(new Error('Store not found'), { status: 404 });

beforeEach(() => {
  jest.clearAllMocks();
  mockRouteParams = { storeId: 'shop-1', storeName: 'Flash Closet' };
});

const renderScreen = async () => {
  render(<StoreScreen />);
  await act(async () => {});
};

// ───────────────────────────────────────────────────────────── the happy path

test('shows the shop and everything it has on sale', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee'), productRow('p2', 'Linen Dress')] });

  await renderScreen();

  expect(screen.getByTestId('store-name').props.children).toBe('Flash Closet');
  expect(screen.getByTestId('store-description')).toBeTruthy();
  expect(screen.getByTestId('store-cover')).toBeTruthy();
  expect(screen.getByTestId('store-logo')).toBeTruthy();
  expect(screen.getByText('Velvet Tee')).toBeTruthy();
  expect(screen.getByText('Linen Dress')).toBeTruthy();
  expect(screen.getByText('2 items')).toBeTruthy();
});

test('it asks for this shop\'s products only, through the catalog\'s own endpoint', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(api.stores.getById).toHaveBeenCalledWith('shop-1');
  // Same endpoint, same visibility rule as Home -- this page cannot show a
  // product the catalog would hide.
  expect(api.products.getAll).toHaveBeenCalledWith('?include_coming_soon=1&limit=100&storeId=shop-1');
});

test('one item reads "1 item", not "1 items"', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee')] });

  await renderScreen();

  expect(screen.getByText('1 item')).toBeTruthy();
});

test('tapping a product opens it', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee')] });

  await renderScreen();
  fireEvent.press(screen.getByTestId('home-card-p1'));

  expect(mockNavigate).toHaveBeenCalledWith('Product', expect.objectContaining({
    product: expect.objectContaining({ id: 'p1' }),
  }));
});

test('the card pill does not link to the shop the customer is already in', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee')] });

  await renderScreen();

  // The pill is still there and still names the shop -- it just is not a link.
  expect(screen.queryByTestId('home-card-shop-p1')).toBeNull();
  expect(screen.getByTestId('home-card-brand-p1')).toBeTruthy();
});

// ─────────────────────────────────────────────── 404 vs a connection problem

test('404: a calm, final message and NO "Try again"', async () => {
  api.stores.getById.mockRejectedValue(notFound());
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.getByTestId('store-unavailable')).toBeTruthy();
  expect(screen.getByText(UNAVAILABLE_TITLE)).toBeTruthy();
  expect(screen.getByText(UNAVAILABLE_MESSAGE)).toBeTruthy();
  // Retrying cannot change this answer, so it must not be offered.
  expect(screen.queryByTestId('store-load-error')).toBeNull();
  expect(screen.queryByText('Try again')).toBeNull();
});

test('404: "Back to shopping" goes back', async () => {
  api.stores.getById.mockRejectedValue(notFound());
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();
  fireEvent.press(screen.getByTestId('store-unavailable-back'));

  expect(mockGoBack).toHaveBeenCalled();
});

test('a 404 from the PRODUCTS read is the same answer, not a broken page', async () => {
  // A shop whose products are refused is a shop the customer may not see.
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockRejectedValue(notFound());

  await renderScreen();

  expect(screen.getByTestId('store-unavailable')).toBeTruthy();
});

test('a lost connection: the normal retry, and it recovers', async () => {
  api.stores.getById.mockRejectedValueOnce(new Error('Could not connect'));
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee')] });

  await renderScreen();

  expect(screen.getByTestId('store-load-error')).toBeTruthy();
  // Not the "unavailable" wording: nothing here says the shop is gone.
  expect(screen.queryByText(UNAVAILABLE_TITLE)).toBeNull();

  api.stores.getById.mockResolvedValue({ store: STORE });
  await act(async () => { fireEvent.press(screen.getByTestId('store-load-error-retry')); });

  await waitFor(() => expect(screen.getByTestId('store-name')).toBeTruthy());
});

test('a 500 is a connection-style error, not "unavailable"', async () => {
  api.stores.getById.mockRejectedValue(Object.assign(new Error('Server error'), { status: 500 }));
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.getByTestId('store-load-error')).toBeTruthy();
  expect(screen.queryByTestId('store-unavailable')).toBeNull();
});

test('a 200 with no store in it is treated as unavailable, not as success', async () => {
  api.stores.getById.mockResolvedValue({ store: null });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.getByTestId('store-unavailable')).toBeTruthy();
});

test('no storeId at all: unavailable, and nothing is requested', async () => {
  mockRouteParams = {};

  await renderScreen();

  expect(screen.getByTestId('store-unavailable')).toBeTruthy();
  expect(api.stores.getById).not.toHaveBeenCalled();
});

// ──────────────────────────────────────────────────────── the quieter states

test('a shop with nothing on sale says so, and is not an error', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.getByTestId('store-empty')).toBeTruthy();
  expect(screen.getByText(EMPTY_TITLE)).toBeTruthy();
  // The shop itself is still shown: it exists, it just has no stock yet.
  expect(screen.getByTestId('store-name')).toBeTruthy();
  expect(screen.queryByTestId('store-unavailable')).toBeNull();
});

test('no banner: the flat charcoal cover rather than a gap', async () => {
  api.stores.getById.mockResolvedValue({ store: { ...STORE, banner_url: null } });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.getByTestId('store-cover-fallback')).toBeTruthy();
  expect(screen.queryByTestId('store-cover')).toBeNull();
});

test('a banner that fails to load falls back to the same cover', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();
  await act(async () => { fireEvent(screen.getByTestId('store-cover'), 'error'); });

  expect(screen.getByTestId('store-cover-fallback')).toBeTruthy();
});

test('no logo: the shop\'s initial, not an empty square', async () => {
  api.stores.getById.mockResolvedValue({ store: { ...STORE, logo_url: null } });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.getByTestId('store-logo-fallback')).toBeTruthy();
  expect(screen.getByText('F')).toBeTruthy();
});

test('no description: the line is simply absent', async () => {
  api.stores.getById.mockResolvedValue({ store: { ...STORE, description: null } });
  api.products.getAll.mockResolvedValue({ products: [] });

  await renderScreen();

  expect(screen.queryByTestId('store-description')).toBeNull();
});

test('the name passed in is shown while the shop loads, so the page is never blank', async () => {
  let resolveStore;
  api.stores.getById.mockReturnValue(new Promise((r) => { resolveStore = r; }));
  api.products.getAll.mockResolvedValue({ products: [] });

  render(<StoreScreen />);
  expect(screen.getByTestId('store-loading')).toBeTruthy();
  expect(mockSetOptions).toHaveBeenCalledWith({ title: 'Flash Closet' });

  await act(async () => { resolveStore({ store: STORE }); });
});

test('THE ADDRESS IS NEVER SHOWN: a shop may be trading from someone\'s home', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee')] });

  await renderScreen();

  // The endpoint sends it (it is part of the storefront's existing contract),
  // and this page deliberately does not render it.
  expect(screen.queryByText(STORE.address)).toBeNull();
});

test('pull to refresh reloads both reads', async () => {
  api.stores.getById.mockResolvedValue({ store: STORE });
  api.products.getAll.mockResolvedValue({ products: [productRow('p1', 'Velvet Tee')] });

  await renderScreen();
  const { refreshControl } = screen.getByTestId('store-page').props;
  await act(async () => { await refreshControl.props.onRefresh(); });

  expect(api.stores.getById).toHaveBeenCalledTimes(2);
  expect(api.products.getAll).toHaveBeenCalledTimes(2);
});
