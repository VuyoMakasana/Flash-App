import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SetupPage, {
  STATUS_LINES, HIDDEN_PREFIX, TEST_ORDER_NOTE, PAYOUT_LAUNCH_NOTE, PAGE_TITLE, LOAD_ERROR,
} from './SetupPage';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/SetupPage.test.jsx -- partner stores Stage 0 PR 11.
 *
 * "Getting started": the five steps and the one line that answers "can
 * customers see me yet".
 *
 * THE PROPERTY THAT MATTERS MOST: this screen never says a shop is live off
 * its own bat. The state is the SERVER's, computed from the five gates AND the
 * `partner_stores` switch in one place (storeAgreementController), so a shop
 * that finished its side while the switch is off is told the truth -- that
 * Flash has not opened partner shops yet -- rather than "you are live" while
 * no customer can see it. A missing state is read as not_yet, never as live,
 * which is what makes the deploy order safe either way.
 *
 * The rest: every step links to the screen that does it; gate 5 explains that
 * Flash does it; and "Get paid" shows the launch note instead of linking at a
 * router that answers 503 while the switch is off.
 */

const step = (key, label, over = {}) => ({ key, label, done: false, hint: null, ...over });

const FIVE_STEPS = [
  step('location', 'Where to collect from', { done: true }),
  step('payout', 'Where you get paid', { done: true }),
  step('agreement', 'The partner agreement', { done: true }),
  step('products', 'At least 3 items for sale', { done: true }),
  step('test_order', 'One test order with Flash', { done: true }),
];

const UNFINISHED = [
  step('location', 'Where to collect from', { done: true, hint: 'Set the pin where a driver collects from' }),
  step('payout', 'Where you get paid', { hint: 'Add the bank account your sales are paid into' }),
  step('agreement', 'The partner agreement', { hint: 'Read it and accept' }),
  step('products', 'At least 3 items for sale', { hint: 'you have 1, so 2 to go' }),
  step('test_order', 'One test order with Flash', { hint: "We'll do this with you and tick it off" }),
];

const statusBody = (over = {}) => ({
  exempt: false,
  live: false,
  state: 'not_yet',
  partnerStoresOn: false,
  steps: UNFINISHED,
  missing: ['where you get paid', 'the partner agreement'],
  agreement: { version: 'v0-draft', isDraft: true, graceDaysRemaining: 0 },
  ...over,
});

function renderPage() {
  return render(
    <MemoryRouter>
      <StoreAuthProvider>
        <SetupPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

const stateEl = async () => {
  await waitFor(() => expect(screen.getByTestId('shop-state')).toBeInTheDocument());
  return screen.getByTestId('shop-state');
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getShopStatus').mockResolvedValue(statusBody());
});

describe('the status line', () => {
  test('still setting up: not visible yet, and Flash does the last step', async () => {
    renderPage();
    const el = await stateEl();
    expect(el).toHaveAttribute('data-state', 'not_yet');
    expect(el).toHaveTextContent(STATUS_LINES.not_yet);
  });

  test('live: customers can see it', async () => {
    storeApi.getShopStatus.mockResolvedValue(
      statusBody({ state: 'live', live: true, partnerStoresOn: true, steps: FIVE_STEPS, missing: [] }),
    );
    renderPage();
    const el = await stateEl();
    expect(el).toHaveAttribute('data-state', 'live');
    expect(el).toHaveTextContent(STATUS_LINES.live);
  });

  test('ALL FIVE DONE BUT THE SWITCH IS OFF: waiting for Flash, never "live"', async () => {
    // The reason the state is computed on the server. `live: true` here is the
    // GATES' answer -- my side is finished -- and the screen must not turn that
    // into a promise no customer can see.
    storeApi.getShopStatus.mockResolvedValue(
      statusBody({ state: 'waiting_for_flash', live: true, partnerStoresOn: false, steps: FIVE_STEPS, missing: [] }),
    );
    renderPage();
    const el = await stateEl();

    expect(el).toHaveAttribute('data-state', 'waiting_for_flash');
    expect(el).toHaveTextContent(STATUS_LINES.waiting_for_flash);
    expect(el).not.toHaveTextContent(STATUS_LINES.live);
  });

  test('hidden: it says which gates, in the server\u2019s own words', async () => {
    storeApi.getShopStatus.mockResolvedValue(
      statusBody({ state: 'hidden', partnerStoresOn: true, missing: ['at least 3 items for sale'] }),
    );
    renderPage();
    const el = await stateEl();

    expect(el).toHaveAttribute('data-state', 'hidden');
    expect(el).toHaveTextContent(`${HIDDEN_PREFIX}at least 3 items for sale.`);
    expect(el).toHaveTextContent('goes back up on its own');
  });

  test('Flash\u2019s own shop is told the checklist does not apply', async () => {
    storeApi.getShopStatus.mockResolvedValue(
      statusBody({ state: 'exempt', exempt: true, live: true, steps: FIVE_STEPS, missing: [] }),
    );
    renderPage();
    const el = await stateEl();
    expect(el).toHaveAttribute('data-state', 'exempt');
    expect(el).toHaveTextContent(STATUS_LINES.exempt);
  });

  test('A MISSING state IS NEVER READ AS LIVE', async () => {
    // An older backend, or a field that never arrived. The page falls back to
    // not_yet -- honest -- and the links still work.
    storeApi.getShopStatus.mockResolvedValue(
      statusBody({ state: undefined, live: true, steps: FIVE_STEPS, missing: [] }),
    );
    renderPage();
    const el = await stateEl();

    expect(el).toHaveAttribute('data-state', 'not_yet');
    expect(el).not.toHaveTextContent(STATUS_LINES.live);
  });

  test('a state this build does not know is read as not_yet too', async () => {
    storeApi.getShopStatus.mockResolvedValue(statusBody({ state: 'brand_new_state' }));
    renderPage();
    expect(await stateEl()).toHaveAttribute('data-state', 'not_yet');
  });
});

describe('the five steps', () => {
  test('each is rendered with the server\u2019s label and hint', async () => {
    renderPage();

    await waitFor(() => expect(screen.getByText('Where to collect from')).toBeInTheDocument());
    expect(screen.getByText('Where you get paid')).toBeInTheDocument();
    expect(screen.getByText('The partner agreement')).toBeInTheDocument();
    expect(screen.getByText('At least 3 items for sale')).toBeInTheDocument();
    expect(screen.getByText('One test order with Flash')).toBeInTheDocument();
    // The hint is the server's, counted rather than scolding.
    expect(screen.getByText('you have 1, so 2 to go')).toBeInTheDocument();
  });

  test('done and still-to-do are said in words, not only as a tick', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Where to collect from')).toBeInTheDocument());

    expect(screen.getAllByText('Done')).toHaveLength(1);
    expect(screen.getAllByText('Still to do')).toHaveLength(4);
    expect(screen.getByText('1 of 5 done.')).toBeInTheDocument();
  });

  test('each owner step links at the screen that does it', async () => {
    storeApi.getShopStatus.mockResolvedValue(statusBody({ partnerStoresOn: true }));
    renderPage();

    await waitFor(() => expect(screen.getByLabelText('Open Where to collect from')).toBeInTheDocument());
    expect(screen.getByLabelText('Open Where to collect from')).toHaveAttribute('href', '/shop');
    expect(screen.getByLabelText('Open Where you get paid')).toHaveAttribute('href', '/payout');
    expect(screen.getByLabelText('Open The partner agreement')).toHaveAttribute('href', '/agreement');
    expect(screen.getByLabelText('Open At least 3 items for sale')).toHaveAttribute('href', '/inventory');
  });

  test('gate 5 has no link and explains that Flash does it', async () => {
    storeApi.getShopStatus.mockResolvedValue(statusBody({ partnerStoresOn: true }));
    renderPage();

    await waitFor(() => expect(screen.getByText(TEST_ORDER_NOTE)).toBeInTheDocument());
    expect(screen.queryByLabelText('Open One test order with Flash')).toBeNull();
  });
});

describe('"Get paid" while partner_stores is off', () => {
  test('shows the launch note instead of a link', async () => {
    renderPage(); // the default body has partnerStoresOn: false

    await waitFor(() => expect(screen.getByText(PAYOUT_LAUNCH_NOTE)).toBeInTheDocument());
    expect(screen.queryByLabelText('Open Where you get paid')).toBeNull();
    // It is not an error, and it does not read as one.
    expect(screen.queryByText(/503|FEATURE_OFF|error/i)).toBeNull();
  });

  test('the step itself is still listed, so the owner sees the whole picture', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('setup-step-payout')).toBeInTheDocument());
    expect(screen.getByText('Where you get paid')).toBeInTheDocument();
  });

  test('with the switch ON it links normally and drops the note', async () => {
    storeApi.getShopStatus.mockResolvedValue(statusBody({ partnerStoresOn: true }));
    renderPage();

    await waitFor(() => expect(screen.getByLabelText('Open Where you get paid')).toBeInTheDocument());
    expect(screen.queryByText(PAYOUT_LAUNCH_NOTE)).toBeNull();
  });
});

describe('when it cannot load', () => {
  test('a 403 says only the Owner can see it', async () => {
    const err = new Error('Access forbidden');
    err.status = 403;
    storeApi.getShopStatus.mockRejectedValue(err);
    renderPage();

    await waitFor(() => expect(screen.getByText('Only the store Owner can see this checklist.')).toBeInTheDocument());
    expect(screen.queryByTestId('shop-state')).toBeNull();
  });

  test('any other failure says so plainly and claims nothing about the shop', async () => {
    storeApi.getShopStatus.mockRejectedValue(new Error('network down'));
    renderPage();

    await waitFor(() => expect(screen.getByText(LOAD_ERROR)).toBeInTheDocument());
    expect(screen.getByText(PAGE_TITLE)).toBeInTheDocument();
    expect(screen.queryByTestId('shop-state')).toBeNull();
  });
});
