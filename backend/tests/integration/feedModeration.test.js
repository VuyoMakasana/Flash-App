'use strict';
/**
 * tests/integration/feedModeration.test.js
 *
 * Feed phase 1, PR 3: Feed moderation against a REAL local Postgres with v50.
 *   - Remove post: hidden from customers at once (Feed.getFeed), the store
 *     sees removed_by_admin, the admin_actions row has the reason; twice is
 *     "already".
 *   - Remove comment: soft delete by admin, kept, count recounted, audited.
 *   - Resolve: pending only; two admins at once, exactly one wins; audited.
 *   - Remove and resolve: removes the reported comment (or the post for a
 *     post report) and resolves as actioned in one transaction; an item
 *     already removed still resolves; nothing is written for a resolved one.
 *   - What a report's page shows: the reported item, its content, whether it
 *     is still visible, and the reporter's name (no phone or email).
 *   - Every action is in admin_actions; a missing reason writes nothing.
 *   - Restore PR: restoring a post Flash removed shows it to customers again
 *     (unless the store deleted it); restoring a comment Flash removed brings
 *     it back and recounts; a comment its author deleted is never restored;
 *     both audited with the reason; reports stay as they were resolved.
 * Every row is tagged and deleted in afterAll. Skipped without DATABASE_URL.
 */
const crypto = require('crypto');

jest.mock('node-cron', () => ({ schedule: jest.fn() }));

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

d('Feed moderation (real database)', () => {
  let pool;
  let Feed;
  let feedModeration;
  let attachReportDetails;
  let attachPostDetails;
  let attachCommentDetails;

  const tag = `feedmod-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const ids = {};
  const row = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const audits = (targetId) => pool.query(
    'SELECT action_type, metadata FROM admin_actions WHERE admin_id = $1 AND target_id = $2 ORDER BY created_at, id',
    [ids.admin, targetId],
  ).then((r) => r.rows);

  async function storePost(caption) {
    return (await row(
      `INSERT INTO feed_posts (store_id, image_url, image_urls, caption)
       VALUES ($1, 'https://cdn.test/a.jpg', '["https://cdn.test/a.jpg"]', $2) RETURNING id`,
      [ids.store, `${tag} ${caption}`],
    )).id;
  }
  async function comment(postId, userId, content) {
    const c = await row('INSERT INTO feed_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id', [postId, userId, content]);
    await pool.query(
      'UPDATE feed_posts SET comments_count = (SELECT count(*) FROM feed_comments WHERE post_id = $1 AND deleted_at IS NULL) WHERE id = $1',
      [postId],
    );
    return c.id;
  }
  async function report(postId, commentId, reporterId, reason = 'spam') {
    return (await row(
      'INSERT INTO feed_reports (post_id, comment_id, reporter_id, reason) VALUES ($1, $2, $3, $4) RETURNING id',
      [postId, commentId, reporterId, reason],
    )).id;
  }
  const visibleToCustomers = async (postId) => (await Feed.getFeed(ids.sipho, 1, 20)).posts.some((p) => p.id === postId);

  beforeAll(async () => {
    pool = require('../../src/config/database');
    Feed = require('../../src/models/Feed');
    feedModeration = require('../../src/services/feedModeration');
    ({ attachReportDetails, attachPostDetails, attachCommentDetails } = require('../../src/adminFeedModeration'));

    ids.admin = (await row(`INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [`${tag} Admin`, `${tag}-a@example.test`])).id;
    ids.admin2 = (await row(`INSERT INTO admins (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`, [`${tag} Admin2`, `${tag}-b@example.test`])).id;
    ids.store = (await row(`INSERT INTO stores (name, status, is_active, is_flash_owned) VALUES ($1, 'approved', true, true) RETURNING id`, [`${tag} Store`])).id;
    ids.thandi = (await row(`INSERT INTO users (name, email, phone, password_hash) VALUES ('Thandi Mokoena', $1, '+27820000001', 'x') RETURNING id`, [`${tag}-t@example.test`])).id;
    ids.sipho = (await row(`INSERT INTO users (name, email, phone, password_hash) VALUES ('Sipho Dlamini', $1, '+27820000002', 'x') RETURNING id`, [`${tag}-s@example.test`])).id;
  }, 120000);

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM feed_posts WHERE store_id = $1', [ids.store]);
    await pool.query('DELETE FROM admin_actions WHERE admin_id = ANY($1::uuid[])', [[ids.admin, ids.admin2].filter(Boolean)]);
    await pool.query('DELETE FROM stores WHERE id = $1', [ids.store]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[ids.thandi, ids.sipho].filter(Boolean)]);
    await pool.query('DELETE FROM admins WHERE id = ANY($1::uuid[])', [[ids.admin, ids.admin2].filter(Boolean)]);
  });

  test('remove post: hidden from customers at once, audited with the reason; twice is "already"', async () => {
    const postId = await storePost('to remove');
    expect(await visibleToCustomers(postId)).toBe(true);

    expect(await feedModeration.removePost(postId, ids.admin, '  Counterfeit goods  ')).toEqual({ outcome: 'removed' });
    expect(await visibleToCustomers(postId)).toBe(false);
    const p = await row('SELECT removed_by_admin, is_active FROM feed_posts WHERE id = $1', [postId]);
    expect(p).toEqual({ removed_by_admin: true, is_active: true }); // nothing deleted; the store still sees it
    expect(await audits(postId)).toEqual([{ action_type: 'feed_post_remove', metadata: { reason: 'Counterfeit goods' } }]);

    expect(await feedModeration.removePost(postId, ids.admin, 'again')).toEqual({ outcome: 'already' });
    expect(await audits(postId)).toHaveLength(1);
    expect(await feedModeration.removePost(crypto.randomUUID(), ids.admin, 'x')).toEqual({ outcome: 'not_found' });
  });

  test('a missing reason writes nothing', async () => {
    const postId = await storePost('no reason');
    expect((await feedModeration.removePost(postId, ids.admin, '  ')).outcome).toBe('invalid');
    expect((await row('SELECT removed_by_admin FROM feed_posts WHERE id = $1', [postId])).removed_by_admin).toBe(false);
    expect(await audits(postId)).toEqual([]);
  });

  test('remove comment: soft delete by admin, kept, count recounted, audited', async () => {
    const postId = await storePost('comments');
    const keep = await comment(postId, ids.sipho, 'Nice');
    const bad = await comment(postId, ids.thandi, 'Abuse here');
    expect((await row('SELECT comments_count FROM feed_posts WHERE id = $1', [postId])).comments_count).toBe(2);

    expect(await feedModeration.removeComment(bad, ids.admin, 'Harassment')).toEqual({ outcome: 'removed' });
    const c = await row('SELECT content, deleted_by, deleted_at IS NOT NULL AS deleted FROM feed_comments WHERE id = $1', [bad]);
    expect(c).toEqual({ content: 'Abuse here', deleted_by: 'admin', deleted: true });
    expect((await row('SELECT comments_count FROM feed_posts WHERE id = $1', [postId])).comments_count).toBe(1);
    expect((await Feed.getComments(postId, ids.sipho)).map((x) => x.id)).toEqual([keep]);
    expect(await audits(bad)).toEqual([{ action_type: 'feed_comment_remove', metadata: { reason: 'Harassment', post_id: postId } }]);
    expect(await feedModeration.removeComment(bad, ids.admin, 'again')).toEqual({ outcome: 'already' });
  });

  test('resolve: pending only; two admins at once, exactly one wins', async () => {
    const postId = await storePost('resolve');
    const reportId = await report(postId, null, ids.sipho);
    const [a, b] = await Promise.all([
      feedModeration.resolveReport(reportId, ids.admin, 'dismissed', 'Not a problem'),
      feedModeration.resolveReport(reportId, ids.admin2, 'reviewed', null),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(['not_pending', 'resolved']);
    const winner = a.outcome === 'resolved' ? ids.admin : ids.admin2;
    const r = await row('SELECT status, reviewed_by, reviewed_at IS NOT NULL AS at FROM feed_reports WHERE id = $1', [reportId]);
    expect(r.reviewed_by).toBe(winner);
    expect(r.at).toBe(true);
    const logged = (await pool.query(
      `SELECT count(*)::int AS n FROM admin_actions WHERE target_id = $1 AND action_type = 'feed_report_resolve'`, [reportId],
    )).rows[0].n;
    expect(logged).toBe(1);
    expect(await visibleToCustomers(postId)).toBe(true); // resolving removes nothing
  });

  test('remove and resolve, comment report: the comment goes, the report is actioned, both audited', async () => {
    const postId = await storePost('rr comment');
    const bad = await comment(postId, ids.thandi, 'Spam spam');
    const reportId = await report(postId, bad, ids.sipho, 'spam');

    const out = await feedModeration.removeAndResolve(reportId, ids.admin, 'Spam');
    expect(out).toMatchObject({ outcome: 'resolved', target: 'comment', alreadyRemoved: false, report: { status: 'actioned' } });
    expect((await row('SELECT deleted_by FROM feed_comments WHERE id = $1', [bad])).deleted_by).toBe('admin');
    expect((await row('SELECT status, admin_notes FROM feed_reports WHERE id = $1', [reportId]))).toEqual({ status: 'actioned', admin_notes: 'Spam' });
    expect((await audits(bad))[0]).toEqual({ action_type: 'feed_comment_remove', metadata: { reason: 'Spam', post_id: postId, report_id: reportId } });
    expect(await audits(reportId)).toEqual([{
      action_type: 'feed_report_resolve',
      metadata: { status: 'actioned', notes: 'Spam', removed: 'comment', already_removed: false },
    }]);

    expect((await feedModeration.removeAndResolve(reportId, ids.admin, 'again')).outcome).toBe('not_pending');
  });

  test('remove and resolve, post report: the post goes; a second report on it still resolves', async () => {
    const postId = await storePost('rr post');
    const first = await report(postId, null, ids.sipho, 'scam');
    const second = await report(postId, null, ids.thandi, 'scam');

    expect(await feedModeration.removeAndResolve(first, ids.admin, 'Scam')).toMatchObject({ outcome: 'resolved', target: 'post', alreadyRemoved: false });
    expect(await visibleToCustomers(postId)).toBe(false);
    expect(await feedModeration.removeAndResolve(second, ids.admin, 'Same scam')).toMatchObject({ outcome: 'resolved', target: 'post', alreadyRemoved: true });
    expect((await audits(postId)).filter((a) => a.action_type === 'feed_post_remove')).toHaveLength(1);
  });

  test('restore post: customers see it again, audited with the reason; only once', async () => {
    const postId = await storePost('restore');
    await feedModeration.removePost(postId, ids.admin, 'Looked like spam');
    expect(await visibleToCustomers(postId)).toBe(false);

    expect((await feedModeration.restorePost(postId, ids.admin, '   ')).outcome).toBe('invalid');
    expect((await row('SELECT removed_by_admin FROM feed_posts WHERE id = $1', [postId])).removed_by_admin).toBe(true);

    expect(await feedModeration.restorePost(postId, ids.admin, ' Checked again, it is fine ')).toEqual({ outcome: 'restored', storeDeleted: false });
    expect(await visibleToCustomers(postId)).toBe(true);
    expect(await audits(postId)).toEqual([
      { action_type: 'feed_post_remove', metadata: { reason: 'Looked like spam' } },
      { action_type: 'feed_post_restore', metadata: { reason: 'Checked again, it is fine', store_deleted: false } },
    ]);

    expect(await feedModeration.restorePost(postId, ids.admin, 'again')).toEqual({ outcome: 'not_removed' });
    expect(await feedModeration.restorePost(crypto.randomUUID(), ids.admin, 'x')).toEqual({ outcome: 'not_found' });
    expect(await audits(postId)).toHaveLength(2);
  });

  test('restore post the store deleted meanwhile: restored, but customers still do not see it', async () => {
    const postId = await storePost('restore deleted');
    await feedModeration.removePost(postId, ids.admin, 'Spam');
    await pool.query('UPDATE feed_posts SET is_active = false WHERE id = $1', [postId]);

    expect(await feedModeration.restorePost(postId, ids.admin, 'Mistake')).toEqual({ outcome: 'restored', storeDeleted: true });
    expect(await row('SELECT removed_by_admin, is_active FROM feed_posts WHERE id = $1', [postId])).toEqual({ removed_by_admin: false, is_active: false });
    expect(await visibleToCustomers(postId)).toBe(false);
  });

  test('restore comment: back for customers, count recounted, audited; the report stays resolved', async () => {
    const postId = await storePost('restore comment');
    const keep = await comment(postId, ids.sipho, 'Nice');
    const c = await comment(postId, ids.thandi, 'Strong words, but fair');
    const reportId = await report(postId, c, ids.sipho, 'offensive');
    await feedModeration.removeAndResolve(reportId, ids.admin, 'Offensive');
    expect((await row('SELECT comments_count FROM feed_posts WHERE id = $1', [postId])).comments_count).toBe(1);

    expect(await feedModeration.restoreComment(c, ids.admin, 'Not offensive after all')).toEqual({ outcome: 'restored' });
    expect(await row('SELECT deleted_at, deleted_by FROM feed_comments WHERE id = $1', [c])).toEqual({ deleted_at: null, deleted_by: null });
    expect((await row('SELECT comments_count FROM feed_posts WHERE id = $1', [postId])).comments_count).toBe(2);
    expect((await Feed.getComments(postId, ids.sipho)).map((x) => x.id).sort()).toEqual([keep, c].sort());
    expect((await audits(c)).map((a) => a.action_type)).toEqual(['feed_comment_remove', 'feed_comment_restore']);
    expect((await audits(c))[1].metadata).toEqual({ reason: 'Not offensive after all', post_id: postId });
    expect((await row('SELECT status FROM feed_reports WHERE id = $1', [reportId])).status).toBe('actioned');

    expect(await feedModeration.restoreComment(c, ids.admin, 'again')).toEqual({ outcome: 'not_removed' });
    expect(await feedModeration.restoreComment(crypto.randomUUID(), ids.admin, 'x')).toEqual({ outcome: 'not_found' });
  });

  test('a comment its author deleted is never restored, and nothing is written', async () => {
    const postId = await storePost('author deleted');
    const c = await comment(postId, ids.thandi, 'I take this back');
    await pool.query(`UPDATE feed_comments SET deleted_at = NOW(), deleted_by = 'author' WHERE id = $1`, [c]);
    await pool.query('UPDATE feed_posts SET comments_count = 0 WHERE id = $1', [postId]);

    expect(await feedModeration.restoreComment(c, ids.admin, 'Bring it back')).toEqual({ outcome: 'not_removed' });
    const after = await row('SELECT deleted_by, deleted_at IS NOT NULL AS deleted FROM feed_comments WHERE id = $1', [c]);
    expect(after).toEqual({ deleted_by: 'author', deleted: true });
    expect((await row('SELECT comments_count FROM feed_posts WHERE id = $1', [postId])).comments_count).toBe(0);
    expect(await audits(c)).toEqual([]);
  });

  test('what the pages show: the reported item, whether it is visible, names only', async () => {
    const postId = await storePost('pages');
    const c = await comment(postId, ids.thandi, 'Rude words');
    const commentReport = await report(postId, c, ids.sipho, 'harassment');
    const postReport = await report(postId, null, ids.thandi, 'other');
    await feedModeration.resolveReport(postReport, ids.admin, 'reviewed', 'ok');

    const response = { records: [
      { params: (await row('SELECT * FROM feed_reports WHERE id = $1', [commentReport])) },
      { params: (await row('SELECT * FROM feed_reports WHERE id = $1', [postReport])) },
    ] };
    await attachReportDetails(response);
    const [cr, pr] = response.records.map((r) => r.params);
    expect(cr).toMatchObject({ reported_item: 'Comment', reported_content: 'Thandi Mokoena: Rude words', item_status: 'Visible', reporter: 'Sipho Dlamini' });
    expect(pr).toMatchObject({
      reported_item: 'Post', reported_content: `${tag} Store: ${tag} pages`, item_status: 'Visible (if the store is live)',
      reporter: 'Thandi Mokoena', reviewed_by_name: `${tag} Admin`,
    });
    expect(JSON.stringify(response)).not.toMatch(/\+2782|example\.test/);

    await feedModeration.removeComment(c, ids.admin, 'Rude');
    const again = { record: { params: (await row('SELECT * FROM feed_reports WHERE id = $1', [commentReport])) } };
    await attachReportDetails(again);
    expect(again.record.params.item_status).toBe('Removed by Flash');

    const posts = { record: { params: { ...(await row('SELECT * FROM feed_posts WHERE id = $1', [postId])), image_urls: undefined, 'image_urls.0': 'https://cdn.test/a.jpg' } } };
    await attachPostDetails(posts);
    expect(posts.record.params).toMatchObject({ author: `Store: ${tag} Store`, moderation_status: 'Visible (if the store is live)' });
    expect(posts.record.params.photos_html).toContain('href="https://cdn.test/a.jpg"');

    const comments = { records: [{ params: await row('SELECT * FROM feed_comments WHERE id = $1', [c]) }] };
    await attachCommentDetails(comments);
    expect(comments.records[0].params).toMatchObject({ author: 'Thandi Mokoena', moderation_status: 'Removed by Flash' });
  });
});
