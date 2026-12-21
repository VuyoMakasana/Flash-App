'use strict';

// Feed phase 1, PR 3: the admin panel's Feed moderation (approved plan,
// 2026-12-20).
//
//   feed_posts     read-only list and page, plus "Remove post" and, on a post
//                  Flash removed, "Restore post".
//   feed_comments  read-only list and page, plus "Remove comment" and, on a
//                  comment Flash removed, "Restore comment" (never on one its
//                  author deleted).
//   feed_reports   the report queue (pending first by date), plus "Resolve"
//                  (reviewed / actioned / dismissed, with notes) and "Remove
//                  and resolve" (removes the reported comment, or the post for
//                  a post report, and resolves the report as actioned).
//
// No generic new, edit or delete on any of them: content only changes
// through these actions, each needs a typed reason (FeedModeration.jsx) and
// writes its admin_actions row in the same transaction
// (services/feedModeration.js). Built like adminFeatureSwitches.js, so it can
// be tested without AdminJS.
//
// What a page shows next to the raw ids: who wrote it (a store's name, or a
// customer's name), what was reported, and whether it is still visible.
// Customers' names are shown in full here (admins need to know who), never
// their phone numbers or emails (not needed to moderate).

const pool = require('./config/database');
const feedModeration = require('./services/feedModeration');
const { productPhotos } = require('./utils/productCatalog');
const { withChronologicalDefaults, RESOURCE_TIMESTAMP_COLUMNS } = require('./config/adminResourceDefaults');

const OFF = { isAccessible: false };
const READ_ONLY = { new: OFF, edit: OFF, delete: OFF, bulkDelete: OFF };

const REPORT_STATUS_VALUES = [
  { value: 'pending', label: 'Pending review' },
  { value: 'reviewed', label: 'Reviewed' },
  { value: 'actioned', label: 'Actioned' },
  { value: 'dismissed', label: 'Dismissed' },
];

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const isTrue = (v) => v === true || v === 'true';
const recordsOf = (response) => [
  ...(response?.record ? [response.record] : []),
  ...(Array.isArray(response?.records) ? response.records : []),
].filter((r) => r && r.params);

async function namesById(table, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { rows } = await pool.query(`SELECT id, name FROM ${table} WHERE id = ANY($1::uuid[])`, [unique]);
  return new Map(rows.map((r) => [r.id, r.name]));
}

// ── what each page shows ────────────────────────────────────────────────────

function postStatus(p) {
  if (isTrue(p.removed_by_admin)) return 'Removed by Flash';
  if (p.is_active === false || p.is_active === 'false') return 'Deleted by its author';
  return 'Visible (if the store is live)';
}

async function attachPostDetails(response) {
  const records = recordsOf(response);
  if (!records.length) return response;
  const [stores, users] = await Promise.all([
    namesById('stores', records.map((r) => r.params.store_id)),
    namesById('public.users', records.map((r) => r.params.user_id)),
  ]);
  for (const r of records) {
    const p = r.params;
    p.author = p.store_id ? `Store: ${stores.get(p.store_id) || p.store_id}`
      : `Customer: ${users.get(p.user_id) || p.user_id || 'unknown'}`;
    p.moderation_status = postStatus(p);
    const photos = productPhotos({ image_url: p.image_url, image_urls: collectJsonArray(p, 'image_urls') });
    p.photos_html = photos.length
      ? photos.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">Photo ${i + 1}</a>`).join(' · ')
      : '<p>No photos.</p>';
  }
  return response;
}

// AdminJS flattens a jsonb array into image_urls.0, image_urls.1, ...
function collectJsonArray(params, key) {
  if (Array.isArray(params[key])) return params[key];
  const out = [];
  for (let i = 0; params[`${key}.${i}`] !== undefined; i += 1) out.push(params[`${key}.${i}`]);
  return out;
}

async function attachCommentDetails(response) {
  const records = recordsOf(response);
  if (!records.length) return response;
  const users = await namesById('public.users', records.map((r) => r.params.user_id));
  for (const r of records) {
    const p = r.params;
    p.author = users.get(p.user_id) || p.user_id || 'unknown';
    p.moderation_status = p.deleted_at
      ? (p.deleted_by === 'admin' ? 'Removed by Flash' : 'Deleted by its author')
      : 'Visible';
  }
  return response;
}

async function attachReportDetails(response) {
  const records = recordsOf(response);
  if (!records.length) return response;
  const postIds = [...new Set(records.map((r) => r.params.post_id).filter(Boolean))];
  const commentIds = [...new Set(records.map((r) => r.params.comment_id).filter(Boolean))];
  const [posts, comments, reporters, admins] = await Promise.all([
    postIds.length ? pool.query(
      `SELECT fp.id, fp.caption, fp.is_active, fp.removed_by_admin, s.name AS store_name
         FROM feed_posts fp LEFT JOIN stores s ON s.id = fp.store_id
        WHERE fp.id = ANY($1::uuid[])`, [postIds],
    ) : { rows: [] },
    commentIds.length ? pool.query(
      `SELECT fc.id, fc.content, fc.deleted_at, fc.deleted_by, u.name AS author
         FROM feed_comments fc LEFT JOIN public.users u ON u.id = fc.user_id
        WHERE fc.id = ANY($1::uuid[])`, [commentIds],
    ) : { rows: [] },
    namesById('public.users', records.map((r) => r.params.reporter_id)),
    namesById('admins', records.map((r) => r.params.reviewed_by)),
  ]);
  const postById = new Map(posts.rows.map((p) => [p.id, p]));
  const commentById = new Map(comments.rows.map((c) => [c.id, c]));
  for (const r of records) {
    const p = r.params;
    const post = postById.get(p.post_id);
    const comment = p.comment_id ? commentById.get(p.comment_id) : null;
    p.reported_item = p.comment_id ? 'Comment' : 'Post';
    if (comment) {
      p.reported_content = `${comment.author || 'unknown'}: ${comment.content}`;
      p.item_status = comment.deleted_at
        ? (comment.deleted_by === 'admin' ? 'Removed by Flash' : 'Deleted by its author')
        : 'Visible';
    } else if (post) {
      p.reported_content = `${post.store_name || 'Customer post'}: ${post.caption || '(no caption)'}`;
      p.item_status = postStatus(post);
    } else {
      p.reported_content = '(not found)';
      p.item_status = 'Not found';
    }
    p.reporter = reporters.get(p.reporter_id) || p.reporter_id;
    if (p.reviewed_by) p.reviewed_by_name = admins.get(p.reviewed_by) || p.reviewed_by;
  }
  return response;
}

// ── the actions ─────────────────────────────────────────────────────────────

// A record action that needs a typed reason (FeedModeration.jsx). Without the
// registered component (unit tests), AdminJS falls back to a plain confirm,
// and the handler still refuses a missing reason. Opening it changes nothing.
function moderationAction({ label, icon, component, guard, isAccessible, run, onSuccess, successMessage, messages }) {
  return {
    actionType: 'record',
    icon,
    label,
    component: component || false,
    guard: component ? undefined : guard,
    isAccessible,
    handler: async (request, _response, context) => {
      const { record, currentAdmin } = context;
      if (request.method !== 'post') return { record: record.toJSON(currentAdmin) };
      const notice = (message, type) => ({ record: record.toJSON(currentAdmin), notice: { message, type } });
      try {
        const result = await run(record, currentAdmin, request.payload || {});
        if (result.outcome === 'invalid') return notice(result.error, 'error');
        if (messages[result.outcome]) return notice(messages[result.outcome], 'error');
        onSuccess(record, result);
        return notice(typeof successMessage === 'function' ? successMessage(result) : successMessage, 'success');
      } catch (err) {
        console.error(`[FeedModeration] ${label} failed:`, err.message);
        return notice(`Could not ${label.toLowerCase()}. Nothing was changed. Please try again.`, 'error');
      }
    },
  };
}

function removePostAction(component) {
  return moderationAction({
    label: 'Remove post',
    icon: 'Trash2',
    component,
    guard: 'Remove this post? You will need to give a reason.',
    isAccessible: ({ record }) => Boolean(record) && !isTrue(record.param('removed_by_admin')),
    run: (record, admin, payload) => feedModeration.removePost(record.id(), admin.id, payload.reason),
    onSuccess: (record) => record.set('removed_by_admin', true),
    successMessage: 'Post removed. Customers no longer see it; the store sees "Removed by Flash".',
    messages: { not_found: 'This post no longer exists.', already: 'This post was already removed.' },
  });
}

function removeCommentAction(component) {
  return moderationAction({
    label: 'Remove comment',
    icon: 'Trash2',
    component,
    guard: 'Remove this comment? You will need to give a reason.',
    isAccessible: ({ record }) => Boolean(record) && !record.param('deleted_at'),
    run: (record, admin, payload) => feedModeration.removeComment(record.id(), admin.id, payload.reason),
    onSuccess: (record) => record.set('deleted_by', 'admin'),
    successMessage: 'Comment removed. Customers no longer see it; it is kept as evidence.',
    messages: { not_found: 'This comment no longer exists.', already: 'This comment was already removed or deleted.' },
  });
}

// Founder, 2026-12-21: restore only what Flash removed, with a reason.
function restorePostAction(component) {
  return moderationAction({
    label: 'Restore post',
    icon: 'RotateCcw',
    component,
    guard: 'Restore this post? You will need to give a reason.',
    isAccessible: ({ record }) => Boolean(record) && isTrue(record.param('removed_by_admin')),
    run: (record, admin, payload) => feedModeration.restorePost(record.id(), admin.id, payload.reason),
    onSuccess: (record) => record.set('removed_by_admin', false),
    successMessage: (result) => (result.storeDeleted
      ? 'Post restored, but the store has deleted it, so customers still do not see it.'
      : 'Post restored. Customers see it again (if the store is live).'),
    messages: { not_found: 'This post no longer exists.', not_removed: 'This post is not removed by Flash.' },
  });
}

function restoreCommentAction(component) {
  return moderationAction({
    label: 'Restore comment',
    icon: 'RotateCcw',
    component,
    guard: 'Restore this comment? You will need to give a reason.',
    isAccessible: ({ record }) => Boolean(record) && record.param('deleted_by') === 'admin',
    run: (record, admin, payload) => feedModeration.restoreComment(record.id(), admin.id, payload.reason),
    onSuccess: (record) => {
      record.set('deleted_at', null);
      record.set('deleted_by', null);
    },
    successMessage: 'Comment restored. Customers see it again.',
    messages: {
      not_found: 'This comment no longer exists.',
      not_removed: 'This comment is not removed by Flash. A comment its author deleted cannot be restored.',
    },
  });
}

const isPending = ({ record }) => Boolean(record) && record.param('status') === 'pending';
const NOT_PENDING = 'This report was already resolved, perhaps by someone else.';
const setStatus = (record, result) => record.set('status', result.report.status);

function resolveReportAction(component) {
  return moderationAction({
    label: 'Resolve',
    icon: 'CheckSquare',
    component,
    guard: 'Resolve this report? Choose the outcome on the next screen.',
    isAccessible: isPending,
    run: (record, admin, payload) => feedModeration.resolveReport(record.id(), admin.id, payload.status, payload.notes),
    onSuccess: setStatus,
    successMessage: 'Report resolved.',
    messages: { not_pending: NOT_PENDING },
  });
}

function removeAndResolveAction(component) {
  return moderationAction({
    label: 'Remove and resolve',
    icon: 'Trash2',
    component,
    guard: 'Remove what this report is about and resolve it? You will need to give a reason.',
    isAccessible: isPending,
    run: (record, admin, payload) => feedModeration.removeAndResolve(record.id(), admin.id, payload.reason),
    onSuccess: setStatus,
    successMessage: (result) => (result.alreadyRemoved
      ? `The ${result.target} was already removed; the report is resolved as actioned.`
      : `The ${result.target} is removed and the report is resolved as actioned.`),
    messages: { not_found: 'What this report is about no longer exists.', not_pending: NOT_PENDING },
  });
}

// ── the three resources ─────────────────────────────────────────────────────

const virtual = (type = 'string', list = true) => ({ type, isVisible: { list, show: true, edit: false, filter: false } });

function buildFeedResources(db, components = {}) {
  const component = components.FeedModeration;
  return [
    {
      resource: db.table('feed_reports'),
      options: withChronologicalDefaults({
        navigation: { name: 'Feed moderation', icon: 'Flag' },
        listProperties: ['reported_item', 'reported_content', 'reason', 'status', 'item_status', 'created_at'],
        showProperties: [
          'reported_item', 'reported_content', 'item_status', 'reason', 'details', 'reporter', 'status',
          'admin_notes', 'reviewed_by_name', 'reviewed_at', 'post_id', 'comment_id', 'created_at',
        ],
        properties: {
          reason: { isTitle: true },
          status: { availableValues: REPORT_STATUS_VALUES },
          details: { type: 'textarea' },
          admin_notes: { type: 'textarea' },
          reported_item: virtual(),
          reported_content: virtual(),
          item_status: virtual(),
          reporter: virtual('string', false),
          reviewed_by_name: virtual('string', false),
        },
        actions: {
          list: { after: [attachReportDetails] },
          show: { after: [attachReportDetails] },
          ...READ_ONLY,
          resolve: resolveReportAction(component),
          removeAndResolve: removeAndResolveAction(component),
        },
      }, RESOURCE_TIMESTAMP_COLUMNS.feed_reports),
    },
    {
      resource: db.table('feed_posts'),
      options: withChronologicalDefaults({
        navigation: { name: 'Feed moderation', icon: 'Flag' },
        listProperties: ['author', 'caption', 'moderation_status', 'likes_count', 'comments_count', 'created_at'],
        showProperties: [
          'author', 'caption', 'moderation_status', 'photos_html', 'likes_count', 'comments_count',
          'store_id', 'user_id', 'created_at', 'updated_at',
        ],
        properties: {
          caption: { isTitle: true, type: 'textarea' },
          author: virtual(),
          moderation_status: virtual(),
          photos_html: virtual('richtext', false),
        },
        actions: {
          list: { after: [attachPostDetails] },
          show: { after: [attachPostDetails] },
          ...READ_ONLY,
          removePost: removePostAction(component),
          restorePost: restorePostAction(component),
        },
      }, RESOURCE_TIMESTAMP_COLUMNS.feed_posts),
    },
    {
      resource: db.table('feed_comments'),
      options: withChronologicalDefaults({
        navigation: { name: 'Feed moderation', icon: 'Flag' },
        listProperties: ['author', 'content', 'moderation_status', 'post_id', 'created_at'],
        showProperties: ['author', 'content', 'moderation_status', 'post_id', 'user_id', 'deleted_at', 'deleted_by', 'created_at'],
        properties: {
          content: { isTitle: true, type: 'textarea' },
          author: virtual(),
          moderation_status: virtual(),
        },
        actions: {
          list: { after: [attachCommentDetails] },
          show: { after: [attachCommentDetails] },
          ...READ_ONLY,
          removeComment: removeCommentAction(component),
          restoreComment: restoreCommentAction(component),
        },
      }, RESOURCE_TIMESTAMP_COLUMNS.feed_comments),
    },
  ];
}

module.exports = {
  buildFeedResources,
  attachPostDetails,
  attachCommentDetails,
  attachReportDetails,
};
