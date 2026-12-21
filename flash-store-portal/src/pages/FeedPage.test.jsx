import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import FeedPage from './FeedPage';
import { storeApi } from '../services/api';
import { StoreAuthProvider } from '../context/StoreAuthContext';
import { getNavForRole } from '../utils/roleNav';

/**
 * src/pages/FeedPage.test.jsx
 *
 * Feed phase 1, PR 4: the store portal's Feed page.
 *   - the banner says whether customers can see the Feed yet (feed_live);
 *   - a post is created with its first photo, the rest are added after;
 *     photos, captions and product tags are checked before anything is sent;
 *   - edits send only what changed; photo changes send the whole new order
 *     plus the order the page loaded;
 *   - a post Flash removed says so and can only be deleted;
 *   - only owner and store_manager get the Feed link.
 */

const A = 'https://cdn.test/a.jpg';
const B = 'https://cdn.test/b.jpg';
const C = 'https://cdn.test/c.jpg';

const SHIRT = { id: 'p-shirt', product_name: 'Linen Shirt', price: '450.00', is_active: true, coming_soon: false };
const JACKET = { id: 'p-jacket', product_name: 'Denim Jacket', price: '900.00', is_active: true, coming_soon: true };
const OLD = { id: 'p-old', product_name: 'Old Cap', price: '100.00', is_active: false, coming_soon: false };

const POST = {
  id: 'post-1', caption: 'New in this week', photos: [A, B, C], image_url: A,
  likes_count: 3, comments_count: 1, removed_by_admin: false,
  created_at: '2026-12-20T10:00:00Z', updated_at: '2026-12-20T10:00:00Z',
  products: [{ ...SHIRT, image_url: null }],
};
const REMOVED = {
  ...POST, id: 'post-2', caption: 'Removed one', photos: [A], products: [], removed_by_admin: true,
};

function renderPage() {
  return render(
    <MemoryRouter>
      <StoreAuthProvider>
        <FeedPage />
      </StoreAuthProvider>
    </MemoryRouter>,
  );
}

const jpg = (name, size) => {
  const file = new File(['x'], name, { type: 'image/jpeg' });
  if (size) Object.defineProperty(file, 'size', { value: size });
  return file;
};

function listOf(posts, extra = {}) {
  return { posts, page: 1, hasMore: false, feed_live: false, ...extra };
}

async function openNewForm(user) {
  await screen.findByRole('heading', { name: /Your posts/ });
  await user.click(screen.getByRole('button', { name: 'New post' }));
  return screen.getByRole('form', { name: 'New post' });
}

function card(text) {
  return screen.getByText(text).closest('article');
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(storeApi, 'getFeedPosts').mockResolvedValue(listOf([POST]));
  vi.spyOn(storeApi, 'getProducts').mockResolvedValue({ products: [SHIRT, JACKET, OLD] });
});

describe('the list', () => {
  test('the Feed is not live: the banner says customers can\'t see posts yet', async () => {
    renderPage();
    expect(await screen.findByText(/The Feed isn.t live yet\./)).toBeInTheDocument();
    expect(screen.queryByText(/The Feed is live\./)).toBeNull();
  });

  test('the Feed is live: the banner says so', async () => {
    storeApi.getFeedPosts.mockResolvedValue(listOf([POST], { feed_live: true }));
    renderPage();
    expect(await screen.findByText(/The Feed is live\./)).toBeInTheDocument();
    expect(screen.queryByText(/isn.t live yet/)).toBeNull();
  });

  test('a post shows its caption, counts and tagged products', async () => {
    renderPage();
    const post = (await screen.findByText('New in this week')).closest('article');
    expect(within(post).getByText(/3 photos · 3 likes · 1 comment/)).toBeInTheDocument();
    expect(within(post).getByRole('list', { name: 'Tagged products' })).toHaveTextContent('Linen Shirt · R450.00');
    expect(within(post).getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(within(post).getByRole('button', { name: 'Photos (3/5)' })).toBeInTheDocument();
  });

  test('a tagged product that was deactivated is marked', async () => {
    storeApi.getFeedPosts.mockResolvedValue(listOf([{ ...POST, products: [{ ...OLD }] }]));
    renderPage();
    expect(await screen.findByText(/deactivated, customers don.t see it/)).toBeInTheDocument();
  });

  test('a post Flash removed says so and can only be deleted', async () => {
    storeApi.getFeedPosts.mockResolvedValue(listOf([REMOVED]));
    renderPage();
    await screen.findByText('Removed one');
    const post = card('Removed one');
    expect(within(post).getByText('Removed by Flash')).toBeInTheDocument();
    expect(within(post).getByText(/customers no longer see it and it can.t be changed/)).toBeInTheDocument();
    expect(within(post).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(post).queryByRole('button', { name: /Photos/ })).toBeNull();
    expect(within(post).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  test('no posts yet: a friendly empty state', async () => {
    storeApi.getFeedPosts.mockResolvedValue(listOf([]));
    renderPage();
    expect(await screen.findByText(/No posts yet\./)).toBeInTheDocument();
  });

  test('a role without Feed access sees that, not an empty list', async () => {
    storeApi.getFeedPosts.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    renderPage();
    expect(await screen.findByText("Your role doesn't have Feed access.")).toBeInTheDocument();
    expect(screen.queryByText(/No posts yet/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'New post' })).toBeNull();
  });

  test('Load more fetches the next page and keeps the first', async () => {
    const user = userEvent.setup();
    const second = { ...POST, id: 'post-9', caption: 'Older post' };
    storeApi.getFeedPosts.mockImplementation(async (page) => (
      page === 1 ? listOf([POST], { hasMore: true }) : listOf([second], { page: 2 })
    ));
    renderPage();
    await screen.findByText('New in this week');
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Older post')).toBeInTheDocument();
    expect(screen.getByText('New in this week')).toBeInTheDocument();
    expect(storeApi.getFeedPosts).toHaveBeenCalledWith(2);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});

describe('a new post', () => {
  test('first photo with the post, the rest after; caption and products sent', async () => {
    const user = userEvent.setup();
    const calls = [];
    vi.spyOn(storeApi, 'createFeedPost').mockImplementation(async (fd) => {
      calls.push(['create', fd.get('image').name, fd.get('caption'), fd.get('product_ids')]);
      return { post: { id: 'post-new' } };
    });
    vi.spyOn(storeApi, 'addFeedPhoto').mockImplementation(async (id, fd) => {
      calls.push(['photo', id, fd.get('image').name]);
      return {};
    });
    renderPage();
    const form = await openNewForm(user);
    await user.upload(within(form).getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg')]);
    await user.type(within(form).getByLabelText(/^Caption/), '  Summer drop  ');
    await user.click(within(form).getByRole('checkbox', { name: /Denim Jacket/ }));
    await user.click(within(form).getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      ['create', '1.jpg', 'Summer drop', JSON.stringify(['p-jacket'])],
      ['photo', 'post-new', '2.jpg'],
    ]);
    await waitFor(() => expect(storeApi.getFeedPosts).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('form', { name: 'New post' })).toBeNull();
  });

  test('no caption and no products: neither is sent', async () => {
    const user = userEvent.setup();
    const create = vi.spyOn(storeApi, 'createFeedPost').mockResolvedValue({ post: { id: 'post-new' } });
    renderPage();
    const form = await openNewForm(user);
    await user.upload(within(form).getByLabelText(/^Photos/), [jpg('1.jpg')]);
    await user.click(within(form).getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const fd = create.mock.calls[0][0];
    expect(fd.has('caption')).toBe(false);
    expect(fd.has('product_ids')).toBe(false);
  });

  test('no photo: told to choose one, nothing sent', async () => {
    const user = userEvent.setup();
    const create = vi.spyOn(storeApi, 'createFeedPost');
    renderPage();
    const form = await openNewForm(user);
    await user.click(within(form).getByRole('button', { name: 'Post' }));
    expect(within(form).getByText('Choose at least one photo.')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  test.each([
    ['six photos', () => Array.from({ length: 6 }, (_, i) => jpg(`${i}.jpg`)), 'Choose at most 5 photos.'],
    ['a photo over 10 MB', () => [jpg('big.jpg', 10 * 1024 * 1024 + 1)], 'Each photo must be 10 MB or smaller.'],
    ['a file that is not JPG or PNG', () => [new File(['x'], 'a.gif', { type: 'image/gif' })], 'Only JPG and PNG photos can be added.'],
  ])('%s: a clear message and Post is disabled', async (_label, files, message) => {
    const user = userEvent.setup({ applyAccept: false });
    const create = vi.spyOn(storeApi, 'createFeedPost');
    renderPage();
    const form = await openNewForm(user);
    await user.upload(within(form).getByLabelText(/^Photos/), files());
    expect(within(form).getByText(message)).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Post' })).toBeDisabled();
    expect(create).not.toHaveBeenCalled();
  });

  test('at most 6 products: the rest can\'t be ticked; deactivated ones aren\'t offered', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 7 }, (_, i) => ({
      id: `p-${i}`, product_name: `Item ${i}`, price: '10.00', is_active: true, coming_soon: false,
    }));
    storeApi.getProducts.mockResolvedValue({ products: [...many, OLD] });
    renderPage();
    const form = await openNewForm(user);
    await waitFor(() => expect(within(form).getAllByRole('checkbox')).toHaveLength(7));
    for (let i = 0; i < 6; i += 1) {
      await user.click(within(form).getByRole('checkbox', { name: new RegExp(`Item ${i}`) }));
    }
    expect(within(form).getByRole('checkbox', { name: /Item 6/ })).toBeDisabled();
    expect(within(form).getByText(/6 chosen/)).toBeInTheDocument();
    expect(within(form).queryByRole('checkbox', { name: /Old Cap/ })).toBeNull();
  });

  test('a coming-soon product is labelled', async () => {
    const user = userEvent.setup();
    renderPage();
    const form = await openNewForm(user);
    const jacket = await within(form).findByRole('checkbox', { name: /Denim Jacket/ });
    expect(jacket.closest('label')).toHaveTextContent('Coming soon');
  });

  test('products can\'t be loaded: a message, and posting still works without them', async () => {
    const user = userEvent.setup();
    storeApi.getProducts.mockRejectedValue(new Error('down'));
    const create = vi.spyOn(storeApi, 'createFeedPost').mockResolvedValue({ post: { id: 'post-new' } });
    renderPage();
    const form = await openNewForm(user);
    expect(await within(form).findByText(/products couldn.t be loaded/)).toBeInTheDocument();
    await user.upload(within(form).getByLabelText(/^Photos/), [jpg('1.jpg')]);
    await user.click(within(form).getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  test('the backend refuses the caption: its message is shown and the form stays', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'createFeedPost').mockRejectedValue(Object.assign(
      new Error('Links aren’t allowed in the Feed.'), { status: 400, code: 'NO_LINKS' },
    ));
    const photo = vi.spyOn(storeApi, 'addFeedPhoto');
    renderPage();
    const form = await openNewForm(user);
    await user.upload(within(form).getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg')]);
    await user.type(within(form).getByLabelText(/^Caption/), 'see www.example.com');
    await user.click(within(form).getByRole('button', { name: 'Post' }));
    expect(await screen.findByText('Links aren’t allowed in the Feed.')).toBeInTheDocument();
    expect(photo).not.toHaveBeenCalled();
    expect(within(form).getByLabelText(/^Caption/)).toHaveValue('see www.example.com');
    expect(within(form).getByRole('button', { name: 'Post' })).toBeEnabled();
  });

  test('a later photo fails: the post stays and the owner is told what to do', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'createFeedPost').mockResolvedValue({ post: { id: 'post-new' } });
    vi.spyOn(storeApi, 'addFeedPhoto').mockRejectedValue(new Error('Request failed'));
    renderPage();
    const form = await openNewForm(user);
    await user.upload(within(form).getByLabelText(/^Photos/), [jpg('1.jpg'), jpg('2.jpg'), jpg('3.jpg')]);
    await user.click(within(form).getByRole('button', { name: 'Post' }));
    expect(await screen.findByText(
      "Post created. 2 of 3 photos didn't upload: Request failed. Add them under Photos.",
    )).toBeInTheDocument();
  });
});

describe('editing', () => {
  test('only the caption changed: only the caption is sent', async () => {
    const user = userEvent.setup();
    const update = vi.spyOn(storeApi, 'updateFeedPost').mockResolvedValue({ post: POST });
    renderPage();
    await screen.findByText('New in this week');
    await user.click(within(card('New in this week')).getByRole('button', { name: 'Edit' }));
    const form = screen.getByRole('form', { name: 'Edit post' });
    const caption = within(form).getByLabelText(/^Caption/);
    await user.clear(caption);
    await user.type(caption, 'Back in stock');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('post-1', { caption: 'Back in stock' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit post' })).toBeNull());
  });

  test('products changed: only the new product list is sent', async () => {
    const user = userEvent.setup();
    const update = vi.spyOn(storeApi, 'updateFeedPost').mockResolvedValue({ post: POST });
    renderPage();
    await screen.findByText('New in this week');
    await user.click(within(card('New in this week')).getByRole('button', { name: 'Edit' }));
    const form = screen.getByRole('form', { name: 'Edit post' });
    expect(within(form).getByRole('checkbox', { name: /Linen Shirt/ })).toBeChecked();
    await user.click(within(form).getByRole('checkbox', { name: /Linen Shirt/ }));
    await user.click(within(form).getByRole('checkbox', { name: /Denim Jacket/ }));
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('post-1', { product_ids: ['p-jacket'] }));
  });

  test('nothing changed: nothing is sent', async () => {
    const user = userEvent.setup();
    const update = vi.spyOn(storeApi, 'updateFeedPost');
    renderPage();
    await screen.findByText('New in this week');
    await user.click(within(card('New in this week')).getByRole('button', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByRole('form', { name: 'Edit post' })).toBeNull();
  });

  test('a deactivated tagged product is listed so it can be unticked', async () => {
    const user = userEvent.setup();
    storeApi.getFeedPosts.mockResolvedValue(listOf([{ ...POST, products: [{ ...OLD }] }]));
    const update = vi.spyOn(storeApi, 'updateFeedPost').mockResolvedValue({ post: POST });
    renderPage();
    await screen.findByText('New in this week');
    await user.click(within(card('New in this week')).getByRole('button', { name: 'Edit' }));
    const form = screen.getByRole('form', { name: 'Edit post' });
    const old = within(form).getByRole('checkbox', { name: /Old Cap/ });
    expect(old).toBeChecked();
    expect(old.closest('label')).toHaveTextContent('untick it to save');
    await user.click(old);
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('post-1', { product_ids: [] }));
  });

  test('Flash removed it meanwhile (409): the list reloads and the message is shown', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'updateFeedPost').mockRejectedValue(Object.assign(
      new Error('Flash removed this post, so it can\'t be changed. You can delete it.'),
      { status: 409, code: 'POST_REMOVED' },
    ));
    renderPage();
    await screen.findByText('New in this week');
    await user.click(within(card('New in this week')).getByRole('button', { name: 'Edit' }));
    await user.type(screen.getByLabelText(/^Caption/), '!');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Flash removed this post, so it can\'t be changed. You can delete it.')).toBeInTheDocument();
    expect(storeApi.getFeedPosts).toHaveBeenCalledTimes(2);
  });
});

describe('photos', () => {
  async function openPhotos(user) {
    renderPage();
    await screen.findByText('New in this week');
    await user.click(screen.getByRole('button', { name: 'Photos (3/5)' }));
    return screen.getByLabelText('Photos of this post');
  }

  test('shown in order, the first marked as the cover', async () => {
    const user = userEvent.setup();
    const manager = await openPhotos(user);
    expect(within(manager).getAllByRole('img').map((i) => i.getAttribute('src'))).toEqual([A, B, C]);
    expect(within(manager).getByText('Cover')).toBeInTheDocument();
  });

  test('moving a photo sends the new order and the order the page loaded', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(storeApi, 'updateFeedPhotos').mockResolvedValue({ post: POST });
    const manager = await openPhotos(user);
    await user.click(within(manager).getByRole('button', { name: 'Move photo 2 left' }));
    expect(spy).toHaveBeenCalledWith('post-1', [B, A, C], [A, B, C]);
    await waitFor(() => expect(storeApi.getFeedPosts).toHaveBeenCalledTimes(2));
  });

  test('removing a photo sends the order without it', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(storeApi, 'updateFeedPhotos').mockResolvedValue({ post: POST });
    const manager = await openPhotos(user);
    await user.click(within(manager).getByRole('button', { name: 'Remove photo 3' }));
    expect(spy).toHaveBeenCalledWith('post-1', [A, B], [A, B, C]);
  });

  test('the last photo can\'t be removed', async () => {
    const user = userEvent.setup();
    storeApi.getFeedPosts.mockResolvedValue(listOf([{ ...POST, photos: [A] }]));
    renderPage();
    await screen.findByText('New in this week');
    await user.click(screen.getByRole('button', { name: 'Photos (1/5)' }));
    expect(screen.getByRole('button', { name: 'Remove photo 1' })).toBeDisabled();
  });

  test('adding a photo sends it to the post', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(storeApi, 'addFeedPhoto').mockResolvedValue({ post: POST });
    await openPhotos(user);
    await user.upload(screen.getByTestId('post-photo-input'), jpg('d.jpg'));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0][0]).toBe('post-1');
    expect(spy.mock.calls[0][1].get('image').name).toBe('d.jpg');
  });

  test('a wrong file is refused before upload', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const spy = vi.spyOn(storeApi, 'addFeedPhoto');
    await openPhotos(user);
    await user.upload(screen.getByTestId('post-photo-input'), new File(['x'], 'a.gif', { type: 'image/gif' }));
    expect(screen.getByText('Only JPG and PNG photos can be added.')).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  test('five photos: Add photo is disabled', async () => {
    const user = userEvent.setup();
    storeApi.getFeedPosts.mockResolvedValue(listOf([{ ...POST, photos: [A, B, C, 'd', 'e'] }]));
    renderPage();
    await screen.findByText('New in this week');
    await user.click(screen.getByRole('button', { name: 'Photos (5/5)' }));
    expect(screen.getByRole('button', { name: '5 photos (the most allowed)' })).toBeDisabled();
  });

  test('changed in another tab (409): reloads and says so', async () => {
    const user = userEvent.setup();
    vi.spyOn(storeApi, 'updateFeedPhotos').mockRejectedValue(Object.assign(
      new Error('The photos changed. Please reload and try again.'), { status: 409, code: 'PHOTOS_CHANGED' },
    ));
    const manager = await openPhotos(user);
    await user.click(within(manager).getByRole('button', { name: 'Remove photo 1' }));
    expect(await screen.findByText('The photos changed. Please reload and try again.')).toBeInTheDocument();
    expect(storeApi.getFeedPosts).toHaveBeenCalledTimes(2);
  });
});

describe('deleting', () => {
  test('asks first; cancelling sends nothing', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const del = vi.spyOn(storeApi, 'deleteFeedPost');
    renderPage();
    await screen.findByText('New in this week');
    await user.click(within(card('New in this week')).getByRole('button', { name: 'Delete' }));
    expect(confirm.mock.calls[0][0]).toMatch(/^Delete this post\?/);
    expect(del).not.toHaveBeenCalled();
  });

  test('confirmed: deletes and reloads (a removed post can be deleted too)', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    storeApi.getFeedPosts.mockResolvedValueOnce(listOf([REMOVED])).mockResolvedValueOnce(listOf([]));
    const del = vi.spyOn(storeApi, 'deleteFeedPost').mockResolvedValue({ deleted: true });
    renderPage();
    await screen.findByText('Removed one');
    await user.click(within(card('Removed one')).getByRole('button', { name: 'Delete' }));
    expect(del).toHaveBeenCalledWith('post-2');
    expect(await screen.findByText(/No posts yet\./)).toBeInTheDocument();
  });
});

describe('navigation', () => {
  test('owner and store manager get the Feed link; other roles do not', () => {
    const hasFeed = (role) => getNavForRole(role).some((item) => item.path === '/feed');
    expect(hasFeed('owner')).toBe(true);
    expect(hasFeed('store_manager')).toBe(true);
    expect(['inventory_staff', 'sales_staff', 'finance', 'marketing'].some(hasFeed)).toBe(false);
  });
});
