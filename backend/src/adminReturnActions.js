'use strict';

// PR G2 (#108): the admin panel side of returns under the Terms, Part B.
//
//   decideReturnAction  "Decide after inspection": once the item is back at
//     the store (the collection order is completed), approve or reject with
//     notes (required to reject; the customer is told). Approving does what
//     the customer asked for: a refund through RefundService.adminRefund, or a
//     replacement / repair arranged by the team. Return.decideAfterInspection
//     does the work; every attempt is written to admin_actions.
//   attachReturnEvidence  On a return's page: its type, chosen remedy,
//     whether a wrong / damaged item was reported after 48 hours, and its
//     evidence photos as short-lived signed links. Read with its own query,
//     so it works whether or not AdminJS loaded before v46 was applied.
//
// Built like adminRefundAction.js, so it can be tested without AdminJS.

const AdminAction = require('./models/AdminAction');
const Return = require('./models/Return');
const returnsSchema = require('./services/returnsSchema');
const s3Service = require('./services/s3Service');
const pool = require('./config/database');

const TYPE_LABELS = {
  change_of_mind: 'Change of mind',
  wrong_item: 'Wrong item',
  damaged: 'Damaged on arrival',
  faulty: 'Faulty',
};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function decideReturnAction(component) {
  return {
    actionType: 'record',
    icon: 'CheckSquare',
    label: 'Decide after inspection',
    // Without the registered component (unit tests), AdminJS falls back to
    // a plain confirm; the handler still validates everything.
    component: component || false,
    guard: component ? undefined : 'Record the inspection decision for this return?',
    // 'refunding': a decision interrupted before its outcome was recorded;
    // opening it again settles it from the refund itself, never refunding twice.
    isAccessible: ({ record }) => Boolean(record) && ['approved', 'refunding'].includes(record.param('status')),
    handler: async (request, _response, context) => {
      const { record, currentAdmin } = context;
      if (request.method !== 'post') {
        return { record: record.toJSON(currentAdmin) };
      }
      const returnId = record.id();
      const decision = String(request.payload?.decision ?? '');
      const notes = String(request.payload?.notes ?? '').trim();
      try {
        const result = await Return.decideAfterInspection(returnId, { decision, notes, adminId: currentAdmin.id });
        await AdminAction.log(currentAdmin.id, 'return_inspection_decision', 'return_requests', returnId, {
          decision, status: result.status, notes: notes || null, refundId: result.refund?.id || null,
          recovered: Boolean(result.recovered),
        });
        record.set('status', result.status);
        const messages = result.recovered ? {
          refunded: 'Checked: the refund for this return was sent; the return is now marked refunded.',
          approved: 'Checked: no refund went through for this return. Decide again.',
        } : {
          refunded: 'Approved: the refund has been sent to Paystack.',
          replacement_approved: 'Approved: arrange the replacement with the customer.',
          repair_approved: 'Approved: arrange the repair with the customer.',
          rejected: 'Rejected: the customer has been told. Send the item back to them.',
        };
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: messages[result.status] || `Saved: ${result.status}.`, type: 'success' },
        };
      } catch (err) {
        await AdminAction.log(currentAdmin.id, 'return_inspection_decision_failed', 'return_requests', returnId, {
          decision, notes: notes || null, error: err.message,
        });
        return {
          record: record.toJSON(currentAdmin),
          notice: { message: `Not saved: ${err.message}`, type: 'error' },
        };
      }
    },
  };
}

// Second review of #109: "Reject" on a return, with a typed reason.
//   - pre-v46 returns: as before (requested or approved; no reason typed ->
//     "Rejected via admin panel");
//   - Part B returns: only while 'requested' (before collection), reason
//     required, the customer is told (Return.rejectReturn). Hidden once a
//     Part B return is approved; if AdminJS hasn't loaded return_type yet
//     (it does after the restart that follows step E, FI-151), the model
//     refuses with a 409 that says to use "Decide after inspection".
const LEGACY_PANEL_REASON = 'Rejected via admin panel';

function rejectReturnAction(component) {
  return {
    actionType: 'record',
    icon: 'XCircle',
    label: 'Reject',
    component: component || false,
    guard: component ? undefined : 'Reject this return?',
    isAccessible: ({ record }) => {
      if (!record) return false;
      const status = record.param('status');
      if (record.param('return_type')) return status === 'requested';
      return ['requested', 'approved'].includes(status);
    },
    handler: async (request, _response, context) => {
      const { record, currentAdmin } = context;
      if (request.method !== 'post') {
        return { record: record.toJSON(currentAdmin) };
      }
      const returnId = record.id();
      const reason = String(request.payload?.reason ?? '').trim();
      try {
        const result = await Return.rejectReturn(returnId, currentAdmin.id, reason, { defaultReason: LEGACY_PANEL_REASON });
        await AdminAction.log(currentAdmin.id, 'return_reject', 'return_requests', returnId, {
          rejectionReason: result?.rejection_reason || reason || null,
        });
        record.set('status', 'rejected');
        return { record: record.toJSON(currentAdmin), notice: { message: 'Return rejected.', type: 'success' } };
      } catch (err) {
        await AdminAction.log(currentAdmin.id, 'return_reject_failed', 'return_requests', returnId, {
          rejectionReason: reason || null, error: err.message,
        });
        return { record: record.toJSON(currentAdmin), notice: { message: `Not rejected: ${err.message}`, type: 'error' } };
      }
    },
  };
}

async function attachReturnEvidence(response) {
  const record = response?.record;
  if (!record?.params || !record.id) return response;
  try {
    if (!(await returnsSchema.hasReturnsPolicyColumns())) return response;
    const r = await pool.query(
      `SELECT rr.return_type, rr.resolution, rr.photo_keys, rr.conditions_confirmed, rr.created_at,
              rr.inspection_notes, o.delivered_at,
              (rr.created_at - o.delivered_at) > INTERVAL '48 hours' AS reported_after_48h
       FROM return_requests rr
       JOIN orders o ON o.id = rr.order_id
       WHERE rr.id = $1`,
      [record.id],
    );
    const ret = r.rows[0];
    if (!ret || !ret.return_type) {
      record.params.return_evidence = '<p>Returned under the old flow (before the Terms, Part B).</p>';
      return response;
    }
    const photos = Array.isArray(ret.photo_keys) ? ret.photo_keys : [];
    const links = await Promise.all(photos.map((p) => s3Service.getSignedUrl(p.publicId, p.resourceType || 'image')));
    const late = ret.reported_after_48h && ['wrong_item', 'damaged'].includes(ret.return_type);
    record.params.return_evidence = [
      `<p><b>Reason:</b> ${esc(TYPE_LABELS[ret.return_type] || ret.return_type)}`
        + ` &middot; <b>Customer asked for:</b> ${esc(ret.resolution || 'refund')}</p>`,
      ret.return_type === 'change_of_mind'
        ? `<p><b>Conditions confirmed by the customer (B2/B3):</b> ${ret.conditions_confirmed ? 'yes' : 'no'}</p>`
        : '',
      late ? '<p><b>Reported more than 48 hours after delivery</b> (Terms B1 says "ideally within 48 hours"; your call).</p>' : '',
      links.length
        ? links.map((url, i) => (url
          ? `<p>Photo ${i + 1}: <a href="${esc(url)}" target="_blank" rel="noopener">open full-size</a><br><img src="${esc(url)}" style="max-width:280px;margin-top:6px;border:1px solid #ccc" /></p>`
          : `<p>Photo ${i + 1}: unavailable</p>`)).join('')
        : '<p>No photos.</p>',
    ].join('');
  } catch (err) {
    console.warn('[Admin] could not load return evidence:', err.message);
  }
  return response;
}

module.exports = { decideReturnAction, rejectReturnAction, attachReturnEvidence, TYPE_LABELS, LEGACY_PANEL_REASON };
