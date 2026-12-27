import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import ShopPage from './ShopPage';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/ShopPage.test.jsx
 *
 * Partner stores Stage 0 PR 5 (FI-321) -- the shop owner's own two steps:
 * where the shop is, and how it looks.
 *
 *   - a shop with no pin is told, in plain words, that no driver can be sent
 *     until it is set;
 *   - one tap takes the browser's position, shows how accurate it is, and
 *     asks the owner to confirm it, with a plain Google Maps link so they can
 *     see the pin on a real map first;
 *   - a position that is too rough, or that the browser refuses to give, is
 *     explained without anything being sent to the backend;
 *   - a backend refusal (outside the service area) is shown in the backend's
 *     own words plus how to get help;
 *   - Flash's own shop shows its pin read-only, with no button to change it,
 *     while its description and pictures stay editable.
 *
 * The browser is never a boundary here: every rule is enforced again by
 * PUT /api/store-profile/location (see tests/integration/storeProfile.test.js).
 */

const PARTNER_NO_PIN = {
  id: 's-partner', name: 'Thandi Boutique', address: '', lat: null, lng: null,
  logo_url: null, banner_url: null, description: '',
  is_flash_owned: false, location_set: false,
};
const PARTNER_PINNED = {
  ...PARTNER_NO_PIN, address: '5 Govan Mbeki Ave, Central, 6001',
  lat: -33.9608, lng: 25.6022, location_set: true,
};
const FLASH_OWNED = {
  id: 's-flash', name: 'Flash Closet', address: '12B Mkele Street, Kwazakhele, 6205',
  lat: -33.884221, lng: 25.5853185, logo_url: null, banner_url: null,
  description: 'Flash’s own stock.', is_flash_owned: true, location_set: true,
};

function renderPage() {
  return render(
    <MemoryRouter>
      <StoreAuthProvider>
        <ShopPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

// The browser's geolocation API, faked. getCurrentPosition's real signature is
// (success, failure, options) -- each test decides which one is called.
function fakeGeolocation(impl) {
  const getCurrentPosition = vi.fn(impl);
  Object.defineProperty(window.navigator, 'geolocation', {
    value: { getCurrentPosition }, configurable: true, writable: true,
  });
  return getCurrentPosition;
}
function goodFix(lat, lng, accuracy) {
  return (onSuccess) => onSuccess({ coords: { latitude: lat, longitude: lng, accuracy } });
}

function apiError(message, { status = 400, code } = {}) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getShopProfile').mockResolvedValue({ profile: PARTNER_NO_PIN });
});

afterEach(() => {
  delete window.navigator.geolocation;
});

describe('step 1 — where is your shop?', () => {
  test('no pin yet: the owner is told a driver cannot be sent, and sees the button', async () => {
    renderPage();
    expect(await screen.findByText(/Not set yet/)).toBeTruthy();
    expect(screen.getByText(/can't send a driver to collect until/)).toBeTruthy();
    expect(screen.getByRole('button', { name: "Use my shop's location" })).toBeTruthy();
  });

  test('a good fix: the accuracy, the confirm question and a Google Maps link, then saved', async () => {
    const getCurrentPosition = fakeGeolocation(goodFix(-33.9608, 25.6022, 12.4));
    vi.spyOn(storeApi, 'setShopLocation').mockResolvedValue({ profile: PARTNER_PINNED });
    const user = userEvent.setup();
    renderPage();

    await screen.findByRole('button', { name: "Use my shop's location" });
    await user.click(screen.getByRole('button', { name: "Use my shop's location" }));

    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Pin set — accurate to about 12 m.')).toBeTruthy();
    expect(screen.getByText(/Is this where drivers should collect\?/)).toBeTruthy();

    // The map link is a plain anchor to Google Maps, opened in a new tab.
    const link = screen.getByRole('link', { name: 'Check on Google Maps' });
    expect(link.getAttribute('href')).toBe('https://www.google.com/maps?q=-33.9608%2C25.6022');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');

    // Nothing is sent until the owner says it is their shop.
    expect(storeApi.setShopLocation).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: "Yes, that's my shop" }));
    await waitFor(() => expect(storeApi.setShopLocation).toHaveBeenCalledWith({
      lat: -33.9608, lng: 25.6022, accuracy_m: 12,
    }));
    expect(await screen.findByText('Saved. Drivers will collect from here.')).toBeTruthy();
  });

  test('too rough: explained in kilometres, and nothing is sent', async () => {
    fakeGeolocation(goodFix(-33.96, 25.60, 1240));
    vi.spyOn(storeApi, 'setShopLocation').mockResolvedValue({ profile: PARTNER_PINNED });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: "Use my shop's location" }));
    expect(await screen.findByText(/only accurate to about 1.2 km, which is too rough/)).toBeTruthy();
    expect(screen.getByText(/Try again from inside your shop/)).toBeTruthy();
    expect(storeApi.setShopLocation).not.toHaveBeenCalled();
    // No confirm step appeared, so there is nothing to accept by mistake.
    expect(screen.queryByRole('button', { name: "Yes, that's my shop" })).toBeNull();
  });

  test('the browser blocks location: the owner is told how to allow it, or to ask Flash', async () => {
    fakeGeolocation((_onSuccess, onError) => onError({ code: 1, message: 'User denied Geolocation' }));
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: "Use my shop's location" }));
    expect(await screen.findByText(/Your browser blocked location access/)).toBeTruthy();
    expect(screen.getByText(/contact Flash support and we'll set your pin for you/)).toBeTruthy();
  });

  test('the browser cannot get a position: a plain try-again message', async () => {
    fakeGeolocation((_onSuccess, onError) => onError({ code: 2, message: 'Position unavailable' }));
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: "Use my shop's location" }));
    expect(await screen.findByText(/We couldn't get your location/)).toBeTruthy();
  });

  test('the backend refuses a pin outside the service area: its words, plus how to get help', async () => {
    fakeGeolocation(goodFix(-26.2041, 28.0473, 20)); // Johannesburg
    vi.spyOn(storeApi, 'setShopLocation').mockRejectedValue(apiError(
      'Flash currently only delivers within Nelson Mandela Bay (Gqeberha). This location is outside our service area.',
      { code: 'OUTSIDE_SERVICE_AREA' },
    ));
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: "Use my shop's location" }));
    await user.click(await screen.findByRole('button', { name: "Yes, that's my shop" }));

    expect(await screen.findByText(/only delivers within Nelson Mandela Bay/)).toBeTruthy();
    expect(screen.getByText(/If your shop really is in Nelson Mandela Bay, please contact Flash support/)).toBeTruthy();
  });

  test('an already-set pin is shown with its map link', async () => {
    storeApi.getShopProfile.mockResolvedValue({ profile: PARTNER_PINNED });
    renderPage();
    expect(await screen.findByText(/Your pin is set/)).toBeTruthy();
    expect(screen.queryByText(/Not set yet/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Check on Google Maps' })).toBeTruthy();
  });

  test("the shop's address saves on its own", async () => {
    vi.spyOn(storeApi, 'updateShopProfile').mockResolvedValue({
      profile: { ...PARTNER_NO_PIN, address: '5 Govan Mbeki Ave, Central, 6001' },
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(await screen.findByLabelText('Shop address'), '5 Govan Mbeki Ave, Central, 6001');
    await user.click(screen.getByRole('button', { name: 'Save address' }));
    await waitFor(() => expect(storeApi.updateShopProfile).toHaveBeenCalledWith({
      address: '5 Govan Mbeki Ave, Central, 6001',
    }));
  });
});

describe("Flash's own shop", () => {
  test('the pin is read-only: the reason, the map link, and no button to change it', async () => {
    storeApi.getShopProfile.mockResolvedValue({ profile: FLASH_OWNED });
    renderPage();

    expect(await screen.findByText(/This is Flash's own shop. Its location can only be changed by Flash./)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Check on Google Maps' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: "Use my shop's location" })).toBeNull();
    expect(screen.queryByRole('button', { name: "Yes, that's my shop" })).toBeNull();
  });

  test('its address, description and pictures stay editable', async () => {
    storeApi.getShopProfile.mockResolvedValue({ profile: FLASH_OWNED });
    renderPage();

    expect(await screen.findByLabelText('Shop address')).toBeTruthy();
    expect(screen.getByLabelText('About your shop')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose a logo' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose a cover photo' })).toBeTruthy();
  });
});

describe('step 2 — how your shop looks', () => {
  test('the description saves, with a character count the owner can see', async () => {
    vi.spyOn(storeApi, 'updateShopProfile').mockResolvedValue({
      profile: { ...PARTNER_NO_PIN, description: 'Dresses and denim.' },
    });
    const user = userEvent.setup();
    renderPage();

    await user.type(await screen.findByLabelText('About your shop'), 'Dresses and denim.');
    expect(screen.getByText('18 of 500 characters')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(storeApi.updateShopProfile).toHaveBeenCalledWith({
      description: 'Dresses and denim.',
    }));
    expect(await screen.findByText('Saved.')).toBeTruthy();
  });

  test('a chosen logo is sent as the image field, and the new picture is shown', async () => {
    vi.spyOn(storeApi, 'updateShopLogo').mockResolvedValue({
      profile: { ...PARTNER_NO_PIN, logo_url: 'https://cdn.example/logo.jpg' },
    });
    const user = userEvent.setup();
    const { container } = renderPage();

    await screen.findByRole('button', { name: 'Choose a logo' });
    const input = container.querySelector('#shop-logo');
    await user.upload(input, new File(['x'], 'logo.jpg', { type: 'image/jpeg' }));

    await waitFor(() => expect(storeApi.updateShopLogo).toHaveBeenCalledTimes(1));
    const sent = storeApi.updateShopLogo.mock.calls[0][0];
    expect(sent instanceof FormData).toBe(true);
    expect(sent.get('image').name).toBe('logo.jpg');
    await waitFor(() => {
      const img = container.querySelector('img[src="https://cdn.example/logo.jpg"]');
      expect(img).toBeTruthy();
    });
  });

  test('a refused photo is reported in the backend’s words', async () => {
    vi.spyOn(storeApi, 'updateShopCover').mockRejectedValue(
      apiError('Only JPG and PNG photos are allowed.', { code: 'BAD_PHOTO' }),
    );
    const user = userEvent.setup();
    const { container } = renderPage();

    await screen.findByRole('button', { name: 'Choose a cover photo' });
    await user.upload(container.querySelector('#shop-cover'), new File(['x'], 'cover.jpg', { type: 'image/jpeg' }));

    expect(await screen.findByText('Only JPG and PNG photos are allowed.')).toBeTruthy();
  });
});

describe('access', () => {
  test('a non-owner is told plainly, not shown a broken form', async () => {
    storeApi.getShopProfile.mockRejectedValue(apiError('Forbidden', { status: 403 }));
    renderPage();
    expect(await screen.findByText('Only the store Owner can change your shop details.')).toBeTruthy();
    expect(screen.queryByLabelText('Shop address')).toBeNull();
  });
});
