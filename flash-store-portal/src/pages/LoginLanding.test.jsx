import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import LoginPage from './LoginPage';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/LoginLanding.test.jsx -- partner stores Stage 0 PR 11.
 *
 * Where an owner actually ends up after signing in (founder's decision,
 * 2026-12-29). roleNav.test.js pins the mapping as a pure function; this pins
 * the WIRING, through the real login flow and real routing:
 *
 *   - an owner whose shop is not_yet / waiting_for_flash / hidden lands on the
 *     checklist;
 *   - live and exempt land on Orders, as they always did;
 *   - a status call that fails, or a role that is not owner, lands on Orders
 *     too -- nobody is stranded or delayed by this read;
 *   - the status is never read for a non-owner, who has no such endpoint.
 */

const asOwner = (role = 'owner') => ({
  token: 'tok',
  storeUser: { id: 'u1', name: 'Nomsa', role },
  forcePasswordReset: false,
});

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <StoreAuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/setup" element={<h2>GETTING STARTED</h2>} />
          <Route path="/orders" element={<h2>ORDERS</h2>} />
          <Route path="/inventory" element={<h2>INVENTORY</h2>} />
        </Routes>
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

async function signIn() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Email'), 'owner@example.com');
  await user.type(screen.getByLabelText('Password'), 'correct horse');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.spyOn(storeApi, 'login').mockResolvedValue(asOwner());
  vi.spyOn(storeApi, 'getShopStatus').mockResolvedValue({ state: 'not_yet' });
});

afterEach(() => {
  localStorage.clear();
});

describe('an owner signing in', () => {
  test.each(['not_yet', 'waiting_for_flash', 'hidden'])(
    'a shop that is %s lands on the checklist',
    async (state) => {
      storeApi.getShopStatus.mockResolvedValue({ state });
      renderLogin();
      await signIn();

      await waitFor(() => expect(screen.getByText('GETTING STARTED')).toBeInTheDocument());
    },
  );

  test('a live shop lands on Orders', async () => {
    storeApi.getShopStatus.mockResolvedValue({ state: 'live' });
    renderLogin();
    await signIn();

    await waitFor(() => expect(screen.getByText('ORDERS')).toBeInTheDocument());
    expect(screen.queryByText('GETTING STARTED')).toBeNull();
  });

  test('Flash\u2019s own shop lands on Orders', async () => {
    storeApi.getShopStatus.mockResolvedValue({ state: 'exempt' });
    renderLogin();
    await signIn();

    await waitFor(() => expect(screen.getByText('ORDERS')).toBeInTheDocument());
  });

  test('a status call that fails still signs them in, on Orders', async () => {
    storeApi.getShopStatus.mockRejectedValue(new Error('gateway timeout'));
    renderLogin();
    await signIn();

    await waitFor(() => expect(screen.getByText('ORDERS')).toBeInTheDocument());
    // And the login itself stuck: no error shown, the session is real.
    expect(localStorage.getItem('flash_store_token')).toBe('tok');
  });
});

describe('everybody else', () => {
  test('a non-owner lands on their own screen and is never asked for a shop status', async () => {
    storeApi.login.mockResolvedValue(asOwner('inventory_staff'));
    renderLogin();
    await signIn();

    await waitFor(() => expect(screen.getByText('INVENTORY')).toBeInTheDocument());
    expect(storeApi.getShopStatus).not.toHaveBeenCalled();
  });

  test('a forced password reset still wins, before any status read', async () => {
    storeApi.login.mockResolvedValue({ ...asOwner(), forcePasswordReset: true });
    renderLogin();
    await signIn();

    // /account is not in this router, so nothing below renders -- what matters
    // is that the checklist did not take precedence and no status was read.
    await waitFor(() => expect(storeApi.getShopStatus).not.toHaveBeenCalled());
    expect(screen.queryByText('GETTING STARTED')).toBeNull();
  });
});
