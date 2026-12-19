/**
 * FI-278: placeOrder sends no delivery fee or total (the server works both
 * out from the confirmed point and never read the client's), and the
 * order_placed analytics value is the server's total.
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
import analytics from '../services/analytics';
import { FlashProvider, useFlash } from '../context/FlashContext';

jest.setTimeout(30000);

let ctx;
function Probe() {
  ctx = useFlash();
  return <Text>{ctx.cart.length}</Text>;
}

const TEE = { id: 'tee', name: 'TEE', price: 220, image: 'https://cdn/tee.jpg', storeId: null };

beforeEach(async () => {
  jest.clearAllMocks();
  api.products.getAll.mockResolvedValue({ products: [] });
  render(<FlashProvider><Probe /></FlashProvider>);
  await waitFor(() => expect(api.products.getAll).toHaveBeenCalledTimes(1));
  await act(async () => { ctx.addToCart(TEE, 'M', 1); });
});

test('sends the confirmed point, no fee or total; analytics gets the server total', async () => {
  api.orders.create.mockResolvedValueOnce({ order: { id: 'o1', total: '400.00' } });
  await act(async () => {
    await ctx.placeOrder({
      deliveryMode: 'fleet', timeSlot: 'ASAP', subtotal: 220,
      dropoffAddress: '9 Kragga Kamma Road', dropoffLat: -33.95, dropoffLng: 25.58,
    });
  });

  const sent = api.orders.create.mock.calls[0][0];
  expect(sent).toEqual(expect.objectContaining({
    dropoff_address: '9 Kragga Kamma Road', dropoff_lat: -33.95, dropoff_lng: 25.58,
  }));
  expect(sent).not.toHaveProperty('delivery_fee');
  expect(sent).not.toHaveProperty('total');
  expect(analytics.orderPlaced).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'o1', orderValue: 400 }));
});
