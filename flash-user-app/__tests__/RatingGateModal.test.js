/**
 * The post-delivery rating pop-up (components/RatingGateModal.js), wired the
 * way App.js wires it: onRated and onDismiss both clear the unrated order,
 * which hides the pop-up.
 *
 * Found on a real iPhone (2026-12-20): the pop-up "doesn't disappear well",
 * and app_ratings had two rows 0.68 s apart.
 *   - The "rate Flash" step must stay on screen after the driver rating until
 *     it is submitted or skipped, and a later pop-up starts at the driver step.
 *   - A double tap on either Submit posts once.
 * When the pop-up appears is unchanged (App.js decides that).
 */
import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
    removeItem: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { orders: { rateDriver: jest.fn() }, user: { rateApp: jest.fn() } },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import RatingGateModal from '../components/RatingGateModal';

jest.setTimeout(30000);
const WAIT = { timeout: 15000 };

const ORDER_1 = { id: 'aaaaaaaa-1111-4111-8111-111111111111', order_number: 'FL-1001' };
const ORDER_2 = { id: 'bbbbbbbb-2222-4222-8222-222222222222', order_number: 'FL-1002' };

// As App.js: one piece of state; both callbacks clear it.
let setOrderFromOutside;
function Host({ initial }) {
  const [order, setOrder] = React.useState(initial);
  setOrderFromOutside = setOrder;
  return (
    <RatingGateModal
      visible={!!order}
      order={order}
      onDismiss={() => setOrder(null)}
      onRated={() => setOrder(null)}
    />
  );
}

const DRIVER_TITLE = 'How was your delivery?';
const APP_TITLE = 'One more thing';

const pressStars = (n) => fireEvent.press(screen.getByTestId(`rating-star-${n}`));

async function rateDriver() {
  pressStars(5);
  await act(async () => { fireEvent.press(screen.getByText('Submit Rating')); });
}

beforeEach(() => {
  jest.clearAllMocks();
  AsyncStorage.getItem.mockResolvedValue(null);
  api.orders.rateDriver.mockResolvedValue({ success: true });
  api.user.rateApp.mockResolvedValue({ success: true });
});

describe('the rating pop-up', () => {
  test('first time: after the driver rating, the "rate Flash" step stays on screen', async () => {
    render(<Host initial={ORDER_1} />);
    expect(screen.getByText(DRIVER_TITLE)).toBeTruthy();
    await rateDriver();
    expect(api.orders.rateDriver).toHaveBeenCalledWith(ORDER_1.id, 5, undefined);
    expect(await screen.findByText(APP_TITLE, undefined, WAIT)).toBeTruthy();
  });

  test('submitting the app rating posts it, remembers it, and closes the pop-up', async () => {
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    await screen.findByText(APP_TITLE, undefined, WAIT);
    pressStars(4);
    await act(async () => { fireEvent.press(screen.getByText('Submit')); });
    expect(api.user.rateApp).toHaveBeenCalledTimes(1);
    expect(api.user.rateApp).toHaveBeenCalledWith(4);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith('FLASH_APP_RATING_PROMPTED', 'true');
    expect(screen.queryByText(APP_TITLE)).toBeNull();
    expect(screen.queryByText(DRIVER_TITLE)).toBeNull();
  });

  test('a double tap on the app Submit posts once', async () => {
    let finish;
    api.user.rateApp.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    await screen.findByText(APP_TITLE, undefined, WAIT);
    pressStars(5);
    const submit = screen.getByText('Submit');
    fireEvent.press(submit);
    fireEvent.press(submit);
    expect(api.user.rateApp).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ success: true }); });
    expect(api.user.rateApp).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(APP_TITLE)).toBeNull();
  });

  test('a double tap on the driver Submit posts once', async () => {
    let finish;
    api.orders.rateDriver.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<Host initial={ORDER_1} />);
    pressStars(5);
    const submit = screen.getByText('Submit Rating');
    fireEvent.press(submit);
    fireEvent.press(submit);
    expect(api.orders.rateDriver).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ success: true }); });
    expect(await screen.findByText(APP_TITLE, undefined, WAIT)).toBeTruthy();
  });

  test('Skip remembers it, posts nothing, and closes the pop-up', async () => {
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    await screen.findByText(APP_TITLE, undefined, WAIT);
    await act(async () => { fireEvent.press(screen.getByText('Skip')); });
    expect(api.user.rateApp).not.toHaveBeenCalled();
    expect(AsyncStorage.setItem).toHaveBeenCalledWith('FLASH_APP_RATING_PROMPTED', 'true');
    expect(screen.queryByText(APP_TITLE)).toBeNull();
  });

  test('already asked before: the driver rating closes the pop-up', async () => {
    AsyncStorage.getItem.mockResolvedValue('true');
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    await waitFor(() => expect(screen.queryByText(DRIVER_TITLE)).toBeNull(), WAIT);
    expect(screen.queryByText(APP_TITLE)).toBeNull();
  });

  test('a later pop-up (another unrated order) starts at the driver step', async () => {
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    await screen.findByText(APP_TITLE, undefined, WAIT);
    await act(async () => { fireEvent.press(screen.getByText('Skip')); });
    await act(async () => { setOrderFromOutside(ORDER_2); });
    expect(screen.getByText(DRIVER_TITLE)).toBeTruthy();
    expect(screen.getByText('Order FL-1002')).toBeTruthy();
  });

  test('hidden by App.js during the "rate Flash" step: the next pop-up starts at the driver step', async () => {
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    await screen.findByText(APP_TITLE, undefined, WAIT);
    // App.js's foreground check finds no unrated order and clears it.
    await act(async () => { setOrderFromOutside(null); });
    await act(async () => { setOrderFromOutside(ORDER_2); });
    expect(screen.getByText(DRIVER_TITLE)).toBeTruthy();
  });

  test('a failed driver rating keeps the pop-up open to retry', async () => {
    api.orders.rateDriver.mockRejectedValue(new Error('Network request failed'));
    render(<Host initial={ORDER_1} />);
    await rateDriver();
    expect(screen.getByText(DRIVER_TITLE)).toBeTruthy();
    expect(screen.getByText('Submit Rating')).toBeTruthy();
  });

  test('Not now closes it without posting', async () => {
    render(<Host initial={ORDER_1} />);
    await act(async () => { fireEvent.press(screen.getByText('Not now')); });
    expect(screen.queryByText(DRIVER_TITLE)).toBeNull();
    expect(api.orders.rateDriver).not.toHaveBeenCalled();
  });
});
