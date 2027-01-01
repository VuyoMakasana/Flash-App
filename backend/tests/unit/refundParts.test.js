'use strict';
/**
 * tests/unit/refundParts.test.js — FI-412.
 *
 * What a part refund was for (goods, delivery, Flash goodwill), and how that is
 * saved at the front of payment_refunds.reason. Three readers depend on that
 * text, and an admin writes the rest of it freely, so the round trip is tested
 * against everything that looks like the split itself.
 */
const {
  fromTyped, toSaved, readSaved, assertWithinPaid,
} = require('../../src/services/refundParts');

describe('what the admin typed', () => {
  test('three amounts become whole cents and a total', () => {
    expect(fromTyped({ goods: '100', delivery: ' 40.00 ', goodwill: '5.5' }))
      .toEqual({ goodsC: 10000, deliveryC: 4000, goodwillC: 550, totalC: 14550 });
  });

  test.each([
    ['goods', { delivery: '40', goodwill: '0' }, /goods part \(type 0 if none\)/],
    ['delivery', { goods: '100', delivery: '  ', goodwill: '0' }, /delivery part \(type 0 if none\)/],
    ['goodwill', { goods: '100', delivery: '0', goodwill: null }, /Flash goodwill part \(type 0 if none\)/],
    ['every part', undefined, /goods part/],
  ])('%s left empty: refused, never read as 0', (_l, typed, message) => {
    expect(() => fromTyped(typed)).toThrow(message);
  });

  test.each([
    ['-5', /like 45\.00/], ['abc', /like 45\.00/], ['R45', /like 45\.00/], ['45,50', /like 45\.00/],
    ['1e3', /like 45\.00/], ['0x10', /like 45\.00/], ['Infinity', /like 45\.00/], ['10.005', /rands and cents/],
    ['0.000000001', /rands and cents/], ['99999999', /like 45\.00/],
  ])('%p is refused', (goods, message) => {
    expect(() => fromTyped({ goods, delivery: '0', goodwill: '0' })).toThrow(message);
  });

  test('nothing at all is not a refund', () => {
    expect(() => fromTyped({ goods: '0', delivery: '0.00', goodwill: '0' })).toThrow(/more than R0/);
  });
});

describe('the split saved in front of the reason', () => {
  const split = fromTyped({ goods: '100', delivery: '40', goodwill: '5' });
  const cents = { goodsC: 10000, deliveryC: 4000, goodwillC: 500 };

  test('the saved text, exactly', () => {
    expect(toSaved('admin_partial', split, 'One item damaged'))
      .toBe('admin_partial:goods=100.00,delivery=40.00,goodwill=5.00:One item damaged');
  });

  // The founder's addition (2027-01-01): the admin's own words can hold
  // anything the format itself uses.
  test.each([
    'Late: customer called, twice: very upset',
    'goods=9.00',
    'goods=9.00,delivery=1.00,goodwill=2.00:fake',
    ':goods=9.00,delivery=1.00,goodwill=2.00:',
    'admin_partial:goods=9.00,delivery=1.00,goodwill=2.00:nested',
    'line one\ngoods=9.00,delivery=1.00,goodwill=2.00:line two',
    ',,,:::===',
  ])('read back correctly when the admin typed %p', (typedReason) => {
    for (const kind of ['admin_partial', 'admin_full']) {
      expect(readSaved(toSaved(kind, split, typedReason))).toEqual({ ...cents, typedReason });
    }
  });

  test.each([
    ['a part refund made before FI-412', 'admin_partial:One item damaged'],
    ['a full refund', 'admin_full:Fraud'],
    ['the format further along, not at the start', 'admin_partial:see goods=9.00,delivery=1.00,goodwill=2.00:x'],
    ["a customer's own text (userReason puts note: in front)", 'note:admin_partial:goods=9.00,delivery=1.00,goodwill=2.00:x'],
    ['an incomplete split', 'admin_partial:goods=9.00,delivery=1.00:x'],
    ['nothing', null],
  ])('%s has no split', (_l, reason) => {
    expect(readSaved(reason)).toBeNull();
  });

  // Return.reconcileRefunding finds an interrupted return's refund with
  // LIKE 'admin\_%:Return (%) approved after inspection%'. Without a colon
  // straight before the reason it finds nothing, and the return could be
  // refunded a second time.
  test("the admin's words come straight after a colon", () => {
    const text = 'Return (damaged) approved after inspection';
    expect(toSaved('admin_partial', split, text)).toMatch(/^admin_.*:Return \(.*\) approved after inspection/);
  });
});

describe('no more for one part than was paid for it', () => {
  const order = { subtotal: '348.00', delivery_fee: '40.00', premium_discount_applied: '0.00' };
  const check = (typed, over = {}) => () => assertWithinPaid(
    fromTyped({ goods: '0', delivery: '0', goodwill: '0', ...typed }), { order, paidC: 38800, ...over },
  );
  const earlier = (goods, delivery, goodwill = '0', typedReason = 'x') => toSaved(
    'admin_partial', fromTyped({ goods, delivery, goodwill }), typedReason,
  );

  test('exactly what was paid is allowed; a cent more is not', () => {
    expect(check({ goods: '348', delivery: '40' })).not.toThrow();
    expect(check({ goods: '348.01' })).toThrow(/goods part can't be more than R348\.00 \(what's left of the R348\.00 paid for goods\)/);
    expect(check({ delivery: '40.01' })).toThrow(/delivery part can't be more than R40\.00/);
  });

  test('earlier refunds count, each against its own part, whatever their reasons say', () => {
    const earlierReasons = [earlier('100', '0', '20', 'goods=348.00,delivery=40.00,goodwill=0.00:late'), earlier('0', '40')];
    expect(check({ goods: '248' }, { earlierReasons })).not.toThrow();
    expect(check({ goods: '248.01' }, { earlierReasons })).toThrow(/more than R248\.00 \(what's left of the R348\.00/);
    expect(check({ delivery: '0.01' }, { earlierReasons })).toThrow(/more than R0\.00 \(what's left of the R40\.00/);
  });

  test('the delivery paid is the fee less the Premium discount', () => {
    const premium = { order: { ...order, premium_discount_applied: '10.00' }, paidC: 37800 };
    expect(check({ delivery: '30' }, premium)).not.toThrow();
    expect(check({ delivery: '30.01' }, premium)).toThrow(/more than R30\.00/);
  });

  test('goodwill has no part of its own to run out of (the total is checked by the caller)', () => {
    expect(check({ goodwill: '388' })).not.toThrow();
  });

  test.each([
    ['an earlier refund with no split saved', { earlierReasons: ['customer_cancellation'] }],
    ['order figures that do not add up to what was paid', { paidC: 50000 }],
    ['order figures that are missing', { order: {} }],
  ])('%s: the parts are not judged on a guess', (_l, over) => {
    expect(check({ goods: '388' }, over)).not.toThrow();
  });
});
