const BaseModel = require("./BaseModel");

// Admin action audit log (Phase 0, docs/audits/ADMIN_PANEL_AUDIT_AND_VISION.md).
// Append-only, same shape as driver_wallet_ledger — one row per real
// admin-mutating action. Logged as a best-effort call after the action's own
// transaction has already committed (same convention as notifyOrderStatusChange
// / socket emits elsewhere in this codebase) — a lost audit-log write must
// never roll back or block the real action it's describing.
class AdminAction extends BaseModel {
  /**
   * The same insert, but it THROWS -- partner stores Stage 0 PR 9.
   *
   * log() above swallows its error and is usually not even awaited, which is
   * the right trade for most of this panel: losing the note that an admin
   * acknowledged an SOS must not break acknowledging it.
   *
   * It is the wrong trade for the store lifecycle. Accepting, rejecting,
   * suspending or reactivating a shop decides whether a business can trade,
   * and PR 8 already made gate 5's mark non-swallowing for the same reason --
   * there, because the row IS the gate. Here, because "who took this shop
   * offline, and when" has to stay answerable.
   *
   * What this CANNOT do, stated plainly because the caller's wording depends
   * on it: the lifecycle change has already committed by the time this runs.
   * A throw here cannot undo it. It can only make the panel say so instead of
   * reporting a clean success -- see adminPanel.js's AUDIT_FAILED notice.
   */
  static async logStrict(adminId, actionType, targetTable = null, targetId = null, metadata = null) {
    await this.query(
      `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5)`,
      [adminId, actionType, targetTable, targetId, metadata ? JSON.stringify(metadata) : null],
    );
  }

  static async log(adminId, actionType, targetTable = null, targetId = null, metadata = null) {
    try {
      await this.query(
        `INSERT INTO admin_actions (admin_id, action_type, target_table, target_id, metadata)
         VALUES ($1, $2, $3, $4, $5)`,
        [adminId, actionType, targetTable, targetId, metadata ? JSON.stringify(metadata) : null],
      );
    } catch (err) {
      console.error("[AdminAction] log error:", err.message);
    }
  }

  static async getRecent(limit = 100) {
    const result = await this.query(
      `SELECT aa.*, a.name as admin_name, a.email as admin_email
       FROM admin_actions aa
       JOIN admins a ON a.id = aa.admin_id
       ORDER BY aa.created_at DESC LIMIT $1`,
      [limit],
    );
    return result.rows;
  }
}

module.exports = AdminAction;
