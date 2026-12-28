'use strict';

/**
 * FI-371 and the reject/suspend reason -- partner stores Stage 0 PR 9.
 *
 * guardStoreCoordinates closes a real hole: the stores edit form could write
 * NULL over a live store's lat/lng, and since Stage 0 PR 2 that refuses EVERY
 * order from that store (STORE_NO_LOCATION). For Flash Closet that is every
 * order Flash takes.
 *
 * The hook order is load-bearing here, unlike validateInventoryPrices: the
 * NULLs it guards against are produced by nullifyEmptyNonTextFields, so it has
 * to see the payload after that hook, not before. The last test asserts the
 * real chain on the real resource definition, not just the pair in isolation.
 */

const {
  guardStoreCoordinates,
  nullifyEmptyNonTextFields,
  sanitiseAdminReason,
  ADMIN_REASON_MAX,
  auditLifecycle,
  AUDIT_FAILED_NOTICE,
} = require('../../src/adminPanel');

// A pin inside Nelson Mandela Bay (Flash Closet's own area) and one far away.
const IN_BOUNDS = { lat: -33.9608, lng: 25.6022 };
const OUT_OF_BOUNDS = { lat: -26.2041, lng: 28.0473 }; // Johannesburg

const req = (payload) => ({ payload });

describe('FI-371: the admin form can never blank a store pin', () => {
  test('both blank: the columns are dropped, so the stored pin is kept', () => {
    const request = req({ name: 'A Shop', lat: null, lng: null });
    const out = guardStoreCoordinates(request, {});

    expect('lat' in out.payload).toBe(false);
    expect('lng' in out.payload).toBe(false);
    // Everything else the admin was editing survives untouched.
    expect(out.payload.name).toBe('A Shop');
  });

  test('both empty strings: same -- dropped, not written as NULL', () => {
    const out = guardStoreCoordinates(req({ lat: '', lng: '' }), {});
    expect('lat' in out.payload).toBe(false);
    expect('lng' in out.payload).toBe(false);
  });

  test('only a latitude: refused, naming the missing longitude', () => {
    expect(() => guardStoreCoordinates(req({ lat: IN_BOUNDS.lat, lng: '' }), {}))
      .toThrow('Validation failed');

    try {
      guardStoreCoordinates(req({ lat: IN_BOUNDS.lat, lng: '' }), {});
    } catch (err) {
      expect(err.propertyErrors.lng).toBeDefined();
      expect(err.propertyErrors.lng.message).toMatch(/both/i);
    }
  });

  test('only a longitude: refused, naming the missing latitude', () => {
    try {
      guardStoreCoordinates(req({ lat: null, lng: IN_BOUNDS.lng }), {});
      throw new Error('should have thrown');
    } catch (err) {
      expect(err.propertyErrors.lat).toBeDefined();
    }
  });

  test('a valid pair inside the service area: accepted, as numbers', () => {
    const out = guardStoreCoordinates(req({ lat: String(IN_BOUNDS.lat), lng: String(IN_BOUNDS.lng) }), {});
    expect(out.payload.lat).toBe(IN_BOUNDS.lat);
    expect(out.payload.lng).toBe(IN_BOUNDS.lng);
    expect(typeof out.payload.lat).toBe('number');
  });

  test('a pair outside Nelson Mandela Bay: refused', () => {
    try {
      guardStoreCoordinates(req(OUT_OF_BOUNDS), {});
      throw new Error('should have thrown');
    } catch (err) {
      expect(err.propertyErrors.lat.message).toMatch(/outside Nelson Mandela Bay/i);
    }
  });

  test('nonsense coordinates: refused before the bounds check', () => {
    try {
      guardStoreCoordinates(req({ lat: 'north a bit', lng: 'left' }), {});
      throw new Error('should have thrown');
    } catch (err) {
      expect(err.propertyErrors.lat.message).toMatch(/not a usable/i);
    }
  });

  test('an edit that does not touch the pin at all is left alone', () => {
    const out = guardStoreCoordinates(req({ name: 'Renamed', description: 'x' }), {});
    expect(out.payload).toEqual({ name: 'Renamed', description: 'x' });
  });

  test('no payload at all does not throw', () => {
    expect(() => guardStoreCoordinates({}, {})).not.toThrow();
  });

  // THE ORDER. nullifyEmptyNonTextFields turns a cleared number field into
  // null; guardStoreCoordinates then drops it. Run the other way round, the
  // guard would see "" (not null), still drop it -- but the chain as shipped is
  // what matters, so assert the real sequence end to end.
  test('after nullifyEmptyNonTextFields, a cleared pin still never reaches the database', () => {
    const context = {
      resource: {
        properties: () => [
          { name: () => 'lat', type: () => 'number' },
          { name: () => 'lng', type: () => 'number' },
          { name: () => 'name', type: () => 'string' },
        ],
      },
    };
    const request = req({ lat: '', lng: '', name: '' });

    const afterNullify = nullifyEmptyNonTextFields(request, context);
    expect(afterNullify.payload.lat).toBeNull();

    const afterGuard = guardStoreCoordinates(afterNullify, context);
    expect('lat' in afterGuard.payload).toBe(false);
    expect('lng' in afterGuard.payload).toBe(false);
    // A cleared NAME is still a cleared name: this hook only guards the pin.
    expect(afterGuard.payload.name).toBe('');
  });

  // A SOURCE-TEXT guard, and labelled as one -- the same approach, for the same
  // reason, as adminInventoryPriceValidation.test.js: buildResources() needs a
  // live adapter to build, so this asserts the WIRING, not the behaviour, and
  // does not claim to be more than that. Every test above calls the hook
  // directly, so without this one, deleting it from the `before` array would
  // leave them all green while the production path went unguarded.
  //
  // A REGEX LITERAL, never built from a template string: in a template `\s` is
  // an unknown escape and JS silently drops the backslash, producing a pattern
  // that matches a literal "s" and therefore fails on unmutated source.
  test('the stores edit action really chains the guard after nullify', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../../src/adminPanel.js'), 'utf8');

    expect(src).toMatch(
      /edit: \{\s*before: \[dropFieldsHiddenFromEdit\(STORE_FIELDS_NOT_EDITABLE\), prepareJsonbFields\(JSONB_FIELDS\.stores\), nullifyEmptyNonTextFields, guardStoreCoordinates\]/,
    );
  });
});

describe('what an admin types into a reject or suspend form', () => {
  test('control characters are stripped, newlines and tabs kept', () => {
    const out = sanitiseAdminReason('line one\nline two\ttabbed\u0000\u0007\u001b');
    expect(out).toBe('line one\nline two\ttabbed');
  });

  test('capped at 1000 characters, matching the form and admin_notes', () => {
    expect(ADMIN_REASON_MAX).toBe(1000);
    const out = sanitiseAdminReason('x'.repeat(5000));
    expect(out).toHaveLength(1000);
  });

  test('blank, whitespace, null and undefined all come back as null', () => {
    expect(sanitiseAdminReason('')).toBeNull();
    expect(sanitiseAdminReason('   \n  ')).toBeNull();
    expect(sanitiseAdminReason(null)).toBeNull();
    expect(sanitiseAdminReason(undefined)).toBeNull();
  });

  // Markup is NOT stripped on the way in. It is escaped at the point of use,
  // so what is stored is what the admin typed -- see the email test.
  test('markup is left intact for the email layer to escape', () => {
    const typed = '<b>no</b> & <script>alert(1)</script>';
    expect(sanitiseAdminReason(typed)).toBe(typed);
  });
});

describe('the lifecycle audit insert (founder decision 4)', () => {
  test('a successful insert produces no notice, so the action reports its own success', async () => {
    const AdminAction = require('../../src/models/AdminAction');
    const spy = jest.spyOn(AdminAction, 'logStrict').mockResolvedValue(undefined);

    const notice = await auditLifecycle('admin-1', 'store_approve', 'store-1');

    expect(notice).toBeNull();
    expect(spy).toHaveBeenCalledWith('admin-1', 'store_approve', 'stores', 'store-1', null);
    spy.mockRestore();
  });

  test('a failed insert returns the notice that does NOT claim the change was undone', async () => {
    const AdminAction = require('../../src/models/AdminAction');
    const spy = jest.spyOn(AdminAction, 'logStrict').mockRejectedValue(new Error('no connection'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});

    const notice = await auditLifecycle('admin-1', 'store_suspend', 'store-1', { reason: 'x' });

    expect(notice).toBe(AUDIT_FAILED_NOTICE);
    expect(notice.type).toBe('error');
    // The founder corrected this wording on 2026-12-28: the change HAS
    // committed by now, so the notice must not say it did not happen.
    expect(notice.message).toMatch(/The change was saved/);
    expect(notice.message).not.toMatch(/was not changed/i);

    spy.mockRestore();
    quiet.mockRestore();
  });
});
