/**
 * Cap drop: when checkout refuses the basket for stock, FlashContext marks
 * the refused cart lines (cartIssues), refreshes the product list so Home
 * agrees with the server, and keeps the cart. A successful order clears the
 * marks. Lowering to what is left, or removing the line, clears its mark.
 */
import React from 'react';
import { Text } from 'react-native';
import { render, act, waitFor } from '@testing-library/react-native';

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('expo-notifications', () => ({ requestPermissionsAsync: jest.fn(), getExpoPushTokenAsync: jest.fn() }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: {} } }));
jest.mock('../services/analytics', () => ({
  __esModule: true,
  default: { identify: jest.fn(), reset: jest.fn(), orderPlaced: jest.fn() },
}));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { products: { getAll: jest.fn() }, orders: { getAll: jest.fn(), create: jest.fn() } },
  saveTokens: jest.fn(),
  clearTokens: jest.fn(),
}));

import api from '../services/api';
import { FlashProvider, useFlash } from '../context/FlashContext';
import { issueKey } from '../services/stockIssues';

jest.setTimeout(30000);

let ctx;
function Probe() {
  ctx = useFlash();
  return <Text>{ctx.cart.length}</Text>;
}

const CAP = { id: 'cap', name: 'FLASH CORE', price: 220, image: 'https://cdn/side.jpg', storeId: null };
const KEY = issueKey('cap', 'One Size');
const order = () => ctx.placeOrder({ deliveryMode: 'fleet', subtotal: 440, deliveryFee: 0, total: 440 });

beforeEach(async () => {
  jest.clearAllMocks();
  api.products.getAll.mockResolvedValue({ products: [] });
  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(api.products.getAll).toHaveBeenCalledTimes(1));
  await act(async () => { ctx.addToCart(CAP, 'One Size', 2); });
});

test('a stock refusal marks the line, keeps the cart, and refreshes the list', async () => {
  api.orders.create.mockRejectedValueOnce(Object.assign(new Error('Only 1 left of FLASH CORE size One Size. Please lower the quantity.'), {
    code: 'OUT_OF_STOCK',
    items: [{ productId: 'cap', size: 'One Size', requested: 2, available: 1, reason: 'not_enough' }],
  }));

  await act(async () => { await expect(order()).rejects.toThrow('Only 1 left'); });

  expect(ctx.cartIssues).toEqual({ [KEY]: { reason: 'not_enough', available: 1 } });
  expect(ctx.cart).toHaveLength(1);
  await waitFor(() => expect(api.products.getAll).toHaveBeenCalledTimes(2));

  // Lowering to what is left clears the mark.
  await act(async () => { ctx.updateCartQuantity('cap', 'One Size', 1); });
  expect(ctx.cartIssues).toEqual({});
});

test('removing a sold-out line removes its mark', async () => {
  api.orders.create.mockRejectedValueOnce(Object.assign(new Error('FLASH CORE size One Size is out of stock.'), {
    code: 'OUT_OF_STOCK', items: [{ productId: 'cap', size: 'One Size', requested: 2, reason: 'sold_out' }],
  }));
  await act(async () => { await order().catch(() => {}); });
  expect(ctx.cartIssues[KEY]).toEqual({ reason: 'sold_out', available: null });

  await act(async () => { ctx.updateCartQuantity('cap', 'One Size', 1); });
  expect(ctx.cartIssues[KEY]).toBeDefined();
  await act(async () => { ctx.removeCartItem('cap', 'One Size'); });
  expect(ctx.cartIssues).toEqual({});

  // Added again later (e.g. after a restock): no stale mark comes back.
  await act(async () => { ctx.addToCart(CAP, 'One Size', 1); });
  expect(ctx.cartIssues).toEqual({});
});

test('clearing the cart clears the marks', async () => {
  api.orders.create.mockRejectedValueOnce(Object.assign(new Error('x'), {
    code: 'OUT_OF_STOCK', items: [{ productId: 'cap', size: 'One Size', requested: 2, reason: 'sold_out' }],
  }));
  await act(async () => { await order().catch(() => {}); });
  await act(async () => { ctx.clearCart(); });
  await act(async () => { ctx.addToCart(CAP, 'One Size', 1); });
  expect(ctx.cartIssues).toEqual({});
});

test('any other failure marks nothing; a successful order clears the cart and the marks', async () => {
  api.orders.create.mockRejectedValueOnce(new Error('Request timed out'));
  await act(async () => { await order().catch(() => {}); });
  expect(ctx.cartIssues).toEqual({});
  expect(api.products.getAll).toHaveBeenCalledTimes(1);

  api.orders.create.mockResolvedValueOnce({ order: { id: 'o1' } });
  await act(async () => { await order(); });
  expect(ctx.cart).toEqual([]);
  expect(ctx.cartIssues).toEqual({});
});
