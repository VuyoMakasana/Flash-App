import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/InventoryPhotosStock.test.jsx
 *
 * Cap drop, on the store portal side:
 *   - up to 5 photos per product, the first is the cover; add, reorder and
 *     remove each send the full new order to the backend;
 *   - a stock edit carries the stock this page loaded, and a 409
 *     STOCK_CHANGED (a sale happened meanwhile) reloads and says so, instead
 *     of overwriting the sale;
 *   - 'One Size' can be chosen for a new product.
 */

const SIDE = 'https://cdn.test/side.jpg';
const FRONT = 'https://cdn.test/front.jpg';
const STRAP = 'https://cdn.test/strap.jpg';
const CAP = {
  id: 'p-cap', product_name: 'FLASH CORE', price: '220.00', category: 'Casual',
  is_active: true, stock_by_size: { 'One Size': 7 },
  image_url: SIDE, images: [SIDE, FRONT, STRAP],
};

function renderPage() {
  return render(
    <MemoryRouter>
      <StoreAuthProvider>
        <InventoryPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

async function openPhotos(user) {
  renderPage();
  await screen.findByText('FLASH CORE');
  await user.click(screen.getByRole('button', { name: 'Photos (3/5)' }));
  return screen.getByLabelText('Photos of FLASH CORE');
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getProducts').mockResolvedValue({ products: [CAP] });
});

describe('photos', () => {
  test('shows the photos in order, the first marked as the cover', async () => {
    const user = userEvent.setup();
    const manager = await openPhotos(user);
    const imgs = within(manager).getAllByRole('img');
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([SIDE, FRONT, STRAP]);
    expect(within(manager).getByText('Cover')).toBeInTheDocument();
    expect(within(manager).getByRole('button', { name: 'Move photo 1 left' })).toBeDisabled();
    expect(within(manager).getByRole('button', { name: 'Move photo 3 right' })).toBeDisabled();
  });

  test('moving a photo sends the full new order, then reloads', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(storeApi, 'updatePhotos').mockResolvedValue({ product: CAP });
    const manager = await openPhotos(user);
    await user.click(within(manager).getByRole('button', { name: 'Move photo 2 left' }));
    expect(spy).toHaveBeenCalledWith('p-cap', [FRONT, SIDE, STRAP], [SIDE, FRONT, STRAP]);
    await waitFor(() => expect(storeApi.getProducts).toHaveBeenCalledTimes(2));
  });

  test('removing a photo sends the order without it', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(storeApi, 'updatePhotos').mockResolvedValue({ product: CAP });
    const manager = await openPhotos(user);
    await user.click(within(manager).getByRole('button', { name: 'Remove photo 2' }));
    expect(spy).toHaveBeenCalledWith('p-cap', [SIDE, STRAP], [SIDE, FRONT, STRAP]);
  });

  test('adding a photo appends it through the photos endpoint', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(storeApi, 'addPhoto').mockResolvedValue({ product: CAP });
    await openPhotos(user);
    const file = new File(['x'], 'rear.png', { type: 'image/png' });
    await user.upload(screen.getByTestId('photo-input-p-cap'), file);
    expect(spy).toHaveBeenCalledTimes(1);
    const [id, formData] = spy.mock.calls[0];
    expect(id).toBe('p-cap');
    expect(formData.get('image')).toBe(file);
  });

  test('the first photo of a product without any goes through the cover endpoint', async () => {
    storeApi.getProducts.mockResolvedValue({ products: [{ ...CAP, image_url: null, images: [] }] });
    const user = userEvent.setup();
    const cover = vi.spyOn(storeApi, 'updateProductImage').mockResolvedValue({ product: CAP });
    const add = vi.spyOn(storeApi, 'addPhoto');
    renderPage();
    await screen.findByText('FLASH CORE');
    await user.click(screen.getByRole('button', { name: 'Photos (0/5)' }));
    await user.upload(screen.getByTestId('photo-input-p-cap'), new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
    expect(cover).toHaveBeenCalledTimes(1);
    expect(cover.mock.calls[0][1].get('expected_empty')).toBe('true');
    expect(add).not.toHaveBeenCalled();
  });

  test('at 5 photos, adding is disabled', async () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map((x) => `https://cdn.test/${x}.jpg`);
    storeApi.getProducts.mockResolvedValue({ products: [{ ...CAP, image_url: five[0], images: five }] });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('FLASH CORE');
    await user.click(screen.getByRole('button', { name: 'Photos (5/5)' }));
    expect(screen.getByRole('button', { name: '5 photos (the most allowed)' })).toBeDisabled();
  });

  test("a rejected upload shows the backend's reason", async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'addPhoto').mockRejectedValue(Object.assign(new Error('File content does not match an allowed image type (JPG or PNG).'), { status: 400 }));
    await openPhotos(user);
    await user.upload(screen.getByTestId('photo-input-p-cap'), new File(['x'], 'a.png', { type: 'image/png' }));
    expect(await screen.findByText('File content does not match an allowed image type (JPG or PNG).')).toBeInTheDocument();
  });
});

describe('stock edit', () => {
  test('sends the stock this page loaded, so the backend can refuse a stale edit', async () => {
    const spy = vi.spyOn(storeApi, 'updateStock').mockResolvedValue({ product: CAP });
    renderPage();
    const input = await screen.findByLabelText('One Size');
    input.focus();
    const user = userEvent.setup();
    await user.clear(input);
    expect(spy).toHaveBeenCalledWith('p-cap', { 'One Size': 0 }, { 'One Size': 7 });
  });

  test('409 STOCK_CHANGED: says so and reloads the real numbers, never a generic error', async () => {
    vi.spyOn(storeApi, 'updateStock').mockRejectedValue(Object.assign(new Error('Stock changed, reload'), { status: 409, code: 'STOCK_CHANGED' }));
    storeApi.getProducts
      .mockResolvedValueOnce({ products: [CAP] })
      .mockResolvedValueOnce({ products: [{ ...CAP, stock_by_size: { 'One Size': 6 } }] });
    renderPage();
    const input = await screen.findByLabelText('One Size');
    const user = userEvent.setup();
    await user.clear(input);
    expect(await screen.findByText(/Stock changed, reload/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('One Size')).toHaveValue(6));
  });
});

test("'One Size' can be chosen for a new product", async () => {
  const user = userEvent.setup();
  const add = vi.spyOn(storeApi, 'addProduct').mockResolvedValue({ product: CAP });
  renderPage();
  await screen.findByText('FLASH CORE');
  await user.click(screen.getByRole('button', { name: 'Add Product' }));
  await user.type(screen.getByLabelText('Name'), 'FLASH CORE');
  await user.type(screen.getByLabelText('Price (R)'), '220');
  await user.selectOptions(screen.getByLabelText('Size'), 'One Size');
  await user.clear(screen.getByLabelText('Initial stock'));
  await user.type(screen.getByLabelText('Initial stock'), '7');
  await user.click(screen.getByRole('button', { name: 'Add' }));
  const formData = add.mock.calls[0][0];
  expect(JSON.parse(formData.get('sizes'))).toEqual(['One Size']);
  expect(JSON.parse(formData.get('stock_by_size'))).toEqual({ 'One Size': 7 });
});

test('a 409 on photos (changed in another tab) reloads and keeps the message', async () => {
  const user = userEvent.setup();
  vi.spyOn(storeApi, 'updatePhotos').mockRejectedValue(Object.assign(new Error('The photos changed. Please reload and try again.'), { status: 409 }));
  const manager = await openPhotos(user);
  await user.click(within(manager).getByRole('button', { name: 'Remove photo 1' }));
  expect(await screen.findByText('The photos changed. Please reload and try again.')).toBeInTheDocument();
  expect(storeApi.getProducts).toHaveBeenCalledTimes(2);
});

test('the cover can be replaced in place through the cover endpoint (works before v47)', async () => {
  const user = userEvent.setup();
  const cover = vi.spyOn(storeApi, 'updateProductImage').mockResolvedValue({ product: CAP });
  const add = vi.spyOn(storeApi, 'addPhoto');
  const manager = await openPhotos(user);
  expect(within(manager).getAllByRole('button', { name: 'Replace cover photo' })).toHaveLength(1);
  const file = new File(['x'], 'new-side.jpg', { type: 'image/jpeg' });
  await user.upload(screen.getByTestId('cover-input-p-cap'), file);
  expect(cover).toHaveBeenCalledTimes(1);
  expect(cover.mock.calls[0][1].get('image')).toBe(file);
  expect(cover.mock.calls[0][1].get('expected_cover')).toBe(SIDE);
  expect(add).not.toHaveBeenCalled();
});

test('PHOTOS_NOT_READY (v47 not applied yet) is shown, not swallowed by the reload', async () => {
  const user = userEvent.setup();
  vi.spyOn(storeApi, 'addPhoto').mockRejectedValue(Object.assign(new Error('Extra photos are not available yet.'), { status: 409, code: 'PHOTOS_NOT_READY' }));
  await openPhotos(user);
  await user.upload(screen.getByTestId('photo-input-p-cap'), new File(['x'], 'a.png', { type: 'image/png' }));
  expect(await screen.findByText('Extra photos are not available yet.')).toBeInTheDocument();
});
