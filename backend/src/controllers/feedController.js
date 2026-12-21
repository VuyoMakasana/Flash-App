const Feed = require("../models/Feed");
const { canUseFeed } = require("../services/feedAccess");
const { checkComment } = require("../utils/feedText");
const { sendAdminAlertEmail } = require("../services/emailService");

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

// Report reasons the apps can send (decision 5). Changing this list needs no
// migration: feed_reports.reason is free text, 1-50 characters.
const REPORT_REASONS = Object.freeze(["spam", "offensive", "harassment", "scam", "other"]);
const REPORT_DETAILS_MAX = 1000;

const NOT_FOUND_POST = { error: "This post isn't available.", code: "POST_NOT_FOUND" };
const NOT_FOUND_COMMENT = { error: "This comment isn't available.", code: "COMMENT_NOT_FOUND" };

function reportInput(body) {
  const reason = typeof body?.reason === "string" ? body.reason.trim().toLowerCase() : "";
  if (!REPORT_REASONS.includes(reason)) {
    return { error: `Choose a reason: ${REPORT_REASONS.join(", ")}.`, code: "BAD_REASON" };
  }
  const raw = body?.details;
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return { error: "Details must be text.", code: "BAD_DETAILS" };
  }
  const details = typeof raw === "string" ? raw.trim() : "";
  if (details.length > REPORT_DETAILS_MAX) {
    return { error: `Details can be at most ${REPORT_DETAILS_MAX} characters.`, code: "BAD_DETAILS" };
  }
  return { reason, details: details || null };
}

// Decision 8: every new report emails both admin addresses (#132). Sent after
// the answer; a failed email never changes it. It says what was reported and
// why, never who reported it or what they wrote: the panel shows that.
function alertAdmins(report) {
  sendAdminAlertEmail({
    subject: "New Feed report",
    lines: [
      `What: a ${report.comment_id ? "comment" : "post"}`,
      `Reason: ${report.reason}`,
      `Report: ${report.id}`,
      `Post: ${report.post_id}`,
      ...(report.comment_id ? [`Comment: ${report.comment_id}`] : []),
    ],
  }).catch((err) => console.error("[Feed] report alert email failed:", err.message));
}

function answerReport(res, result) {
  if (result === "not_found") return res.status(404).json(NOT_FOUND_POST);
  if (result === "duplicate") {
    return res.status(409).json({ error: "You've already reported this.", code: "ALREADY_REPORTED" });
  }
  if (result === "own") {
    return res.status(400).json({ error: "You can't report your own comment.", code: "OWN_COMMENT" });
  }
  alertAdmins(result);
  return res.status(201).json({ reported: true });
}

class FeedController {
  // While the Feed is off for this customer, the answer is an empty page with
  // feed_enabled: false (a 200, so every app version shows its normal empty
  // state rather than an error).
  static async getFeed(req, res) {
    const page = toPositiveInt(req.query.page, 1);
    const limit = Math.min(toPositiveInt(req.query.limit, FEED_PAGE_SIZE), FEED_PAGE_SIZE);
    try {
      if (!(await canUseFeed(req.userId))) {
        return res.json({ posts: [], page, hasMore: false, feed_enabled: false });
      }
      const result = await Feed.getFeed(req.userId, page, limit);
      res.json({ ...result, feed_enabled: true });
    } catch (err) {
      console.error("[Feed] getFeed error:", err.message);
      res.status(500).json({ error: "Failed to fetch feed" });
    }
  }

  static async createPost(req, res) {
    return res.status(403).json(POSTING_OFF);
  }

  static async likePost(req, res) {
    try {
      const result = await Feed.toggleLike(req.params.postId, req.userId);
      if (!result) return res.status(404).json(NOT_FOUND_POST);
      res.json(result);
    } catch (err) {
      console.error("[Feed] likePost error:", err.message);
      res.status(500).json({ error: "Failed to like post" });
    }
  }

  static async getComments(req, res) {
    try {
      const comments = await Feed.getComments(req.params.postId, req.userId);
      if (!comments) return res.status(404).json(NOT_FOUND_POST);
      res.json({ comments });
    } catch (err) {
      console.error("[Feed] getComments error:", err.message);
      res.status(500).json({ error: "Failed to fetch comments" });
    }
  }

  static async addComment(req, res) {
    const checked = checkComment(req.body?.content);
    if (checked.error) return res.status(400).json(checked);
    try {
      const comment = await Feed.addComment(req.params.postId, req.userId, checked.text);
      if (!comment) return res.status(404).json(NOT_FOUND_POST);
      res.status(201).json({ comment });
    } catch (err) {
      console.error("[Feed] addComment error:", err.message);
      res.status(500).json({ error: "Failed to add comment" });
    }
  }

  static async deleteComment(req, res) {
    try {
      const deleted = await Feed.deleteOwnComment(req.params.commentId, req.userId);
      if (!deleted) return res.status(404).json(NOT_FOUND_COMMENT);
      res.json({ deleted: true });
    } catch (err) {
      console.error("[Feed] deleteComment error:", err.message);
      res.status(500).json({ error: "Failed to delete comment" });
    }
  }

  static async reportPost(req, res) {
    const input = reportInput(req.body);
    if (input.error) return res.status(400).json(input);
    try {
      return answerReport(res, await Feed.reportPost(req.params.postId, req.userId, input.reason, input.details));
    } catch (err) {
      console.error("[Feed] reportPost error:", err.message);
      res.status(500).json({ error: "Failed to send the report" });
    }
  }

  static async reportComment(req, res) {
    const input = reportInput(req.body);
    if (input.error) return res.status(400).json(input);
    try {
      const result = await Feed.reportComment(req.params.commentId, req.userId, input.reason, input.details);
      if (result === "not_found") return res.status(404).json(NOT_FOUND_COMMENT);
      return answerReport(res, result);
    } catch (err) {
      console.error("[Feed] reportComment error:", err.message);
      res.status(500).json({ error: "Failed to send the report" });
    }
  }

  static async blockCommentAuthor(req, res) {
    try {
      const result = await Feed.blockCommentAuthor(req.params.commentId, req.userId);
      if (result === "not_found") return res.status(404).json(NOT_FOUND_COMMENT);
      if (result === "self") {
        return res.status(400).json({ error: "You can't block yourself.", code: "OWN_COMMENT" });
      }
      res.json({ blocked: true, name: result.name });
    } catch (err) {
      console.error("[Feed] blockCommentAuthor error:", err.message);
      res.status(500).json({ error: "Failed to block" });
    }
  }

  // Decision 7. Not behind the Feed switch: a customer can always see and
  // undo their blocks.
  static async listBlocks(req, res) {
    try {
      res.json({ blocks: await Feed.listBlocks(req.userId) });
    } catch (err) {
      console.error("[Feed] listBlocks error:", err.message);
      res.status(500).json({ error: "Failed to load blocked accounts" });
    }
  }

  static async unblock(req, res) {
    try {
      const done = await Feed.unblock(req.params.blockId, req.userId);
      if (!done) return res.status(404).json({ error: "Block not found", code: "BLOCK_NOT_FOUND" });
      res.json({ unblocked: true });
    } catch (err) {
      console.error("[Feed] unblock error:", err.message);
      res.status(500).json({ error: "Failed to unblock" });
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

FeedController.REPORT_REASONS = REPORT_REASONS;
module.exports = FeedController;
