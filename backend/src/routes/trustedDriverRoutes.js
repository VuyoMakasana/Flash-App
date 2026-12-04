const express = require("express");
const router = express.Router();
const { authenticate, requireRole, requireApprovedDriver } = require("../middleware/auth");
const { validateId } = require("../middleware/validation");
const { trustRequestLimiter } = require("../middleware/rateLimiter");
const TrustedDriverController = require("../controllers/trustedDriverController");

router.get("/", authenticate, requireRole("user"), TrustedDriverController.getTrustedDrivers);
router.get("/pending", authenticate, requireRole("user"), TrustedDriverController.getPendingRequests);
router.post("/:driverId/request", authenticate, requireRole("user"), validateId, trustRequestLimiter, TrustedDriverController.sendTrustRequest);
router.delete("/:driverId", authenticate, requireRole("user"), validateId, TrustedDriverController.removeTrustedDriver);
// FI-025 (#54): becoming a customer's trusted driver leads to orders, so approved drivers only.
router.get("/requests", authenticate, requireRole("driver"), requireApprovedDriver, TrustedDriverController.getDriverRequests);
router.patch("/:requestId/respond", authenticate, requireRole("driver"), requireApprovedDriver, validateId, TrustedDriverController.respondToRequest);
router.delete("/remove-self/:userId", authenticate, requireRole("driver"), validateId, TrustedDriverController.removeSelf);
router.get("/:driverId/status", authenticate, requireRole("user"), validateId, TrustedDriverController.checkDriverStatus);

module.exports = router;