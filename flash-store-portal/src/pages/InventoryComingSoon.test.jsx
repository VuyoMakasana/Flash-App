import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';

/**
 * src/pages/InventoryComingSoon.test.jsx
 *
 * Coming-soon products (PR B), on the store portal side:
 *   - the switch, the badge and the count appear only when the backend says
 *     coming soon is ready (coming_soon_ready); an older backend never shows
 *     them, and an ordinary product is created exactly as before;
 *   - the add form takes several sizes with stock, a description and up to 5
 *     photos (first with the product, the rest one by one afterwards), and a
 *     photo that fails afterwards is reported without undoing the product;
 *   - wrong photos are refused in the browser before anything is sent;
 *   - switching asks first, and every refusal shows the server's message.
 */

const SHIRT = {
  id: 'p-shirt', product_name: 'Linen Shirt', price: '399.00', category: 'Shirts',
  is_active: true, stock_by_size: { S: 2, M: 0 }, coming_soon: false, images: [],
};
const JACKET = {
  id: 'p-jacket', product_name: 'Rain Jacket', price: '899.00', category: 'Outerwear',
  is_active: true, stock_by_size: { M: 0 }, coming_soon: true, images: [],
};
const READY = { coming_soon_ready: true, coming_soon_count: 7, coming_soon_limit: 100 };

function renderPage() {
  return render(
    <MemoryRouter>
      <StoreAuthProvider>
        <InventoryPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

const jpg = (name, size) => {
  const file = new File(['x'], name, { type: 'image/jpeg' });
  if (size) Object.defineProperty(file, 'size', { value: size });
  return file;
};

async function openAddForm(user) {
  await screen.findByText('Linen Shirt');
  await user.click(screen.getByRole('button', { name: 'Add Product' }));
  await user.type(screen.getByLabelText(/^Name/), 'New Tee');
  await user.type(screen.getByLabelText(/Price/), '250');
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getProducts').mockResolvedValue({ products: [SHIRT, JACKET], ...READY });
});

describe('only when the backend is ready', () => {
  test('an older backend (no coming_soon_ready): no switch, no count, no toggle in the add form', async () => {
    storeApi.getProducts.mockResolvedValue({ products: [SHIRT] });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Linen Shirt');
    expect(screen.queryByRole('button', { name: 'Mark as coming soon' })).toBeNull();
    expect(screen.queryByText(/^Coming soon:/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add Product' }));
    expect(screen.queryByLabelText(/Coming soon/)).toBeNull();
  });

  test('ready: the store-wide count, the badge, and one switch per active product', async () => {
    renderPage();
    await screen.findByText('Linen Shirt');
    expect(screen.getByText('Coming soon: 7 of 100 (deactivated products count too)')).toBeInTheDocument();
    expect(screen.getAllByText('Coming soon', { selector: '.coming-soon-badge' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Mark as coming soon' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make available now' })).toBeInTheDocument();
  });

  test('a deactivated product shows its badge but offers no switch', async () => {
    storeApi.getProducts.mockResolvedValue({ products: [{ ...JACKET, is_active: false }], ...READY });
    renderPage();
    await screen.findByText('Rain Jacket');
    expect(screen.getByText('Coming soon', { selector: '.coming-soon-badge' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make available now' })).toBeNull();
  });
});

describe('adding a product', () => {
  test('ticked: coming_soon=true is sent', async () => {
    const user = userEvent.setup();
    const add = vi.spyOn(storeApi, 'addProduct').mockResolvedValue({ product: { id: 'p-new' } });
    renderPage();
    await openAddForm(user);
    await user.click(screen.getByLabelText(/Coming soon/));
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(add.mock.calls[0][0].get('coming_soon')).toBe('true');
  });

  test('not ticked: no coming_soon field at all, exactly as before', async () => {
    const user = userEvent.setup();
    const add = vi.spyOn(storeApi, 'addProduct').mockResolvedValue({ product: { id: 'p-new' } });
    renderPage();
    await openAddForm(user);
    await user.click(screen.getByRole('button', { name: 'Add' }));
    const formData = add.mock.calls[0][0];
    expect(formData.has('coming_soon')).toBe(false);
    expect(formData.has('description')).toBe(false);
    expect(JSON.parse(formData.get('sizes'))).toEqual(['M']);
    expect(JSON.parse(formData.get('stock_by_size'))).toEqual({ M: 0 });
  });

  test('several sizes, each with its own starting stock, and a description', async () => {
    const user = userEvent.setup();
    const add = vi.spyOn(storeApi, 'addProduct').mockResolvedValue({ product: { id: 'p-new' } });
    renderPage();
    await openAddForm(user);
    await user.type(screen.getByLabelText('Description'), '  Soft cotton, boxy fit  ');
    await user.clear(screen.getByLabelText('Initial stock'));
    await user.type(screen.getByLabelText('Initial stock'), '4');
    await user.click(screen.getByRole('button', { name: 'Add another size' }));
    await user.selectOptions(screen.getByLabelText('Size 2'), 'L');
    await user.clear(screen.getByLabelText('Initial stock (size 2)'));
    await user.type(screen.getByLabelText('Initial stock (size 2)'), '2');
    await user.click(screen.getByRole('button', { name: 'Add another size' }));
    await user.click(screen.getByRole('button', { name: 'Remove size 3' }));
    await user.click(screen.getByRole('button', { name: 'Add' }));
    const formData = add.mock.calls[0][0];
    expect(JSON.parse(formData.get('sizes'))).toEqual(['M', 'L']);
    expect(JSON.parse(formData.get('stock_by_size'))).toEqual({ M: 4, L: 2 });
    expect(formData.get('description')).toBe('Soft cotton, boxy fit');
  });

  test('a size can be chosen only once', async () => {
    const user = userEvent.setup();
    renderPage();
    await openAddForm(user);
    await user.click(screen.getByRole('button', { name: 'Add another size' }));
    // The new row starts on the first size not taken (XS); neither row
    // offers the size the other one has.
    const second = screen.getByLabelText('Size 2');
    expect(second).toHaveValue('XS');
    expect(within(second).queryByRole('option', { name: 'M' })).toBeNull();
    expect(within(screen.getByLabelText('Size')).queryByRole('option', { name: 'XS' })).toBeNull();
  });

  test('three photos: the first goes with the product, the other two follow in order', async () => {
    const user = userEvent.setup();
    const calls = [];
    vi.spyOn(storeApi, 'addProduct').mockImplementation(async (fd) => { calls.push(['create', fd.get('image').name]); return { product: { id: 'p-new' } }; });
    vi.spyOn(storeApi, 'addPhoto').mockImplementation(async (id, fd) => { calls.push(['photo', id, fd.get('image').name]); return {}; });
    renderPage();
    await openAddForm(user);
    await user.upload(screen.getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg'), jpg('3.jpg')]);
    expect(screen.getByText(/3 photos chosen\. The first is the cover\./)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls).toEqual([['create', '1.jpg'], ['photo', 'p-new', '2.jpg'], ['photo', 'p-new', '3.jpg']]);
    await waitFor(() => expect(storeApi.getProducts).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/didn't upload/)).toBeNull();
  });

  test('a later photo fails: the product stays added and the owner is told what to do', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'addProduct').mockResolvedValue({ product: { id: 'p-new' } });
    vi.spyOn(storeApi, 'addPhoto')
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('Each photo must be 10 MB or smaller.'), { status: 400 }));
    renderPage();
    await openAddForm(user);
    await user.upload(screen.getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg'), jpg('3.jpg')]);
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(
      "Product added. 1 of 3 photos didn't upload: Each photo must be 10 MB or smaller. Add it under Photos.",
    )).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
  });

  test('two later photos fail: "them"', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'addProduct').mockResolvedValue({ product: { id: 'p-new' } });
    vi.spyOn(storeApi, 'addPhoto').mockRejectedValue(new Error('Request failed'));
    renderPage();
    await openAddForm(user);
    await user.upload(screen.getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg'), jpg('3.jpg')]);
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(
      "Product added. 2 of 3 photos didn't upload: Request failed. Add them under Photos.",
    )).toBeInTheDocument();
  });

  test('the product itself is refused: no photo is sent and the form stays open', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'addProduct').mockRejectedValue(Object.assign(
      new Error('A store can have at most 100 coming-soon products. Make some available first.'),
      { status: 409, code: 'COMING_SOON_LIMIT' },
    ));
    const photo = vi.spyOn(storeApi, 'addPhoto');
    renderPage();
    await openAddForm(user);
    await user.upload(screen.getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg')]);
    await user.click(screen.getByLabelText(/Coming soon/));
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('A store can have at most 100 coming-soon products. Make some available first.')).toBeInTheDocument();
    expect(photo).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });
});

describe('photos are checked before anything is sent', () => {
  test.each([
    ['six photos', () => Array.from({ length: 6 }, (_, i) => jpg(`${i}.jpg`)), 'Choose at most 5 photos.'],
    ['a photo over 10 MB', () => [jpg('big.jpg', 10 * 1024 * 1024 + 1)], 'Each photo must be 10 MB or smaller.'],
    ['a file that is not JPG or PNG', () => [new File(['x'], 'a.gif', { type: 'image/gif' })], 'Only JPG and PNG photos can be added.'],
  ])('%s: a clear message and Add is disabled', async (_label, files, message) => {
    // applyAccept off: a browser's file picker can still be made to pick any
    // file, so the page's own check must hold without the accept filter.
    const user = userEvent.setup({ applyAccept: false });
    const add = vi.spyOn(storeApi, 'addProduct');
    renderPage();
    await openAddForm(user);
    await user.upload(screen.getByLabelText(/^Photos/), files());
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    expect(add).not.toHaveBeenCalled();
  });
});

describe('switching an existing product', () => {
  test('asks first (with the stock), then switches and reloads', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const set = vi.spyOn(storeApi, 'setComingSoon').mockResolvedValue({ product: { ...SHIRT, coming_soon: true } });
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Mark as coming soon' }));
    expect(confirm.mock.calls[0][0]).toBe(
      'Mark "Linen Shirt" as coming soon?\n\nCustomers will see it with a Coming soon label but can\'t buy it until you make it available. Stock stays as it is (S: 2, M: 0).',
    );
    expect(set).toHaveBeenCalledWith('p-shirt', true);
    await waitFor(() => expect(storeApi.getProducts).toHaveBeenCalledTimes(2));
  });

  test('cancelled: nothing is sent', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const set = vi.spyOn(storeApi, 'setComingSoon');
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Mark as coming soon' }));
    expect(set).not.toHaveBeenCalled();
  });

  test('making available with no stock warns that it will show as sold out', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const set = vi.spyOn(storeApi, 'setComingSoon').mockResolvedValue({ product: { ...JACKET, coming_soon: false } });
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Make available now' }));
    expect(confirm.mock.calls[0][0]).toBe(
      'Make "Rain Jacket" available now?\n\nCustomers can buy it straight away. Stock: M: 0.\n\nIt has no stock, so customers will see it as sold out. Set the stock first if it has arrived.',
    );
    expect(set).toHaveBeenCalledWith('p-jacket', false);
  });

  test('in a customer\'s checkout: the server\'s message is shown, nothing else changes', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(storeApi, 'setComingSoon').mockRejectedValue(Object.assign(
      new Error("This item is in a customer's checkout right now. Try again in a few minutes."),
      { status: 409, code: 'PRODUCT_IN_CHECKOUT' },
    ));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Mark as coming soon' }));
    expect(await screen.findByText("This item is in a customer's checkout right now. Try again in a few minutes.")).toBeInTheDocument();
    expect(storeApi.getProducts).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Mark as coming soon' })).toBeInTheDocument();
  });

  test('not ready any more: reloads (the switch disappears) and keeps the message', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(storeApi, 'setComingSoon').mockRejectedValue(Object.assign(
      new Error("Coming soon isn't available yet. Please try again later."), { status: 409, code: 'COMING_SOON_NOT_READY' },
    ));
    // First load: ready. The reload after the refusal: an older backend.
    storeApi.getProducts
      .mockResolvedValueOnce({ products: [SHIRT, JACKET], ...READY })
      .mockResolvedValue({ products: [SHIRT] });
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Mark as coming soon' }));
    expect(await screen.findByText("Coming soon isn't available yet. Please try again later.")).toBeInTheDocument();
    expect(storeApi.getProducts).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark as coming soon' })).toBeNull());
  });
});
