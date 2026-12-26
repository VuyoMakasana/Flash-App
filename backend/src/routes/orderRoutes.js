const express = require("express");
const router = express.Router();
const { authenticate, requireRole, requireApprovedDriver } = require("../middleware/auth");
const { body } = require("express-validator");
const { validate, validateId } = require("../middleware/validation");
const { orderLimiter } = require("../middleware/rateLimiter");
const OrderController = require("../controllers/orderController");
const ReturnController = require("../controllers/returnController");
const { withReturnPhotos } = require("../middleware/upload");
const { requireFeature } = require("../middleware/requireFeature");

// orderLimiter (5/min) is scoped to this exact route, not the whole
// /api/orders/* prefix -- it was previously mounted in server.js as
// app.use("/api/orders/", orderLimiter), which as an Express path-prefix
// mount applied to every method under /api/orders/*, not just creation.
// That meant a driver's normal handful of status updates through one
// delivery, or a customer checking their order a couple of times, shared
// the same 5-per-minute-per-IP budget as order creation and could get
// blocked with a misleading "Too many orders created" error on requests
// that never created anything.
router.post(
  "/",
  orderLimiter,
  authenticate,
  requireRole("user"),
  requireFeature("new_orders"), // kill switch (L0.5b)
  OrderController.createOrder,
);
router.get(
  "/my-orders",
  authenticate,
  requireRole("user"),
  OrderController.getUserOrders,
);
router.get("/:orderId", authenticate, validateId, OrderController.getOrder);
router.get("/:orderId/photos", authenticate, validateId, OrderController.getOrderPhotos);
router.get("/:orderId/cancellation-preview", authenticate, requireRole("user"), validateId, OrderController.getCancellationPreview);
router.put(
  "/:orderId/status",
  authenticate,
  requireRole("driver"),
  // FI-025 (#54): onboarding drivers can sign in now; this stays approved-only.
  requireApprovedDriver,
  validateId,
  OrderController.updateOrderStatus,
);
// PR G2 (#108): the same handler as POST /api/returns/:orderId (it used to be
// a second copy in OrderController), with up to 5 evidence photos.
router.post(
  "/:orderId/return",
  authenticate,
  requireRole("user"),
  validateId,
  withReturnPhotos,
  ReturnController.requestReturn,
);
router.post(
  "/:orderId/select-driver",
  authenticate,
  requireRole("user"),
  validateId,
  OrderController.selectDriver,
);
router.post(
  "/:orderId/cancel",
  authenticate,
  requireRole("user"),
  validateId,
  OrderController.cancelOrder,
);
router.post(
  "/:orderId/rate-driver",
  authenticate,
  requireRole("user"),
  validateId,
  // FI-367: a TYPE check only, deliberately no length limit. Rating.submitRating
  // already truncates with String(comment).slice(0, 1000), so a rejecting length
  // validator would turn today's silent truncation into a 400 for app versions
  // that have no maxLength on the field -- a regression for existing installs,
  // which is the opposite of the point. The 500-char cap is the app's job.
  // `values: 'null'` so an absent comment and an explicit null both pass.
  validate([
    body("comment")
      .optional({ values: "null" })
      .isString()
      .withMessage("comment must be text"),
  ]),
  OrderController.rateDriver,
);

module.exports = router;
