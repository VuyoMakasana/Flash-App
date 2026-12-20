const Feed = require("../models/Feed");

// FI-297: at most 20 posts per page. `limit` used to go straight into the SQL,
// so ?limit=100000 asked the database for everything in one request. A bad,
// missing or out-of-range value falls back to the default instead of failing:
// the apps only ever send ?page=N.
const FEED_PAGE_SIZE = 20;

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

// FI-296: customers can't post to the Feed (founder decision, Feed phase 1:
// stores post first, customer posts come later and separately). The open
// endpoint accepted any image link from any signed-in customer and showed it
// to everyone, with no moderation. No app version can post (the composer only
// ever showed an alert), so nothing that works today stops working.
const POSTING_OFF = Object.freeze({
  error: "Posting to the Feed isn't available yet.",
  code: "FEED_POSTING_OFF",
});

class FeedController {
  static async getFeed(req, res) {
    const page = toPositiveInt(req.query.page, 1);
    const limit = Math.min(toPositiveInt(req.query.limit, FEED_PAGE_SIZE), FEED_PAGE_SIZE);
    try {
      const result = await Feed.getFeed(req.userId, page, limit);
      res.json(result);
    } catch (err) {
      console.error("[Feed] getFeed error:", err.message);
      res.status(500).json({ error: "Failed to fetch feed" });
    }
  }

  static async createPost(req, res) {
    return res.status(403).json(POSTING_OFF);
  }

  static async likePost(req, res) {
    const { postId } = req.params;
    try {
      const liked = await Feed.toggleLike(postId, req.userId);
      res.json({ liked });
    } catch (err) {
      console.error("[Feed] likePost error:", err.message);
      res.status(500).json({ error: "Failed to like post" });
    }
  }

  static async getComments(req, res) {
    const { postId } = req.params;
    try {
      const comments = await Feed.getComments(postId);
      res.json({ comments });
    } catch (err) {
      console.error("[Feed] getComments error:", err.message);
      res.status(500).json({ error: "Failed to fetch comments" });
    }
  }

  static async addComment(req, res) {
    const { postId } = req.params;
    const { content } = req.body;
    if (!content?.trim()) {
      return res.status(400).json({ error: "Comment cannot be empty" });
    }

    try {
      const comment = await Feed.addComment(postId, req.userId, content.trim());
      res.status(201).json({ comment });
    } catch (err) {
      console.error("[Feed] addComment error:", err.message);
      res.status(500).json({ error: "Failed to add comment" });
    }
  }

  static async deletePost(req, res) {
    const { postId } = req.params;
    try {
      const deleted = await Feed.deletePost(postId, req.userId);
      if (!deleted) {
        return res.status(404).json({ error: "Post not found" });
      }
      res.json({ success: true });
    } catch (err) {
      console.error("[Feed] deletePost error:", err.message);
      res.status(500).json({ error: "Failed to delete post" });
    }
  }
}

module.exports = FeedController;
