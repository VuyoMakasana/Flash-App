const BaseModel = require("./BaseModel");
const { toPublicProduct, productPhotos } = require("../utils/productCatalog");
const { commenterName } = require("../utils/feedText");
const { customerStoreFilterSql } = require("../services/partnerStores");

// Feed phase 1 (founder plan, 2026-12-20): stores post, customers read, like,
// comment, report and block.
//
// A post customers can see: a STORE post (store_id set), not deleted by the
// store (is_active), not removed by Flash (removed_by_admin), from a store that
// is active and approved (the same rule the catalog applies, Inventory.js).
// Customer posts (user_id set) are never shown: customers can't post in
// phase 1, so any that exist are from before it.
//
// Partner stores Stage 0 PR 4: `partnerFilter` adds "and it is Flash's own
// stock" to that same store row while the `partner_stores` switch is off, so
// a partner store's posts -- and the product cards tagged on them -- are not
// shown, for the same reason and in the same clause as a suspended store's.
// The Feed switch is ON in production, so without this a partner store's posts
// would reach customers while the partner side is still off. It is '' when
// partner stores are live, leaving today's SQL unchanged.
//
// Every caller resolves the fragment BEFORE opening a transaction and passes
// it in (see services/partnerStores.js for why that matters).
const postIsVisibleSql = (partnerFilter) => `fp.store_id IS NOT NULL
      AND fp.is_active = true
      AND fp.removed_by_admin = false
      AND EXISTS (SELECT 1 FROM stores s
                   WHERE s.id = fp.store_id AND s.is_active = true AND s.status = 'approved'${partnerFilter})`;

// A tagged product a customer can see: active, and from the post's own store.
// feed_post_products.product_id and store_id are varchar (from before stores
// posted), so neither is trusted as a link: the product is matched by id AND
// must belong to the post's store (founder's v50 review note, 2026-12-21).
const TAGGED_PRODUCT_COLUMNS = `fpp.post_id, fpp.id AS tag_id, fpp.tap_x, fpp.tap_y,
       fi.id, fi.product_name, fi.category, fi.brand, fi.price, fi.sizes, fi.stock_by_size,
       fi.image_url, fi.image_urls, fi.description, fi.is_active, fi.coming_soon,
       fi.created_at, fi.updated_at`;

// Thrown inside a transaction to say "not visible / not yours": inTransaction
// turns it into null after the rollback, so nothing is written.
const NOT_FOUND = Symbol("feed-not-found");

class Feed extends BaseModel {
  // GET /api/feed. Newest first; `limit` is capped by the controller.
  static async getFeed(userId, page = 1, limit = 20) {
    const offset = (page - 1) * limit;
    const POST_IS_VISIBLE = postIsVisibleSql(await customerStoreFilterSql("s", { viewerId: userId }));
    const result = await this.query(
      `SELECT fp.id, fp.caption, fp.image_url, fp.image_urls, fp.likes_count, fp.comments_count,
              fp.created_at, s.id AS store_id, s.name AS store_name, s.logo_url AS store_logo_url,
              EXISTS (SELECT 1 FROM feed_likes fl WHERE fl.post_id = fp.id AND fl.user_id = $3) AS liked_by_me
         FROM feed_posts fp
         JOIN stores s ON s.id = fp.store_id
        WHERE ${POST_IS_VISIBLE}
        ORDER BY fp.created_at DESC, fp.id DESC
        LIMIT $1 OFFSET $2`,
      [limit, offset, userId],
    );
    const products = await this.taggedProducts(result.rows.map((r) => r.id));
    return {
      posts: result.rows.map((row) => this.toCustomerPost(row, products.get(row.id) || [])),
      page,
      hasMore: result.rows.length === limit,
    };
  }

  static async taggedProducts(postIds) {
    const byPost = new Map();
    if (!postIds.length) return byPost;
    const result = await this.query(
      `SELECT ${TAGGED_PRODUCT_COLUMNS}
         FROM feed_post_products fpp
         JOIN feed_posts fp ON fp.id = fpp.post_id
         JOIN flash_inventory fi ON fi.id::text = fpp.product_id AND fi.store_id = fp.store_id
        WHERE fpp.post_id = ANY($1::uuid[]) AND fi.is_active = true
        ORDER BY fi.product_name ASC, fi.id ASC`,
      [postIds],
    );
    for (const row of result.rows) {
      if (!byPost.has(row.post_id)) byPost.set(row.post_id, []);
      byPost.get(row.post_id).push(row);
    }
    return byPost;
  }

  // Built from an explicit list of fields. The first block is what every app
  // version already reads (user_name is the store's name; user_id is null so
  // no app offers "delete" on a store's post; tagged_products lists AVAILABLE
  // products only, because apps from before coming-soon would offer to buy
  // one). The rest is new: photos, the store, and products in the catalog's
  // shape (coming-soon ones included, flagged).
  static toCustomerPost(row, productRows) {
    const photos = productPhotos(row);
    return {
      id: row.id,
      user_id: null,
      user_name: row.store_name,
      image_url: photos[0] || row.image_url,
      caption: row.caption,
      likes_count: row.likes_count,
      comments_count: row.comments_count,
      liked_by_me: row.liked_by_me,
      created_at: row.created_at,
      tagged_products: productRows
        .filter((p) => p.coming_soon !== true)
        .map((p) => ({
          id: p.tag_id, product_id: p.id, product_name: p.product_name, price: p.price,
          tap_x: p.tap_x, tap_y: p.tap_y,
        })),
      photos,
      store: { id: row.store_id, name: row.store_name, logo_url: row.store_logo_url },
      products: productRows.map(toPublicProduct),
    };
  }

  // The post, if customers can see it; locked when `lock` (for writes).
  //
  // `partnerFilter` comes from the caller, which resolves it before opening
  // any transaction. Callers that are not in one may leave it out and it is
  // resolved here; a caller that passes `runner` as a transaction client MUST
  // pass it (toggleLike and addComment both do), so the switch is never read
  // while a transaction is holding a pool connection.
  static async visiblePost(runner, postId, { lock = false, partnerFilter = null, viewerId = null } = {}) {
    const filter = partnerFilter === null ? await customerStoreFilterSql("s", { viewerId }) : partnerFilter;
    const result = await runner.query(
      `SELECT fp.id FROM feed_posts fp WHERE fp.id = $1 AND ${postIsVisibleSql(filter)}${lock ? " FOR UPDATE OF fp" : ""}`,
      [postId],
    );
    return result.rows[0] || null;
  }

  // FI-298: a like and its count change together, one at a time per post (the
  // post row is locked), and the count is recounted, so a double tap can't
  // error or leave it wrong. Null if customers can't see the post.
  static async toggleLike(postId, userId) {
    const partnerFilter = await customerStoreFilterSql("s", { viewerId: userId });
    return this.inTransaction(async (client) => {
      if (!(await this.visiblePost(client, postId, { lock: true, partnerFilter }))) throw NOT_FOUND;
      const removed = await client.query(
        "DELETE FROM feed_likes WHERE post_id = $1 AND user_id = $2 RETURNING id",
        [postId, userId],
      );
      const liked = removed.rows.length === 0;
      if (liked) {
        await client.query("INSERT INTO feed_likes (post_id, user_id) VALUES ($1, $2)", [postId, userId]);
      }
      const count = await client.query(
        `UPDATE feed_posts SET likes_count = (SELECT count(*) FROM feed_likes WHERE post_id = $1)
          WHERE id = $1 RETURNING likes_count`,
        [postId],
      );
      return { liked, likes_count: count.rows[0].likes_count };
    });
  }

  // Comments a customer sees on a visible post: not deleted, and none between
  // them and anyone they blocked or who blocked them (decision 7). No user id
  // is ever returned (decision 2: first name + last initial); `is_mine` lets
  // the app offer "Delete" on the viewer's own. Null if the post isn't visible.
  static async getComments(postId, viewerId) {
    if (!(await this.visiblePost(this, postId))) return null;
    const result = await this.query(
      `SELECT fc.id, fc.post_id, fc.content, fc.created_at, (fc.user_id = $2) AS is_mine, u.name AS author_name
         FROM feed_comments fc
         JOIN users u ON u.id = fc.user_id
        WHERE fc.post_id = $1 AND fc.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM user_blocks b
                           WHERE (b.blocker_id = $2 AND b.blocked_id = fc.user_id)
                              OR (b.blocker_id = fc.user_id AND b.blocked_id = $2))
        ORDER BY fc.created_at ASC, fc.id ASC
        LIMIT 100`,
      [postId, viewerId],
    );
    return result.rows.map((row) => this.toCustomerComment(row));
  }

  static toCustomerComment(row) {
    return {
      id: row.id,
      post_id: row.post_id,
      content: row.content,
      created_at: row.created_at,
      user_name: commenterName(row.author_name),
      is_mine: row.is_mine === true,
    };
  }

  // FI-299: only on a visible post. The comment and the count commit together.
  static async addComment(postId, userId, content) {
    const partnerFilter = await customerStoreFilterSql("s", { viewerId: userId });
    return this.inTransaction(async (client) => {
      if (!(await this.visiblePost(client, postId, { lock: true, partnerFilter }))) throw NOT_FOUND;
      const inserted = await client.query(
        `INSERT INTO feed_comments (post_id, user_id, content) VALUES ($1, $2, $3)
         RETURNING id, post_id, content, created_at, true AS is_mine,
                   (SELECT name FROM users WHERE id = $2) AS author_name`,
        [postId, userId, content],
      );
      await this.recountComments(client, postId);
      return this.toCustomerComment(inserted.rows[0]);
    });
  }

  static async recountComments(client, postId) {
    await client.query(
      `UPDATE feed_posts SET comments_count =
         (SELECT count(*) FROM feed_comments WHERE post_id = $1 AND deleted_at IS NULL)
        WHERE id = $1`,
      [postId],
    );
  }

  // A customer deletes their own comment: kept as evidence (soft delete), no
  // longer shown, and the count drops. Null if it isn't theirs or is gone.
  static async deleteOwnComment(commentId, userId) {
    return this.inTransaction(async (client) => {
      const deleted = await client.query(
        `UPDATE feed_comments SET deleted_at = NOW(), deleted_by = 'author'
          WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
          RETURNING post_id`,
        [commentId, userId],
      );
      if (!deleted.rows.length) throw NOT_FOUND;
      await this.recountComments(client, deleted.rows[0].post_id);
      return true;
    });
  }

  // Decision 5: a customer reports a visible post. Returns the report, or
  // "not_found" / "duplicate" (one report per person per post).
  static async reportPost(postId, reporterId, reason, details) {
    if (!(await this.visiblePost(this, postId, { viewerId: reporterId }))) return "not_found";
    return this.insertReport({ postId, commentId: null, reporterId, reason, details });
  }

  // A customer reports someone else's comment on a visible post. The post is
  // taken from the comment, never from the client.
  static async reportComment(commentId, reporterId, reason, details) {
    const POST_IS_VISIBLE = postIsVisibleSql(await customerStoreFilterSql("s", { viewerId: reporterId }));
    const result = await this.query(
      `SELECT fc.id, fc.post_id, fc.user_id FROM feed_comments fc
         JOIN feed_posts fp ON fp.id = fc.post_id
        WHERE fc.id = $1 AND fc.deleted_at IS NULL AND ${POST_IS_VISIBLE}`,
      [commentId],
    );
    const comment = result.rows[0];
    if (!comment) return "not_found";
    if (comment.user_id === reporterId) return "own";
    return this.insertReport({ postId: comment.post_id, commentId, reporterId, reason, details });
  }

  static async insertReport({ postId, commentId, reporterId, reason, details }) {
    try {
      const result = await this.query(
        `INSERT INTO feed_reports (post_id, comment_id, reporter_id, reason, details)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, post_id, comment_id, reason, status, created_at`,
        [postId, commentId, reporterId, reason, details || null],
      );
      return result.rows[0];
    } catch (err) {
      if (err.code === "23505") return "duplicate";
      throw err;
    }
  }

  // Decision 7: block a comment's author. Who that is comes from the comment,
  // never from the client (the same IDOR-safe pattern as the chat block). It
  // uses user_blocks (user -> user), which can't affect driver matching: that
  // only reads user <-> driver rows. Only a comment the customer can see (not
  // deleted, on a visible post), so a comment id can't be used to look up
  // anyone's name. Returns { name } or "not_found" / "self".
  static async blockCommentAuthor(commentId, blockerId) {
    const POST_IS_VISIBLE = postIsVisibleSql(await customerStoreFilterSql("s", { viewerId: blockerId }));
    const result = await this.query(
      `SELECT fc.user_id, u.name FROM feed_comments fc
         JOIN users u ON u.id = fc.user_id
         JOIN feed_posts fp ON fp.id = fc.post_id
        WHERE fc.id = $1 AND fc.deleted_at IS NULL AND ${POST_IS_VISIBLE}`,
      [commentId],
    );
    const author = result.rows[0];
    if (!author) return "not_found";
    if (author.user_id === blockerId) return "self";
    await this.query(
      `INSERT INTO user_blocks (blocker_id, blocker_role, blocked_id, blocked_role, reason)
       VALUES ($1, 'user', $2, 'user', 'feed_comment')
       ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
      [blockerId, author.user_id],
    );
    return { name: commenterName(author.name) };
  }

  // Decision 7: "Blocked accounts" in Profile. Only customers this customer
  // blocked (user -> user), and never the blocked person's id.
  static async listBlocks(userId) {
    const result = await this.query(
      `SELECT b.id, b.created_at, u.name
         FROM user_blocks b JOIN users u ON u.id = b.blocked_id
        WHERE b.blocker_id = $1 AND b.blocker_role = 'user' AND b.blocked_role = 'user'
        ORDER BY b.created_at DESC
        LIMIT 200`,
      [userId],
    );
    return result.rows.map((r) => ({ id: r.id, name: commenterName(r.name), created_at: r.created_at }));
  }

  static async unblock(blockId, userId) {
    const result = await this.query(
      `DELETE FROM user_blocks
        WHERE id = $1 AND blocker_id = $2 AND blocker_role = 'user' AND blocked_role = 'user'
        RETURNING id`,
      [blockId, userId],
    );
    return result.rows.length > 0;
  }

  // Runs `work` in a transaction; NOT_FOUND inside it becomes null (rolled
  // back, nothing written).
  static async inTransaction(work) {
    try {
      return await this.transaction(work);
    } catch (err) {
      if (err === NOT_FOUND) return null;
      throw err;
    }
  }

  // ── From before phase 1 ──────────────────────────────────────────────────
  // createPost has no route (customers can't post, FI-296); the v50 schema
  // tests use it. deletePost backs DELETE /api/feed/:postId (a customer's own
  // old post).
  static async createPost(userId, imageUrl, caption, taggedProducts = []) {
    return await this.transaction(async (client) => {
      const post = await client.query(
        `INSERT INTO feed_posts (user_id, image_url, caption) VALUES ($1,$2,$3) RETURNING *`,
        [userId, imageUrl, caption || null],
      );

      const postId = post.rows[0].id;

      if (taggedProducts?.length) {
        for (const p of taggedProducts) {
          await client.query(
            `INSERT INTO feed_post_products (post_id, product_id, product_name, price, store_id, tap_x, tap_y)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [
              postId,
              p.product_id,
              p.product_name,
              p.price,
              p.store_id,
              p.tap_x,
              p.tap_y,
            ],
          );
        }
      }

      return post.rows[0];
    });
  }

  static async deletePost(postId, userId) {
    const result = await this.query(
      "UPDATE feed_posts SET is_active=false WHERE id=$1 AND user_id=$2 RETURNING id",
      [postId, userId],
    );
    return result.rows.length > 0;
  }
}

module.exports = Feed;
