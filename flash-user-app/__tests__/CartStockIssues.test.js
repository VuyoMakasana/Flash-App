/**
 * Cap drop, Cart: a line the server refused at checkout is marked with the
 * reason, and the customer can remove it or lower the quantity to what is left.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('../services/analytics', () => ({ __esModule: true, default: { screenViewed: jest.fn() } }));
let mockFlash;
jest.mock('../context/FlashContext', () => ({ useFlash: () => mockFlash }));

import CartScreen from '../screens/CartScreen';
import { issueKey } from '../services/stockIssues';

jest.setTimeout(30000);

const CAP = { productId: 'cap', name: 'FLASH CORE', size: 'One Size', price: 220, quantity: 2, image: 'https://cdn/side.jpg' };
const TEE = { productId: 'tee', name: 'Tee', size: 'M', price: 50, quantity: 1, image: 'https://cdn/tee.jpg' };

function flash(cartIssues) {
  return { cart: [CAP, TEE], cartIssues, updateCartQuantity: jest.fn(), removeCartItem: jest.fn() };
}

test('not enough left: the reason, "Change to 1", and Remove', () => {
  mockFlash = flash({ [issueKey('cap', 'One Size')]: { reason: 'not_enough', available: 1 } });
  render(<CartScreen />);

  expect(screen.getByText('Only 1 left')).toBeTruthy();
  expect(screen.getAllByTestId('cart-line-issue')).toHaveLength(1);
  fireEvent.press(screen.getByText('Change to 1'));
  expect(mockFlash.updateCartQuantity).toHaveBeenCalledWith('cap', 'One Size', 1);
  fireEvent.press(screen.getByText('Remove'));
  expect(mockFlash.removeCartItem).toHaveBeenCalledWith('cap', 'One Size');
});

test('sold out: the reason and Remove, no quantity offer', () => {
  mockFlash = flash({ [issueKey('tee', 'M')]: { reason: 'sold_out', available: null } });
  render(<CartScreen />);

  expect(screen.getByText('Sold out')).toBeTruthy();
  expect(screen.queryByText(/Change to/)).toBeNull();
  fireEvent.press(screen.getByText('Remove'));
  expect(mockFlash.removeCartItem).toHaveBeenCalledWith('tee', 'M');
});

test('no marks: the cart looks as before', () => {
  mockFlash = flash({});
  render(<CartScreen />);
  expect(screen.queryByTestId('cart-line-issue')).toBeNull();
  expect(screen.getByText('Proceed to Checkout')).toBeTruthy();
});
