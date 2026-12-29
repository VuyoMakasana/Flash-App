import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import PayoutPage from './PayoutPage';
import PortalLayout from '../components/PortalLayout';
import { getNavForRole } from '../utils/roleNav';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/PayoutPage.test.jsx
 *
 * Partner stores Stage 0 PR 6 -- "Get paid": the one screen where a shop
 * owner says which bank account their share of every order is paid into.
 *
 *   - a shop with nothing on file sees the form straight away, and is told in
 *     plain words that Paystack pays them directly and Flash never holds
 *     their money;
 *   - the blunt warning is on the screen whenever the form is, because
 *     nothing can check a ZA account number (Paystack's /bank/resolve does
 *     not support ZA) and a wrong digit cannot be undone;
 *   - the form cannot be submitted until all four fields are filled, and the
 *     account number must be digits only;
 *   - a shop WITH an account sees only the last four digits, never the full
 *     number and never the subaccount code, and must press "Change" to edit;
 *   - the password and the account number are cleared from the browser as
 *     soon as the save returns, success or failure;
 *   - a wrong password, a refused account and a provider outage are each
 *     shown in the backend's own words;
 *   - while partner_stores is off the page says so instead of showing a form
 *     that cannot work, and a non-owner is told only the Owner can change it;
 *   - the "Get paid" nav entry does not exist until the backend says
 *     partner_stores is on.
 *
 * The browser is never the boundary: every one of these rules is enforced
 * again by the backend (tests/unit/storePayoutController.test.js,
 * tests/unit/storePayoutNoLeak.test.js, tests/integration/storePayout.test.js,
 * tests/unit/featureSwitchGuards.test.js).
 */

const BANKS = [
  { name: 'Absa Bank Limited, South Africa', code: '632005' },
  { name: 'Nedbank', code: '198765' },
];
const ON_FILE = {
  id: 'sa-1', bank_name: 'Absa Bank Limited, South Africa', bank_code: '632005',
  account_last4: '7890', account_name: 'Thandi Boutique CC',
};
const FULL_NUMBER = '1234567890';
const PASSWORD = 'OwnerPassw0rd!';

function apiError(message, { status = 400, code } = {}) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <StoreAuthProvider>
        <PayoutPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

async function fillForm(user, { number = FULL_NUMBER, name = 'Thandi Boutique CC', password = PASSWORD } = {}) {
  await user.selectOptions(await screen.findByLabelText('Your bank'), '632005');
  await user.type(screen.getByLabelText('Account number'), number);
  await user.type(screen.getByLabelText('Name on the account'), name);
  await user.type(screen.getByLabelText('Your password'), password);
}

beforeEach(() => {
  vi.restoreAllMocks();
  // PortalLayout asks which feature-gated screens to offer on every render.
  vi.spyOn(storeApi, 'getFeatures').mockResolvedValue({ features: { partner_stores: { enabled: true } } });
  vi.spyOn(storeApi, 'getPayout').mockResolvedValue({ payout: null });
  vi.spyOn(storeApi, 'getPayoutBanks').mockResolvedValue({ banks: BANKS });
});

describe('nothing on file yet', () => {
  test('the form is shown, with the plain explanation of who pays whom', async () => {
    renderPage();
    expect(await screen.findByLabelText('Your bank')).toBeTruthy();
    expect(screen.getByText(/Customers pay by card in the Flash app/)).toBeTruthy();
    expect(screen.getByText(/straight into your own bank account/)).toBeTruthy();
    expect(screen.getByText(/Flash never holds your money/)).toBeTruthy();
  });

  test('the banks the backend returned are the only choices', async () => {
    renderPage();
    const select = await screen.findByLabelText('Your bank');
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'Choose your bank…', 'Absa Bank Limited, South Africa', 'Nedbank',
    ]);
  });

  test('THE WARNING is on screen: nothing can check the number, and a wrong one cannot be undone', async () => {
    renderPage();
    await screen.findByLabelText('Your bank');
    expect(screen.getByText(/Check the number carefully/)).toBeTruthy();
    expect(screen.getByText(/We cannot check it against your bank/)).toBeTruthy();
    expect(screen.getByText(/could go to someone else's account and Flash cannot get it back/)).toBeTruthy();
  });

  test('the password field says why it is being asked for, and is a password field', async () => {
    renderPage();
    const field = await screen.findByLabelText('Your password');
    expect(field.getAttribute('type')).toBe('password');
    expect(screen.getByText(/so nobody else can change where your money goes/)).toBeTruthy();
  });
});

describe('what can be submitted', () => {
  test('the button stays disabled until every field is filled', async () => {
    const user = userEvent.setup();
    renderPage();
    const button = await screen.findByRole('button', { name: 'Save my bank account' });
    expect(button.disabled).toBe(true);

    await user.selectOptions(screen.getByLabelText('Your bank'), '632005');
    expect(button.disabled).toBe(true);
    await user.type(screen.getByLabelText('Account number'), FULL_NUMBER);
    expect(button.disabled).toBe(true);
    await user.type(screen.getByLabelText('Name on the account'), 'Thandi Boutique CC');
    expect(button.disabled).toBe(true);
    await user.type(screen.getByLabelText('Your password'), PASSWORD);
    expect(button.disabled).toBe(false);
  });

  test('an account number that is not digits, or too short, cannot be submitted', async () => {
    const user = userEvent.setup();
    renderPage();
    await fillForm(user, { number: '12 34 56' });
    expect(screen.getByRole('button', { name: 'Save my bank account' }).disabled).toBe(true);

    await user.clear(screen.getByLabelText('Account number'));
    await user.type(screen.getByLabelText('Account number'), '12345');
    expect(screen.getByRole('button', { name: 'Save my bank account' }).disabled).toBe(true);
  });
});

describe('saving', () => {
  test('sends exactly the four fields and shows the backend\'s own sentence', async () => {
    vi.spyOn(storeApi, 'setPayout').mockResolvedValue({
      payout: ON_FILE,
      message: 'Saved. Your share of every order will be paid into Absa Bank Limited, South Africa ****7890.',
    });
    const user = userEvent.setup();
    renderPage();
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Save my bank account' }));

    await waitFor(() => expect(storeApi.setPayout).toHaveBeenCalledWith({
      account_number: FULL_NUMBER, bank_code: '632005',
      account_name: 'Thandi Boutique CC', password: PASSWORD,
    }));
    expect(await screen.findByText(
      'Saved. Your share of every order will be paid into Absa Bank Limited, South Africa ****7890.',
    )).toBeTruthy();
  });

  test('afterwards the browser holds neither the password nor the full number, and the form is closed', async () => {
    vi.spyOn(storeApi, 'setPayout').mockResolvedValue({ payout: ON_FILE, message: 'Saved.' });
    const user = userEvent.setup();
    const { container } = renderPage();
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Save my bank account' }));

    await screen.findByRole('button', { name: 'Change my bank account' });
    expect(screen.queryByLabelText('Your password')).toBeNull();
    expect(container.innerHTML).not.toContain(FULL_NUMBER);
    expect(container.innerHTML).not.toContain(PASSWORD);
  });

  test('the password is cleared even when the save FAILS, and the typed number is kept so it can be retried', async () => {
    vi.spyOn(storeApi, 'setPayout').mockRejectedValue(
      apiError("That password isn't right. Nothing was changed.", { status: 401 }),
    );
    const user = userEvent.setup();
    renderPage();
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Save my bank account' }));

    expect(await screen.findByText("That password isn't right. Nothing was changed.")).toBeTruthy();
    expect(screen.getByLabelText('Your password').value).toBe('');
    expect(screen.getByLabelText('Account number').value).toBe(FULL_NUMBER);
  });

  test('a refused account, and a provider outage, are each shown in the backend\'s words', async () => {
    const user = userEvent.setup();

    vi.spyOn(storeApi, 'setPayout').mockRejectedValueOnce(apiError(
      'That bank account was not accepted. Please check the bank and the account number and try again.',
      { status: 502 },
    ));
    renderPage();
    await fillForm(user);
    await user.click(screen.getByRole('button', { name: 'Save my bank account' }));
    expect(await screen.findByText(/That bank account was not accepted/)).toBeTruthy();

    storeApi.setPayout.mockRejectedValueOnce(apiError(
      'We could not reach our payment provider. Please try again in a few minutes.', { status: 502 },
    ));
    await user.type(screen.getByLabelText('Your password'), PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Save my bank account' }));
    expect(await screen.findByText(/could not reach our payment provider/)).toBeTruthy();
  });
});

describe('an account already on file', () => {
  beforeEach(() => {
    storeApi.getPayout.mockResolvedValue({ payout: ON_FILE });
  });

  test('only the last four digits are shown, and the form is closed until "Change" is pressed', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();

    expect(await screen.findByText(/Absa Bank Limited, South Africa ••••7890/)).toBeTruthy();
    expect(screen.getByText(/Thandi Boutique CC/)).toBeTruthy();
    expect(container.innerHTML).not.toContain(FULL_NUMBER);
    expect(container.innerHTML).not.toContain('ACCT_');
    expect(screen.queryByLabelText('Account number')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Change my bank account' }));
    expect(screen.getByLabelText('Account number')).toBeTruthy();
    // Changing is a decision, so the warning is in front of them again.
    expect(screen.getByText(/Check the number carefully/)).toBeTruthy();
  });

  test('cancelling leaves what is on file alone and sends nothing', async () => {
    vi.spyOn(storeApi, 'setPayout');
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Change my bank account' }));
    await user.type(screen.getByLabelText('Account number'), '9999999999');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByLabelText('Account number')).toBeNull();
    expect(screen.getByText(/••••7890/)).toBeTruthy();
    expect(storeApi.setPayout).not.toHaveBeenCalled();
  });

  test('a bank list that fails to load does not hide the account on file', async () => {
    storeApi.getPayoutBanks.mockRejectedValue(apiError('provider down', { status: 502 }));
    renderPage();
    expect(await screen.findByText(/••••7890/)).toBeTruthy();
    expect(screen.getByText('We could not load the bank list. Please try again in a minute.')).toBeTruthy();
  });
});

describe('when the screen is not available', () => {
  test('partner_stores off: the page says so instead of showing a form', async () => {
    storeApi.getPayout.mockRejectedValue(apiError('Partner stores are not available yet.', {
      status: 503, code: 'FEATURE_OFF',
    }));
    renderPage();
    expect(await screen.findByText(
      "This isn't available yet. Flash will let you know when you can set up your bank account.",
    )).toBeTruthy();
    expect(screen.queryByLabelText('Account number')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save my bank account' })).toBeNull();
  });

  test('a non-owner is told only the Owner can change it', async () => {
    storeApi.getPayout.mockRejectedValue(apiError('Owner access required', { status: 403 }));
    renderPage();
    expect(await screen.findByText('Only the store Owner can change where your money goes.')).toBeTruthy();
    expect(screen.queryByLabelText('Account number')).toBeNull();
  });
});

describe('the nav entry is gated too', () => {
  test('getNavForRole hides "Get paid" until partner_stores is known to be on', () => {
    const labels = (features) => getNavForRole('owner', features).map((i) => i.label);
    expect(labels(null)).not.toContain('Get paid');                                  // still loading, or failed
    expect(labels({})).not.toContain('Get paid');                                    // not in the answer
    expect(labels({ partner_stores: { enabled: false } })).not.toContain('Get paid'); // off
    expect(labels({ partner_stores: { enabled: true } })).toContain('Get paid');      // on
    // Nothing else moved. ('Agreement' is Stage 0 PR 8, and sits after
    // 'Get paid' deliberately: it is NOT behind partner_stores, because
    // accepting the agreement is one of the five gates the switch's own
    // customer filter asks for. 'Getting started' is Stage 0 PR 11 and is not
    // behind the switch either, for the same reason -- and it sits AFTER
    // 'Orders' deliberately, because getDefaultRouteForRole returns nav[0]:
    // putting it first would silently move where every owner lands. This
    // exact-array assertion is what caught that when the entry was added.)
    expect(labels({ partner_stores: { enabled: true } })).toEqual([
      'Orders', 'Inventory', 'Feed', 'Analytics', 'Getting started', 'My shop',
      'Get paid', 'Agreement', 'Settings',
    ]);
    // No other role has it at all, whatever the switch says.
    for (const role of ['store_manager', 'inventory_staff', 'sales_staff', 'finance']) {
      expect(getNavForRole(role, { partner_stores: { enabled: true } }).map((i) => i.label))
        .not.toContain('Get paid');
    }
  });

  test('PortalLayout asks the backend, and leaves the link out when the call fails', async () => {
    localStorage.setItem('flash_store_user', JSON.stringify({ id: 'u1', name: 'Thandi', role: 'owner' }));
    localStorage.setItem('flash_store_token', 'token');
    storeApi.getFeatures.mockRejectedValue(apiError('offline', { status: 503 }));

    render(<MemoryRouter><StoreAuthProvider><PortalLayout><p>body</p></PortalLayout></StoreAuthProvider></MemoryRouter>);

    await waitFor(() => expect(storeApi.getFeatures).toHaveBeenCalled());
    await screen.findByText('body');
    expect(screen.queryByRole('link', { name: 'Get paid' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Orders' })).toBeTruthy();
    localStorage.clear();
  });
});
