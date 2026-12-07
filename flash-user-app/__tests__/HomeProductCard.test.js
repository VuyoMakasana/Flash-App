import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react-native';
import { Image } from 'react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

// Reduce Motion off, so the card's photos are allowed to slide when active.
jest.mock('../components/Skeleton', () => ({
  __esModule: true,
  default: () => null,
  useReduceMotion: () => false,
}));

// If the card ever reached for the bag, it would be through the app context.
const mockAddToCart = jest.fn();
jest.mock('../context/FlashContext', () => ({
  useFlash: () => ({ addToCart: mockAddToCart, cart: [] }),
}));

import HomeProductCard from '../components/HomeProductCard';
import { AUTO_SLIDE_MS } from '../hooks/useAutoCarousel';

const BASE = {
  id: 'p1',
  name: 'FLASH CORE',
  category: 'Casual',
  price: 220,
  sizes: ['S', 'M', 'L', 'XL'],
  image: 'https://x/1.jpg',
  images: ['https://x/1.jpg', 'https://x/2.jpg', 'https://x/3.jpg'],
  stock: 5,
  soldOut: false,
  badge: 'FLASH',
};

beforeEach(() => {
  mockAddToCart.mockClear();
  Image.prefetch = jest.fn(() => Promise.resolve(true));
});

function renderCard(product = BASE, props = {}) {
  const onOpen = jest.fn();
  const addToCart = mockAddToCart;
  render(<HomeProductCard product={product} width={360} active={false} onOpen={onOpen} {...props} />);
  return { onOpen, addToCart };
}

test('shows name, CATEGORY • SIZE line, price without .00, and the brand pill', () => {
  renderCard();
  expect(screen.getByText('FLASH CORE')).toBeTruthy();
  expect(screen.getByText('CASUAL • S – XL')).toBeTruthy();
  expect(screen.getByText('R220')).toBeTruthy();
  expect(screen.getByText('FLASH')).toBeTruthy();
});

test('size label rules on the card', () => {
  renderCard({ ...BASE, id: 'a', sizes: ['One Size'] });
  expect(screen.getByText('CASUAL • ONE SIZE FITS ALL')).toBeTruthy();
  screen.unmount();
  renderCard({ ...BASE, id: 'b', sizes: ['M'] });
  expect(screen.getByText('CASUAL • SIZE M')).toBeTruthy();
});

test('photos are shown whole (contain) on a white 4:3 area', () => {
  renderCard();
  const photo = screen.getByTestId('home-card-photo-0', { includeHiddenElements: true });
  expect(photo.props.resizeMode).toBe('contain');
  expect(photo.props.style).toEqual(expect.objectContaining({ width: 360, height: 270 }));
});

test('dots show with 2 or more photos', () => {
  renderCard();
  expect(screen.getByTestId('home-card-dots-p1', { includeHiddenElements: true })).toBeTruthy();
});

test('no dots with one photo', () => {
  renderCard({ ...BASE, images: ['https://x/1.jpg'] });
  expect(screen.queryByTestId('home-card-dots-p1', { includeHiddenElements: true })).toBeNull();
});

test('no dots when the product only has its cover photo', () => {
  renderCard({ ...BASE, images: undefined });
  expect(screen.queryByTestId('home-card-dots-p1', { includeHiddenElements: true })).toBeNull();
  expect(screen.getByTestId('home-card-photo-0', { includeHiddenElements: true })).toBeTruthy();
});

test('tapping the card opens the product screen and never adds to the bag', () => {
  const { onOpen, addToCart } = renderCard();
  fireEvent.press(screen.getByTestId('home-card-p1'));
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(BASE);
  expect(addToCart).not.toHaveBeenCalled();
});

test('the bag button opens the product screen and never adds to the bag', () => {
  const { onOpen, addToCart } = renderCard();
  const bag = screen.getByLabelText('View FLASH CORE');
  expect(bag.props.testID).toBe('home-card-bag-p1');
  fireEvent.press(bag);
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledWith(BASE);
  expect(addToCart).not.toHaveBeenCalled();
});

test('"Sold out" still shows on a sold-out product', () => {
  renderCard({ ...BASE, soldOut: true });
  expect(screen.getByTestId('sold-out-p1')).toBeTruthy();
  expect(screen.getByText('Sold out')).toBeTruthy();
});

test('no "Sold out" on a product in stock', () => {
  renderCard();
  expect(screen.queryByTestId('sold-out-p1')).toBeNull();
});

test('no wishlist heart', () => {
  renderCard();
  expect(screen.queryByLabelText(/wishlist|favourite|favorite/i)).toBeNull();
});

test('a photo that fails shows a plain placeholder and the card still works', () => {
  const { onOpen } = renderCard();
  const photo = screen.getByTestId('home-card-photo-0', { includeHiddenElements: true });
  act(() => { photo.props.onError({ nativeEvent: { error: 'boom' } }); });
  expect(screen.getByTestId('home-card-photo-failed-0', { includeHiddenElements: true })).toBeTruthy();
  // The other photos are untouched.
  expect(screen.getByTestId('home-card-photo-1', { includeHiddenElements: true })).toBeTruthy();
  fireEvent.press(screen.getByTestId('home-card-p1'));
  expect(onOpen).toHaveBeenCalledTimes(1);
});

test('a product with no photos at all shows the placeholder', () => {
  renderCard({ ...BASE, image: null, images: [] });
  expect(screen.getByTestId('home-card-photo-failed-0', { includeHiddenElements: true })).toBeTruthy();
  expect(screen.queryByTestId('home-card-dots-p1', { includeHiddenElements: true })).toBeNull();
});

test('only the current and next photos are loaded at first', () => {
  renderCard();
  expect(screen.getByTestId('home-card-photo-0', { includeHiddenElements: true })).toBeTruthy();
  expect(screen.getByTestId('home-card-photo-1', { includeHiddenElements: true })).toBeTruthy();
  expect(screen.queryByTestId('home-card-photo-2', { includeHiddenElements: true })).toBeNull();
});

describe('auto-slide on the card', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  test('does not slide while inactive', () => {
    renderCard();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('slides when active, and moving on loads the next photo', () => {
    renderCard(BASE, { active: true });
    expect(screen.getByTestId('home-card-dots-p1', { includeHiddenElements: true }).props.accessibilityLabel)
      .toBe('Photo 1 of 3');
    act(() => { jest.advanceTimersByTime(AUTO_SLIDE_MS); });
    expect(screen.getByTestId('home-card-dots-p1', { includeHiddenElements: true }).props.accessibilityLabel)
      .toBe('Photo 2 of 3');
    expect(screen.getByTestId('home-card-photo-2', { includeHiddenElements: true })).toBeTruthy();
  });

  test('a swipe on the photos updates the dots and does not open the product', () => {
    const { onOpen } = renderCard(BASE, { active: true });
    const list = screen.getByTestId('home-card-photos-p1', { includeHiddenElements: true });
    act(() => {
      const at = (x) => ({ nativeEvent: { contentOffset: { x, y: 0 }, velocity: { x: 0, y: 0 },
        contentSize: { width: 1080, height: 270 }, layoutMeasurement: { width: 360, height: 270 } } });
      list.props.onScrollBeginDrag(at(0));
      list.props.onScrollEndDrag(at(720));
      list.props.onMomentumScrollEnd(at(720));
    });
    expect(screen.getByTestId('home-card-dots-p1', { includeHiddenElements: true }).props.accessibilityLabel)
      .toBe('Photo 3 of 3');
    expect(onOpen).not.toHaveBeenCalled();
  });
});
