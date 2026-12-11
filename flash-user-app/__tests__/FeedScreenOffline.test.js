/**
 * G1: the Feed offline shows a calm "Try again" state, never an alert, and a
 * failed next page does not loop or stack alerts.
 */
import React from 'react';
import { Alert, FlatList } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
jest.mock('../context/FlashContext', () => ({ useFlash: () => ({ user: { id: 'u1' } }) }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { feed: { getPosts: jest.fn(), likePost: jest.fn(), getComments: jest.fn(), addComment: jest.fn(), deletePost: jest.fn() } },
}));

import api from '../services/api';
import FeedScreen from '../screens/FeedScreen';
import { __resetAlertOnce } from '../services/networkError';

jest.setTimeout(30000);
const WAIT = { timeout: 15000 };

const offline = () => Object.assign(new Error('Network request failed'), { code: 'NETWORK' });
const post = (id) => ({
  id, user_id: 'other', user_name: 'Ama', created_at: '2026-12-01T10:00:00Z',
  image_url: 'https://x/p.jpg', caption: 'Hi', likes_count: 0, comments_count: 0,
  liked_by_me: false, tagged_products: [],
});

beforeEach(() => {
  jest.clearAllMocks();
  __resetAlertOnce();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

test('first load offline: a Try again state and no alert; Try again loads the posts', async () => {
  api.feed.getPosts
    .mockRejectedValueOnce(offline())
    .mockResolvedValueOnce({ posts: [post('p1')], hasMore: false });

  render(<FeedScreen navigation={{ navigate: jest.fn() }} />);

  expect(await screen.findByTestId('feed-error', undefined, WAIT)).toBeTruthy();
  expect(Alert.alert).not.toHaveBeenCalled();

  fireEvent.press(screen.getByTestId('feed-error-retry'));
  expect(await screen.findByText('Hi', undefined, WAIT)).toBeTruthy();
  expect(screen.queryByTestId('feed-error')).toBeNull();
  expect(api.feed.getPosts).toHaveBeenCalledTimes(2);
});

test('a failed next page: no loop, no alert, and a tap to try again', async () => {
  api.feed.getPosts
    .mockResolvedValueOnce({ posts: [post('p1')], hasMore: true })
    .mockRejectedValueOnce(offline())
    .mockResolvedValueOnce({ posts: [post('p2')], hasMore: false });

  render(<FeedScreen navigation={{ navigate: jest.fn() }} />);
  await screen.findByText('Hi', undefined, WAIT);

  const list = screen.UNSAFE_getByType(FlatList);
  await act(async () => { list.props.onEndReached(); });
  expect(await screen.findByTestId('feed-more-retry', undefined, WAIT)).toBeTruthy();

  // Reaching the end again (as FlatList does repeatedly) asks nothing more.
  await act(async () => { list.props.onEndReached(); list.props.onEndReached(); });
  expect(api.feed.getPosts).toHaveBeenCalledTimes(2);
  expect(Alert.alert).not.toHaveBeenCalled();

  fireEvent.press(screen.getByTestId('feed-more-retry'));
  await act(async () => {});
  expect(api.feed.getPosts).toHaveBeenCalledTimes(3);
  expect(api.feed.getPosts).toHaveBeenLastCalledWith(2);
  expect(screen.queryByTestId('feed-more-retry')).toBeNull();
});
