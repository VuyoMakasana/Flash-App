const express = require("express");
const router = express.Router();
const { authenticate, requireRole } = require("../middleware/auth");
const { validateId } = require("../middleware/validation");
const { requireFeedAccess } = require("../middleware/requireFeedAccess");
const {
  feedCommentLimiter,
  feedLikeLimiter,
  feedReportLimiter,
} = require("../middleware/rateLimiter");
const FeedController = require("../controllers/feedController");

// Feed phase 1, PR 2: the customer side of the Feed.
//
// GET / answers every signed-in account. While the Feed is off for this
// customer it is an empty page with feed_enabled: false, so every app version
// shows its normal empty state. Every other Feed action needs the Feed on for
// this customer (the `feed` switch, or FEED_PREVIEW_USER_IDS) and answers
// 503 FEATURE_OFF otherwise.
//
// Blocked accounts (decision 7) and deleting your own comment are not behind
// the switch: a customer can always see and undo their blocks, and always
// take back what they wrote.
//
// authenticate runs before the limiters, so they count per customer, not per
// IP (many customers share one mobile-network IP).

const customer = [authenticate, requireRole("user")];

router.get("/", authenticate, FeedController.getFeed);
router.post("/", ...customer, FeedController.createPost);

router.get("/blocks", ...customer, FeedController.listBlocks);
router.delete("/blocks/:blockId", ...customer, validateId, FeedController.unblock);

router.delete("/comments/:commentId", ...customer, validateId, FeedController.deleteComment);
router.post(
  "/comments/:commentId/report",
  ...customer,
  validateId,
  requireFeedAccess(),
  feedReportLimiter,
  FeedController.reportComment,
);
router.post(
  "/comments/:commentId/block-author",
  ...customer,
  validateId,
  requireFeedAccess(),
  feedReportLimiter,
  FeedController.blockCommentAuthor,
);

router.post(
  "/:postId/like",
  ...customer,
  validateId,
  requireFeedAccess(),
  feedLikeLimiter,
  FeedController.likePost,
);
router.get(
  "/:postId/comments",
  authenticate,
  validateId,
  requireFeedAccess(),
  FeedController.getComments,
);
router.post(
  "/:postId/comments",
  ...customer,
  validateId,
  requireFeedAccess(),
  feedCommentLimiter,
  FeedController.addComment,
);
router.post(
  "/:postId/report",
  ...customer,
  validateId,
  requireFeedAccess(),
  feedReportLimiter,
  FeedController.reportPost,
);
router.delete("/:postId", ...customer, validateId, FeedController.deletePost);

module.exports = router;
