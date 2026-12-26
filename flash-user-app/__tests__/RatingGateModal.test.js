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
 *
 * FI-367 (founder video, 2026-12-26): the pop-up for an order rated on
 * 2026-12-20 kept coming back, the keyboard covered Submit Rating and Not now,
 * and a failed submit said nothing at all. The cause of the loop is in the
 * backend (getUserOrders never selected has_rating, so App.js read undefined
 * and treated every completed order as unrated); what this file covers is the
 * pop-up's own half: ALREADY_RATED closing it, a real failure saying so, and
 * the props and tree that keep Submit reachable with the keyboard up.
 *
 * What jest CANNOT show here, stated rather than implied: that the keyboard
 * actually clears Submit Rating and Not now on a given screen. There is no
 * keyboard and no native layout in this environment -- only a real phone can
 * prove the pixels. The assertions below are on the props and structure that
 * make it work.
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

// ── FI-367 ────────────────────────────────────────────────────────────────

describe('a submit that fails', () => {
  test('shows the reason and keeps the pop-up open with the stars intact', async () => {
    const err = new Error('Order not found');
    err.status = 404;
    api.orders.rateDriver.mockRejectedValue(err);
    render(<Host initial={ORDER_1} />);

    await rateDriver();

    // It used to swallow this entirely: no message, no clue, pop-up stuck.
    expect(await screen.findByTestId('rating-error', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText('Order not found')).toBeTruthy();
    // Still open, still on the driver step, so Submit can be tapped again.
    expect(screen.getByText(DRIVER_TITLE)).toBeTruthy();
    expect(screen.queryByText(APP_TITLE)).toBeNull();
  });

  test('an error with no message still says something readable', async () => {
    api.orders.rateDriver.mockRejectedValue(new Error(''));
    render(<Host initial={ORDER_1} />);

    await rateDriver();

    expect(await screen.findByText(/Couldn't send your rating/, undefined, WAIT)).toBeTruthy();
  });

  test('a retry after a failure can succeed, and the message goes away', async () => {
    const err = new Error('Network trouble');
    api.orders.rateDriver.mockRejectedValueOnce(err).mockResolvedValueOnce({ success: true });
    render(<Host initial={ORDER_1} />);

    await rateDriver();
    expect(await screen.findByTestId('rating-error', undefined, WAIT)).toBeTruthy();

    await act(async () => { fireEvent.press(screen.getByText('Submit Rating')); });

    expect(await screen.findByText(APP_TITLE, undefined, WAIT)).toBeTruthy();
    expect(screen.queryByTestId('rating-error')).toBeNull();
  });
});

describe('an order the server says is already rated', () => {
  const alreadyRated = () => {
    const err = new Error('You have already rated this delivery');
    err.status = 409;
    err.code = 'ALREADY_RATED';
    return err;
  };

  test('ALREADY_RATED is treated as success and the pop-up moves on', async () => {
    // The rating this pop-up exists to collect is already recorded, so there is
    // nothing to retry -- it must not trap the customer.
    api.orders.rateDriver.mockRejectedValue(alreadyRated());
    render(<Host initial={ORDER_1} />);

    await rateDriver();

    expect(await screen.findByText(APP_TITLE, undefined, WAIT)).toBeTruthy();
    expect(screen.queryByTestId('rating-error')).toBeNull();
  });

  test('ALREADY_RATED closes the pop-up outright once the app rating was asked before', async () => {
    AsyncStorage.getItem.mockResolvedValue('true');
    api.orders.rateDriver.mockRejectedValue(alreadyRated());
    render(<Host initial={ORDER_1} />);

    await rateDriver();

    await waitFor(() => {
      expect(screen.queryByText(DRIVER_TITLE)).toBeNull();
    }, WAIT);
    expect(screen.queryByText(APP_TITLE)).toBeNull();
    expect(screen.queryByTestId('rating-error')).toBeNull();
  });
});

describe('the keyboard trap', () => {
  test('the comment box is bounded and capped', async () => {
    render(<Host initial={ORDER_1} />);
    const input = screen.getByTestId('rating-comment');

    expect(input.props.maxLength).toBe(500);
    // Flattened because the style may arrive as an array.
    const style = Object.assign({}, ...[].concat(input.props.style || {}));
    expect(style.maxHeight).toBe(120);
    // Without this the box grew with the text and shoved the buttons down.
    expect(style.maxHeight).toBeLessThan(500);
  });

  test('Return closes the keyboard instead of adding a newline', async () => {
    render(<Host initial={ORDER_1} />);
    const input = screen.getByTestId('rating-comment');

    // Verified against the installed react-native 0.81.5: submitBehavior
    // supersedes the deprecated blurOnSubmit, and for a multiline input an
    // unset value means 'newline'.
    expect(input.props.submitBehavior).toBe('blurAndSubmit');
    expect(input.props.returnKeyType).toBe('done');
    expect(input.props.multiline).toBe(true);
    // Deliberately absent: Return must not post the rating behind the
    // customer's back, only put the keyboard away.
    expect(input.props.onSubmitEditing).toBeUndefined();
  });

  test('tapping the dimmed area dismisses the keyboard and does NOT close the pop-up', async () => {
    const { Keyboard } = require('react-native');
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
    render(<Host initial={ORDER_1} />);

    fireEvent.press(screen.getByTestId('rating-backdrop'));

    expect(dismiss).toHaveBeenCalled();
    // "Not now" is still the only way out -- the founder's original design.
    expect(screen.getByText(DRIVER_TITLE)).toBeTruthy();
    dismiss.mockRestore();
  });

  test('the dimmed area is inside the ScrollView, where it can actually be tapped', async () => {
    // The subtle half of the fix. A backdrop placed as a SIBLING behind a
    // full-size ScrollView is never hit-tested -- it would look right in the
    // source and do nothing on a phone. It has to be a child of the scroll
    // content, ahead of the card.
    const tree = render(<Host initial={ORDER_1} />);
    const scroll = tree.UNSAFE_getAllByType(require('react-native').ScrollView)[0];

    expect(scroll.findByProps({ testID: 'rating-backdrop' })).toBeTruthy();
  });

  test('the dim is on exactly one layer, so the backdrop is 60% and not 84%', async () => {
    // Founder review of #174: the same translucent style was on BOTH the
    // KeyboardAvoidingView and the ScrollView, and two layers compose --
    // 1 - 0.4 x 0.4 = 0.84. Both still need flex: 1; only one carries colour.
    const RN = require('react-native');
    const tree = render(<Host initial={ORDER_1} />);
    const flat = (node) => Object.assign({}, ...[].concat(node.props.style || {}));

    const kav = flat(tree.UNSAFE_getAllByType(RN.KeyboardAvoidingView)[0]);
    const scroll = flat(tree.UNSAFE_getAllByType(RN.ScrollView)[0]);

    expect(kav.backgroundColor).toBe('rgba(0,0,0,0.6)');
    expect(scroll.backgroundColor).toBeUndefined();
    expect(kav.flex).toBe(1);
    expect(scroll.flex).toBe(1);
  });

  test('Submit Rating and Not now sit inside the scrollable area', async () => {
    // Structural, not visual: with the keyboard up, the buttons can be reached
    // by scrolling rather than being stranded off-screen. Only a real phone can
    // prove they are actually visible.
    const tree = render(<Host initial={ORDER_1} />);
    const scrollViews = tree.UNSAFE_getAllByType(require('react-native').ScrollView);
    expect(scrollViews.length).toBeGreaterThan(0);
    expect(scrollViews[0].props.keyboardShouldPersistTaps).toBe('handled');

    // The taps still work through keyboardShouldPersistTaps="handled".
    pressStars(5);
    expect(screen.getByText('Submit Rating')).toBeTruthy();
    expect(screen.getByText('Not now')).toBeTruthy();
  });

  test('a long comment is held at the cap and still submits', async () => {
    render(<Host initial={ORDER_1} />);
    const input = screen.getByTestId('rating-comment');
    const long = 'x'.repeat(500);

    fireEvent.changeText(input, long);
    pressStars(4);
    await act(async () => { fireEvent.press(screen.getByText('Submit Rating')); });

    expect(api.orders.rateDriver).toHaveBeenCalledWith(ORDER_1.id, 4, long);
  });
});
