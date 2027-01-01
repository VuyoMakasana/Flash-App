import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import App from '../App';

/**
 * src/components/SupportLine.test.jsx -- partner stores Stage 0 PR 14.
 *
 * Every portal page says how to reach Flash, and the pages before sign-in
 * matter most: somebody who cannot get in has nowhere else to look.
 *
 * Rendered through the real <App/> and its real routes, so a page that is
 * reachable but forgot the line fails here.
 */

const ADDRESS = 'support@flashdelivery.co.za';

function open(path) {
  window.history.pushState({}, '', path);
  return render(<App />);
}

async function expectSupportLine() {
  const link = await screen.findByRole('link', { name: ADDRESS });
  expect(link).toHaveAttribute('href', `mailto:${ADDRESS}`);
  // Once, not once in the page and again in the shell around it.
  expect(screen.getAllByText(/Need help\?/)).toHaveLength(1);
}

beforeEach(() => {
  localStorage.clear();
  // Answers never arrive, so every page is looked at while it is still
  // loading. The line must not depend on anything the server says.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, '', '/');
});

describe('before signing in', () => {
  test.each(['/login', '/forgot-password', '/reset-password', '/set-password', '/apply'])(
    '%s says how to reach Flash',
    async (path) => {
      open(path);
      await expectSupportLine();
    },
  );
});

describe('signed in', () => {
  test.each([
    '/setup', '/orders', '/orders/11111111-1111-4111-8111-111111111111', '/inventory', '/feed',
    '/analytics', '/shop', '/payout', '/agreement', '/settings', '/account', '/not-available',
  ])('%s says how to reach Flash', async (path) => {
    localStorage.setItem('flash_store_token', 'tok');
    localStorage.setItem('flash_store_user', JSON.stringify({ id: 'u1', name: 'Nomsa', role: 'owner' }));
    open(path);
    await expectSupportLine();
    expect(window.location.pathname).toBe(path);
  });
});
