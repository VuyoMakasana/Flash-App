'use strict';
/**
 * tests/unit/feedController.test.js
 *
 * Feed hotfix (0), before Feed phase 1:
 *   FI-296  customers can't create Feed posts (403, nothing is written);
 *   FI-297  GET /api/feed returns at most 20 posts per page, whatever
 *           ?limit= says, and bad paging values fall back to the defaults.
 * Feed phase 1 (PR 2): GET /api/feed answers an empty page with
 * feed_enabled: false while the Feed is off for this customer.
 */

jest.mock('../../src/config/database');
jest.mock('../../src/models/Feed', () => ({
  getFeed: jest.fn(),
  createPost: jest.fn(),
}));
jest.mock('../../src/services/feedAccess', () => ({ canUseFeed: jest.fn() }));

const Feed = require('../../src/models/Feed');
const { canUseFeed } = require('../../src/services/feedAccess');
const FeedController = require('../../src/controllers/feedController');

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}
const mockReq = (o = {}) => ({ userId: USER_ID, params: {}, body: {}, query: {}, ...o });

beforeEach(() => {
  jest.clearAllMocks();
  Feed.getFeed.mockResolvedValue({ posts: [], page: 1, hasMore: false });
  canUseFeed.mockResolvedValue(true);
});

describe('createPost (FI-296)', () => {
  test('is refused with 403 and writes nothing, even with a full valid body', async () => {
    const res = mockRes();
    await FeedController.createPost(mockReq({
      body: {
        image_url: 'https://example.com/anything.jpg',
        caption: 'hello',
        tagged_products: [{ product_id: 'p1', product_name: 'Shirt', price: 100 }],
      },
    }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "Posting to the Feed isn't available yet.",
      code: 'FEED_POSTING_OFF',
    });
    expect(Feed.createPost).not.toHaveBeenCalled();
  });

  test('is refused with an empty body too (no 400 that hints at what to send)', async () => {
    const res = mockRes();
    await FeedController.createPost(mockReq(), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(Feed.createPost).not.toHaveBeenCalled();
  });
});

describe('getFeed paging (FI-297)', () => {
  const callWith = async (query) => {
    const res = mockRes();
    await FeedController.getFeed(mockReq({ query }), res);
    return res;
  };

  test('defaults: page 1, 20 per page (what the apps get today with ?page only)', async () => {
    await callWith({});
    expect(Feed.getFeed).toHaveBeenCalledWith(USER_ID, 1, 20);
  });

  test('passes the page the app asks for', async () => {
    await callWith({ page: '3' });
    expect(Feed.getFeed).toHaveBeenCalledWith(USER_ID, 3, 20);
  });

  test('a huge limit is capped at 20', async () => {
    await callWith({ limit: '100000' });
    expect(Feed.getFeed).toHaveBeenCalledWith(USER_ID, 1, 20);
  });

  test('a smaller valid limit is kept', async () => {
    await callWith({ limit: '5' });
    expect(Feed.getFeed).toHaveBeenCalledWith(USER_ID, 1, 5);
  });

  test.each([
    ['0'], ['-5'], ['abc'], ['2.5'], [''], [['3', '4']],
  ])('a bad limit (%p) falls back to 20', async (limit) => {
    await callWith({ limit });
    expect(Feed.getFeed).toHaveBeenCalledWith(USER_ID, 1, 20);
  });

  test.each([
    ['0'], ['-1'], ['abc'], ['1.5'], [''], [['2', '3']],
  ])('a bad page (%p) falls back to 1', async (page) => {
    await callWith({ page });
    expect(Feed.getFeed).toHaveBeenCalledWith(USER_ID, 1, 20);
  });

  test('returns the model result, with feed_enabled: true', async () => {
    const result = { posts: [{ id: 'p1' }], page: 2, hasMore: true };
    Feed.getFeed.mockResolvedValue(result);
    const res = await callWith({ page: '2' });
    expect(res.json).toHaveBeenCalledWith({ ...result, feed_enabled: true });
  });

  test('while the Feed is off for this customer: an empty page, and no posts are read', async () => {
    canUseFeed.mockResolvedValue(false);
    const res = await callWith({ page: '2' });
    expect(canUseFeed).toHaveBeenCalledWith(USER_ID);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ posts: [], page: 2, hasMore: false, feed_enabled: false });
    expect(Feed.getFeed).not.toHaveBeenCalled();
  });

  test('a database error is a 500 with the existing message', async () => {
    Feed.getFeed.mockRejectedValue(new Error('boom'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callWith({});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to fetch feed' });
    spy.mockRestore();
  });
});
