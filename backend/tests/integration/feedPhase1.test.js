'use strict';
/**
 * tests/integration/feedPhase1.test.js
 *
 * Feed phase 1, PR 2 (founder decisions 1-11, 2026-12-20) against a REAL local
 * Postgres with v50 applied, through the real Express app over HTTP: real
 * signed customer and store tokens, the real auth chain, real routers.
 *
 *   SWITCH   the `feed` switch is off (v50's seed): GET /api/feed is an empty
 *            page with feed_enabled: false and every other Feed action is 503
 *            FEATURE_OFF, except for the preview list (FEED_PREVIEW_USER_IDS).
 *            FEATURE_FEED=off shuts out the preview list too. Blocked
 *            accounts always work.
 *   STORE    owner and store_manager post (decision 1); other roles 403.
 *            Only the store's own active products (coming soon allowed), at
 *            most 6, each once; checked BEFORE the photo is uploaded. At most
 *            5 photos; a stale reorder is 409. Another store's post is a 404.
 *            A post Flash removed can be deleted, not changed. Every write is
 *            logged (StoreAction).
 *   CUSTOMER old-app fields keep their meaning (user_name is the store name,
 *            tagged_products are buyable products only); posts of a store
 *            that isn't live, deleted posts and old customer posts are never
 *            shown.
 *   LIKES    concurrent likes never error and the count always matches the
 *            likes (FI-298).
 *   COMMENTS checked text (no links, blocked words), shown as "First L."
 *            with no user ids (decision 2), only on visible posts (FI-299),
 *            counted after deletes, limited to 10 a minute.
 *   REPORTS  one per person per post/comment (409), not your own comment,
 *            both admins emailed with no reporter details (decisions 5, 8).
 *   BLOCKS   block a comment's author: comments hidden both ways; listed in
 *            Blocked accounts with no ids; unblock (decision 7).
 *
 * Storage, email, push and the audit log are mocked; no network call is made.
 * Every row is tagged and deleted in afterAll, and the feed switch is put
 * back off. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses
 * anything that isn't a local database).
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../../src/services/emailService', () => {
  const fns = {};
  return new Proxy({}, {
    get: (_t, key) => {
      if (!fns[key]) fns[key] = jest.fn().mockResolvedValue(null);
      return fns[key];
    },
  });
});
jest.mock('../../src/services/notificationService', () => new Proxy({}, { get: () => jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/services/s3Service', () => ({
  uploadPublicFile: jest.fn(),
  deletePublicFile: jest.fn().mockResolvedValue(),
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
  getSignedUrl: jest.fn(),
}));
jest.mock('../../src/models/StoreAction', () => ({ log: jest.fn() }));
jest.mock('../../src/utils/fileSignature', () => ({ detectRealMimeType: jest.fn(() => 'image/jpeg') }));

// Store tokens need a secret; CI doesn't set one. A test-only value.
process.env.STORE_JWT_SECRET = process.env.STORE_JWT_SECRET || 'feed-phase1-test-store-secret-not-real';

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('Feed phase 1 (real database, real HTTP)', () => {
  let pool;
  let app;
  let s3Service;
  let StoreAction;
  let emailService;
  let featureSwitches;

  const tag = `feed-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};
  const tokens = {};
  let uploads = 0;

  // ── helpers ─────────────────────────────────────────────────────────────
  const asCustomer = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const asStore = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const feed = (who, query = '') => request(app).get(`/api/feed${query}`).set(asCustomer(who));
  const like = (who, postId) => request(app).post(`/api/feed/${postId}/like`).set(asCustomer(who));
  const comments = (who, postId) => request(app).get(`/api/feed/${postId}/comments`).set(asCustomer(who));
  const comment = (who, postId, content) => request(app)
    .post(`/api/feed/${postId}/comments`).set(asCustomer(who)).send({ content });
  const createPost = (who, { caption, productIds, image = true } = {}) => {
    let r = request(app).post('/api/store-feed').set(asStore(who));
    if (caption !== undefined) r = r.field('caption', caption);
    if (productIds !== undefined) r = r.field('product_ids', JSON.stringify(productIds));
    if (image) r = r.attach('image', Buffer.from('fake-jpeg-bytes'), 'photo.jpg');
    return r;
  };
  const addPhoto = (who, postId) => request(app)
    .post(`/api/store-feed/${postId}/photos`).set(asStore(who))
    .attach('image', Buffer.from('fake-jpeg-bytes'), 'photo.jpg');
  const row = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const postRow = (id) => row('SELECT * FROM feed_posts WHERE id = $1', [id]);
  async function setFeed(on) {
    await featureSwitches.setSwitch('feed', on, ids.admin, `${tag} test`);
  }

  async function insertStore(name, status = 'approved') {
    return (await row(`INSERT INTO stores (name, status, is_active, is_flash_owned) VALUES ($1, $2, true, true) RETURNING id`, [`${tag} ${name}`, status])).id;
  }
  async function insertStoreUser(storeId, role, name) {
    const u = await row(
      `INSERT INTO store_users (store_id, name, email, password_hash, role) VALUES ($1, $2, $3, 'x', $4) RETURNING id`,
      [storeId, name, `${tag}-${name}@example.test`, role],
    );
    return jwt.sign({ id: u.id, storeId, role, jti: crypto.randomUUID() }, process.env.STORE_JWT_SECRET, { expiresIn: '1h' });
  }
  async function insertCustomer(name, key) {
    const u = await row(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [name, `${tag}-${key}@example.test`],
    );
    return u.id;
  }
  async function insertProduct(storeId, name, { comingSoon = false, isActive = true } = {}) {
    return (await row(
      `INSERT INTO flash_inventory (product_name, category, price, sizes, stock_by_size, store_id, coming_soon, is_active)
       VALUES ($1, $2, 199.00, '["M"]', '{"M": 4}', $3, $4, $5) RETURNING id`,
      [`${tag} ${name}`, tag, storeId, comingSoon, isActive],
    )).id;
  }

  beforeAll(async () => {
    pool = require('../../src/config/database');
    s3Service = require('../../src/services/s3Service');
    StoreAction = require('../../src/models/StoreAction');
    emailService = require('../../src/services/emailService');
    ({ featureSwitches } = require('../../src/services/featureSwitches'));
    const { generateToken } = require('../../src/utils/helpers');
    ({ app } = require('../../src/server').createApp());

    s3Service.uploadPublicFile.mockImplementation(async () => {
      uploads += 1;
      return { url: `https://cdn.test/${tag}-${uploads}.jpg`, publicId: `${tag}-${uploads}` };
    });

    ids.admin = (await row(
      `INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [tag, `${tag}-admin@example.test`],
    )).id;

    ids.storeA = await insertStore('Store A');
    ids.storeB = await insertStore('Store B');
    ids.storePending = await insertStore('Store Pending', 'pending');
    tokens.ownerA = await insertStoreUser(ids.storeA, 'owner', 'ownerA');
    tokens.managerA = await insertStoreUser(ids.storeA, 'store_manager', 'managerA');
    tokens.salesA = await insertStoreUser(ids.storeA, 'sales_staff', 'salesA');
    tokens.ownerB = await insertStoreUser(ids.storeB, 'owner', 'ownerB');

    ids.thandi = await insertCustomer('Thandi Mokoena', 'thandi');
    ids.sipho = await insertCustomer('Sipho Dlamini', 'sipho');
    ids.lerato = await insertCustomer('Lerato Khumalo', 'lerato');
    for (const who of ['thandi', 'sipho', 'lerato']) tokens[who] = generateToken(ids[who], 'user');

    ids.available = await insertProduct(ids.storeA, 'available');
    ids.comingSoon = await insertProduct(ids.storeA, 'coming soon', { comingSoon: true });
    ids.inactive = await insertProduct(ids.storeA, 'inactive', { isActive: false });
    ids.otherStoreProduct = await insertProduct(ids.storeB, 'other store');
    ids.extra = [];
    for (let i = 0; i < 5; i += 1) ids.extra.push(await insertProduct(ids.storeA, `extra ${i}`));

    // v50 seeds the switch off; make sure, whatever an earlier run left.
    await pool.query("UPDATE feature_switches SET enabled = false WHERE key = 'feed'");
    process.env.FEED_PREVIEW_USER_IDS = ids.lerato;
  }, 120000); // a cold createApp() can be slow locally (FI-302); a timeout here would leave rows behind

  afterAll(async () => {
    delete process.env.FEED_PREVIEW_USER_IDS;
    delete process.env.FEATURE_FEED;
    if (!pool) return;
    const stores = [ids.storeA, ids.storeB, ids.storePending].filter(Boolean);
    const users = [ids.thandi, ids.sipho, ids.lerato].filter(Boolean);
    await pool.query("UPDATE feature_switches SET enabled = false, updated_by = NULL WHERE key = 'feed'");
    await pool.query('DELETE FROM user_blocks WHERE blocker_id = ANY($1::uuid[])', [users]);
    await pool.query('DELETE FROM feed_posts WHERE store_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])', [stores, users]);
    await pool.query('DELETE FROM flash_inventory WHERE category = $1', [tag]);
    await pool.query('DELETE FROM store_users WHERE store_id = ANY($1::uuid[])', [stores]);
    await pool.query('DELETE FROM stores WHERE id = ANY($1::uuid[])', [stores]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    if (ids.admin) await pool.query('DELETE FROM admins WHERE id = $1', [ids.admin]);
  });

  // ── the store side, while the Feed is still off for customers ───────────
  describe('store posts (decision 1)', () => {
    test('the owner posts a photo, caption and products while the Feed is off; the list says feed_live: false', async () => {
      const res = await createPost('ownerA', {
        caption: 'New in this week', productIds: [ids.available, ids.comingSoon],
      });
      expect(res.status).toBe(201);
      ids.post = res.body.post.id;
      expect(res.body.post).toMatchObject({
        caption: 'New in this week', removed_by_admin: false, likes_count: 0, comments_count: 0,
      });
      expect(res.body.post.photos).toEqual([`https://cdn.test/${tag}-${uploads}.jpg`]);
      expect(res.body.post.products.map((p) => p.id).sort()).toEqual([ids.available, ids.comingSoon].sort());
      expect(res.body.post.products.find((p) => p.id === ids.comingSoon).coming_soon).toBe(true);
      expect(StoreAction.log).toHaveBeenCalledWith(expect.any(String), ids.storeA, 'feed_post_create', 'feed_posts', ids.post, { products: 2 });

      const list = await request(app).get('/api/store-feed').set(asStore('ownerA'));
      expect(list.status).toBe(200);
      expect(list.body.feed_live).toBe(false);
      expect(list.body.posts.map((p) => p.id)).toEqual([ids.post]);
    });

    test('a store manager can post; sales staff get 403', async () => {
      const ok = await createPost('managerA', { caption: 'Manager post' });
      expect(ok.status).toBe(201);
      ids.managerPost = ok.body.post.id;
      const before = uploads;
      const refused = await createPost('salesA', { caption: 'nope' });
      expect(refused.status).toBe(403);
      expect(uploads).toBe(before);
    });

    test.each([
      ['another store\'s product', () => [ids.otherStoreProduct]],
      ['a deactivated product', () => [ids.inactive]],
      ['an unknown id', () => [crypto.randomUUID()]],
      ['the same product twice', () => [ids.available, ids.available]],
      ['seven products', () => [ids.available, ...ids.extra, ids.comingSoon]],
      ['something that is not an id', () => ['not-an-id']],
    ])('tagging %s is refused before anything is uploaded', async (_label, productIds) => {
      const before = uploads;
      const res = await createPost('ownerA', { caption: 'x', productIds: productIds() });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('BAD_PRODUCTS');
      expect(uploads).toBe(before);
    });

    test('six of the store\'s own products is fine', async () => {
      const res = await createPost('ownerA', { productIds: [ids.available, ...ids.extra] });
      expect(res.status).toBe(201);
      expect(res.body.post.products).toHaveLength(6);
      ids.sixPost = res.body.post.id;
    });

    test.each([
      ['a link', 'Shop at www.example.com', 'NO_LINKS'],
      ['a blocked word', 'this is shit', 'WORDS_NOT_ALLOWED'],
      ['501 characters', 'a'.repeat(501), 'TOO_LONG'],
    ])('a caption with %s is refused before uploading', async (_label, caption, code) => {
      const before = uploads;
      const res = await createPost('ownerA', { caption });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);
      expect(uploads).toBe(before);
    });

    test('a post needs a photo', async () => {
      const res = await createPost('ownerA', { caption: 'no photo', image: false });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('BAD_PHOTO');
    });

    test('another store\'s post is a 404 for every action, and not in its list', async () => {
      const id = ids.post;
      expect((await request(app).get(`/api/store-feed/${id}`).set(asStore('ownerB'))).status).toBe(404);
      expect((await request(app).patch(`/api/store-feed/${id}`).set(asStore('ownerB')).send({ caption: 'hacked' })).status).toBe(404);
      expect((await request(app).patch(`/api/store-feed/${id}/photos`).set(asStore('ownerB'))
        .send({ image_urls: ['https://evil.test/x.jpg'] })).status).toBe(404);
      const before = uploads;
      const photo = await addPhoto('ownerB', id);
      expect(photo.status).toBe(404);
      expect(uploads).toBe(before);
      expect((await request(app).delete(`/api/store-feed/${id}`).set(asStore('ownerB'))).status).toBe(404);
      const list = await request(app).get('/api/store-feed').set(asStore('ownerB'));
      expect(list.body.posts).toEqual([]);
      expect((await postRow(id)).caption).toBe('New in this week');
    });

    test('photos: up to 5; the 6th is refused before uploading; reorder needs the current list', async () => {
      for (let i = 0; i < 4; i += 1) expect((await addPhoto('ownerA', ids.post)).status).toBe(201);
      const full = (await request(app).get(`/api/store-feed/${ids.post}`).set(asStore('ownerA'))).body.post.photos;
      expect(full).toHaveLength(5);
      const before = uploads;
      const sixth = await addPhoto('ownerA', ids.post);
      expect(sixth.status).toBe(400);
      expect(sixth.body.code).toBe('TOO_MANY_PHOTOS');
      expect(uploads).toBe(before);

      const reordered = [full[4], full[0], full[1]];
      const stale = await request(app).patch(`/api/store-feed/${ids.post}/photos`).set(asStore('ownerA'))
        .send({ image_urls: reordered, expected_image_urls: full.slice(0, 4) });
      expect(stale.status).toBe(409);
      const foreign = await request(app).patch(`/api/store-feed/${ids.post}/photos`).set(asStore('ownerA'))
        .send({ image_urls: ['https://evil.test/x.jpg'] });
      expect(foreign.status).toBe(409);
      const none = await request(app).patch(`/api/store-feed/${ids.post}/photos`).set(asStore('ownerA'))
        .send({ image_urls: [] });
      expect(none.status).toBe(400);

      const ok = await request(app).patch(`/api/store-feed/${ids.post}/photos`).set(asStore('ownerA'))
        .send({ image_urls: reordered, expected_image_urls: full });
      expect(ok.status).toBe(200);
      expect(ok.body.post.photos).toEqual(reordered);
      const r = await postRow(ids.post);
      expect(r.image_url).toBe(full[4]); // the cover, for apps that only read image_url
    });

    test('edit the caption and products; each only when sent', async () => {
      const res = await request(app).patch(`/api/store-feed/${ids.managerPost}`).set(asStore('managerA'))
        .send({ product_ids: [ids.available] });
      expect(res.status).toBe(200);
      expect(res.body.post.caption).toBe('Manager post');
      expect(res.body.post.products.map((p) => p.id)).toEqual([ids.available]);
      const caption = await request(app).patch(`/api/store-feed/${ids.managerPost}`).set(asStore('managerA'))
        .send({ caption: 'Updated' });
      expect(caption.body.post.caption).toBe('Updated');
      expect(caption.body.post.products).toHaveLength(1);
      const bad = await request(app).patch(`/api/store-feed/${ids.managerPost}`).set(asStore('managerA'))
        .send({ product_ids: [ids.otherStoreProduct] });
      expect(bad.status).toBe(400);
      expect((await request(app).get(`/api/store-feed/${ids.managerPost}`).set(asStore('managerA')))
        .body.post.products.map((p) => p.id)).toEqual([ids.available]);
    });
  });

  // ── the customer side while the switch is off ───────────────────────────
  describe('the feed switch is off (v50 seed)', () => {
    test('a customer gets an empty page with feed_enabled: false, and every action is 503', async () => {
      const res = await feed('sipho');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ posts: [], page: 1, hasMore: false, feed_enabled: false });
      for (const r of [await like('sipho', ids.post), await comments('sipho', ids.post), await comment('sipho', ids.post, 'hi')]) {
        expect(r.status).toBe(503);
        expect(r.body).toMatchObject({ code: 'FEATURE_OFF', feature: 'feed' });
      }
      expect((await postRow(ids.post)).likes_count).toBe(0);
    });

    test('the preview list sees and uses the Feed', async () => {
      const res = await feed('lerato');
      expect(res.body.feed_enabled).toBe(true);
      expect(res.body.posts.map((p) => p.id)).toContain(ids.post);
      expect((await like('lerato', ids.post)).body).toEqual({ liked: true, likes_count: 1 });
      expect((await like('lerato', ids.post)).body).toEqual({ liked: false, likes_count: 0 });
    });

    test('FEATURE_FEED=off shuts out the preview list too; Blocked accounts still work', async () => {
      process.env.FEATURE_FEED = 'off';
      try {
        expect((await feed('lerato')).body.feed_enabled).toBe(false);
        expect((await like('lerato', ids.post)).status).toBe(503);
        const blocks = await request(app).get('/api/feed/blocks').set(asCustomer('lerato'));
        expect(blocks.status).toBe(200);
        expect(blocks.body).toEqual({ blocks: [] });
      } finally {
        delete process.env.FEATURE_FEED;
      }
    });
  });

  // ── the customer side with the switch on ────────────────────────────────
  describe('the feed switch is on', () => {
    beforeAll(async () => { await setFeed(true); });

    test('the store list now says feed_live: true', async () => {
      expect((await request(app).get('/api/store-feed').set(asStore('ownerA'))).body.feed_live).toBe(true);
    });

    test('old-app fields keep their meaning; tagged_products lists buyable products only', async () => {
      const res = await feed('sipho');
      expect(res.body.feed_enabled).toBe(true);
      const post = res.body.posts.find((p) => p.id === ids.post);
      expect(post).toMatchObject({
        user_id: null, user_name: `${tag} Store A`, caption: 'New in this week', liked_by_me: false,
        store: { id: ids.storeA, name: `${tag} Store A`, logo_url: null },
      });
      expect(post.image_url).toBe(post.photos[0]);
      expect(post.photos).toHaveLength(3); // after the reorder above removed two
      expect(post.tagged_products).toEqual([
        expect.objectContaining({ product_id: ids.available, product_name: `${tag} available`, price: '199.00' }),
      ]);
      expect(post.products.map((p) => p.id).sort()).toEqual([ids.available, ids.comingSoon].sort());
      expect(post.products.find((p) => p.id === ids.comingSoon).coming_soon).toBe(true);
    });

    test('a deactivated product disappears from the post for customers', async () => {
      await pool.query('UPDATE flash_inventory SET is_active = false WHERE id = $1', [ids.extra[0]]);
      const post = (await feed('sipho')).body.posts.find((p) => p.id === ids.sixPost);
      expect(post.products.map((p) => p.id)).not.toContain(ids.extra[0]);
      expect(post.products).toHaveLength(5);
      await pool.query('UPDATE flash_inventory SET is_active = true WHERE id = $1', [ids.extra[0]]);
    });

    test('never shown: a store that isn\'t live, an old customer post, a deleted post', async () => {
      const pending = await row(
        `INSERT INTO feed_posts (store_id, image_url, image_urls) VALUES ($1, 'https://cdn.test/p.jpg', '["https://cdn.test/p.jpg"]') RETURNING id`,
        [ids.storePending],
      );
      const old = await row(
        `INSERT INTO feed_posts (user_id, image_url) VALUES ($1, 'https://cdn.test/old.jpg') RETURNING id`, [ids.thandi],
      );
      const gone = await createPost('ownerA', { caption: 'to delete' });
      expect((await request(app).delete(`/api/store-feed/${gone.body.post.id}`).set(asStore('ownerA'))).status).toBe(200);
      expect((await postRow(gone.body.post.id)).is_active).toBe(false); // kept, hidden

      const shown = (await feed('sipho')).body.posts.map((p) => p.id);
      expect(shown).not.toContain(pending.id);
      expect(shown).not.toContain(old.id);
      expect(shown).not.toContain(gone.body.post.id);
      for (const id of [pending.id, old.id, gone.body.post.id]) {
        expect((await like('sipho', id)).status).toBe(404);
        expect((await comment('sipho', id, 'hello')).status).toBe(404);
        expect((await comments('sipho', id)).status).toBe(404);
      }
    });

    test('FI-298: concurrent likes never error, and the count always matches the likes', async () => {
      const results = await Promise.all([
        like('thandi', ids.post), like('sipho', ids.post), like('lerato', ids.post),
        like('thandi', ids.post), like('sipho', ids.post),
      ]);
      for (const r of results) expect(r.status).toBe(200);
      const count = Number((await row('SELECT count(*) FROM feed_likes WHERE post_id = $1', [ids.post])).count);
      expect((await postRow(ids.post)).likes_count).toBe(count);
      expect(count).toBe(1); // thandi and sipho toggled twice, lerato once
      const mine = (await feed('lerato')).body.posts.find((p) => p.id === ids.post);
      expect(mine.liked_by_me).toBe(true);
    });

    test('comments: checked, named "First L.", no user ids, counted', async () => {
      const res = await comment('thandi', ids.post, '  Love this jacket!  ');
      expect(res.status).toBe(201);
      expect(res.body.comment).toEqual({
        id: expect.any(String), post_id: ids.post, content: 'Love this jacket!',
        created_at: expect.any(String), user_name: 'Thandi M.', is_mine: true,
      });
      ids.thandiComment = res.body.comment.id;

      expect((await comment('thandi', ids.post, 'see https://spam.example')).body.code).toBe('NO_LINKS');
      expect((await comment('thandi', ids.post, 'you b1tch')).body.code).toBe('WORDS_NOT_ALLOWED');
      expect((await comment('thandi', ids.post, '   ')).body.code).toBe('EMPTY');

      ids.siphoComment = (await comment('sipho', ids.post, 'Nice!')).body.comment.id;
      const list = await comments('sipho', ids.post);
      expect(list.status).toBe(200);
      expect(list.body.comments.map((c) => [c.user_name, c.is_mine])).toEqual([['Thandi M.', false], ['Sipho D.', true]]);
      for (const c of list.body.comments) {
        expect(Object.keys(c).sort()).toEqual(['content', 'created_at', 'id', 'is_mine', 'post_id', 'user_name']);
      }
      expect((await postRow(ids.post)).comments_count).toBe(2);
    });

    test('a customer deletes their own comment only; the count drops', async () => {
      const extra = (await comment('sipho', ids.post, 'typo')).body.comment.id;
      expect((await postRow(ids.post)).comments_count).toBe(3);
      expect((await request(app).delete(`/api/feed/comments/${extra}`).set(asCustomer('thandi'))).status).toBe(404);
      expect((await request(app).delete(`/api/feed/comments/${extra}`).set(asCustomer('sipho'))).status).toBe(200);
      expect((await postRow(ids.post)).comments_count).toBe(2);
      const r = await row('SELECT deleted_at, deleted_by FROM feed_comments WHERE id = $1', [extra]);
      expect(r.deleted_by).toBe('author');
      expect((await comments('sipho', ids.post)).body.comments.map((c) => c.id)).not.toContain(extra);
    });

    test('reports: one per person, not your own comment, both admins emailed with no reporter details', async () => {
      const alert = emailService.sendAdminAlertEmail;
      alert.mockClear();
      const bad = await request(app).post(`/api/feed/${ids.post}/report`).set(asCustomer('sipho')).send({ reason: 'rude' });
      expect(bad.status).toBe(400);

      const first = await request(app).post(`/api/feed/${ids.post}/report`).set(asCustomer('sipho'))
        .send({ reason: 'Scam', details: 'Looks fake' });
      expect(first.status).toBe(201);
      expect(first.body).toEqual({ reported: true });
      const again = await request(app).post(`/api/feed/${ids.post}/report`).set(asCustomer('sipho')).send({ reason: 'spam' });
      expect(again.status).toBe(409);

      const own = await request(app).post(`/api/feed/comments/${ids.thandiComment}/report`).set(asCustomer('thandi'))
        .send({ reason: 'spam' });
      expect(own.status).toBe(400);
      const theirs = await request(app).post(`/api/feed/comments/${ids.thandiComment}/report`).set(asCustomer('sipho'))
        .send({ reason: 'harassment' });
      expect(theirs.status).toBe(201);

      const stored = await row('SELECT reason, details, status FROM feed_reports WHERE post_id = $1 AND comment_id IS NULL', [ids.post]);
      expect(stored).toEqual({ reason: 'scam', details: 'Looks fake', status: 'pending' });
      expect(alert).toHaveBeenCalledTimes(2);
      for (const [arg] of alert.mock.calls) {
        expect(arg.subject).toBe('New Feed report');
        const text = arg.lines.join('\n');
        expect(text).not.toMatch(/Sipho|Thandi|example\.test|Looks fake/);
      }
    });

    test('blocks: hide comments both ways, list with no ids, unblock (decision 7)', async () => {
      const self = await request(app).post(`/api/feed/comments/${ids.siphoComment}/block-author`).set(asCustomer('sipho'));
      expect(self.status).toBe(400);

      const res = await request(app).post(`/api/feed/comments/${ids.thandiComment}/block-author`).set(asCustomer('sipho'));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ blocked: true, name: 'Thandi M.' });
      const twice = await request(app).post(`/api/feed/comments/${ids.thandiComment}/block-author`).set(asCustomer('sipho'));
      expect(twice.status).toBe(200);

      expect((await comments('sipho', ids.post)).body.comments.map((c) => c.id)).toEqual([ids.siphoComment]);
      expect((await comments('thandi', ids.post)).body.comments.map((c) => c.id)).toEqual([ids.thandiComment]);
      expect((await comments('lerato', ids.post)).body.comments).toHaveLength(2);

      const list = await request(app).get('/api/feed/blocks').set(asCustomer('sipho'));
      expect(list.body.blocks).toEqual([{ id: expect.any(String), name: 'Thandi M.', created_at: expect.any(String) }]);
      const blockId = list.body.blocks[0].id;

      expect((await request(app).delete(`/api/feed/blocks/${blockId}`).set(asCustomer('thandi'))).status).toBe(404);
      expect((await request(app).delete(`/api/feed/blocks/${blockId}`).set(asCustomer('sipho'))).status).toBe(200);
      expect((await comments('sipho', ids.post)).body.comments).toHaveLength(2);
    });

    test('comments are limited to 10 a minute per customer', async () => {
      const statuses = [];
      for (let i = 0; i < 11; i += 1) statuses.push((await comment('lerato', ids.managerPost, `comment ${i}`)).status);
      expect(statuses.slice(0, 10)).toEqual(Array(10).fill(201));
      expect(statuses[10]).toBe(429);
    });

    test('a post Flash removed: hidden from customers; the store can delete it, not change it', async () => {
      await pool.query('UPDATE feed_posts SET removed_by_admin = true WHERE id = $1', [ids.sixPost]);
      expect((await feed('sipho')).body.posts.map((p) => p.id)).not.toContain(ids.sixPost);
      expect((await like('sipho', ids.sixPost)).status).toBe(404);

      const store = await request(app).get(`/api/store-feed/${ids.sixPost}`).set(asStore('ownerA'));
      expect(store.body.post.removed_by_admin).toBe(true);
      expect((await request(app).patch(`/api/store-feed/${ids.sixPost}`).set(asStore('ownerA')).send({ caption: 'back' })).status).toBe(409);
      const before = uploads;
      expect((await addPhoto('ownerA', ids.sixPost)).status).toBe(409);
      expect(uploads).toBe(before);
      expect((await request(app).delete(`/api/store-feed/${ids.sixPost}`).set(asStore('ownerA'))).status).toBe(200);
      expect(StoreAction.log).toHaveBeenCalledWith(expect.any(String), ids.storeA, 'feed_post_delete', 'feed_posts', ids.sixPost);
    });

    test('a store that stops being live: its posts disappear for customers', async () => {
      await pool.query("UPDATE stores SET status = 'suspended' WHERE id = $1", [ids.storeA]);
      try {
        const shown = (await feed('sipho')).body.posts.map((p) => p.id);
        expect(shown).not.toContain(ids.post);
        expect((await comment('sipho', ids.post, 'hello?')).status).toBe(404);
      } finally {
        await pool.query("UPDATE stores SET status = 'approved' WHERE id = $1", [ids.storeA]);
      }
    });
  });
});
