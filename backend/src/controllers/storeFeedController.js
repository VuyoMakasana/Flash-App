'use strict';

const StoreFeedPost = require('../models/StoreFeedPost');
const StoreAction = require('../models/StoreAction');
const s3Service = require('../services/s3Service');
const { detectRealMimeType } = require('../utils/fileSignature');
const { checkCaption } = require('../utils/feedText');
const { feedIsLive } = require('../services/feedAccess');
const { UUID_RE } = require('../middleware/validation');

// Feed phase 1, PR 2: the store portal's Feed (decision 1: owner and
// store_manager). Stores can write posts while the Feed is off for
// customers; `feed_live` in the list tells the portal whether customers can
// see them yet.
//
// Photos follow the product-photo pattern (storeInventoryController): check
// everything that can be checked before uploading, write under a lock, and
// delete the upload when the write is definitely refused, so a refused
// request never leaves a stray file in storage.

const { MAX_POST_PHOTOS, MAX_POST_PRODUCTS } = StoreFeedPost;
const PAGE_SIZE = 20;
const PHOTO_FOLDER = 'flash-feed-images';
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png'];
const BAD_IMAGE_MESSAGE = 'File content does not match an allowed image type (JPG or PNG).';

const NOT_FOUND = { error: 'Post not found', code: 'POST_NOT_FOUND' };
const REMOVED = {
  error: 'Flash removed this post, so it can\'t be changed. You can delete it.',
  code: 'POST_REMOVED',
};
const BAD_PRODUCTS = {
  error: 'Tag only your own products that are available or coming soon.',
  code: 'BAD_PRODUCTS',
};
const TOO_MANY_PHOTOS = {
  error: `A post can have at most ${MAX_POST_PHOTOS} photos.`,
  code: 'TOO_MANY_PHOTOS',
};

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

// product_ids: a list (JSON body) or a JSON list in a text field (the
// multipart form that carries the photo). At most MAX_POST_PRODUCTS ids,
// each once. Returns { ids } or { error }.
function parseProductIds(value) {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = null;
    }
  }
  const ok = Array.isArray(list) && list.length <= MAX_POST_PRODUCTS
    && list.every((id) => typeof id === 'string' && UUID_RE.test(id));
  if (!ok) {
    return {
      error: `product_ids must be a list of up to ${MAX_POST_PRODUCTS} product ids.`,
      code: 'BAD_PRODUCTS',
    };
  }
  const ids = list.map((id) => id.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    return { error: 'Each product can only be tagged once.', code: 'BAD_PRODUCTS' };
  }
  return { ids };
}

// Optional caption: checked like a comment (no links, no blocked words).
function parseCaption(value) {
  const checked = checkCaption(value);
  return checked.error ? checked : { caption: checked.text || null };
}

function photoProblem(file) {
  if (!file) return { error: 'An image file is required', code: 'BAD_PHOTO' };
  if (!ALLOWED_IMAGE_TYPES.includes(detectRealMimeType(file.buffer))) {
    return { error: BAD_IMAGE_MESSAGE, code: 'BAD_PHOTO' };
  }
  return null;
}

async function discardUpload(publicId) {
  try {
    await s3Service.deletePublicFile(publicId);
  } catch (e) {
    console.warn('[StoreFeed] could not delete an unattached Feed photo:', e.message);
  }
}

const samePhotos = (a, b) => a.length === b.length && a.every((u, i) => u === b[i]);

class StoreFeedController {
  static async listPosts(req, res) {
    const page = toPositiveInt(req.query.page, 1);
    try {
      const [result, live] = await Promise.all([
        StoreFeedPost.list(req.storeId, page, PAGE_SIZE),
        feedIsLive(),
      ]);
      res.json({ ...result, feed_live: live });
    } catch (err) {
      console.error('[StoreFeed] listPosts error:', err.message);
      res.status(500).json({ error: 'Failed to load posts' });
    }
  }

  static async getPost(req, res) {
    try {
      const post = await StoreFeedPost.get(req.storeId, req.params.postId);
      if (!post) return res.status(404).json(NOT_FOUND);
      res.json({ post });
    } catch (err) {
      console.error('[StoreFeed] getPost error:', err.message);
      res.status(500).json({ error: 'Failed to load the post' });
    }
  }

  // POST / (multipart: image, caption?, product_ids?) -- a new post with its
  // first photo.
  static async createPost(req, res) {
    const photo = photoProblem(req.file);
    if (photo) return res.status(400).json(photo);
    const caption = parseCaption(req.body?.caption);
    if (caption.error) return res.status(400).json(caption);
    const products = req.body?.product_ids === undefined || req.body?.product_ids === ''
      ? { ids: [] }
      : parseProductIds(req.body.product_ids);
    if (products.error) return res.status(400).json(products);

    try {
      // Checked before uploading so a bad tag never leaves a stray file;
      // checked again inside the write.
      const own = await StoreFeedPost.ownProducts(StoreFeedPost, req.storeId, products.ids);
      if (own.length !== products.ids.length) return res.status(400).json(BAD_PRODUCTS);

      const upload = await s3Service.uploadPublicFile(req.file, PHOTO_FOLDER);
      // A thrown error leaves the outcome unknown (a COMMIT can succeed even
      // if its answer is lost), so the file is kept; only a definite refusal
      // deletes it.
      const created = await StoreFeedPost.create(req.storeId, {
        imageUrl: upload.url, caption: caption.caption, productIds: products.ids,
      });
      if (created.error) {
        await discardUpload(upload.publicId);
        return res.status(400).json(BAD_PRODUCTS);
      }

      StoreAction.log(req.storeUserId, req.storeId, 'feed_post_create', 'feed_posts', created.id,
        { products: products.ids.length });
      res.status(201).json({ post: await StoreFeedPost.get(req.storeId, created.id) });
    } catch (err) {
      console.error('[StoreFeed] createPost error:', err.message);
      res.status(500).json({ error: 'Failed to create the post' });
    }
  }

  // PATCH /:postId { caption?, product_ids? } -- each changes only if sent.
  static async updatePost(req, res) {
    const body = req.body || {};
    if (body.caption === undefined && body.product_ids === undefined) {
      return res.status(400).json({ error: 'Send a caption and/or product_ids to change.' });
    }
    let caption;
    if (body.caption !== undefined) {
      const checked = parseCaption(body.caption);
      if (checked.error) return res.status(400).json(checked);
      caption = checked.caption;
    }
    let productIds;
    if (body.product_ids !== undefined) {
      const parsed = parseProductIds(body.product_ids);
      if (parsed.error) return res.status(400).json(parsed);
      productIds = parsed.ids;
    }
    try {
      const result = await StoreFeedPost.update(req.storeId, req.params.postId, { caption, productIds });
      if (!result) return res.status(404).json(NOT_FOUND);
      if (result.error === 'REMOVED') return res.status(409).json(REMOVED);
      if (result.error === 'PRODUCTS') return res.status(400).json(BAD_PRODUCTS);

      StoreAction.log(req.storeUserId, req.storeId, 'feed_post_update', 'feed_posts', req.params.postId, {
        caption: caption !== undefined,
        products: productIds === undefined ? null : productIds.length,
      });
      res.json({ post: await StoreFeedPost.get(req.storeId, req.params.postId) });
    } catch (err) {
      console.error('[StoreFeed] updatePost error:', err.message);
      res.status(500).json({ error: 'Failed to update the post' });
    }
  }

  // POST /:postId/photos (multipart: image) -- one more photo at the end.
  static async addPhoto(req, res) {
    const { postId } = req.params;
    const photo = photoProblem(req.file);
    if (photo) return res.status(400).json(photo);
    try {
      const current = await StoreFeedPost.get(req.storeId, postId);
      if (!current) return res.status(404).json(NOT_FOUND);
      if (current.removed_by_admin) return res.status(409).json(REMOVED);
      if (current.photos.length >= MAX_POST_PHOTOS) return res.status(400).json(TOO_MANY_PHOTOS);

      const upload = await s3Service.uploadPublicFile(req.file, PHOTO_FOLDER);
      // A thrown error leaves the outcome unknown, so the file is kept; a
      // definite refusal (gone, removed, or full since the check) deletes it.
      const result = await StoreFeedPost.writePhotos(req.storeId, postId, (photos) => (
        photos.length >= MAX_POST_PHOTOS ? { error: 'FULL' } : [...photos, upload.url]
      ));
      if (!result || result.error) await discardUpload(upload.publicId);
      if (!result) return res.status(404).json(NOT_FOUND);
      if (result.error === 'REMOVED') return res.status(409).json(REMOVED);
      if (result.error === 'FULL') return res.status(400).json(TOO_MANY_PHOTOS);

      StoreAction.log(req.storeUserId, req.storeId, 'feed_post_add_photo', 'feed_posts', postId,
        { count: result.photos.length });
      res.status(201).json({ post: await StoreFeedPost.get(req.storeId, postId) });
    } catch (err) {
      console.error('[StoreFeed] addPhoto error:', err.message);
      res.status(500).json({ error: 'Failed to add the photo' });
    }
  }

  // PATCH /:postId/photos { image_urls, expected_image_urls? } -- reorder or
  // remove. Only the post's own photos, each once, at least one (the cover).
  // expected_image_urls is the list the page loaded: if the post's photos
  // changed since (another tab), nothing is written and the answer is 409.
  static async updatePhotos(req, res) {
    const list = req.body?.image_urls;
    const expected = req.body?.expected_image_urls;
    const isPhotoList = (v) => Array.isArray(v) && v.length >= 1 && v.length <= MAX_POST_PHOTOS
      && v.every((u) => typeof u === 'string' && u.length > 0)
      && new Set(v).size === v.length;
    if (!isPhotoList(list)) {
      return res.status(400).json({
        error: `image_urls must be 1 to ${MAX_POST_PHOTOS} of this post's photos, each once.`,
      });
    }
    if (expected !== undefined && !isPhotoList(expected)) {
      return res.status(400).json({ error: 'expected_image_urls must be the list of photos the page loaded.' });
    }
    try {
      const result = await StoreFeedPost.writePhotos(req.storeId, req.params.postId, (photos) => (
        list.every((u) => photos.includes(u)) && (expected === undefined || samePhotos(photos, expected))
          ? list
          : { error: 'CHANGED' }
      ));
      if (!result) return res.status(404).json(NOT_FOUND);
      if (result.error === 'REMOVED') return res.status(409).json(REMOVED);
      if (result.error === 'CHANGED') {
        return res.status(409).json({ error: 'The photos changed. Please reload and try again.', code: 'PHOTOS_CHANGED' });
      }

      StoreAction.log(req.storeUserId, req.storeId, 'feed_post_update_photos', 'feed_posts', req.params.postId,
        { count: list.length });
      res.json({ post: await StoreFeedPost.get(req.storeId, req.params.postId) });
    } catch (err) {
      console.error('[StoreFeed] updatePhotos error:', err.message);
      res.status(500).json({ error: 'Failed to update the photos' });
    }
  }

  static async deletePost(req, res) {
    try {
      const deleted = await StoreFeedPost.softDelete(req.storeId, req.params.postId);
      if (!deleted) return res.status(404).json(NOT_FOUND);
      StoreAction.log(req.storeUserId, req.storeId, 'feed_post_delete', 'feed_posts', req.params.postId);
      res.json({ deleted: true });
    } catch (err) {
      console.error('[StoreFeed] deletePost error:', err.message);
      res.status(500).json({ error: 'Failed to delete the post' });
    }
  }
}

module.exports = StoreFeedController;
