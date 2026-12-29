import { describe, test, expect } from 'vitest';
import { getNavForRole, getDefaultRouteForRole, getLandingRoute } from './roleNav';

/**
 * src/utils/roleNav.test.js
 *
 * The nav entry added in partner stores Stage 0 PR 11, and where an owner
 * lands after signing in (founder's decision, 2026-12-29):
 *
 *   - "Getting started" is an OWNER entry and is NOT behind the
 *     partner_stores switch -- four of its five steps are real work whether
 *     the switch is on or off;
 *   - an owner whose shop is not_yet / waiting_for_flash / hidden lands on it;
 *   - live and exempt land where they always did;
 *   - every uncertain case falls back, so nobody is stranded by a failed call.
 */

const SWITCH_ON = { partner_stores: { enabled: true } };

describe('the Getting started nav entry', () => {
  test('the owner has it, with the founder\u2019s label', () => {
    const entry = getNavForRole('owner').find((i) => i.path === '/setup');
    expect(entry).toBeDefined();
    expect(entry.label).toBe('Getting started');
  });

  test('it shows while partner_stores is OFF, unlike "Get paid"', () => {
    const paths = getNavForRole('owner', null).map((i) => i.path);
    expect(paths).toContain('/setup');
    expect(paths).not.toContain('/payout');
  });

  test('it is still there with the switch on, alongside Get paid', () => {
    const paths = getNavForRole('owner', SWITCH_ON).map((i) => i.path);
    expect(paths).toContain('/setup');
    expect(paths).toContain('/payout');
  });

  test('no other role gets it', () => {
    for (const role of ['store_manager', 'inventory_staff', 'sales_staff', 'finance']) {
      expect(getNavForRole(role, SWITCH_ON).map((i) => i.path)).not.toContain('/setup');
    }
  });

  test('it does not become anybody\u2019s default screen', () => {
    // The entry sits after Orders deliberately: adding it must not move where
    // an owner lands when no shop status is known.
    expect(getDefaultRouteForRole('owner')).toBe('/orders');
  });
});

describe('where an owner lands after signing in', () => {
  test.each(['not_yet', 'waiting_for_flash', 'hidden'])(
    'a shop that is %s lands on the checklist',
    (state) => {
      expect(getLandingRoute('owner', { state })).toBe('/setup');
    },
  );

  test('a live shop lands on Orders', () => {
    expect(getLandingRoute('owner', { state: 'live' })).toBe('/orders');
  });

  test('Flash\u2019s own shop lands on Orders', () => {
    expect(getLandingRoute('owner', { state: 'exempt' })).toBe('/orders');
  });

  test('no status at all lands on Orders, so a failed call strands nobody', () => {
    expect(getLandingRoute('owner', null)).toBe('/orders');
    expect(getLandingRoute('owner')).toBe('/orders');
  });

  test('a state this build does not know lands on Orders', () => {
    expect(getLandingRoute('owner', { state: 'something_new' })).toBe('/orders');
    expect(getLandingRoute('owner', {})).toBe('/orders');
  });

  test('other roles are unaffected, whatever the status says', () => {
    expect(getLandingRoute('store_manager', { state: 'not_yet' })).toBe('/orders');
    expect(getLandingRoute('inventory_staff', { state: 'hidden' })).toBe('/inventory');
    expect(getLandingRoute('finance', { state: 'not_yet' })).toBe('/analytics');
  });
});
