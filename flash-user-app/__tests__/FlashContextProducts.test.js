/**
 * UI skeletons PR: FlashContext no longer starts with demo products. It is
 * 'loading' with an empty list until the backend answers, then 'loaded'
 * (possibly empty) or 'error'. A failed quiet refresh (pull to refresh)
 * keeps the products already shown. fetchOrders() now resolves true/false.
 */
import React from 'react';
import { Text } from 'react-native';
import { render, screen, act, waitFor } from '@testing-library/react-native';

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
jest.mock('expo-notifications', () => ({
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
}));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: {} } }));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { identify: jest.fn(), reset: jest.fn() } }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    products: { getAll: jest.fn() },
    orders: { getAll: jest.fn() },
  },
  saveTokens: jest.fn(),
  clearTokens: jest.fn(),
}));

import api from '../services/api';
import { FlashProvider, useFlash } from '../context/FlashContext';

jest.setTimeout(30000);

let ctx;
function Probe() {
  ctx = useFlash();
  return <Text testID="probe">{`${ctx.productsStatus}:${ctx.products.map(p => p.name).join(',')}`}</Text>;
}

const ROW = { id: 'uuid-1', product_name: 'Real Tee', category: 'Men', price: '199.00', sizes: ['M'] };

beforeEach(() => {
  jest.clearAllMocks();
  ctx = undefined;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => console.warn.mockRestore());

test('starts loading with no products (no demo list), then shows the real ones', async () => {
  let answer;
  api.products.getAll.mockReturnValueOnce(new Promise(r => { answer = r; }));

  render(<FlashProvider><Probe /></FlashProvider>);

  expect(screen.getByTestId('probe').props.children).toBe('loading:');
  await waitFor(() => expect(api.products.getAll).toHaveBeenCalledTimes(1));
  await act(async () => { answer({ products: [ROW] }); });

  expect(screen.getByTestId('probe').props.children).toBe('loaded:Real Tee');
});

test('a failed load is an error with no products, and a reload can recover', async () => {
  api.products.getAll.mockRejectedValueOnce(new Error('Request timed out'));

  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(screen.getByTestId('probe').props.children).toBe('error:'));

  api.products.getAll.mockResolvedValueOnce({ products: [ROW] });
  let ok;
  await act(async () => { ok = await ctx.reloadProducts(); });

  expect(ok).toBe(true);
  expect(screen.getByTestId('probe').props.children).toBe('loaded:Real Tee');
});

test('an empty store loads as an empty list', async () => {
  api.products.getAll.mockResolvedValueOnce({ products: [] });
  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(screen.getByTestId('probe').props.children).toBe('loaded:'));
});

test('a failed quiet refresh keeps the products already shown', async () => {
  api.products.getAll.mockResolvedValueOnce({ products: [ROW] });
  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(screen.getByTestId('probe').props.children).toBe('loaded:Real Tee'));

  api.products.getAll.mockRejectedValueOnce(new Error('offline'));
  let ok;
  await act(async () => { ok = await ctx.reloadProducts({ quiet: true }); });

  expect(ok).toBe(false);
  expect(screen.getByTestId('probe').props.children).toBe('loaded:Real Tee');
});

test('only the newest load may update the list', async () => {
  let first;
  api.products.getAll
    .mockReturnValueOnce(new Promise(r => { first = r; }))
    .mockResolvedValueOnce({ products: [{ ...ROW, product_name: 'Newer' }] });

  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(api.products.getAll).toHaveBeenCalledTimes(1));
  await act(async () => { await ctx.reloadProducts(); });
  await act(async () => { first({ products: [{ ...ROW, product_name: 'Older' }] }); });

  expect(screen.getByTestId('probe').props.children).toBe('loaded:Newer');
});

test('fetchOrders resolves true on success and false on failure', async () => {
  api.products.getAll.mockResolvedValue({ products: [] });
  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(ctx).toBeDefined());

  api.orders.getAll.mockResolvedValueOnce({ orders: [] });
  await act(async () => { expect(await ctx.fetchOrders()).toBe(true); });
  api.orders.getAll.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { expect(await ctx.fetchOrders()).toBe(false); });
});
