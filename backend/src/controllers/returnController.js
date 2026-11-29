const Return = require("../models/Return");
const AdminAction = require("../models/AdminAction");
const s3Service = require("../services/s3Service");
const { detectRealMimeType } = require("../utils/fileSignature");
const returnsSchema = require("../services/returnsSchema");

class ReturnController {
  // POST /api/returns/:orderId and POST /api/orders/:orderId/return (the app
  // uses the second). PR G2 (#108):
  //   - v46 applied: the Terms Part B flow (return_type required; photos for
  //     wrong / damaged / faulty, uploaded only after the order is checked as
  //     the customer's own; their bytes must really be JPG or PNG);
  //   - v46 not applied yet: the pre-v46 flow, unchanged, for a request
  //     without return_type; a new-style request is refused with a clear
  //     "being updated" message (it must never be charged the old way).
  static async requestReturn(req, res) {
    const { orderId } = req.params;
    const body = req.body || {};
    const io = req.app.get("io");
    const newFlow = body.return_type !== undefined && body.return_type !== null && body.return_type !== "";

    // Review of #109: if the check fails, nothing is written (neither flow);
    // the customer is asked to try again.
    let v46;
    try {
      v46 = await returnsSchema.hasReturnsPolicyColumns({ throwOnError: true });
    } catch (_) {
      return res.status(503).json({
        error: "Returns are unavailable for a moment. Please try again shortly.",
        code: "RETURNS_UNAVAILABLE",
      });
    }
    if (v46 || newFlow) {
      return ReturnController.requestReturnV46(req, res, { v46, newFlow, orderId, body, io });
    }

    const { items, reason } = body;
    try {
      const returnRequest = await Return.requestReturn(
        orderId,
        req.userId,
        items,
        reason,
        io,
      );
      res.status(201).json({ returnRequest });
    } catch (err) {
      const clientErrors = [
        "Order not found",
        "Not your order",
        "Can only return delivered orders",
        "Return eligibility cannot be verified for this order",
        "At least one item must be selected for return",
        "One or more selected items do not belong to this order",
        "Quantity returned must be a positive whole number",
        "Cannot return more than the originally purchased quantity",
      ];
      // Startswith, not an exact string in the array above — this message
      // embeds ELIGIBILITY_WINDOW_HOURS (Return.js), so an exact match would
      // silently break again if that constant ever changes.
      if (clientErrors.includes(err.message) || err.message.startsWith("Returns open")) {
        return res.status(400).json({ error: err.message });
      }
      if (err.message === "Return already requested") {
        return res.status(409).json({ error: err.message });
      }
      if (err.message.startsWith("Selected items must total at least")) {
        return res.status(400).json({ error: err.message });
      }
      console.error("[Return] requestReturn error:", err.message);
      res.status(500).json({ error: "Failed to request return" });
    }
  }

  static async requestReturnV46(req, res, { v46, newFlow, orderId, body, io }) {
    if (!v46) {
      return res.status(503).json({
        error: "Returns are being updated. Please try again in a few minutes.",
        code: "RETURNS_UPGRADING",
      });
    }
    if (!newFlow) {
      return res.status(400).json({ error: "Choose why you're returning the item.", code: "RETURN_TYPE_REQUIRED" });
    }

    let items = body.items;
    if (typeof items === "string") {
      try {
        items = JSON.parse(items);
      } catch (_) {
        return res.status(400).json({ error: "The selected items are not valid." });
      }
    }
    const files = Array.isArray(req.files) ? req.files : [];
    for (const file of files) {
      if (!["image/jpeg", "image/png"].includes(detectRealMimeType(file.buffer))) {
        return res.status(400).json({ error: "Each photo must be a real JPG or PNG image." });
      }
    }

    const uploaded = [];
    try {
      // The order must be this customer's (and returnable) before anything
      // is uploaded; the request below re-checks everything in a transaction.
      await Return.loadOrderForReturn(Return, orderId, req.userId);
      for (const file of files) {
        const r = await s3Service.uploadFile(file, "flash-return-evidence");
        uploaded.push({ publicId: r.publicId, resourceType: r.resourceType || "image" });
      }
      const returnRequest = await Return.requestReturnV46(orderId, req.userId, { ...body, items }, uploaded, io);
      return res.status(201).json({ returnRequest });
    } catch (err) {
      // Review of #109: a failed clean-up is logged with the storage id, so
      // an orphaned photo can be found and removed.
      for (const photo of uploaded) {
        Promise.resolve()
          .then(() => s3Service.deleteFile(photo.publicId, photo.resourceType))
          .catch((e) => console.warn(`[Return] could not delete an unused return photo ${photo.publicId} (${photo.resourceType}):`, e?.message));
      }
      if (err.status) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
      console.error("[Return] requestReturnV46 error:", err.message);
      return res.status(500).json({ error: "Failed to request return" });
    }
  }

  // GET /api/returns/:orderId/options: what the app shows before the customer
  // confirms (Terms B5 step 3): each reason's window, remedies, photos rule
  // and collection fee, and the items with their B3 status. Read-only.
  static async getReturnOptions(req, res) {
    try {
      const options = await Return.getReturnOptions(req.params.orderId, req.userId);
      return res.json(options);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[Return] getReturnOptions error:", err.message);
      return res.status(500).json({ error: "Failed to load return options" });
    }
  }

  // POST /api/returns/:returnId/decide (admin): approve or reject after
  // inspection (Terms B5 steps 5-6). Audited in admin_actions.
  static async decideAfterInspection(req, res) {
    const { returnId } = req.params;
    const decision = String(req.body?.decision || "");
    const notes = req.body?.notes;
    try {
      const result = await Return.decideAfterInspection(returnId, { decision, notes, adminId: req.userId });
      AdminAction.log(req.userId, "return_inspection_decision", "return_requests", returnId, {
        decision, status: result.status, notes: notes || null, refundId: result.refund?.id || null,
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      AdminAction.log(req.userId, "return_inspection_decision_failed", "return_requests", returnId, {
        decision, error: err.message,
      });
      if (err.status) return res.status(err.status).json({ error: err.message });
      return res.status(400).json({ error: err.message || "Failed to record the decision" });
    }
  }

  static async getPendingReturns(req, res) {
    try {
      const returns = await Return.getPendingForAdmin();
      res.json({ returns });
    } catch (err) {
      console.error("[Return] getPendingReturns error:", err.message);
      res.status(500).json({ error: "Failed to fetch pending returns" });
    }
  }

  static async getCredits(req, res) {
    try {
      const credits = await Return.getCredits(req.userId);
      res.json(credits);
    } catch (err) {
      console.error("[Return] getCredits error:", err.message);
      res.status(500).json({ error: "Failed to fetch store credits" });
    }
  }

  static async getUserReturns(req, res) {
    try {
      const returns = await Return.getUserReturns(req.userId);
      res.json({ returns });
    } catch (err) {
      console.error("[Return] getUserReturns error:", err.message);
      res.status(500).json({ error: "Failed to fetch returns" });
    }
  }

  static async approveReturn(req, res) {
    const { returnId } = req.params;
    try {
      const result = await Return.approveReturn(returnId, req.userId);
      AdminAction.log(req.userId, "return_approve", "return_requests", returnId);
      res.json({ success: true, ...result });
    } catch (err) {
      if (err.message === "Return not found") {
        return res.status(404).json({ error: "Return not found" });
      }
      if (err.message === "Return request is not awaiting approval") {
        return res.status(409).json({ error: err.message });
      }
      console.error("[Return] approveReturn error:", err.message);
      res.status(500).json({ error: "Failed to approve return" });
    }
  }

  static async rejectReturn(req, res) {
    const { returnId } = req.params;
    const { rejectionReason } = req.body;
    try {
      const result = await Return.rejectReturn(returnId, req.userId, rejectionReason);
      AdminAction.log(req.userId, "return_reject", "return_requests", returnId, { rejectionReason: rejectionReason || null });
      res.json({ success: true, returnRequest: result });
    } catch (err) {
      if (err.message === "Return not found") {
        return res.status(404).json({ error: "Return not found" });
      }
      if (err.message === "Return request is not in a rejectable state") {
        return res.status(409).json({ error: err.message });
      }
      // Second review of #109: Part B rules (reason required; collected
      // returns go through "Decide after inspection").
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[Return] rejectReturn error:", err.message);
      res.status(500).json({ error: "Failed to reject return" });
    }
  }

  static async finalizeRefund(req, res) {
    const { returnId } = req.params;
    try {
      const result = await Return.finalizeRefund(returnId, req.userId);
      AdminAction.log(req.userId, "return_finalize_refund", "return_requests", returnId);
      res.json({ success: true, ...result });
    } catch (err) {
      if (err.message === "Return not found") {
        return res.status(404).json({ error: "Return not found" });
      }
      if (
        err.message === "Return request is not awaiting final review" ||
        err.message === "Reverse-delivery order has not been completed yet"
      ) {
        return res.status(409).json({ error: err.message });
      }
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error("[Return] finalizeRefund error:", err.message);
      res.status(500).json({ error: "Failed to finalize refund" });
    }
  }
}

module.exports = ReturnController;
