'use strict';

// Feed phase 1, PR 3: what Flash admins do about Feed content (approved plan,
// 2026-12-20; Apple guideline 1.2 asks for quick removal of reported content).
//
//   removePost         hide a post from customers (removed_by_admin). The store
//                      sees "Removed by Flash" and can delete it, not change it.
//   removeComment      hide a comment (soft delete, deleted_by 'admin'); kept as
//                      evidence. The post's comment count drops.
//   resolveReport      record what an admin decided about a report.
//   removeAndResolve   remove what a report is about (its comment, or its post
//                      for a post report) and resolve the report as actioned.
//   restorePost        undo a removal: customers see the post again (if the
//                      store hasn't deleted it), and the store can edit it.
//   restoreComment     undo a removal by Flash. A comment its author deleted
//                      is never brought back.
//
// Restoring leaves any reports as they were (their resolution is history).
// A report never removes anything by itself: a person decides (the same rule
// as chat_reports and SOS alerts). Each action and its admin_actions row
// commit together in one transaction, as the kill switches do, so there is
// never a removal without its audit row. A reason is required to remove and
// to restore.

const pool = require('../config/database');

const REASON_MAX = 500;
const RESOLVE_STATUSES = Object.freeze(['reviewed', 'actioned', 'dismissed']);

// A trimmed reason, or an error message.
function checkReason(value, { required }) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (required && !text) return { error: 'Type a reason. It is kept in the audit log.' };
  if (text.length > REASON_MAX) return { error: `The reason can be at most ${REASON_MAX} characters.` };
  return { text: text || null };
}

async function inTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query(result && result.rollback ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function audit(client, adminId, actionType, targetTable, targetId, metadata) {
  return client.query(
    `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
     VALUES ($1, $2, $3, $4, $5)`,
    [adminId, actionType, targetTable, targetId, JSON.stringify(metadata)],
  );
}

// ── the steps, each inside the caller's transaction ─────────────────────────

async function removePostIn(client, postId, adminId, reason, extra = {}) {
  const post = await client.query(
    'SELECT id, removed_by_admin FROM feed_posts WHERE id = $1 FOR UPDATE',
    [postId],
  );
  if (!post.rows.length) return { outcome: 'not_found' };
  if (post.rows[0].removed_by_admin) return { outcome: 'already' };
  await client.query(
    'UPDATE feed_posts SET removed_by_admin = true, updated_at = NOW() WHERE id = $1',
    [postId],
  );
  await audit(client, adminId, 'feed_post_remove', 'feed_posts', postId, { reason, ...extra });
  return { outcome: 'removed' };
}

async function removeCommentIn(client, commentId, adminId, reason, extra = {}) {
  const found = await client.query('SELECT post_id FROM feed_comments WHERE id = $1', [commentId]);
  if (!found.rows.length) return { outcome: 'not_found' };
  const postId = found.rows[0].post_id;
  // The post row first, as a customer's comment does, so comment counts are
  // changed one at a time per post.
  await client.query('SELECT id FROM feed_posts WHERE id = $1 FOR UPDATE', [postId]);
  const removed = await client.query(
    `UPDATE feed_comments SET deleted_at = NOW(), deleted_by = 'admin'
      WHERE id = $1 AND deleted_at IS NULL
      RETURNING id`,
    [commentId],
  );
  if (!removed.rows.length) return { outcome: 'already' };
  await client.query(
    `UPDATE feed_posts SET comments_count =
       (SELECT count(*) FROM feed_comments WHERE post_id = $1 AND deleted_at IS NULL)
      WHERE id = $1`,
    [postId],
  );
  await audit(client, adminId, 'feed_comment_remove', 'feed_comments', commentId, { reason, post_id: postId, ...extra });
  return { outcome: 'removed' };
}

async function resolveIn(client, reportId, adminId, status, notes) {
  const updated = await client.query(
    `UPDATE feed_reports
        SET status = $2, admin_notes = $3, reviewed_by = $4, reviewed_at = NOW()
      WHERE id = $1 AND status = 'pending'
      RETURNING id, status, admin_notes, reviewed_by, reviewed_at`,
    [reportId, status, notes, adminId],
  );
  return updated.rows[0] || null;
}

async function restorePostIn(client, postId, adminId, reason) {
  const post = await client.query(
    'SELECT id, removed_by_admin, is_active FROM feed_posts WHERE id = $1 FOR UPDATE',
    [postId],
  );
  if (!post.rows.length) return { outcome: 'not_found' };
  if (!post.rows[0].removed_by_admin) return { outcome: 'not_removed' };
  await client.query(
    'UPDATE feed_posts SET removed_by_admin = false, updated_at = NOW() WHERE id = $1',
    [postId],
  );
  // The store may have deleted its post since: it stays deleted.
  const storeDeleted = post.rows[0].is_active === false;
  await audit(client, adminId, 'feed_post_restore', 'feed_posts', postId, { reason, store_deleted: storeDeleted });
  return { outcome: 'restored', storeDeleted };
}

async function restoreCommentIn(client, commentId, adminId, reason) {
  const found = await client.query('SELECT post_id FROM feed_comments WHERE id = $1', [commentId]);
  if (!found.rows.length) return { outcome: 'not_found' };
  const postId = found.rows[0].post_id;
  // The post row first, the same order as removing and adding a comment.
  await client.query('SELECT id FROM feed_posts WHERE id = $1 FOR UPDATE', [postId]);
  // Only what Flash removed: a comment its author deleted stays deleted.
  const restored = await client.query(
    `UPDATE feed_comments SET deleted_at = NULL, deleted_by = NULL
      WHERE id = $1 AND deleted_by = 'admin'
      RETURNING id`,
    [commentId],
  );
  if (!restored.rows.length) return { outcome: 'not_removed' };
  await client.query(
    `UPDATE feed_posts SET comments_count =
       (SELECT count(*) FROM feed_comments WHERE post_id = $1 AND deleted_at IS NULL)
      WHERE id = $1`,
    [postId],
  );
  await audit(client, adminId, 'feed_comment_restore', 'feed_comments', commentId, { reason, post_id: postId });
  return { outcome: 'restored' };
}

// ── the admin actions ───────────────────────────────────────────────────────

async function removePost(postId, adminId, rawReason) {
  const reason = checkReason(rawReason, { required: true });
  if (reason.error) return { outcome: 'invalid', error: reason.error };
  return inTransaction((client) => removePostIn(client, postId, adminId, reason.text));
}

async function removeComment(commentId, adminId, rawReason) {
  const reason = checkReason(rawReason, { required: true });
  if (reason.error) return { outcome: 'invalid', error: reason.error };
  return inTransaction((client) => removeCommentIn(client, commentId, adminId, reason.text));
}

// status: reviewed (looked at, nothing to do), actioned (something was done
// elsewhere), dismissed (not a real problem). Notes are optional.
async function resolveReport(reportId, adminId, status, rawNotes) {
  if (!RESOLVE_STATUSES.includes(status)) {
    return { outcome: 'invalid', error: 'Choose reviewed, actioned or dismissed.' };
  }
  const notes = checkReason(rawNotes, { required: false });
  if (notes.error) return { outcome: 'invalid', error: notes.error };
  return inTransaction(async (client) => {
    const report = await resolveIn(client, reportId, adminId, status, notes.text);
    if (!report) return { outcome: 'not_pending' };
    await audit(client, adminId, 'feed_report_resolve', 'feed_reports', reportId, { status, notes: notes.text });
    return { outcome: 'resolved', report };
  });
}

// Removes the reported comment (or, for a report about the post itself, the
// post) and resolves the report as actioned, all or nothing. If the item was
// already removed (for example by another report), the report is still
// resolved; `removed` says which happened.
async function removeAndResolve(reportId, adminId, rawReason) {
  const reason = checkReason(rawReason, { required: true });
  if (reason.error) return { outcome: 'invalid', error: reason.error };
  return inTransaction(async (client) => {
    const found = await client.query(
      `SELECT id, post_id, comment_id, status FROM feed_reports WHERE id = $1 FOR UPDATE`,
      [reportId],
    );
    const report = found.rows[0];
    if (!report) return { outcome: 'not_found' };
    if (report.status !== 'pending') return { outcome: 'not_pending' };

    const target = report.comment_id ? 'comment' : 'post';
    const step = report.comment_id
      ? await removeCommentIn(client, report.comment_id, adminId, reason.text, { report_id: reportId })
      : await removePostIn(client, report.post_id, adminId, reason.text, { report_id: reportId });
    if (step.outcome === 'not_found') return { outcome: 'not_found', rollback: true };

    const resolved = await resolveIn(client, reportId, adminId, 'actioned', reason.text);
    await audit(client, adminId, 'feed_report_resolve', 'feed_reports', reportId,
      { status: 'actioned', notes: reason.text, removed: target, already_removed: step.outcome === 'already' });
    return { outcome: 'resolved', report: resolved, target, alreadyRemoved: step.outcome === 'already' };
  });
}

// Founder, 2026-12-21: Restore post / Restore comment, reason required,
// audit row in the same transaction, only on what Flash removed.
async function restorePost(postId, adminId, rawReason) {
  const reason = checkReason(rawReason, { required: true });
  if (reason.error) return { outcome: 'invalid', error: reason.error };
  return inTransaction((client) => restorePostIn(client, postId, adminId, reason.text));
}

async function restoreComment(commentId, adminId, rawReason) {
  const reason = checkReason(rawReason, { required: true });
  if (reason.error) return { outcome: 'invalid', error: reason.error };
  return inTransaction((client) => restoreCommentIn(client, commentId, adminId, reason.text));
}

module.exports = {
  REASON_MAX,
  RESOLVE_STATUSES,
  removePost,
  removeComment,
  resolveReport,
  removeAndResolve,
  restorePost,
  restoreComment,
};
