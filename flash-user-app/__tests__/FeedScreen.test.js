/**
 * Feed phase 1, PR 5: the customer Feed.
 *   - switched off: a calm "coming soon" state; no composer anywhere;
 *   - store posts: store name, photos, caption, product chips that open the
 *     real product page (coming soon labelled);
 *   - likes take the server's count; a second tap while one is on its way is
 *     ignored;
 *   - comments: Delete on your own; Report and Block on anyone else's;
 *   - posts: Report;
 *   - switched off while open (503 FEATURE_OFF): back to "coming soon";
 *   - FI-227: a next page from before a refresh is never appended after it.
 */
import React from 'react';
import { Alert, FlatList } from 'react-native';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    feed: {
      getPosts: jest.fn(), likePost: jest.fn(), getComments: jest.fn(), addComment: jest.fn(),
      deletePost: jest.fn(), reportPost: jest.fn(), reportComment: jest.fn(),
      blockCommentAuthor: jest.fn(), deleteComment: jest.fn(),
    },
  },
}));

import api from '../services/api';
import FeedScreen from '../screens/FeedScreen';
import { __resetAlertOnce } from '../services/networkError';

jest.setTimeout(30000);
const WAIT = { timeout: 15000 };

const SHIRT = {
  id: 'prod-shirt', product_name: 'Linen Shirt', price: '450.00', sizes: ['M'], image_url: 'https://x/s.jpg',
  images: ['https://x/s.jpg'], stock: [{ size: 'M', in_stock: true }], sold_out: false, coming_soon: false,
};
const JACKET = { ...SHIRT, id: 'prod-jacket', product_name: 'Denim Jacket', price: '900.00', coming_soon: true, stock: [] };

const post = (id, extra = {}) => ({
  id, user_id: null, user_name: 'Thread Studio', created_at: '2026-12-20T10:00:00Z',
  image_url: 'https://x/a.jpg', photos: ['https://x/a.jpg', 'https://x/b.jpg'],
  caption: `Caption ${id}`, likes_count: 2, comments_count: 1, liked_by_me: false,
  tagged_products: [], store: { id: 'st1', name: 'Thread Studio', logo_url: null },
  products: [SHIRT, JACKET],
  ...extra,
});
const page = (posts, extra = {}) => ({ posts, hasMore: false, feed_enabled: true, ...extra });
const OTHER = { id: 'c1', post_id: 'p1', content: 'Love this', created_at: '2026-12-20T11:00:00Z', user_name: 'Thandi M.', is_mine: false };
const MINE = { id: 'c2', post_id: 'p1', content: 'Mine', created_at: '2026-12-20T11:05:00Z', user_name: 'Sipho D.', is_mine: true };

const err = (message, status, code) => Object.assign(new Error(message), { status, code });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

// Presses a button of the most recent Alert.alert call.
function pressAlert(text) {
  const calls = Alert.alert.mock.calls;
  const buttons = calls[calls.length - 1][2] || [];
  const button = buttons.find((b) => b.text === text);
  if (!button) throw new Error(`No "${text}" in the last alert: ${buttons.map((b) => b.text).join(', ')}`);
  return act(async () => { await button.onPress?.(); });
}

let navigation;
function renderFeed() {
  navigation = { navigate: jest.fn() };
  return render(<FeedScreen navigation={navigation} />);
}

async function openComments(comments = [OTHER, MINE]) {
  api.feed.getComments.mockResolvedValue({ comments });
  renderFeed();
  await screen.findByText('Caption p1', undefined, WAIT);
  fireEvent.press(screen.getByTestId('feed-comments-p1'));
  await screen.findByText('Love this', undefined, WAIT);
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetAlertOnce();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  api.feed.getPosts.mockResolvedValue(page([post('p1')]));
});

describe('switched off, empty, and the old composer', () => {
  test('feed_enabled false: "coming soon", no posts, no composer', async () => {
    api.feed.getPosts.mockResolvedValue({ posts: [], hasMore: false, feed_enabled: false });
    renderFeed();
    expect(await screen.findByTestId('feed-coming-soon', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText('The Flash Feed is coming soon')).toBeTruthy();
    expect(screen.queryByText(/Share your Flash fit/)).toBeNull();
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  test('switched off: scrolling to the end asks for nothing more', async () => {
    api.feed.getPosts.mockResolvedValue({ posts: [], hasMore: false, feed_enabled: false });
    renderFeed();
    await screen.findByTestId('feed-coming-soon', undefined, WAIT);
    await act(async () => { screen.UNSAFE_getByType(FlatList).props.onEndReached(); });
    expect(api.feed.getPosts).toHaveBeenCalledTimes(1);
  });

  test('on, but no posts yet: its own empty state', async () => {
    api.feed.getPosts.mockResolvedValue(page([]));
    renderFeed();
    expect(await screen.findByTestId('feed-empty', undefined, WAIT)).toBeTruthy();
    expect(screen.queryByText(/Be the first to share/)).toBeNull();
  });
});

describe('a store post', () => {
  test('store name, caption, photos with page dots, and product chips', async () => {
    renderFeed();
    expect(await screen.findByText('Caption p1', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText('Thread Studio')).toBeTruthy();
    expect(screen.getByTestId('feed-p1-gallery')).toBeTruthy();
    expect(screen.getByTestId('feed-p1-gallery-dots')).toBeTruthy();
    expect(screen.getByText('Linen Shirt')).toBeTruthy();
    expect(screen.getByText('R450.00')).toBeTruthy();
    expect(screen.getByText('Coming soon')).toBeTruthy();
  });

  test('a product chip opens the real product page in the Shop tab', async () => {
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    fireEvent.press(screen.getByTestId('feed-product-prod-jacket'));
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
    const [tab, params] = navigation.navigate.mock.calls[0];
    expect(tab).toBe('Shop');
    expect(params.screen).toBe('Product');
    expect(params.initial).toBe(false);
    expect(params.params.product).toMatchObject({ id: 'prod-jacket', name: 'Denim Jacket', price: 900, comingSoon: true });
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  test('an older answer with only image_url still shows the photo', async () => {
    api.feed.getPosts.mockResolvedValue(page([post('p1', { photos: undefined, products: undefined })]));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    expect(screen.getByTestId('feed-p1-gallery')).toBeTruthy();
    expect(screen.queryByTestId('feed-p1-gallery-dots')).toBeNull();
  });
});

describe('likes', () => {
  test('the count is the server\'s', async () => {
    api.feed.likePost.mockResolvedValue({ liked: true, likes_count: 7 });
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    await act(async () => { fireEvent.press(screen.getByTestId('feed-like-p1')); });
    expect(await screen.findByText('7', undefined, WAIT)).toBeTruthy();
  });

  test('a second tap while the first is on its way is ignored', async () => {
    const d = deferred();
    api.feed.likePost.mockReturnValue(d.promise);
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    fireEvent.press(screen.getByTestId('feed-like-p1'));
    fireEvent.press(screen.getByTestId('feed-like-p1'));
    expect(api.feed.likePost).toHaveBeenCalledTimes(1);
    await act(async () => { d.resolve({ liked: true, likes_count: 3 }); });
    expect(await screen.findByText('3', undefined, WAIT)).toBeTruthy();
  });

  test('switched off meanwhile (503 FEATURE_OFF): no alert, back to "coming soon"', async () => {
    api.feed.likePost.mockRejectedValue(err("This feature isn't available yet.", 503, 'FEATURE_OFF'));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    api.feed.getPosts.mockResolvedValue({ posts: [], hasMore: false, feed_enabled: false });
    await act(async () => { fireEvent.press(screen.getByTestId('feed-like-p1')); });
    expect(await screen.findByTestId('feed-coming-soon', undefined, WAIT)).toBeTruthy();
    expect(Alert.alert).not.toHaveBeenCalled();
  });
});

describe('comments', () => {
  test('names only, "You" on your own', async () => {
    await openComments();
    expect(screen.getByText('Thandi M.')).toBeTruthy();
    expect(screen.getByText('You')).toBeTruthy();
  });

  test('your own comment: Delete removes it and the count drops', async () => {
    api.feed.deleteComment.mockResolvedValue({ deleted: true });
    await openComments();
    fireEvent.press(screen.getByTestId('comment-menu-c2'));
    expect(Alert.alert.mock.calls[0][0]).toBe('Your comment');
    await pressAlert('Delete');
    expect(api.feed.deleteComment).toHaveBeenCalledWith('c2');
    await waitFor(() => expect(screen.queryByText('Mine')).toBeNull(), WAIT);
    expect(screen.getByTestId('feed-comments-p1').props.accessibilityLabel).toBe('Comments, 0');
  });

  test('someone else\'s comment offers Report and Block, never Delete', async () => {
    await openComments();
    fireEvent.press(screen.getByTestId('comment-menu-c1'));
    const buttons = Alert.alert.mock.calls[0][2].map((b) => b.text);
    expect(buttons).toEqual(['Report comment', 'Block Thandi M.', 'Cancel']);
  });

  test('report a comment: pick a reason, send, thanked', async () => {
    api.feed.reportComment.mockResolvedValue({ reported: true });
    await openComments();
    fireEvent.press(screen.getByTestId('comment-menu-c1'));
    await pressAlert('Report comment');
    expect(await screen.findByText('Report this comment', undefined, WAIT)).toBeTruthy();
    expect(screen.getByTestId('report-send').props.accessibilityState.disabled).toBe(true);
    fireEvent.press(screen.getByTestId('report-reason-harassment'));
    fireEvent.changeText(screen.getByTestId('report-details'), '  keeps posting this  ');
    await act(async () => { fireEvent.press(screen.getByTestId('report-send')); });
    expect(api.feed.reportComment).toHaveBeenCalledWith('c1', 'harassment', 'keeps posting this');
    expect(await screen.findByText('Thanks for telling us', undefined, WAIT)).toBeTruthy();
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    fireEvent.press(screen.getByTestId('report-done'));
    expect(screen.queryByText('Thanks for telling us')).toBeNull();
  });

  test('block: asks first, then the open comments are asked for again', async () => {
    api.feed.blockCommentAuthor.mockResolvedValue({ blocked: true, name: 'Thandi M.' });
    await openComments();
    api.feed.getComments.mockResolvedValue({ comments: [MINE] });
    fireEvent.press(screen.getByTestId('comment-menu-c1'));
    await pressAlert('Block Thandi M.');
    expect(Alert.alert.mock.calls[1][0]).toBe('Block Thandi M.?');
    expect(api.feed.blockCommentAuthor).not.toHaveBeenCalled();
    await pressAlert('Block');
    expect(api.feed.blockCommentAuthor).toHaveBeenCalledWith('c1');
    await waitFor(() => expect(screen.queryByText('Love this')).toBeNull(), WAIT);
    expect(api.feed.getComments).toHaveBeenCalledTimes(2);
    expect(Alert.alert.mock.calls[2][0]).toBe('Blocked');
  });

  test('a refused comment shows the server\'s words', async () => {
    api.feed.addComment.mockRejectedValue(err('Links aren’t allowed in the Feed.', 400, 'NO_LINKS'));
    await openComments();
    fireEvent.changeText(screen.getByTestId('comment-input-p1'), 'www.spam.example');
    await act(async () => { fireEvent.press(screen.getByTestId('comment-send-p1')); });
    expect(Alert.alert.mock.calls[0].slice(0, 2)).toEqual(["Couldn't post your comment", 'Links aren’t allowed in the Feed.']);
    expect(screen.getByTestId('comment-input-p1').props.value).toBe('www.spam.example');
  });

  test('comments that fail to load offer a tap to try again', async () => {
    api.feed.getComments.mockRejectedValueOnce(err('Network request failed', undefined, 'NETWORK'));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    fireEvent.press(screen.getByTestId('feed-comments-p1'));
    expect(await screen.findByTestId('comments-retry-p1', undefined, WAIT)).toBeTruthy();
    api.feed.getComments.mockResolvedValue({ comments: [OTHER] });
    fireEvent.press(screen.getByTestId('comments-retry-p1'));
    expect(await screen.findByText('Love this', undefined, WAIT)).toBeTruthy();
  });
});

describe('reporting a post', () => {
  test('from the post menu, with a reason', async () => {
    api.feed.reportPost.mockResolvedValue({ reported: true });
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    fireEvent.press(screen.getByTestId('post-menu-p1'));
    expect(Alert.alert.mock.calls[0][2].map((b) => b.text)).toEqual(['Report post', 'Cancel']);
    await pressAlert('Report post');
    expect(await screen.findByText('Report this post', undefined, WAIT)).toBeTruthy();
    fireEvent.press(screen.getByTestId('report-reason-scam'));
    await act(async () => { fireEvent.press(screen.getByTestId('report-send')); });
    expect(api.feed.reportPost).toHaveBeenCalledWith('p1', 'scam', '');
  });

  test('already reported: said calmly, the sheet closes', async () => {
    api.feed.reportPost.mockRejectedValue(err("You've already reported this.", 409, 'ALREADY_REPORTED'));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    fireEvent.press(screen.getByTestId('post-menu-p1'));
    await pressAlert('Report post');
    fireEvent.press(await screen.findByTestId('report-reason-spam', undefined, WAIT));
    await act(async () => { fireEvent.press(screen.getByTestId('report-send')); });
    expect(await screen.findByText('Already reported', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText('You’ve already reported this. Flash will review it.')).toBeTruthy();
    expect(screen.queryByText('Report this post')).toBeNull();
    expect(Alert.alert).toHaveBeenCalledTimes(1);
  });

  test('a report that fails keeps the sheet open, with the reason still chosen', async () => {
    api.feed.reportPost.mockRejectedValueOnce(Object.assign(new Error('Network request failed'), { code: 'NETWORK' }));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    fireEvent.press(screen.getByTestId('post-menu-p1'));
    await pressAlert('Report post');
    fireEvent.press(await screen.findByTestId('report-reason-spam', undefined, WAIT));
    await act(async () => { fireEvent.press(screen.getByTestId('report-send')); });
    expect(Alert.alert.mock.calls[1][0]).toBe("Couldn't connect");
    expect(screen.getByText('Report this post')).toBeTruthy();
    api.feed.reportPost.mockResolvedValueOnce({ reported: true });
    await act(async () => { fireEvent.press(screen.getByTestId('report-send')); });
    expect(await screen.findByText('Thanks for telling us', undefined, WAIT)).toBeTruthy();
  });
});

describe('FI-227: pages are never shown twice', () => {
  test('a next page from before a refresh is dropped', async () => {
    const next = deferred();
    api.feed.getPosts
      .mockResolvedValueOnce(page([post('p1')], { hasMore: true }))
      .mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(page([post('p1'), post('p0')], { hasMore: true }));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    const list = () => screen.UNSAFE_getByType(FlatList);
    await act(async () => { list().props.onEndReached(); });
    expect(api.feed.getPosts).toHaveBeenLastCalledWith(2);
    await act(async () => { list().props.refreshControl.props.onRefresh(); });
    expect(await screen.findByText('Caption p0', undefined, WAIT)).toBeTruthy();
    await act(async () => { next.resolve(page([post('p2')])); });
    expect(screen.queryByText('Caption p2')).toBeNull();
    expect(screen.getAllByText('Caption p1')).toHaveLength(1);
  });

  test('a post already shown is not added again by the next page', async () => {
    api.feed.getPosts
      .mockResolvedValueOnce(page([post('p1')], { hasMore: true }))
      .mockResolvedValueOnce(page([post('p1'), post('p2')]));
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    await act(async () => { screen.UNSAFE_getByType(FlatList).props.onEndReached(); });
    expect(await screen.findByText('Caption p2', undefined, WAIT)).toBeTruthy();
    expect(screen.getAllByText('Caption p1')).toHaveLength(1);
  });

  test('no next page is asked for while a refresh is on its way', async () => {
    const refresh = deferred();
    api.feed.getPosts
      .mockResolvedValueOnce(page([post('p1')], { hasMore: true }))
      .mockReturnValueOnce(refresh.promise);
    renderFeed();
    await screen.findByText('Caption p1', undefined, WAIT);
    const list = () => screen.UNSAFE_getByType(FlatList);
    await act(async () => { list().props.refreshControl.props.onRefresh(); });
    await act(async () => { list().props.onEndReached(); });
    expect(api.feed.getPosts).toHaveBeenCalledTimes(2);
    await act(async () => { refresh.resolve(page([post('p1')])); });
  });
});
