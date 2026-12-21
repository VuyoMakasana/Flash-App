'use strict';

const BaseModel = require('./BaseModel');
const { productPhotos } = require('../utils/productCatalog');

// Feed phase 1, PR 2: a store's own Feed posts, for the store portal
// (decision 1: owner and store_manager post). Every query is scoped to the
// token's store (store_id = $storeId), so another store's post is simply not
// found (404), never "forbidden" (which would confirm it exists).
//
// feed_post_products.product_id and store_id are varchar(100) from before
// stores posted, and stores.id / flash_inventory.id are uuid: they are not
// foreign keys (founder's v50 review note, 2026-12-21). So a product is only
// ever tagged after it is checked here to be this store's own active product,
// and customers' reads re-check it against the post's store (Feed.js).

const MAX_POST_PHOTOS = 5; // v50's feed_posts_image_urls_check
const MAX_POST_PRODUCTS = 6;

const POST_COLUMNS = `fp.id, fp.caption, fp.image_url, fp.image_urls, fp.likes_count, fp.comments_count,
       fp.removed_by_admin, fp.created_at, fp.updated_at`;

// Thrown inside a transaction to say "not this store's live post": the
// transaction rolls back and the caller gets null.
const NOT_FOUND = Symbol('store-feed-post-not-found');

class StoreFeedPost extends BaseModel {
  // The store's posts, newest first. Posts the store deleted are gone; posts
  // Flash removed are listed with removed_by_admin so the portal can say so.
  static async list(storeId, page = 1, limit = 20) {
    const result = await this.query(
      `SELECT ${POST_COLUMNS}
         FROM feed_posts fp
        WHERE fp.store_id = $1 AND fp.is_active = true
        ORDER BY fp.created_at DESC, fp.id DESC
        LIMIT $2 OFFSET $3`,
      [storeId, limit, (page - 1) * limit],
    );
    const products = await this.taggedProducts(this, storeId, result.rows.map((r) => r.id));
    return {
      posts: result.rows.map((row) => this.toPortalPost(row, products.get(row.id) || [])),
      page,
      hasMore: result.rows.length === limit,
    };
  }

  static async get(storeId, postId) {
    const result = await this.query(
      `SELECT ${POST_COLUMNS} FROM feed_posts fp
        WHERE fp.id = $1 AND fp.store_id = $2 AND fp.is_active = true`,
      [postId, storeId],
    );
    if (!result.rows.length) return null;
    const products = await this.taggedProducts(this, storeId, [postId]);
    return this.toPortalPost(result.rows[0], products.get(postId) || []);
  }

  // The store sees every product it tagged, deactivated ones included (so it
  // can see why a customer doesn't), and only its own.
  static async taggedProducts(runner, storeId, postIds) {
    const byPost = new Map();
    if (!postIds.length) return byPost;
    const result = await runner.query(
      `SELECT fpp.post_id, fi.id, fi.product_name, fi.price, fi.image_url, fi.image_urls,
              fi.is_active, fi.coming_soon
         FROM feed_post_products fpp
         JOIN flash_inventory fi ON fi.id::text = fpp.product_id AND fi.store_id = $1
        WHERE fpp.post_id = ANY($2::uuid[])
        ORDER BY fi.product_name ASC, fi.id ASC`,
      [storeId, postIds],
    );
    for (const row of result.rows) {
      if (!byPost.has(row.post_id)) byPost.set(row.post_id, []);
      byPost.get(row.post_id).push({
        id: row.id,
        product_name: row.product_name,
        price: row.price,
        image_url: productPhotos(row)[0] || null,
        is_active: row.is_active === true,
        coming_soon: row.coming_soon === true,
      });
    }
    return byPost;
  }

  static toPortalPost(row, products) {
    const photos = productPhotos(row);
    return {
      id: row.id,
      caption: row.caption,
      photos,
      image_url: photos[0] || row.image_url,
      likes_count: row.likes_count,
      comments_count: row.comments_count,
      removed_by_admin: row.removed_by_admin === true,
      created_at: row.created_at,
      updated_at: row.updated_at,
      products,
    };
  }

  // The given ids that are this store's own active products (coming soon
  // allowed: a post can tease a product before it can be bought).
  static async ownProducts(runner, storeId, productIds) {
    if (!productIds.length) return [];
    const result = await runner.query(
      `SELECT id, product_name, price FROM flash_inventory
        WHERE store_id = $1 AND id = ANY($2::uuid[]) AND is_active = true`,
      [storeId, productIds],
    );
    return result.rows;
  }

  static async tagProducts(client, postId, storeId, products) {
    for (const p of products) {
      await client.query(
        `INSERT INTO feed_post_products (post_id, product_id, product_name, price, store_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [postId, String(p.id), p.product_name, p.price, String(storeId)],
      );
    }
  }

  // Creates a post with its first photo (feed_posts.image_url is NOT NULL).
  // Returns the post, or { error: 'PRODUCTS' } if a product stopped being
  // this store's active product since the controller checked (nothing is
  // written, so the caller can discard the uploaded photo).
  static async create(storeId, { imageUrl, caption, productIds }) {
    return this.transaction(async (client) => {
      const products = await this.ownProducts(client, storeId, productIds);
      if (products.length !== productIds.length) return { error: 'PRODUCTS' };
      const inserted = await client.query(
        `INSERT INTO feed_posts (store_id, image_url, image_urls, caption)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [storeId, imageUrl, JSON.stringify([imageUrl]), caption || null],
      );
      const postId = inserted.rows[0].id;
      await this.tagProducts(client, postId, storeId, products);
      return { id: postId };
    });
  }

  // Locks the store's live post. NOT_FOUND if there is none; { error:
  // 'REMOVED' } if Flash removed it (the store can delete it, not change it).
  static async lockForEdit(client, storeId, postId) {
    const result = await client.query(
      `SELECT ${POST_COLUMNS} FROM feed_posts fp
        WHERE fp.id = $1 AND fp.store_id = $2 AND fp.is_active = true
        FOR UPDATE`,
      [postId, storeId],
    );
    if (!result.rows.length) throw NOT_FOUND;
    return result.rows[0];
  }

  // Changes the caption and/or the tagged products (each only if given).
  // Returns { id }, { error: 'REMOVED' | 'PRODUCTS' }, or null if not found.
  static async update(storeId, postId, { caption, productIds }) {
    return this.inTransaction(async (client) => {
      const post = await this.lockForEdit(client, storeId, postId);
      if (post.removed_by_admin) return { error: 'REMOVED' };
      if (productIds !== undefined) {
        const products = await this.ownProducts(client, storeId, productIds);
        if (products.length !== productIds.length) return { error: 'PRODUCTS' };
        await client.query('DELETE FROM feed_post_products WHERE post_id = $1', [postId]);
        await this.tagProducts(client, postId, storeId, products);
      }
      await client.query(
        `UPDATE feed_posts SET caption = CASE WHEN $2 THEN $3 ELSE caption END, updated_at = NOW()
          WHERE id = $1`,
        [postId, caption !== undefined, caption || null],
      );
      return { id: postId };
    });
  }

  // Sets the post's photos under the lock. `change(photos)` returns the new
  // list, or { error, status } to refuse (nothing written). The first photo
  // is the cover and is kept in image_url for apps that only read that.
  // Returns { id, photos }, { error, status }, or null if not found.
  static async writePhotos(storeId, postId, change) {
    return this.inTransaction(async (client) => {
      const post = await this.lockForEdit(client, storeId, postId);
      if (post.removed_by_admin) return { error: 'REMOVED' };
      const next = change(productPhotos(post));
      if (!Array.isArray(next)) return next;
      await client.query(
        `UPDATE feed_posts SET image_urls = $2, image_url = $3, updated_at = NOW() WHERE id = $1`,
        [postId, JSON.stringify(next), next[0]],
      );
      return { id: postId, photos: next };
    });
  }

  // The store deletes its post: hidden everywhere (is_active = false), kept
  // with its comments and reports as evidence. Allowed even after Flash
  // removed it. True if it was the store's live post.
  static async softDelete(storeId, postId) {
    const result = await this.query(
      `UPDATE feed_posts SET is_active = false, updated_at = NOW()
        WHERE id = $1 AND store_id = $2 AND is_active = true
        RETURNING id`,
      [postId, storeId],
    );
    return result.rows.length > 0;
  }

  static async inTransaction(work) {
    try {
      return await this.transaction(work);
    } catch (err) {
      if (err === NOT_FOUND) return null;
      throw err;
    }
  }
}

StoreFeedPost.MAX_POST_PHOTOS = MAX_POST_PHOTOS;
StoreFeedPost.MAX_POST_PRODUCTS = MAX_POST_PRODUCTS;
module.exports = StoreFeedPost;
