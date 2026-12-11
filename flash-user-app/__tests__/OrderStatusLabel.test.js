/**
 * G-A2: the order status in plain words, and the large-text threshold.
 */
const fs = require('fs');
const path = require('path');
import { orderStatusLabel, ORDER_STATUS_LABELS } from '../services/orderStatusLabel';
import { isLargeFontScale, LARGE_TEXT_SCALE } from '../hooks/useLargeText';

test('the statuses the customer sees on their orders read as words', () => {
  expect(orderStatusLabel('payment_pending')).toBe('Awaiting payment');
  expect(orderStatusLabel('created')).toBe('Awaiting payment');
  expect(orderStatusLabel('cancelled')).toBe('Cancelled');
  expect(orderStatusLabel('delivered')).toBe('Delivered');
  expect(orderStatusLabel('completed')).toBe('Delivered');
  expect(orderStatusLabel('paid')).toBe('Confirmed');
  expect(orderStatusLabel('waiting_for_driver')).toBe('Finding a driver');
  expect(orderStatusLabel('driver_arrived_store')).toBe('Driver at the store');
  expect(orderStatusLabel('en_route')).toBe('Driver at the store');
  expect(orderStatusLabel('in_transit')).toBe('On the way');
});

test('every state the backend can send has a label', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../../backend/src/services/orderStateMachineService.js'),
    'utf8',
  );
  const block = src.match(/const ORDER_STATES = \[([\s\S]*?)\];/);
  expect(block).not.toBeNull();
  const states = [...block[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  expect(states.length).toBeGreaterThan(10);
  for (const state of states) {
    expect(ORDER_STATUS_LABELS[state]).toEqual(expect.any(String));
  }
});

test('an unknown status still reads as words; no status is blank', () => {
  expect(orderStatusLabel('some_new_state')).toBe('Some new state');
  expect(orderStatusLabel('')).toBe('');
  expect(orderStatusLabel(undefined)).toBe('');
  expect(orderStatusLabel(null)).toBe('');
});

test('large text starts just below iOS xxxLarge (about 1.35)', () => {
  expect(LARGE_TEXT_SCALE).toBe(1.3);
  expect(isLargeFontScale(1)).toBe(false);
  expect(isLargeFontScale(1.235)).toBe(false); // xxLarge
  expect(isLargeFontScale(1.353)).toBe(true); // xxxLarge
  expect(isLargeFontScale(3.12)).toBe(true); // largest accessibility size
  expect(isLargeFontScale(undefined)).toBe(false);
});
