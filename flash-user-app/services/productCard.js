// Home product card: what the card shows about a product (founder's card
// spec, `launch/home-card`). Pure functions, no React.
import { isOneSizeLabel } from './products';

// The grey line's size part, upper case:
//   exactly one size named "One Size"  -> "ONE SIZE FITS ALL"
//   exactly one other size             -> "SIZE M"
//   several sizes                      -> first to last, e.g. "S – XL"
//   no sizes                           -> null (the line shows the category only)
export function cardSizeLabel(sizes) {
  const list = Array.isArray(sizes) ? sizes.filter((s) => typeof s === 'string' && s.trim()) : [];
  if (list.length === 0) return null;
  if (list.length === 1) {
    return isOneSizeLabel(list[0]) ? 'ONE SIZE FITS ALL' : `SIZE ${list[0].trim().toUpperCase()}`;
  }
  return `${list[0].trim().toUpperCase()} – ${list[list.length - 1].trim().toUpperCase()}`;
}

// "CATEGORY • SIZE LABEL" (upper case), or just the category.
export function cardDetailLine(product) {
  const category = String(product?.category || '').toUpperCase();
  const size = cardSizeLabel(product?.sizes);
  return [category, size].filter(Boolean).join(' • ');
}

// "R220" for whole rands (no ".00"), "R219.50" otherwise.
export function cardPrice(price) {
  const n = Number(price);
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? `R${n}` : `R${n.toFixed(2)}`;
}

// The card's photos, cover first. Products from an older backend (or older
// cached data) only have `image`.
export function cardPhotos(product) {
  const list = Array.isArray(product?.images)
    ? product.images.filter((u) => typeof u === 'string' && u.length > 0)
    : [];
  if (list.length) return list;
  return product?.image ? [product.image] : [];
}
