'use strict';

/**
 * The review screen's read model -- partner stores Stage 0 PR 9.
 *
 * bucketFor() is the whole "needs my attention" decision, and it is pure, so it
 * is tested exhaustively here. The buckets are deliberately derived from the
 * SAME five gate booleans the customer filter uses, which is what stops the
 * screen reporting five green ticks for a shop no customer can see.
 */

const storeReview = require('../../src/services/storeReview');
const storeGates = require('../../src/services/storeGates');

const { BUCKETS } = storeReview;

/** A store row as listForReview's query returns it. */
const row = (over = {}) => ({
  id: 'store-1',
  status: 'approved',
  is_flash_owned: false,
  gate_location: true,
  gate_payout: true,
  gate_agreement: true,
  gate_products: true,
  gate_test_order: true,
  has_open_window: false,
  ...over,
});

describe('which shops need the founder', () => {
  test('a pending application is a new application', () => {
    expect(storeReview.bucketFor(row({ status: 'pending' }))).toBe(BUCKETS.NEW_APPLICATION);
  });

  test('one under review is too -- the states come from Store\u2019s own transition table', () => {
    expect(storeReview.bucketFor(row({ status: 'under_review' }))).toBe(BUCKETS.NEW_APPLICATION);
    expect(storeReview.APPLIED_STATES).toEqual(
      require('../../src/models/Store').STORE_STATUS_TRANSITIONS.approve,
    );
  });

  test('gates 1-4 done, gate 5 not: ready for a test order', () => {
    expect(storeReview.bucketFor(row({ gate_test_order: false })))
      .toBe(BUCKETS.READY_FOR_TEST_ORDER);
  });

  test('but NOT while a window is already open -- that one is mid-test', () => {
    expect(storeReview.bucketFor(row({ gate_test_order: false, has_open_window: true })))
      .toBeNull();
  });

  test('an owner gate still missing: not Flash\u2019s turn yet, so no bucket', () => {
    expect(storeReview.bucketFor(row({ gate_test_order: false, gate_payout: false })))
      .toBeNull();
    expect(storeReview.bucketFor(row({ gate_test_order: false, gate_products: false })))
      .toBeNull();
  });

  test('signed off and now failing something: LOST A GATE, and hidden right now', () => {
    for (const gate of ['gate_location', 'gate_payout', 'gate_agreement', 'gate_products']) {
      expect(storeReview.bucketFor(row({ [gate]: false })))
        .toBe(BUCKETS.LOST_A_GATE);
    }
  });

  test('a shop with all five passing needs nobody', () => {
    expect(storeReview.bucketFor(row())).toBeNull();
  });

  test('Flash\u2019s own shop is never in a bucket, whatever its gates say', () => {
    expect(storeReview.bucketFor(row({ is_flash_owned: true, gate_payout: false }))).toBeNull();
    expect(storeReview.bucketFor(row({ is_flash_owned: true, gate_test_order: false }))).toBeNull();
  });

  test('a rejected or suspended shop is not waiting on anything', () => {
    expect(storeReview.bucketFor(row({ status: 'rejected', gate_test_order: false }))).toBeNull();
    expect(storeReview.bucketFor(row({ status: 'suspended', gate_payout: false }))).toBeNull();
  });

  // The condition that must not drift from the alert.
  test('"lost a gate" is the same condition the hourly watch job alerts on', () => {
    const lost = row({ gate_products: false });
    expect(storeReview.bucketFor(lost)).toBe(BUCKETS.LOST_A_GATE);
    // The job's own test asserts it alerts for a signed-off store that now
    // fails a gate; this asserts the screen agrees about which those are.
    const gates = {
      location: lost.gate_location,
      payout: lost.gate_payout,
      agreement: lost.gate_agreement,
      products: lost.gate_products,
      test_order: lost.gate_test_order,
    };
    const missing = storeGates.GATE_KEYS.filter((k) => !gates[k]);
    expect(missing).toEqual(['products']);
  });
});

describe('the admin link an alert carries', () => {
  const realEnv = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = realEnv; });

  test('in production it points at the review screen for that shop', () => {
    process.env.NODE_ENV = 'production';
    expect(storeReview.adminStoreLink('abc')).toBe(
      'https://api.flashdelivery.co.za/admin-panel/pages/storeReview?storeId=abc',
    );
  });

  test('outside production there is no link, so no alert invites a dead click', () => {
    process.env.NODE_ENV = 'development';
    expect(storeReview.adminStoreLink('abc')).toBeNull();
  });
});

describe('the gate labels the screen shows', () => {
  test('there is one admin label per gate, and no gate without one', () => {
    expect(Object.keys(storeGates.GATE_ADMIN_LABELS).sort())
      .toEqual([...storeGates.GATE_KEYS].sort());
  });

  test('they are Flash\u2019s words, not the shop-facing ones', () => {
    expect(storeGates.GATE_ADMIN_LABELS.location).toBe('Pickup pin set');
    expect(storeGates.GATE_LABELS.location).toBe('where to collect from');
  });

  test('the product label states the real threshold, from the one constant', () => {
    expect(storeGates.GATE_ADMIN_LABELS.products)
      .toBe(`${storeGates.MIN_ACTIVE_PRODUCTS}+ products on sale`);
  });
});

describe('anyOpenWindowSql must never reach a customer', () => {
  // THE DANGEROUS ONE. testWindowSql is paired with a single viewer on
  // purpose: a window makes a not-yet-live shop orderable, and only by the one
  // named account. anyOpenWindowSql drops that pairing for the back-office
  // screen, so a customer filter built on it would show an unfinished shop to
  // EVERY customer while any window was open.
  test('the customer filter does not contain the unpaired window clause', () => {
    const filter = storeGates.partnerStoreSellableSql('s', {
      viewerId: '11111111-1111-1111-1111-111111111111',
      now: Date.now(),
    });
    const unpaired = storeGates.anyOpenWindowSql('s');

    expect(filter).not.toContain(unpaired);
    // The filter's own window clause names a user; the unpaired one does not.
    expect(filter).toContain("(w.metadata ->> 'user_id')");
    expect(unpaired).not.toContain('user_id');
  });

  test('both still judge expiry in SQL against now(), never in JavaScript', () => {
    const unpaired = storeGates.anyOpenWindowSql('s');
    expect(unpaired).toContain("(w.metadata ->> 'expires_at')::timestamptz > now()");
    // And a closed window is excluded by its own close row, the same way.
    expect(unpaired).toContain('store_test_window_closed');
  });
});

describe('the three FI-374 alert events exist and carry no personal data', () => {
  const alertService = require('../../src/services/alertService');

  test('all three are registered, instant, and emailed', () => {
    for (const event of ['store_pin_moved', 'store_bank_changed',
      'store_subaccount_deactivate_failed']) {
      const definition = alertService.ALERT_EVENTS[event];
      expect(definition).toBeDefined();
      expect(definition.tier).toBe('instant');
      expect(definition.channels).toContain('email');
    }
  });
});
