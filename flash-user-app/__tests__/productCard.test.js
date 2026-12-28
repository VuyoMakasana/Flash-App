import { cardSizeLabel, cardDetailLine, cardPrice, cardPhotos, cardPill } from '../services/productCard';

describe('cardSizeLabel', () => {
  test('exactly one size named "One Size" reads ONE SIZE FITS ALL', () => {
    expect(cardSizeLabel(['One Size'])).toBe('ONE SIZE FITS ALL');
  });

  test('exactly one other size reads SIZE <size>', () => {
    expect(cardSizeLabel(['M'])).toBe('SIZE M');
    expect(cardSizeLabel([' xl '])).toBe('SIZE XL');
  });

  test('several sizes read first – last', () => {
    expect(cardSizeLabel(['S', 'M', 'L', 'XL'])).toBe('S – XL');
    expect(cardSizeLabel(['S', 'M'])).toBe('S – M');
  });

  test('no usable sizes: no label', () => {
    expect(cardSizeLabel([])).toBeNull();
    expect(cardSizeLabel(undefined)).toBeNull();
    expect(cardSizeLabel(['', '  ', null])).toBeNull();
  });
});

describe('cardDetailLine', () => {
  test('CATEGORY • SIZE LABEL, uppercase', () => {
    expect(cardDetailLine({ category: 'Casual', sizes: ['S', 'XL'] })).toBe('CASUAL • S – XL');
    expect(cardDetailLine({ category: 'Men', sizes: ['One Size'] })).toBe('MEN • ONE SIZE FITS ALL');
  });

  test('leaves out whichever part is missing', () => {
    expect(cardDetailLine({ category: 'Women', sizes: [] })).toBe('WOMEN');
    expect(cardDetailLine({ category: '', sizes: ['M'] })).toBe('SIZE M');
    expect(cardDetailLine({})).toBe('');
  });
});

describe('cardPrice', () => {
  test('whole rands have no decimals', () => {
    expect(cardPrice(220)).toBe('R220');
    expect(cardPrice('220.00')).toBe('R220');
  });

  test('cents are kept to two places', () => {
    expect(cardPrice(199.5)).toBe('R199.50');
  });

  test('a missing price shows nothing', () => {
    expect(cardPrice(undefined)).toBe('');
    expect(cardPrice('abc')).toBe('');
  });
});

describe('cardPhotos', () => {
  test('uses the product photos when present', () => {
    expect(cardPhotos({ images: ['a', 'b'], image: 'a' })).toEqual(['a', 'b']);
  });

  test('falls back to the cover photo', () => {
    expect(cardPhotos({ image: 'cover' })).toEqual(['cover']);
    expect(cardPhotos({ images: [], image: 'cover' })).toEqual(['cover']);
  });

  test('drops empty entries; nothing at all gives an empty list', () => {
    expect(cardPhotos({ images: ['', null, 'b'] })).toEqual(['b']);
    expect(cardPhotos({})).toEqual([]);
  });
});

// Stage 0 PR 12: the card's pill is the SHOP, and the brand is what is left
// when there is no shop -- which is exactly how the card behaved before.
describe('cardPill', () => {
  const store = { id: 'shop-1', name: 'Flash Closet', logo: null };

  test('a shop wins, and carries the id that makes the pill tappable', () => {
    expect(cardPill({ store, badge: 'Nike' })).toEqual({ label: 'Flash Closet', storeId: 'shop-1' });
  });

  test('no shop falls back to the brand, with no id, so it does not navigate', () => {
    expect(cardPill({ store: null, badge: 'Nike' })).toEqual({ label: 'Nike', storeId: null });
    expect(cardPill({ badge: 'Nike' })).toEqual({ label: 'Nike', storeId: null });
  });

  test('neither one: no pill at all, as today', () => {
    expect(cardPill({ store: null, badge: null })).toBeNull();
    expect(cardPill({})).toBeNull();
    expect(cardPill(undefined)).toBeNull();
  });

  test('a half-formed shop is not treated as a shop', () => {
    expect(cardPill({ store: { id: 'shop-1' }, badge: 'Nike' })).toEqual({ label: 'Nike', storeId: null });
    expect(cardPill({ store: { name: 'Shop' }, badge: null })).toBeNull();
  });
});
