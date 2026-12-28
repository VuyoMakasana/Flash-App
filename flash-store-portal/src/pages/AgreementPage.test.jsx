import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import AgreementPage from './AgreementPage';
import { getNavForRole } from '../utils/roleNav';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/AgreementPage.test.jsx
 *
 * Partner stores Stage 0 PR 8 -- the partner-store agreement screen.
 *
 *   - a draft version is MARKED as a draft, with the backend's own banner
 *     text, so the warning travels with the text it warns about;
 *   - nothing can be accepted until the box is ticked, and the box starts
 *     untouched -- nothing is ever accepted on a store's behalf;
 *   - after accepting a DRAFT the owner is told plainly that it does not
 *     count towards going live, rather than being left to think a step is
 *     done (the founder's draft rule, 2026-12-28);
 *   - a real version inside its grace window shows the deadline;
 *   - a non-owner is told only the Owner can accept;
 *   - the Agreement nav entry exists for the Owner and for nobody else, and
 *     unlike "Get paid" it does NOT wait on the partner_stores switch.
 *
 * The browser is never the boundary: the backend enforces every one of these
 * again (tests/unit/storeAgreement.test.js,
 * tests/unit/storeAgreementController.test.js,
 * tests/integration/storeGates.test.js).
 */

const BANNER = 'This is a draft for testing only.';

const DRAFT = {
  agreement: {
    version: 'draft-0',
    isDraft: true,
    placeholderBanner: BANNER,
    summaryTitle: 'The short version',
    summary: ["You're selling your own goods.", 'Flash keeps 10% of what your items sell for.'],
    clauses: [
      { number: 1, heading: 'Parties and what this covers', body: 'Flash Delivery (Pty) Ltd.' },
      {
        number: 5,
        heading: 'Refunds, returns and chargebacks \u2014 recovery',
        body: 'That amount is owed back to Flash.',
        note: 'This is the clause the whole arrangement rests on.',
      },
    ],
  },
  acceptedCurrent: false,
  acceptedVersions: [],
  graceDaysRemaining: 0,
};

const REAL_IN_GRACE = {
  agreement: {
    ...DRAFT.agreement, version: 'v2', isDraft: false, placeholderBanner: null,
  },
  acceptedCurrent: false,
  acceptedVersions: [{ version: 'v1', acceptedAt: '2026-11-01T00:00:00.000Z' }],
  graceDaysRemaining: 12,
};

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
        <AgreementPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getFeatures').mockResolvedValue({ features: { partner_stores: { enabled: false } } });
  vi.spyOn(storeApi, 'getAgreement').mockResolvedValue(DRAFT);
  vi.spyOn(storeApi, 'acceptAgreement').mockResolvedValue({
    accepted: true, version: 'draft-0', countsTowardsGoingLive: false,
  });
});

describe('a draft version', () => {
  test("says it is a draft, in the backend's own words", async () => {
    renderPage();
    expect(await screen.findByText(/Draft/)).toBeTruthy();
    expect(screen.getByText(new RegExp(BANNER.slice(0, 30)))).toBeTruthy();
  });

  test('shows the short version and the full clauses, clause 5 included', async () => {
    renderPage();
    expect(await screen.findByText('The short version')).toBeTruthy();
    expect(screen.getByText(/Flash keeps 10%/)).toBeTruthy();
    expect(screen.getByText(/Refunds, returns and chargebacks/)).toBeTruthy();
    expect(screen.getByText(/the clause the whole arrangement rests on/)).toBeTruthy();
  });

  test('cannot be accepted until the box is ticked', async () => {
    const user = userEvent.setup();
    renderPage();
    const button = await screen.findByRole('button', { name: 'Accept' });
    expect(button.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox'));
    expect(button.disabled).toBe(false);
  });

  test('accepting it says plainly that it does not count towards going live', async () => {
    const user = userEvent.setup();
    storeApi.getAgreement
      .mockResolvedValueOnce(DRAFT)
      .mockResolvedValue({ ...DRAFT, acceptedCurrent: true });
    renderPage();
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByText(/does not count towards getting your shop live/)).toBeTruthy();
    expect(storeApi.acceptAgreement).toHaveBeenCalledTimes(1);
  });
});

describe('a real version', () => {
  test('inside its grace window, the deadline is shown', async () => {
    storeApi.getAgreement.mockResolvedValue(REAL_IN_GRACE);
    renderPage();
    expect(await screen.findByText(/There is a new version of this agreement/)).toBeTruthy();
    expect(screen.getByText('12 days')).toBeTruthy();
    // No draft banner on a real version.
    expect(screen.queryByText(new RegExp(BANNER.slice(0, 30)))).toBeNull();
  });
});

describe('who may accept it', () => {
  test('a non-owner is told only the Owner can', async () => {
    storeApi.getAgreement.mockRejectedValue(apiError('Access forbidden', { status: 403 }));
    renderPage();
    expect(await screen.findByText(/Only the store Owner can accept/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  test('a load failure says so rather than showing an empty agreement to accept', async () => {
    storeApi.getAgreement.mockRejectedValue(apiError('boom', { status: 500 }));
    renderPage();
    expect(await screen.findByText(/could not load the agreement/i)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('the nav entry', () => {
  test('the Owner has it, and it does not wait on the partner_stores switch', () => {
    const off = getNavForRole('owner', { partner_stores: { enabled: false } });
    expect(off.some((e) => e.path === '/agreement')).toBe(true);
    // "Get paid" is the one that waits on the switch; the agreement is not.
    expect(off.some((e) => e.path === '/payout')).toBe(false);
  });

  test('no other role has it', () => {
    for (const role of ['store_manager', 'inventory_staff', 'sales_staff', 'finance']) {
      const nav = getNavForRole(role, { partner_stores: { enabled: true } });
      expect(nav.some((e) => e.path === '/agreement')).toBe(false);
    }
  });
});
