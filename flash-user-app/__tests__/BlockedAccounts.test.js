/**
 * Feed phase 1, decision 7: Profile > Blocked accounts, with Unblock; and the
 * Feed's small helpers (services/feed.js).
 */
import React from 'react';
import { Alert } from 'react-native';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@react-navigation/native', () => ({ useFocusEffect: jest.fn() }));
jest.mock('../services/api', () => ({
  __esModule: true,
  default: { feed: { listBlocks: jest.fn(), unblock: jest.fn() } },
}));

import api from '../services/api';
import BlockedAccountsScreen from '../screens/BlockedAccountsScreen';
import { __resetAlertOnce } from '../services/networkError';
import { REPORT_REASONS, isFeedOff, appendPosts, postPhotos, postAuthor } from '../services/feed';

jest.setTimeout(30000);
const WAIT = { timeout: 15000 };

const THANDI = { id: 'b1', name: 'Thandi M.', created_at: '2026-12-20T10:00:00Z' };
const SIPHO = { id: 'b2', name: 'Sipho D.', created_at: '2026-12-19T10:00:00Z' };

function pressAlert(text) {
  const calls = Alert.alert.mock.calls;
  const button = (calls[calls.length - 1][2] || []).find((b) => b.text === text);
  return act(async () => { await button.onPress?.(); });
}

beforeEach(() => {
  jest.clearAllMocks();
  __resetAlertOnce();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

describe('Blocked accounts', () => {
  test('lists the people blocked, by "First L." name', async () => {
    api.feed.listBlocks.mockResolvedValue({ blocks: [THANDI, SIPHO] });
    render(<BlockedAccountsScreen />);
    expect(await screen.findByText('Thandi M.', undefined, WAIT)).toBeTruthy();
    expect(screen.getByText('Sipho D.')).toBeTruthy();
  });

  test('Unblock asks first, then removes the row', async () => {
    api.feed.listBlocks.mockResolvedValue({ blocks: [THANDI, SIPHO] });
    api.feed.unblock.mockResolvedValue({ unblocked: true });
    render(<BlockedAccountsScreen />);
    await screen.findByText('Thandi M.', undefined, WAIT);
    fireEvent.press(screen.getByTestId('unblock-b1'));
    expect(Alert.alert.mock.calls[0][0]).toBe('Unblock Thandi M.?');
    expect(api.feed.unblock).not.toHaveBeenCalled();
    await pressAlert('Unblock');
    expect(api.feed.unblock).toHaveBeenCalledWith('b1');
    await waitFor(() => expect(screen.queryByText('Thandi M.')).toBeNull(), WAIT);
    expect(screen.getByText('Sipho D.')).toBeTruthy();
  });

  test('already unblocked elsewhere (404): the list reloads, no alert', async () => {
    api.feed.listBlocks.mockResolvedValueOnce({ blocks: [THANDI] }).mockResolvedValueOnce({ blocks: [] });
    api.feed.unblock.mockRejectedValue(Object.assign(new Error('Block not found'), { status: 404 }));
    render(<BlockedAccountsScreen />);
    await screen.findByText('Thandi M.', undefined, WAIT);
    fireEvent.press(screen.getByTestId('unblock-b1'));
    await pressAlert('Unblock');
    expect(await screen.findByTestId('blocks-empty', undefined, WAIT)).toBeTruthy();
    expect(Alert.alert).toHaveBeenCalledTimes(1);
  });

  test('nobody blocked: a friendly empty state', async () => {
    api.feed.listBlocks.mockResolvedValue({ blocks: [] });
    render(<BlockedAccountsScreen />);
    expect(await screen.findByText('You haven’t blocked anyone', undefined, WAIT)).toBeTruthy();
  });

  test('offline: a Try again state, no alert', async () => {
    api.feed.listBlocks
      .mockRejectedValueOnce(Object.assign(new Error('Network request failed'), { code: 'NETWORK' }))
      .mockResolvedValueOnce({ blocks: [THANDI] });
    render(<BlockedAccountsScreen />);
    expect(await screen.findByTestId('blocks-error', undefined, WAIT)).toBeTruthy();
    expect(Alert.alert).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('blocks-error-retry'));
    expect(await screen.findByText('Thandi M.', undefined, WAIT)).toBeTruthy();
  });
});

describe('services/feed', () => {
  test('the five approved report reasons, in order', () => {
    expect(REPORT_REASONS.map((r) => r.value)).toEqual(['spam', 'offensive', 'harassment', 'scam', 'other']);
  });

  test('isFeedOff: only 503 FEATURE_OFF', () => {
    expect(isFeedOff({ status: 503, code: 'FEATURE_OFF' })).toBe(true);
    expect(isFeedOff({ status: 503, code: 'OTHER' })).toBe(false);
    expect(isFeedOff({ status: 400, code: 'FEATURE_OFF' })).toBe(false);
    expect(isFeedOff(null)).toBe(false);
  });

  test('appendPosts never repeats a post, even within one page', () => {
    const a = { id: 'a' };
    const b = { id: 'b' };
    expect(appendPosts([a], [a, b, b]).map((p) => p.id)).toEqual(['a', 'b']);
    expect(appendPosts([a], undefined)).toEqual([a]);
  });

  test('postPhotos and postAuthor fall back for older answers', () => {
    expect(postPhotos({ photos: ['x', 'y'], image_url: 'x' })).toEqual(['x', 'y']);
    expect(postPhotos({ image_url: 'x' })).toEqual(['x']);
    expect(postPhotos({})).toEqual([]);
    expect(postAuthor({ store: { name: 'Thread' }, user_name: 'Old' })).toBe('Thread');
    expect(postAuthor({ user_name: 'Old' })).toBe('Old');
  });
});
