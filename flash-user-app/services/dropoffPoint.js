/**
 * services/dropoffPoint.js
 *
 * FI-278: where an order is delivered. The point sent with an order is what
 * the server checks against the service area, prices (R90 within 5 km of the
 * store, R180 beyond) and sends the driver to. Before this, checkout silently
 * used the phone's GPS whenever no saved address with coordinates was
 * selected, so a customer at work ordering to home was priced, checked and
 * routed from work.
 *
 * Rules (founder decisions, 2026-12-18):
 *   - A selected saved address that has coordinates: use them.
 *   - Anything else (typed text, a saved address without coordinates, a
 *     restored draft): look the address up on the map, with
 *     ", Gqeberha, South Africa" added when no city was typed (G), and the
 *     customer confirms the point on a map pin (E).
 *   - Not found: the customer chooses. Edit the address, or use their current
 *     location, which they also confirm on the pin. GPS is never read
 *     silently.
 * Nothing here is written back to the saved address (F).
 *
 * Pure functions only; the screen supplies the geocoder, so this is testable.
 */

export const CITY_CONTEXT = ', Gqeberha, South Africa';

// Any of these means the customer already named a city in the metro.
const CITY_NAMES = /\b(gqeberha|port\s+elizabeth|nelson\s+mandela\s+bay|kariega|uitenhage|despatch)\b/i;

export function hasCity(text) {
  return CITY_NAMES.test(String(text || ''));
}

/** The text sent to the geocoder: the address, plus the city when missing. */
export function geocodeQuery(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  return hasCity(trimmed) ? trimmed : `${trimmed}${CITY_CONTEXT}`;
}

/** A { latitude, longitude } point, or null when either is not a real number. */
export function toPoint(lat, lng) {
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') return null;
  const latitude = Number(lat);
  const longitude = Number(lng);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

/** A saved address's own coordinates (the API may send them as strings). */
export function savedAddressPoint(address) {
  if (!address) return null;
  return toPoint(address.lat, address.lng);
}

/** The text that describes a saved address, as checkout shows it. */
export function savedAddressText(address) {
  return (address && (address.full_address || address.street)) || '';
}

/**
 * The saved address whose text is exactly `text` (ignoring outer spaces and
 * case), so a restored draft that is really a saved address uses its
 * coordinates instead of a fresh lookup. Null when none or more than one.
 */
export function matchSavedAddress(text, savedAddresses) {
  const wanted = String(text || '').trim().toLowerCase();
  if (!wanted || !Array.isArray(savedAddresses)) return null;
  const matches = savedAddresses.filter((a) => sameAddressText(savedAddressText(a), wanted));
  return matches.length === 1 ? matches[0] : null;
}

function sameAddressText(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

/**
 * Look the address up. `geocode` is Location.geocodeAsync (or a fake).
 * Resolves { status: 'found', point } or { status: 'not_found' }; a geocoder
 * error counts as not found, so it never falls through to GPS.
 */
export async function findAddressPoint(text, geocode) {
  const query = geocodeQuery(text);
  if (!query) return { status: 'not_found' };
  try {
    const results = await geocode(query);
    const first = Array.isArray(results) ? results[0] : null;
    const point = first ? toPoint(first.latitude, first.longitude) : null;
    return point ? { status: 'found', point } : { status: 'not_found' };
  } catch (_) {
    return { status: 'not_found' };
  }
}

/**
 * Decide how checkout gets the drop-off point for this order:
 *   { kind: 'saved', point }   use as is (saved address with coordinates)
 *   { kind: 'lookup', text }   look `text` up, then confirm on the pin
 * A selected saved address counts only while the address field still shows
 * its text, so the point always belongs to the address the customer sees
 * (e.g. a restored draft landing after the default address was selected).
 */
export function dropoffPlan({ selectedAddress, typedText }) {
  const text = String(typedText || '').trim();
  const selected = selectedAddress && sameAddressText(savedAddressText(selectedAddress), text)
    ? selectedAddress
    : null;
  const saved = savedAddressPoint(selected);
  if (saved) return { kind: 'saved', point: saved };
  return { kind: 'lookup', text };
}
