import { describe, test, expect } from 'vitest';
import { SETUP_LINKS, setupLinkFor, SETUP_LANDING_STATES } from './setupLinks';

/**
 * src/utils/setupLinks.test.js -- partner stores Stage 0 PR 11.
 *
 * The map from a gate key to the screen that does the work. What matters:
 *
 *   - every gate the backend can send has a decision recorded here, so adding
 *     a sixth gate cannot quietly produce an item with nowhere to go;
 *   - gate 5 has no link, because there is no screen an owner could open --
 *     Flash does that one;
 *   - "Get paid" loses its link while `partner_stores` is off, because the
 *     whole /api/store-payout router answers 503 then, and sending an owner to
 *     an error is worse than telling them it opens at launch.
 */

// The five keys storeGates.GATE_KEYS sends, in its order. Written out so a
// change on the backend shows up as a failure HERE rather than as a step the
// page renders with no link.
const BACKEND_GATE_KEYS = ['location', 'payout', 'agreement', 'products', 'test_order'];

describe('the checklist link map', () => {
  test('every gate the backend sends has a decision recorded', () => {
    expect(Object.keys(SETUP_LINKS).sort()).toEqual([...BACKEND_GATE_KEYS].sort());
  });

  test('the four owner steps point at the screens that do them', () => {
    expect(setupLinkFor('location', { partnerStoresOn: true })).toBe('/shop');
    expect(setupLinkFor('payout', { partnerStoresOn: true })).toBe('/payout');
    expect(setupLinkFor('agreement', { partnerStoresOn: true })).toBe('/agreement');
    expect(setupLinkFor('products', { partnerStoresOn: true })).toBe('/inventory');
  });

  test('gate 5 never links anywhere, switch or no switch', () => {
    expect(setupLinkFor('test_order', { partnerStoresOn: true })).toBeNull();
    expect(setupLinkFor('test_order', { partnerStoresOn: false })).toBeNull();
  });

  test('"Get paid" has no link while partner_stores is off', () => {
    expect(setupLinkFor('payout', { partnerStoresOn: false })).toBeNull();
  });

  test('the switch defaults to OFF when nobody says, which is the safe way round', () => {
    // A missing answer must not link at a router that answers 503.
    expect(setupLinkFor('payout')).toBeNull();
    expect(setupLinkFor('payout', {})).toBeNull();
  });

  test('an unknown key gets no link rather than undefined', () => {
    expect(setupLinkFor('something_new', { partnerStoresOn: true })).toBeNull();
  });
});

describe('which states land on the checklist', () => {
  test('exactly the three the founder chose', () => {
    expect([...SETUP_LANDING_STATES].sort()).toEqual(['hidden', 'not_yet', 'waiting_for_flash']);
  });

  test('live and exempt are NOT among them', () => {
    expect(SETUP_LANDING_STATES).not.toContain('live');
    expect(SETUP_LANDING_STATES).not.toContain('exempt');
  });
});
