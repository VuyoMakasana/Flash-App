'use strict';

// Admin panel Phase 1 (docs/audits/ADMIN_PANEL_AUDIT_AND_VISION.md, §3 Phase 1
// + Addendum 3 §3). Proof-of-concept (drivers only) proven live and verified
// in a real browser before this file grew to its full Phase 1 scope: drivers,
// orders, order_cancellations, and return_requests with real custom actions
// wrapping the existing controller/model business logic — not reimplementing
// it. Every custom action logs to admin_actions (Phase 0), the same audit
// trail the JSON API's admin-mutating endpoints already write to.
//
// @adminjs/express and @adminjs/sql are ESM-only — confirmed directly
// against the installed packages (require() throws ERR_PACKAGE_PATH_NOT_EXPORTED
// for both), not assumed from their docs. Dynamic import() is the standard,
// well-supported Node interop path for an ESM-only package from CommonJS —
// this does not require converting the rest of the backend to ESM.
// adminjs core itself IS require()-able, but its class is at .default
// (dual CJS/ESM interop shape, confirmed the same way).

const path = require('path');
const express = require('express');
const Admin = require('./models/Admin');
const AdminAction = require('./models/AdminAction');
const StoreOnboardingService = require('./services/storeOnboardingService');
// Partner stores Stage 0 PR 8: gate 5 and the test window that makes it
// reachable. Kept in their own module so they can be tested without AdminJS.
const {
  openTestWindowAction, closeTestWindowAction, markTestOrderVerifiedAction,
} = require('./adminStoreGateActions');
// FI-404: the "partner shops are open" button on the review screen.
const { handleAnnouncement } = require('./adminLaunchAnnouncement');
const Store = require('./models/Store');
// One object drives BOTH these actions' isAccessible and the model's WHERE
// clauses — see the comment on STORE_STATUS_TRANSITIONS in models/Store.js
// for why they must never be written out separately again.
const { STORE_STATUS_TRANSITIONS } = require('./models/Store');
const Return = require('./models/Return');
// OPEN_FOLLOWUPS #21 R10 -- the same validators the store portal's three
// write paths use, so all four agree on one rule.
const { validateProductPrice, validateProductCostPrice, isValidCoordinate } = require('./utils/helpers');
// FI-371: the same two checks the store portal's own pin write uses, so the
// two ways a store can get a pin cannot disagree about what a valid one is.
const { isWithinNelsonMandelaBay } = require('./utils/geoBoundary');
// Stage 0 PR 9: the review screen's read model and its three buckets.
const storeReview = require('./services/storeReview');
// The gate labels and the uuid guard only. Every gate CONDITION stays in
// services/storeGates.js and is never restated in this file.
const storeGates = require('./services/storeGates');
const {
  acceptOrder,
  rejectPendingAcceptance,
  markReadyForPickup,
} = require('./services/orderStateMachineService');
// Step 1 (#102): manual refund retries past the automatic cap.
const RefundService = require('./services/refundService');
const { manualRetryOrderRefund } = require('./services/paymentReconciliationJob');
// PR G1 (#106), audit H7: full or partial admin refund with a typed reason.
const { refundOrderAction } = require('./adminRefundAction');
// PR G2 (#108): returns under the Terms, Part B.
const { decideReturnAction, rejectReturnAction, attachReturnEvidence } = require('./adminReturnActions');
const SosAlert = require('./models/SosAlert');
const ChatReport = require('./models/ChatReport');
const Inventory = require('./models/Inventory');
const Fleet = require('./models/Fleet');
const s3Service = require('./services/s3Service');
const { clearCache } = require('./middleware/cache');
const { withChronologicalDefaults, RESOURCE_TIMESTAMP_COLUMNS } = require('./config/adminResourceDefaults');
const { buildFeatureSwitchResource } = require('./adminFeatureSwitches');
const { buildFeedResources } = require('./adminFeedModeration');
// Named pgPool, deliberately not db — mountAdminPanel already has a local
// `db` variable for the @adminjs/sql adapter; reusing that name here for an
// unrelated plain pg Pool would be exactly the kind of mistake worth
// avoiding on purpose, not by luck.
const pgPool = require('./config/database');

const ADMIN_PANEL_PATH = '/admin-panel';
// The real Flash logo -- confirmed the exact same file (identical MD5) as
// both flash-user-app/assets/icon.png and flash-driver-app/assets/flash-logo.png,
// so this is a real, existing brand asset copied in, not a new/invented one.
// Served as a plain static file under this mount (below) so branding.logo
// can point at a real URL -- AdminJS's own login/sidebar components already
// constrain it to max-width 200px/170px respectively (confirmed by reading
// login/index.js and sidebar-branding.js directly), so the single
// full-resolution 512x512 source renders correctly in both spots without
// needing separate pre-resized copies.
const ADMIN_LOGO_URL = `${ADMIN_PANEL_PATH}/assets/flash-logo.png`;

// Real observed response shape (confirmed live against the running mount,
// not assumed from AdminJS's own generic docs example): list responses are
// { records: [{ params: {...}, populated: {...} }] }, show/edit responses
// are { record: { params: {...}, populated: {...} } }.
//
// FOUND LIVE while verifying the display-cleanup work below (adding
// titleProperty to drivers/orders so references show real names instead of
// raw UUIDs — see suppressReference's neighbors further down): AdminJS's
// own reference-populator embeds the FULL referenced record — including its
// raw, unstripped params — under record.populated[path]. That means once
// orders.driver_id (or return_requests.driver_id, or anything referencing
// drivers) started resolving to a real driver record, the driver's actual
// bcrypt password_hash rode along inside orders'/return_requests' own
// list/show responses, completely bypassing the stripping this function
// already did for drivers' OWN direct responses. Same risk for orders'
// cash_otp_hash/cash_otp_plain riding along inside order_cancellations' and
// return_requests' responses via their order_id reference. Fixed by
// recursing into record.populated so a single call covers a record's own
// fields AND anything pulled in through any reference, at any depth.
function stripFields(fieldNames) {
  function stripFromRecord(record) {
    if (!record) return;
    if (record.params) fieldNames.forEach((f) => delete record.params[f]);
    if (record.populated) Object.values(record.populated).forEach(stripFromRecord);
  }
  return function (response) {
    stripFromRecord(response.record);
    if (Array.isArray(response.records)) response.records.forEach(stripFromRecord);
    return response;
  };
}

// Single shared list, applied on every resource's list/show (and any custom
// action that returns a record) — deliberately not per-resource anymore.
// Given the populated-record leak above, ANY resource that references
// drivers or orders can carry these fields in, regardless of whether that
// resource "owns" the field itself — a shared list applied everywhere is
// the only way to be sure none of the four resources can leak one of these
// by way of a reference someone adds later.
// FI-382: `provider_response` is added here as well as whitelisted at the
// write sites (src/utils/providerResponse.js). The code fix only governs rows
// written from now on; this is what stops the panel rendering a customer's
// name, email and phone out of a row that already exists. The AdminJS `show`
// view has no showProperties restriction on payment_refunds, so without this
// it renders every column.
const SENSITIVE_FIELDS = ['password_hash', 'cash_otp_hash', 'cash_otp_plain', 'provider_response'];
const stripSensitive = stripFields(SENSITIVE_FIELDS);

// @adminjs/sql's own introspection never returns a "users" table at all
// (confirmed live — 46 tables discovered, users absent; the real cause,
// found while investigating this fix: information_schema.columns has TWO
// tables named "users" in this database — public.users (the real app
// table) and auth.users (Supabase-managed) — and the adapter's own
// unqualified-by-schema queries return "more than one row" for any table
// name that collides across schemas, so it silently drops them). That
// means user_id/cancelled_by_id can never be a real AdminJS reference —
// only a plain UUID column. To still show a real name instead of a bare
// UUID in the list view (per the founder's explicit ask), this resolves
// the raw ids in a page of list results directly against the real
// public.users table (one batched query per page, not one query per row)
// and overwrites the displayed value. Deliberately applied to `list`
// only, never `show` — the founder explicitly asked for raw IDs to stay
// available in the detail view for anyone who needs them.
function attachUserNames(fieldName) {
  return async function (response) {
    const records = response.records;
    if (!Array.isArray(records) || records.length === 0) return response;
    const ids = [...new Set(records.map((r) => r.params?.[fieldName]).filter(Boolean))];
    if (ids.length === 0) return response;
    const { rows } = await pgPool.query(
      'SELECT id, name, phone FROM public.users WHERE id = ANY($1::uuid[])',
      [ids],
    );
    const byId = new Map(rows.map((u) => [u.id, u]));
    records.forEach((r) => {
      const rawId = r.params?.[fieldName];
      const user = rawId && byId.get(rawId);
      if (user && r.params && user.name) {
        r.params[fieldName] = user.phone ? `${user.name} — ${user.phone}` : user.name;
      }
    });
    return response;
  };
}

// Real enum values, confirmed by reading the actual source of truth for
// each — not guessed. Orders: orderStateMachineService.js's ORDER_STATES.
// Drivers: the literal status strings assigned in models/Driver.js.
// Returns: the literal status strings assigned in models/Return.js.
// Order cancellations: the literal refundMode/cancelled_by_role strings
// assigned in controllers/orderController.js + server.js's timeout job.
// AdminJS renders any property with matching availableValues as a real
// styled Badge component automatically (confirmed by reading
// default-property-value.js) — no custom frontend component needed.
const ORDER_STATUS_VALUES = [
  { value: 'created', label: 'Created' },
  { value: 'payment_pending', label: 'Payment Pending' },
  { value: 'paid', label: 'Paid' },
  { value: 'scheduled_for_morning', label: 'Scheduled For Morning' },
  // Store accept/reject gate (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §0) --
  // orderStateMachineService.js's own ORDER_STATES/ALLOWED_TRANSITIONS is
  // the real source of truth; this is just the display label list.
  { value: 'pending_store_acceptance', label: 'New Order — Awaiting Acceptance' },
  { value: 'preparing', label: 'Preparing' },
  { value: 'waiting_for_driver', label: 'Ready For Pickup — Waiting For Driver' },
  { value: 'driver_assigned', label: 'Driver Assigned' },
  { value: 'driver_arrived_store', label: 'Driver Arrived At Store' },
  { value: 'picked_up', label: 'Picked Up' },
  { value: 'in_transit', label: 'In Transit' },
  { value: 'delivered', label: 'Delivered' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
];

// Phase 3 — the store onboarding lifecycle, mirroring DRIVER_STATUS_VALUES
// below. 'suspended' is reachable only by a direct database change today;
// it exists in the CHECK constraint so taking a live store offline has a
// real state rather than being faked with is_active alone.
const STORE_STATUS_VALUES = [
  { value: 'pending', label: 'Pending Review' },
  { value: 'under_review', label: 'Under Review' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'suspended', label: 'Suspended' },
];

const DRIVER_STATUS_VALUES = [
  { value: 'pending_documents', label: 'Pending Documents' },
  { value: 'documents_submitted', label: 'Documents Submitted' },
  { value: 'under_review', label: 'Under Review' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'suspended', label: 'Suspended' },
];

const RETURN_STATUS_VALUES = [
  { value: 'requested', label: 'Requested' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'refunded', label: 'Refunded' },
  // PR G2 (#108): the Terms Part B decision after inspection.
  { value: 'refunding', label: 'Refund being sent' },
  { value: 'replacement_approved', label: 'Replacement approved' },
  { value: 'repair_approved', label: 'Repair approved' },
];

const REFUND_MODE_VALUES = [
  { value: 'none', label: 'No Refund' },
  { value: 'full_refund', label: 'Full Refund' },
  { value: 'pre_pickup_split', label: 'Pre-Pickup Split' },
  { value: 'store_arrival_split', label: 'Store Arrival Split' },
  // Legacy value, found live in real historical data — predates the
  // pre_pickup_split rename. Kept here purely so old rows still get a
  // readable badge instead of falling through to the raw string.
  { value: 'store_refund_keep_delivery', label: 'Store Refund (Legacy — Delivery Fee Kept)' },
  // NOTE: 'store_refund_no_delivery_refund' (the old, pre-fix name for what's
  // now 'store_arrival_split') never actually appears in real data — it was
  // 32 chars against a VARCHAR(30) column, so every attempted INSERT using it
  // threw and rolled back the whole cancellation. No badge entry needed.
];

const CANCELLED_BY_ROLE_VALUES = [
  { value: 'user', label: 'Customer' },
  { value: 'store', label: 'Store (Rejected)' },
  { value: 'system', label: 'System (Auto-Cancelled)' },
];

// sos_alerts.triggered_by_role's own real CHECK constraint (migrate.js).
const TRIGGERED_BY_ROLE_VALUES = [
  { value: 'user', label: 'Customer' },
  { value: 'driver', label: 'Driver' },
];

// Real, fixed set — confirmed by reading driverController.js's own
// REQUIRED_DOCS array (the actual server-side allow-list a driver's upload
// is checked against), not guessed. document_type has no DB-level CHECK
// constraint, so this is a display label lookup, not a validator — an
// unrecognized value still renders, just with its raw string as the label.
const DOCUMENT_TYPE_LABELS = {
  government_id: 'Government ID',
  drivers_license: "Driver's License",
  police_certified: 'Police Clearance Certificate',
  profile_photo: 'Profile Photo',
  vehicle_registration: 'Vehicle Registration',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Surfaces the same signed, short-lived URLs Admin.getDriverById already
// generates (the H-access-audit fix — never the permanent file_url column)
// as a real, viewable-in-panel document review screen. `documents` is a
// virtual property (declared in drivers' resource options below, not a real
// DB column) — AdminJS's own decorateVirtualProperties creates a real
// property for any options.properties key that isn't an existing column,
// confirmed by reading decorate-properties.js directly. Uses AdminJS's
// built-in `richtext` property type (renders via the `xss` package's
// default whitelist, confirmed to keep <a href>/<img src> intact) instead of
// a custom frontend component -- no new bundling risk, no new dependency.
async function attachDriverDocuments(response) {
  const record = response.record;
  if (!record?.params) return response;
  const result = await Admin.getDriverById(record.id);
  const documents = result?.documents || [];
  record.params.documents = documents.length
    ? documents.map((doc) => {
      const label = DOCUMENT_TYPE_LABELS[doc.document_type] || doc.document_type;
      const status = doc.verified ? 'Verified' : 'Not yet verified';
      if (!doc.file_url) {
        return `<p><b>${escapeHtml(label)}</b> — ${status}<br>(no file available — either nothing uploaded yet, or it predates the signed-URL fix and needs re-upload)</p>`;
      }
      return `<p><b>${escapeHtml(label)}</b> — ${status}<br>`
        + `<a href="${doc.file_url}" target="_blank" rel="noopener">Open full-size in a new tab</a><br>`
        + `<img src="${doc.file_url}" alt="${escapeHtml(label)}" style="max-width:320px;margin-top:6px;border:1px solid #ccc" /></p>`;
    }).join('<hr>')
    : '<p>No documents uploaded yet.</p>';
  return response;
}

// Unified order-detail view (Addendum 2 §1 of the planning doc): customer
// contact and driver contact, plus that order's return/cancellation shown
// inline if one exists, rather than requiring a switch to a separate
// resource to discover them. Four virtual properties (declared show-only,
// textarea type — plain multi-line text, no HTML, so no escaping/xss
// concerns the way the richtext driver-documents field has). Deliberately
// additive: user_id/driver_id stay exactly as they already were (raw UUID
// column + driver_id's existing working reference-link) — this only adds
// alongside, it doesn't touch either of those two fields, so tonight's
// earlier "keep raw IDs in the detail view" behavior is unaffected.
async function attachOrderDetailContext(response) {
  const record = response.record;
  if (!record?.params) return response;
  const orderId = record.id;
  const userId = record.params.user_id;
  const driverId = record.params.driver_id;

  const [userRes, driverRes, returnRes, cancellationRes] = await Promise.all([
    userId
      ? pgPool.query('SELECT name, phone, email FROM public.users WHERE id = $1', [userId])
      : Promise.resolve({ rows: [] }),
    driverId
      ? pgPool.query('SELECT phone, vehicle_type, vehicle_plate FROM drivers WHERE id = $1', [driverId])
      : Promise.resolve({ rows: [] }),
    pgPool.query(
      'SELECT status, reason, refund_amount, credit_amount FROM return_requests WHERE order_id = $1',
      [orderId],
    ),
    pgPool.query(
      `SELECT reason, refund_mode, store_amount, driver_amount, customer_item_refund, delivery_fee_refunded
       FROM order_cancellations WHERE order_id = $1`,
      [orderId],
    ),
  ]);

  const u = userRes.rows[0];
  record.params.customer_contact = u
    ? `Name: ${u.name || '(none on file)'}\nPhone: ${u.phone || '(none on file)'}\nEmail: ${u.email || '(none on file)'}`
    : 'No customer record found for this order.';

  const d = driverRes.rows[0];
  record.params.driver_contact = driverId
    ? (d
      ? `Phone: ${d.phone || '(none on file)'}\nVehicle: ${d.vehicle_type || '(not on file)'} ${d.vehicle_plate || ''}`.trim()
      : 'Assigned driver record not found.')
    : 'No driver assigned to this order yet.';

  const ret = returnRes.rows[0];
  record.params.return_status = ret
    ? `Status: ${ret.status}\nReason: ${ret.reason || '(none given)'}\nRefund amount: R${ret.refund_amount || '0.00'}\nCredit amount: R${ret.credit_amount || '0.00'}`
    : 'No return request on this order.';

  const canc = cancellationRes.rows[0];
  record.params.cancellation_details = canc
    ? `Reason: ${canc.reason || '(none given)'}\nRefund mode: ${canc.refund_mode || '(not recorded)'}\n`
      + `Store share: R${canc.store_amount || '0.00'}\nDriver compensation: R${canc.driver_amount || '0.00'}\n`
      + `Customer item refund: R${canc.customer_item_refund || '0.00'}\nDelivery fee refunded: R${canc.delivery_fee_refunded || '0.00'}`
    : 'This order was not cancelled.';

  return response;
}

// Phase 2 -- the order-photos dispute-review screen (Addendum 2 §1's
// "returns/cancellations, full detail, not siloed" ask, plus the messages
// table finding from Addendum 1 §4.1: "a dispute needs the conversation,
// not just the photo"). Reuses s3Service.getSignedUrl directly -- the same
// short-lived, never-permanent signed URL the real JSON API's
// orderController.getOrderPhotos already generates, not a second
// implementation of that logic. pickup/dropoff_photo_public_id are real
// columns already present in record.params (never hidden), read directly
// rather than re-queried.
async function attachDisputeContext(response) {
  const record = response.record;
  if (!record?.params) return response;
  const orderId = record.id;
  const {
    pickup_photo_public_id: pickupId, pickup_photo_resource_type: pickupType, pickup_photo_at: pickupAt,
    dropoff_photo_public_id: dropoffId, dropoff_photo_resource_type: dropoffType, dropoff_photo_at: dropoffAt,
  } = record.params;

  const [pickupUrl, dropoffUrl, messagesRes] = await Promise.all([
    s3Service.getSignedUrl(pickupId, pickupType || 'image'),
    s3Service.getSignedUrl(dropoffId, dropoffType || 'image'),
    pgPool.query(
      'SELECT sender_id, sender_role, content, created_at FROM messages WHERE order_id = $1 ORDER BY created_at ASC',
      [orderId],
    ),
  ]);

  record.params.photos = [
    pickupUrl
      ? `<p><b>Pickup photo</b> — ${new Date(pickupAt).toLocaleString()}<br><a href="${pickupUrl}" target="_blank" rel="noopener">Open full-size</a><br><img src="${pickupUrl}" style="max-width:280px;margin-top:6px;border:1px solid #ccc" /></p>`
      : '<p><b>Pickup photo</b> — none uploaded yet.</p>',
    dropoffUrl
      ? `<p><b>Dropoff photo</b> — ${new Date(dropoffAt).toLocaleString()}<br><a href="${dropoffUrl}" target="_blank" rel="noopener">Open full-size</a><br><img src="${dropoffUrl}" style="max-width:280px;margin-top:6px;border:1px solid #ccc" /></p>`
      : '<p><b>Dropoff photo</b> — none uploaded yet.</p>',
  ].join('<hr>');

  // sender_id is polymorphic (messages.sender_role CHECK ('user','driver')) --
  // same pattern as sos_alerts.triggered_by_id, same fix.
  const rows = messagesRes.rows;
  const userIds = rows.filter((m) => m.sender_role === 'user').map((m) => m.sender_id);
  const driverIds = rows.filter((m) => m.sender_role === 'driver').map((m) => m.sender_id);
  const [userRows, driverRows] = await Promise.all([
    userIds.length ? pgPool.query('SELECT id, name FROM public.users WHERE id = ANY($1::uuid[])', [userIds]) : { rows: [] },
    driverIds.length ? pgPool.query('SELECT id, name FROM drivers WHERE id = ANY($1::uuid[])', [driverIds]) : { rows: [] },
  ]);
  const nameById = new Map([...userRows.rows, ...driverRows.rows].map((p) => [p.id, p.name]));

  // Type 'textarea', not 'richtext' -- rendered as plain text children
  // (confirmed by reading textarea/show.js), never dangerouslySetInnerHTML,
  // so real customer/driver-written message content can never inject HTML
  // through this field the way it safely could for `photos` above (whose
  // only interpolated values are server-generated URLs/dates, never raw
  // user text).
  record.params.order_chat = rows.length
    ? rows.map((m) => `${new Date(m.created_at).toLocaleString()} — ${nameById.get(m.sender_id) || m.sender_role}: ${m.content}`).join('\n')
    : 'No messages on this order.';

  return response;
}

// Phase 2 (ADMIN_PANEL_AUDIT_AND_VISION.md §3/§4.3) -- driver wallet/payout
// visibility. Real data already exists in driver_wallets/driver_wallet_ledger/
// driver_payout_requests -- there was simply no admin endpoint at all to see
// any driver's balance, pending amount, or payout history (an admin could
// previously only find this out by querying the database directly). This
// virtual field gives the at-a-glance answer directly on a driver's own
// page; the four detailed tables are also registered as their own
// resources below for full browsing/filtering.
async function attachWalletSummary(response) {
  const record = response.record;
  if (!record?.params) return response;
  const driverId = record.id;
  const [walletRes, ledgerRes, payoutRes] = await Promise.all([
    pgPool.query(
      'SELECT wallet_balance, pending_balance, cash_commission_debt, unpaid_cash_deliveries FROM driver_wallets WHERE driver_id = $1',
      [driverId],
    ),
    pgPool.query(
      'SELECT amount, entry_type, note, created_at FROM driver_wallet_ledger WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 5',
      [driverId],
    ),
    pgPool.query(
      'SELECT amount, status, created_at FROM driver_payout_requests WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 3',
      [driverId],
    ),
  ]);
  const w = walletRes.rows[0];
  const walletLines = w
    ? `Available: R${w.wallet_balance}\nPending: R${w.pending_balance}\nCash commission owed: R${w.cash_commission_debt}\nUnpaid cash deliveries: ${w.unpaid_cash_deliveries}`
    : 'No wallet record yet (no completed deliveries).';
  const ledgerLines = ledgerRes.rows.length
    ? ledgerRes.rows.map((l) => `${new Date(l.created_at).toLocaleString()} — ${l.entry_type} R${l.amount}${l.note ? ` (${l.note})` : ''}`).join('\n')
    : 'No ledger entries yet.';
  const payoutLines = payoutRes.rows.length
    ? payoutRes.rows.map((p) => `${new Date(p.created_at).toLocaleString()} — R${p.amount} — ${p.status}`).join('\n')
    : 'No payout requests yet.';
  record.params.wallet_summary = `${walletLines}\n\nRecent ledger entries (last 5):\n${ledgerLines}\n\nRecent payout requests (last 3):\n${payoutLines}`;
  return response;
}

// Trusted Driver scorecard (critical-flow/edge-case audit §2.8) -- founder's
// decision: admin panel only, not the driver app (an ops/quality-review
// tool, not driver-facing gamification). Every number here is computed
// directly from data that already exists — no new tracking columns, no
// new writes. Duplicate-rating prevention was confirmed already sufficient
// (driver_ratings.order_id has a real UNIQUE constraint) and needed no fix.
async function attachTrustedDriverScorecard(response) {
  const record = response.record;
  if (!record?.params) return response;
  const driverId = record.id;

  const [ratingCountRes, penaltyRes, trustedRes, sosRes] = await Promise.all([
    pgPool.query('SELECT COUNT(*) FROM driver_ratings WHERE driver_id = $1', [driverId]),
    pgPool.query(
      'SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total FROM driver_penalties WHERE driver_id = $1',
      [driverId],
    ),
    // Only 'accepted' counts as real trust — a still-pending or declined
    // request hasn't actually been confirmed by the customer.
    pgPool.query(
      `SELECT COUNT(*) FROM trusted_drivers WHERE driver_id = $1 AND status = 'accepted'`,
      [driverId],
    ),
    // sos_alerts has no driver_id column of its own (triggered_by_role/
    // triggered_by_id is polymorphic — same shape as messages.sender_id
    // elsewhere in this file) -- joins through orders.driver_id instead,
    // and only counts alerts the CUSTOMER triggered (not the driver's own),
    // since a driver correctly using SOS for their own safety is the
    // opposite of a trust concern.
    pgPool.query(
      `SELECT COUNT(*) FROM sos_alerts sa
       JOIN orders o ON o.id = sa.order_id
       WHERE o.driver_id = $1 AND sa.triggered_by_role = 'user'`,
      [driverId],
    ),
  ]);

  const rating          = parseFloat(record.params.rating) || 0;
  const totalDeliveries  = parseInt(record.params.total_deliveries, 10) || 0;
  const cancelCount      = parseInt(record.params.cancel_count, 10) || 0;
  const cancellationRate = (totalDeliveries + cancelCount) > 0
    ? ((cancelCount / (totalDeliveries + cancelCount)) * 100).toFixed(1)
    : '0.0';

  const ratingsCount  = parseInt(ratingCountRes.rows[0].count, 10);
  const penaltyCount  = parseInt(penaltyRes.rows[0].count, 10);
  const penaltyTotal  = parseFloat(penaltyRes.rows[0].total) || 0;
  const trustedCount  = parseInt(trustedRes.rows[0].count, 10);
  const sosCount       = parseInt(sosRes.rows[0].count, 10);

  record.params.trust_scorecard =
    `Average rating: ${rating.toFixed(2)} / 5 (${ratingsCount} rating${ratingsCount === 1 ? '' : 's'})\n` +
    `Completed deliveries: ${totalDeliveries}\n` +
    `Cancellation rate: ${cancellationRate}% (${cancelCount} unresponsive-reassignment cancellation${cancelCount === 1 ? '' : 's'} out of ${totalDeliveries + cancelCount} assignments)\n` +
    `Penalties: ${penaltyCount} (R${penaltyTotal.toFixed(2)} total)\n` +
    `Customers who trust this driver: ${trustedCount}\n` +
    `Customer-triggered SOS alerts while assigned: ${sosCount} (caveat: counts any customer SOS alert on an order this driver was assigned to -- does not by itself establish driver fault; review the SOS Alerts resource for context before treating this as a negative signal)`;

  return response;
}

const WALLET_LEDGER_ENTRY_TYPE_VALUES = [
  { value: 'pending_credit', label: 'Pending Credit' },
  { value: 'available_credit', label: 'Available Credit' },
  { value: 'pending_debit', label: 'Pending Debit' },
  { value: 'payout_debit', label: 'Payout Debit' },
  // Real entry_type values that were already being written (or, for
  // payout_reversed_recredit, added this pass — see payoutService.js's
  // handleFailedPayout) but missing from this list, found while touching
  // this file for §2.7 -- previously fell through to an unstyled raw
  // string in the admin list instead of a real badge.
  { value: 'payout_debit_reconcile_required', label: 'Payout Debit (Reconcile Required)' },
  { value: 'payout_reversed_recredit', label: 'Payout Reversed — Recredited' },
];

const PAYOUT_REQUEST_STATUS_VALUES = [
  { value: 'requested', label: 'Requested' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
];

const PAYOUT_TRANSACTION_STATUS_VALUES = [
  { value: 'initiated', label: 'Initiated' },
  { value: 'success', label: 'Success' },
  { value: 'failed', label: 'Failed' },
];

// §2.13 audit — real values, confirmed against the actual CHECK constraint
// on driver_commission_debts.status (migrate.js v8).
const DRIVER_COMMISSION_DEBT_STATUS_VALUES = [
  { value: 'outstanding',       label: 'Outstanding' },
  { value: 'collected_wallet',  label: 'Collected (Wallet)' },
  { value: 'collected_payout',  label: 'Collected (Payout)' },
  { value: 'waived',            label: 'Waived' },
];

// Real values, confirmed against webhookController.js/models/Payment.js/
// paymentController.js (payments.status) and refundService.js
// (payment_refunds.status). pending_cash (Payment.createCashPayment) was
// found live in real data while verifying this resource in a real browser
// — a cash order's payments row is inserted as pending_cash and, unlike a
// card payment, is never updated afterward (the real "was cash actually
// collected" state lives on orders.payment_status/cash_received_at, not
// this row) — still a real, correct value to render as a badge, not a bug.
const PAYMENT_STATUS_VALUES = [
  { value: 'pending', label: 'Pending' },
  { value: 'pending_cash', label: 'Pending Cash' },
  { value: 'paid', label: 'Paid' },
  { value: 'failed', label: 'Failed' },
  // Step 1 (#102): an extra or late payment that is refunded automatically.
  { value: 'stray', label: 'Extra payment, refund due' },
  { value: 'stray_refunded', label: 'Extra payment, refunded' },
];

const PAYMENT_REFUND_STATUS_VALUES = [
  { value: 'processing', label: 'Processing' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
];

// driver_ratings.rating's own real CHECK constraint (migrate.js: BETWEEN 1
// AND 5). Not a status in the usual sense, but the same Badge mechanism
// (default-property-value.js) applies to any availableValues match
// regardless of the underlying data's meaning -- a real, low-risk touch,
// consistent with how every other enum-shaped column in this file renders.
const RATING_VALUES = [
  { value: 1, label: '1 star' },
  { value: 2, label: '2 stars' },
  { value: 3, label: '3 stars' },
  { value: 4, label: '4 stars' },
  { value: 5, label: '5 stars' },
];

const INVENTORY_ACTIVE_VALUES = [
  { value: true, label: 'Active' },
  { value: false, label: 'Inactive' },
];

// Phase 4 -- flash_inventory (ADMIN_PANEL_AUDIT_AND_VISION.md §3: "real
// admin CRUD already exists (inventoryRoutes.js), UI not yet built"). Unlike
// every other resource in this file, inventory is something an admin is
// genuinely expected to actively edit, not a read-only historical record --
// so new/edit stay enabled (real forms, real column writes -- sizes/
// stock_by_size are real JSONB columns, confirmed mapped to AdminJS's
// built-in 'key-value' editor type, not raw text). What they must NOT skip:
// inventoryController.js's addProduct/updateStock both call
// clearCache('cache:*/inventory*') after writing -- confirmed by reading
// Inventory.js/inventoryController.js directly -- so a customer-facing
// stale-cache bug is the real risk of using AdminJS's generic new/edit
// without this. This after-hook replicates that one real side effect
// without duplicating the rest of the controller's logic.
async function clearInventoryCacheAfter(response) {
  await clearCache('cache:*/inventory*');
  return response;
}

// Phase 3 (ADMIN_PANEL_AUDIT_AND_VISION.md §1.4/§3) -- SOS alert queue
// helpers. triggered_by_id is genuinely polymorphic -- sos_alerts'
// triggered_by_role has a real CHECK constraint of ('user','driver')
// (confirmed in migrate.js), so unlike order_cancellations.cancelled_by_id
// (always a user), this needs to check EACH row's own role before deciding
// which table to look the name up in. Applied to `list` only, matching the
// same convention as attachUserNames elsewhere in this file.
async function attachTriggeredByName(response) {
  const records = response.records;
  if (!Array.isArray(records) || records.length === 0) return response;
  const userIds = records.filter((r) => r.params?.triggered_by_role === 'user').map((r) => r.params.triggered_by_id).filter(Boolean);
  const driverIds = records.filter((r) => r.params?.triggered_by_role === 'driver').map((r) => r.params.triggered_by_id).filter(Boolean);
  const [userRows, driverRows] = await Promise.all([
    userIds.length ? pgPool.query('SELECT id, name, phone FROM public.users WHERE id = ANY($1::uuid[])', [userIds]) : { rows: [] },
    driverIds.length ? pgPool.query('SELECT id, name, phone FROM drivers WHERE id = ANY($1::uuid[])', [driverIds]) : { rows: [] },
  ]);
  const byId = new Map([...userRows.rows, ...driverRows.rows].map((p) => [p.id, p]));
  records.forEach((r) => {
    const rawId = r.params?.triggered_by_id;
    const person = rawId && byId.get(rawId);
    if (person && r.params && person.name) {
      r.params.triggered_by_id = person.phone ? `${person.name} — ${person.phone}` : person.name;
    }
  });
  return response;
}

// acknowledged_by is always a real admins.id (set by the acknowledge action
// below) -- not polymorphic, so this is a plain single-table lookup, same
// shape as attachUserNames.
async function attachAcknowledgedByName(response) {
  const records = response.records;
  if (!Array.isArray(records) || records.length === 0) return response;
  const ids = [...new Set(records.map((r) => r.params?.acknowledged_by).filter(Boolean))];
  if (ids.length === 0) return response;
  const { rows } = await pgPool.query('SELECT id, name FROM admins WHERE id = ANY($1::uuid[])', [ids]);
  const byId = new Map(rows.map((a) => [a.id, a]));
  records.forEach((r) => {
    const rawId = r.params?.acknowledged_by;
    const admin = rawId && byId.get(rawId);
    if (admin && r.params) r.params.acknowledged_by = admin.name;
  });
  return response;
}

// §2.7 audit — chat_reports/user_blocks both have TWO polymorphic
// role+id pairs per row (reporter/reported, or blocker/blocked), unlike
// sos_alerts' one -- resolves both in a single pass, same
// role-partitioned-batch-query shape as attachTriggeredByName above.
function makeAttachPolymorphicNames(pairs) {
  return async function attachNames(response) {
    const records = response.records;
    if (!Array.isArray(records) || records.length === 0) return response;

    const userIds = new Set();
    const driverIds = new Set();
    pairs.forEach(({ idField, roleField }) => {
      records.forEach((r) => {
        const id = r.params?.[idField];
        if (!id) return;
        if (r.params?.[roleField] === 'user') userIds.add(id);
        else if (r.params?.[roleField] === 'driver') driverIds.add(id);
      });
    });

    const [userRows, driverRows] = await Promise.all([
      userIds.size ? pgPool.query('SELECT id, name, phone FROM public.users WHERE id = ANY($1::uuid[])', [[...userIds]]) : { rows: [] },
      driverIds.size ? pgPool.query('SELECT id, name, phone FROM drivers WHERE id = ANY($1::uuid[])', [[...driverIds]]) : { rows: [] },
    ]);
    const byId = new Map([...userRows.rows, ...driverRows.rows].map((p) => [p.id, p]));

    records.forEach((r) => {
      pairs.forEach(({ idField }) => {
        const rawId = r.params?.[idField];
        const person = rawId && byId.get(rawId);
        if (person && r.params) {
          r.params[idField] = person.phone ? `${person.name} — ${person.phone}` : person.name;
        }
      });
    });
    return response;
  };
}

const attachChatReportNames = makeAttachPolymorphicNames([
  { idField: 'reporter_id', roleField: 'reporter_role' },
  { idField: 'reported_id', roleField: 'reported_role' },
]);

const attachUserBlockNames = makeAttachPolymorphicNames([
  { idField: 'blocker_id', roleField: 'blocker_role' },
  { idField: 'blocked_id', roleField: 'blocked_role' },
]);

// Virtual richtext field (same mechanism as the driver-documents screen --
// AdminJS's own decorateVirtualProperties, no low-level property hacking).
// Applied to both list and show -- unlike the customer/driver-name fields
// above, this doesn't hide or replace any real column (lat/lng stay exactly
// as they are), so there's no "keep the raw value in show" tension to
// balance here -- an admin scanning the queue should be able to jump
// straight to a live location without opening each row individually.
function attachLocationLink(response) {
  function addLink(record) {
    if (!record?.params) return;
    const { lat, lng } = record.params;
    record.params.location_link = (lat != null && lng != null)
      ? `<a href="https://www.google.com/maps/search/?api=1&query=${lat},${lng}" target="_blank" rel="noopener">Open live location in Google Maps</a>`
      : '<p>No location data was provided.</p>';
  }
  addLink(response.record);
  if (Array.isArray(response.records)) response.records.forEach(addLink);
  return response;
}

// @adminjs/sql auto-detects the user_id foreign key on orders/return_requests
// and tries to populate it as a reference to a "users" resource — found
// live: both threw 'There are no resources with given id: "users"' from
// AdminJS's internal reference populator, since users was never registered.
// Registering users to fix this turned out not to work either: db.tables()
// (confirmed directly, not assumed) never includes "users" at all — 46
// tables discovered, users absent — apparently dropped by the adapter's own
// introspection, for a reason not worth chasing further into a third-party
// adapter's internals.
//
// The real, root-level fix: PropertyDecorator.referenceName() is
// `options.reference || property.reference()` — an OR-fallback, so passing
// `reference: null` through resource options (tried first) can never
// suppress an already-auto-detected reference, since null is falsy and
// always falls through to the same adapter-detected value regardless of
// what's passed in options. property.reference() reads directly from
// Property._referencedTable (@adminjs/sql's Property.js) — a plain,
// ordinary JS instance property, not a real private field (TypeScript's
// `private` doesn't survive to compiled JS) — so mutating it directly,
// before the resource is ever handed to AdminJS's constructor, is the one
// approach that actually reaches the value reference() reads from.
//
// FOUND LIVE, MISSED THE FIRST TIME: nulling _referencedTable alone stops
// the backend populator from crashing, but the frontend still rendered a
// broken "property: user_id does not have a reference" error box in the
// list view. Root cause, confirmed by reading postgres.parser.js directly:
// `type: column.referenced_table ? 'reference' : getColumnType(...)` is
// set once at construction, independent of _referencedTable — so the
// property's type() still reported 'reference' regardless, and the
// frontend picks its rendering component from type(), not from
// reference(). type() reads from BaseProperty._type (adminjs core,
// base-property.js) — same plain-JS-property situation, same fix: also
// override that directly, not just the adapter-level reference field.
//
// FOUND LIVE AGAIN, missed a second time (flagged_accounts, Phase 3):
// .find() only mutates the FIRST property with a matching name -- but a
// column that carries BOTH a UNIQUE constraint and a REFERENCES constraint
// (flagged_accounts.user_id: `UUID NOT NULL REFERENCES users(id) ... UNIQUE`
// -- unlike every other user_id column in this file, which is REFERENCES-only,
// no UNIQUE) makes @adminjs/sql's own introspection enumerate that column
// TWICE, producing two separate Property objects with the identical name
// 'user_id' -- confirmed directly by logging resourceMetadata.properties'
// names for this exact table, not assumed. .find() silently left the
// second, still-broken duplicate in place, which is exactly the one
// populator.js's getFlattenProperties() iterated onto and crashed on ("There
// are no resources with given id: users"). Switched to .filter()+.forEach()
// so every matching property gets fixed, not just the first -- correct
// regardless of whether a given column happens to duplicate like this.
function suppressReference(resourceMetadata, propertyName) {
  resourceMetadata.properties
    .filter((p) => p.name() === propertyName)
    .forEach((prop) => {
      prop._referencedTable = null;
      prop._type = 'string';
    });
  return resourceMetadata;
}

// AdminJS's form submits a cleared or never-filled field as an empty string,
// never as null. Postgres rejects "" for every non-text column type
// ("invalid input syntax for type numeric/integer/date/timestamp"), so
// clearing an optional number or date threw a raw 500 instead of storing
// NULL. Found live on flash_inventory.cost_price (a legitimately optional
// column), but it is not specific to that field: it applies to every
// non-text editable column on every resource that has a form -- today
// drivers and flash_inventory, the only two with new/edit enabled.
//
// Only non-text types are converted: "" is a real, meaningful value for an
// actual text column, so those are passed through exactly as submitted.
// A required (NOT NULL) column left blank still fails, as it should, but now
// with Postgres's clear not-null-violation instead of a syntax error.
// OPEN_FOLLOWUPS #21, R10 — the fourth and last write path to
// flash_inventory.price. The store portal's addProduct/updateProduct and the
// legacy admin REST addProduct all validate via utils/helpers; AdminJS's
// generic form writes columns directly, so no controller-level validator can
// reach it.
//
// Migration v40 is NOT a substitute here, and the distinction is the whole
// reason this exists:
//
//   CHECK (price > 0) rejects a VALID number that is non-positive -> 23514.
//   A NON-NUMERIC value ('abc', or '12,50' with a comma decimal -- the
//   likely form in South Africa) fails during type COERCION -> 22P02,
//   raised BEFORE any CHECK is evaluated. v40 does nothing for it.
//
// Not justified by Sentry issue NODE-N, despite the resemblance. NODE-N was
// `invalid input syntax for type numeric: ""` -- the EMPTY-STRING case, which
// nullifyEmptyNonTextFields below already fixed on 2026-09-22, 4m43s after
// that issue's last occurrence, and which has not recurred in the nine days
// since. Crediting this hook with closing NODE-N would misattribute the fix.
// The gap it actually closes is real but has never been observed in
// production, which is why it is ranked with the R-items rather than as a
// launch blocker.
//
// Runs after nullifyEmptyNonTextFields for consistency with every other
// resource, but the order is NOT load-bearing -- I first claimed it was and a
// test disproved it. validateProductCostPrice independently treats "" as
// "not recorded" (returns null), and validateProductPrice rejects "" either
// way since Number('') is 0. So both orders produce identical results for
// these two columns. Keeping nullify first is defensive, not required.
//
// Side benefit on `price`, which is NOT NULL: a cleared price is refused here
// with a readable field message rather than reaching Postgres and returning a
// raw 23502 not-null violation.
// Set by mountAdminPanel, which already loads adminjs. NOT required inside the
// hook: `require('adminjs')` works under plain node but throws
// "SyntaxError: Cannot use import statement outside a module" under jest,
// which this file's own tests hit. The first version of this hook did require
// it inline, and the result was worse than a crash — the SyntaxError satisfied
// every `expect(...).toThrow()` assertion, so validation tests passed without
// validating anything. Capturing the class at mount keeps production using the
// real AdminJS error while leaving the hook testable.
let AdminValidationError = null;

// Shape matches AdminJS's own ValidationError (name + propertyErrors +
// statusCode) so the fallback is inspectable in tests. Production always has
// the real class, because mountAdminPanel sets it before any request is served.
function buildValidationError(propertyErrors) {
  if (AdminValidationError) return new AdminValidationError(propertyErrors);
  const err = new Error('Validation failed');
  err.name = 'ValidationError';
  err.propertyErrors = propertyErrors;
  err.statusCode = 400;
  return err;
}

function validateInventoryPrices(request) {
  const payload = request?.payload;
  if (!payload) return request;

  const errors = {};

  // hasOwnProperty, not truthiness: an edit payload carries only the fields
  // the form submitted, and 0 is a meaningful cost_price.
  if (Object.prototype.hasOwnProperty.call(payload, 'price')) {
    const result = validateProductPrice(payload.price);
    if (result.ok) payload.price = result.value;
    else errors.price = { message: result.msg };
  }

  if (Object.prototype.hasOwnProperty.call(payload, 'cost_price')) {
    const result = validateProductCostPrice(payload.cost_price);
    if (result.ok) payload.cost_price = result.value;
    else errors.cost_price = { message: result.msg };
  }

  // AdminJS renders a ValidationError's keys against their own form fields,
  // so the admin sees which input was wrong instead of a 500.
  if (Object.keys(errors).length) throw buildValidationError(errors);

  return request;
}

function nullifyEmptyNonTextFields(request, context) {
  const payload = request?.payload;
  if (!payload) return request;

  const typesByName = new Map(
    (context?.resource?.properties?.() || []).map((p) => [p.name(), p.type()]),
  );
  const TEXT_TYPES = new Set(["string", "textarea", "richtext"]);

  Object.keys(payload).forEach((key) => {
    if (payload[key] !== "") return;
    const type = typesByName.get(key);
    if (type && !TEXT_TYPES.has(type)) {
      payload[key] = null;
    }
  });

  return request;
}

// ── FI-371: a store's pin can never be blanked from this form ───────────────
//
// THE BUG THIS CLOSES. nullifyEmptyNonTextFields above writes NULL for a
// cleared number field, and lat/lng are not in STORE_FIELDS_NOT_EDITABLE, so
// an admin could clear the coordinates of a live store. Since Stage 0 PR 2 the
// pin decides the pickup point, the delivery fee and which drivers are
// offered the job, so Order.create REFUSES every order from a store without
// one (STORE_NO_LOCATION). For Flash Closet that is every order Flash takes.
//
// It has to run AFTER nullifyEmptyNonTextFields: the NULLs it guards against
// are the ones that hook has just produced. Order IS load-bearing here, unlike
// validateInventoryPrices, and adminStoreCoordinates.test.js asserts it.
//
// The five paths, deliberately all in one place:
//   both blank      -> dropped from the payload; the stored pin is kept.
//                      "Never NULL once set."
//   one of the two  -> refused. A pin is a pair or it is nothing.
//   both given, store already has a pin -> validated with geoBoundary's own
//                      checks, the SAME ones the store portal's pin write
//                      uses, so the two ways a pin can be set cannot disagree.
//   both given, store has NO pin yet    -> a valid pair is accepted. This has
//                      to stay open: typing coordinates here is still the only
//                      way a store gets its first location.
//   Flash Closet    -> same rules. The point is that a blank or untouched
//                      form can never move or clear it; a deliberate, valid,
//                      in-bounds pair still can.
function guardStoreCoordinates(request, context) {
  const payload = request?.payload;
  if (!payload) return request;

  const hasLat = Object.prototype.hasOwnProperty.call(payload, 'lat');
  const hasLng = Object.prototype.hasOwnProperty.call(payload, 'lng');
  if (!hasLat && !hasLng) return request;

  const blank = (v) => v === null || v === undefined || v === '';
  const latBlank = !hasLat || blank(payload.lat);
  const lngBlank = !hasLng || blank(payload.lng);

  // Both blank: keep whatever is stored. Dropping the keys means the UPDATE
  // never mentions the columns at all.
  if (latBlank && lngBlank) {
    delete payload.lat;
    delete payload.lng;
    return request;
  }

  // Exactly one: refuse, naming the one that is missing.
  if (latBlank || lngBlank) {
    throw buildValidationError({
      [latBlank ? 'lat' : 'lng']: {
        message: 'A pin needs both a latitude and a longitude. Fill in both, or leave both empty to keep the current pin.',
      },
    });
  }

  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  if (!isValidCoordinate(lat, lng)) {
    throw buildValidationError({
      lat: { message: 'That is not a usable latitude and longitude.' },
    });
  }
  if (!isWithinNelsonMandelaBay(lat, lng)) {
    throw buildValidationError({
      lat: { message: 'That pin is outside Nelson Mandela Bay, which is the only area Flash delivers in.' },
    });
  }

  payload.lat = lat;
  payload.lng = lng;
  return request;
}

// What an admin types into a reject or suspend form, made safe to store and to
// send (founder's condition 3, 2026-12-28). The rejection reason is shown to
// the applicant VERBATIM, so it is the one piece of admin-typed text in this
// panel that leaves the building.
//
//   - control characters are stripped (newlines and tabs kept): they do
//     nothing useful in an email and can break a plain-text body
//   - capped at 1000 characters, matching the admin_notes convention and the
//     TextArea's own maxLength -- the form caps it client-side, this caps it
//     for anything that posts straight to the action
//   - HTML is NOT stripped here. It is escaped at the point of use
//     (emailService's escapeHtmlLite) rather than mangled on the way in, so
//     what the admin sees stored is what they typed.
const ADMIN_REASON_MAX = 1000;

function sanitiseAdminReason(value) {
  if (value === null || value === undefined) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, ADMIN_REASON_MAX);
}

// The store lifecycle's audit insert, awaited and non-swallowing (founder's
// decision 4, 2026-12-28). See AdminAction.logStrict for why these four
// actions differ from the rest of the panel.
//
// THE WORDING IS LOAD-BEARING. The lifecycle change has already committed when
// this runs, so a notice saying "the store was not changed" would be false --
// the founder corrected exactly that wording on 2026-12-28. What a failure
// here means is: it happened, and nothing recorded that it happened.
const AUDIT_FAILED_NOTICE = {
  message: 'The change was saved, but its audit record could not be written. '
    + 'Check this store\u2019s status before doing anything else.',
  type: 'error',
};

async function auditLifecycle(adminId, actionType, storeId, metadata = null) {
  try {
    await AdminAction.logStrict(adminId, actionType, 'stores', storeId, metadata);
    return null;
  } catch (err) {
    console.error(`[AdminPanel] ${actionType} audit failed for store ${storeId}: ${err.message}`);
    return AUDIT_FAILED_NOTICE;
  }
}

// ── #96: jsonb fields and hidden fields on admin edit/new forms ──────────────
//
// FI-115. AdminJS treats a jsonb column as a "key-value" field and posts it
// FLATTENED: service_area_bounds.maxLat, sizes.0, stock_by_size.M, ... Its
// prepareParams() then returns {...rawPayload, ...converted}, so those dotted
// keys travel on beside the rebuilt value, and @adminjs/sql hands every key to
// knex, which turns "service_area_bounds.maxLat" into
// SET "service_area_bounds"."maxLat" = ... Postgres refuses ("cannot assign to
// field ... its type jsonb is not a composite type"), so the save fails. That
// broke editing Flash Closet (the only store with bounds) and editing or
// creating ANY product with sizes. (A JS array would also be sent by pg as a
// Postgres array literal, not JSON.)
//
// prepareJsonbFields rebuilds each jsonb value from whatever was posted
// (flattened keys, a JSON string, or an already-parsed value), validates it,
// removes the dotted keys, and sets the column to ONE JSON string, which
// Postgres casts to jsonb. A column that wasn't posted at all is left out of
// the update. Bad input is a field error on the form, never a 500.
const JSONB_FIELDS = {
  stores: { service_area_bounds: 'numberMap' },
  flash_inventory: { sizes: 'labelList', stock_by_size: 'stockMap' },
};

// What an emptied field stores: the column's own default.
const JSONB_EMPTY = { numberMap: null, labelList: [], stockMap: {} };

function collectJsonbValue(payload, column) {
  const prefix = `${column}.`;
  const dotted = Object.keys(payload).filter((k) => k.startsWith(prefix));
  if (dotted.length) {
    const entries = dotted.map((k) => [k.slice(prefix.length), payload[k]]);
    dotted.forEach((k) => { delete payload[k]; });
    const isList = entries.every(([k]) => /^\d+$/.test(k));
    if (isList) {
      return { present: true, value: entries.sort((a, b) => Number(a[0]) - Number(b[0])).map(([, v]) => v) };
    }
    return { present: true, value: Object.fromEntries(entries) };
  }
  if (!Object.prototype.hasOwnProperty.call(payload, column)) return { present: false };
  let value = payload[column];
  if (typeof value === 'string') {
    if (value.trim() === '') return { present: true, value: null };
    try { value = JSON.parse(value); } catch (_) { return { present: true, error: 'Must be valid JSON.' }; }
  }
  return { present: true, value };
}

const JSONB_RULES = {
  // An object of numbers (service_area_bounds: minLat/maxLat/minLng/maxLng).
  numberMap(value) {
    if (value === null || (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length)) return { value: null };
    if (typeof value !== 'object' || Array.isArray(value)) return { error: 'Must be a set of named numbers.' };
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (String(v).trim() === '' || !Number.isFinite(n)) return { error: `"${k}" must be a number.` };
      out[k] = n;
    }
    return { value: out };
  },
  // A list of size labels (sizes): trimmed, non-empty, no duplicates.
  labelList(value) {
    if (value === null) return { value: [] };
    if (!Array.isArray(value)) return { error: 'Must be a list of sizes.' };
    const out = value.map((v) => String(v ?? '').trim());
    if (out.some((v) => !v)) return { error: 'A size cannot be empty.' };
    if (out.some((v) => v.length > 20)) return { error: 'A size can be at most 20 characters.' };
    if (new Set(out).size !== out.length) return { error: 'Each size can appear only once.' };
    return { value: out };
  },
  // Stock per size (stock_by_size): whole numbers of 0 or more.
  stockMap(value) {
    if (value === null) return { value: {} };
    if (typeof value !== 'object' || Array.isArray(value)) return { error: 'Must be stock per size.' };
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const s = String(v ?? '').trim();
      if (!/^\d+$/.test(s)) return { error: `Stock for "${k}" must be a whole number of 0 or more.` };
      out[k] = Number(s);
    }
    return { value: out };
  },
};

function prepareJsonbFields(fields) {
  const hook = function prepareJsonbFields(request) {
    const payload = request?.payload;
    if (!payload) return request;
    const errors = {};
    for (const [column, rule] of Object.entries(fields)) {
      const collected = collectJsonbValue(payload, column);
      if (!collected.present) continue;
      const result = collected.error
        ? { error: collected.error }
        : JSONB_RULES[rule](collected.value ?? JSONB_EMPTY[rule]);
      if (result.error) {
        errors[column] = { message: result.error };
        continue;
      }
      payload[column] = result.value === null ? null : JSON.stringify(result.value);
    }
    if (Object.keys(errors).length) throw buildValidationError(errors);
    return request;
  };
  hook.hookName = 'prepareJsonbFields';
  return hook;
}

// FI-116. The edit form posts back EVERY param of the record it loaded,
// including fields it hides (flat.merge(record.params, ...) in AdminJS's
// useRecord). So "status can only change through approve/suspend" was never
// enforced on the server, and a form left open while someone suspended a
// store (or approved a driver) silently wrote the old status back on save.
// These fields are removed from the edit payload; only the dedicated actions
// change them.
function dropFieldsHiddenFromEdit(fields) {
  const hook = function dropFieldsHiddenFromEdit(request) {
    const payload = request?.payload;
    if (!payload) return request;
    for (const field of fields) delete payload[field];
    return request;
  };
  hook.hookName = 'dropFieldsHiddenFromEdit';
  return hook;
}

const STORE_FIELDS_NOT_EDITABLE = ['status', 'is_active', 'reviewed_by', 'reviewed_at', 'rejection_reason'];
const DRIVER_FIELDS_NOT_EDITABLE = ['status'];
const INVENTORY_FIELDS_NOT_EDITABLE = ['is_active', 'coming_soon'];
// Coming-soon products (v49, founder D5 2026-12-17): the admin panel shows
// coming_soon but can never set it, on edit OR create. Only the store
// portal's PATCH /api/store-inventory/:id/coming-soon switches it, which
// refuses while the product is in an unpaid order; an admin write would skip
// that check (and could let a coming-soon item be paid for).
const INVENTORY_FIELDS_NOT_SETTABLE_ON_CREATE = ['coming_soon'];

// Refactored out of mountAdminPanel (chronological-ordering pass) so it's
// independently testable without booting the full Express app/session --
// adminChronologicalSort.test.js imports this directly, builds its own `db`
// adapter against the same DATABASE_URL, and asserts every resource this
// function returns has a real options.sort set via withChronologicalDefaults.
// This is the enforcement mechanism §1 asked for: a resource added here
// without going through withChronologicalDefaults has no `sort` key and
// fails that test, the same shape adminCoverage.test.js already uses for
// table-visibility decisions.
// A structural backstop for the single most repeated outage in this panel's
// history: a real Postgres foreign key pointing at a table that is not a
// registered AdminJS resource. AdminJS.findResource() throws for an unknown
// id, and populator() calls it for EVERY flattened property of a resource
// before it inspects any row -- so one such column takes down that resource's
// entire list view, not just its own field.
//
// This has now happened three separate times, each found in production rather
// than in review: admin_actions.admin_id and chat_reports.message_id/
// reviewed_by; orders/flash_inventory.store_id; and stores.onboarding_verified_by
// (a column that exists in one environment and not another, which is exactly
// the kind of difference a hand-maintained list of column names cannot track).
//
// The per-property suppressReference() calls below stay as they are -- they
// document known cases at the point of use, and they run first. This is the
// net underneath them: instead of enumerating columns, it derives the answer
// from the resource list itself, so a reference is suppressed precisely when
// its target is not browsable. A future FK added to any table, in any
// environment, is covered without anyone remembering to update a list.
//
// Suppressed properties render as plain text rather than a link. That is the
// correct outcome: a link to a resource that does not exist cannot be followed
// anyway, and a readable id beats a 500.
function suppressReferencesToUnregisteredTables(resources) {
  const registered = new Set(resources.map((entry) => entry.resource.tableName));

  for (const entry of resources) {
    for (const property of entry.resource.properties) {
      const target = property._referencedTable;
      if (target && !registered.has(target)) {
        property._referencedTable = null;
        property._type = 'string';
      }
    }
  }

  return resources;
}

function buildResources(db, components = {}) {
  return [
      {
        resource: db.table('drivers'),
        options: withChronologicalDefaults({
          // titleProperty controls two things at once, both confirmed by
          // reading resource-decorator.js directly: (1) which column AdminJS
          // treats as this resource's "title" in its own breadcrumbs, and
          // (2) — the part that matters here — what text ANY reference to
          // this resource displays elsewhere (orders.driver_id,
          // return_requests.driver_id). Without this, AdminJS falls back to
          // the first property (the raw `id` UUID) as the title, so every
          // reference to a driver would show a bare UUID as its link text.
          titleProperty: 'name',
          // Explicit column set/order for the list view — real, human-facing
          // fields first, raw UUID (`id`) and other technical fields (push
          // tokens, lat/lng, paystack codes) omitted entirely from the list.
          // Nothing here removes them from the detail view — `showProperties`
          // is left at its default (every real column), so raw IDs and every
          // other field stay available to anyone who opens a driver's detail
          // page, per the founder's explicit instruction.
          // §2.13 audit — commission_blocked added: previously only visible
          // by opening a driver's own detail page (inside the wallet
          // summary), the same "impossible to miss while scanning"
          // reasoning as orders' stuck_delivery_flagged_at/
          // driver_connection_flagged_at columns below.
          listProperties: ['name', 'email', 'phone', 'status', 'commission_blocked', 'vehicle_type', 'rating', 'created_at'],
          // isVisible: false only hides the field in the rendered UI — confirmed
          // live: the raw list API response still included the real bcrypt hash
          // in plain text over the wire. AdminJS's own documented fix for
          // exactly this is an `after` hook that deletes the field from the
          // response data itself, on every action that can return a record
          // (list/show/edit) — both layers together, not isVisible alone.
          properties: {
            // FLASH — RESPONSIVE PASS: AdminJS's own list-table component
            // (record-in-list.tsx) hides every non-title column below its
            // 'md' breakpoint (~832px) — confirmed live: on any phone or
            // portrait tablet, a resource's list view showed literally
            // nothing but a "..." actions menu per row. A column only
            // auto-qualifies as "title" if its raw name is exactly one of
            // title/name/subject/email (base-property.ts's own hardcoded
            // list) — true for drivers.name by luck, but none of this
            // file's other identifying columns (order_number, product_name,
            // driver_id, etc.) match, so every other resource was silently
            // broken on mobile. Explicit isTitle: true is AdminJS's own
            // real, intended per-property override for exactly this — not
            // a CSS hack — applied here and on every resource below.
            name: { isTitle: true },
            password_hash: { isVisible: false },
            // Found while adding the new resources below, not part of the
            // original proof-of-concept: AdminJS's generic `edit` action
            // does a raw column UPDATE with no business-logic awareness at
            // all — an admin could change a driver's status directly through
            // it, completely bypassing Admin.updateDriverStatus() and the
            // admin_actions audit log Phase 0 just built. Hiding the field
            // from the edit form (not just making the whole resource
            // read-only, since name/phone edits are harmless) forces status
            // changes through the two real actions below instead.
            status: { isVisible: { edit: false }, availableValues: DRIVER_STATUS_VALUES },
            // Virtual — no such column on drivers. show-only: the driver
            // document-review screen the founder asked for, populated by
            // attachDriverDocuments below.
            documents: { type: 'richtext', isVisible: { list: false, show: true, edit: false, filter: false } },
            // Virtual — wallet/payout at-a-glance summary (Phase 2), populated
            // by attachWalletSummary below.
            wallet_summary: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
            // Virtual — Trusted Driver scorecard (§2.8), populated by
            // attachTrustedDriverScorecard below.
            trust_scorecard: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive, attachDriverDocuments, attachWalletSummary, attachTrustedDriverScorecard] },
            // Admin hardening A4 (#87): no creating or deleting drivers from the
            // panel. Drivers register through the app; status changes go
            // through approveDriver/rejectDriver below.
            new: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            // status is dropped from the edit payload (#96, FI-116): only
            // approveDriver/rejectDriver may change it.
            edit: { before: [dropFieldsHiddenFromEdit(DRIVER_FIELDS_NOT_EDITABLE), nullifyEmptyNonTextFields], after: [stripSensitive] },
            approveDriver: {
              actionType: 'record',
              component: false,
              guard: 'Approve this driver?',
              // Found live (same class of gap already fixed once for
              // list/show/edit): a custom action's response isn't covered
              // by those hooks automatically — this leaked the real bcrypt
              // hash in plain text over the wire until caught here.
              after: [stripSensitive],
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await Admin.updateDriverStatus(record.id(), 'approved');
                AdminAction.log(currentAdmin.id, 'driver_status_update', 'drivers', record.id(), { status: 'approved', via: 'admin_panel' });
                record.set('status', 'approved');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Driver approved.', type: 'success' } };
              },
            },
            rejectDriver: {
              actionType: 'record',
              component: false,
              guard: 'Reject this driver?',
              after: [stripSensitive],
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await Admin.updateDriverStatus(record.id(), 'rejected');
                AdminAction.log(currentAdmin.id, 'driver_status_update', 'drivers', record.id(), { status: 'rejected', via: 'admin_panel' });
                record.set('status', 'rejected');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Driver rejected.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.drivers),
      },
      {
        // §2.13 audit (full admin visibility) — the admin panel's own audit
        // log previously had no browse UI at all (AdminAction.log() writes
        // to it from every custom action in this file; AdminAction.
        // getRecent() was the only read path, never wired to a screen).
        // Read-only, same as every other event-log resource here — this is
        // a record of what already happened, never something an admin
        // edits directly.
        // admins/messages are real FK targets in the live database but were
        // never registered as AdminJS resources — @adminjs/sql auto-detects
        // the constraint regardless and AdminJS.findResource() throws for an
        // unregistered id, crashing the whole list request (confirmed live,
        // same failure mode as the user_id/users case below). suppressReference
        // is the same proven fix, just applied to the fields this resource
        // actually has.
        resource: suppressReference(db.table('admin_actions'), 'admin_id'),
        options: withChronologicalDefaults({
          listProperties: ['action_type', 'admin_id', 'target_table', 'target_id', 'created_at'],
          properties: {
            // admins isn't a registered resource (Phase 0's own note: no
            // "manage admins" screen exists yet), so admin_id can't resolve
            // to a real reference/name the way driver_id does elsewhere in
            // this file -- action_type is the real, human-readable
            // identifying value for this row instead (matters specifically
            // for the mobile responsive fix, see drivers.name above).
            action_type: { isTitle: true },
            metadata: { type: 'textarea' },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.admin_actions),
      },
      {
        // store_id is also a real, live FK (orders.store_id -> stores.id) --
        // this migration history's own comment calling it "never a real
        // foreign key" is stale relative to the live database (confirmed
        // directly against production); stores was never registered as a
        // resource either, so this needs the same suppression as user_id.
        resource: suppressReference(suppressReference(db.table('orders'), 'user_id'), 'store_id'),
        options: withChronologicalDefaults({
          // Same reasoning as drivers' titleProperty above: makes every
          // reference TO orders (order_cancellations.order_id,
          // return_requests.order_id) display the real, human-facing order
          // number instead of a raw UUID, and makes order_number (not `id`)
          // the primary/title column for orders itself.
          titleProperty: 'order_number',
          listProperties: ['order_number', 'user_id', 'driver_id', 'status', 'stuck_delivery_flagged_at', 'driver_connection_flagged_at', 'payment_method', 'total', 'created_at'],
          properties: {
            // See the identical responsive fix's full explanation on
            // drivers.name above — order_number doesn't match AdminJS's
            // hardcoded auto-title column names, so it needed this too.
            order_number: { isTitle: true },
            cash_otp_hash: { isVisible: false },
            cash_otp_plain: { isVisible: false },
            status: { availableValues: ORDER_STATUS_VALUES },
            // Critical-flow/edge-case audit §2.1 — set once, idempotently,
            // by the new stuck-at-delivered cron in server.js. Non-null
            // means: the customer never confirmed delivery via OTP within
            // 2 hours, and this driver's payout for this order is pending
            // until it's resolved. Placed right next to `status` in the
            // list so it's impossible to miss while scanning orders, not
            // buried on the detail page.
            stuck_delivery_flagged_at: { label: 'Stuck At Delivered (flagged)' },
            // Critical-flow/edge-case audit §2.2 — same idempotent
            // flag-for-review mechanism, distinct root cause: this driver
            // hasn't sent a location ping in over 25 minutes while the
            // order is picked_up/in_transit — their connection may be
            // lost. Same reasoning for placement as the flag above.
            driver_connection_flagged_at: { label: 'Driver Connection Lost (flagged)' },
            payment_method: { availableValues: [{ value: 'cash', label: 'Cash' }, { value: 'card', label: 'Card' }] },
            // Virtual — none of these four are real columns on orders. All
            // show-only: the unified order-detail view (customer/driver
            // contact, inline return/cancellation), populated by
            // attachOrderDetailContext below.
            customer_contact: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
            driver_contact: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
            return_status: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
            cancellation_details: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
            // Virtual -- the dispute-review screen (Phase 2): real signed
            // pickup/dropoff photos + the order's real chat thread,
            // populated by attachDisputeContext below.
            photos: { type: 'richtext', isVisible: { list: false, show: true, edit: false, filter: false } },
            order_chat: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
          },
          actions: {
            // attachUserNames only on `list` — show intentionally keeps the
            // raw user_id UUID untouched, per the founder's explicit ask to
            // keep raw IDs available in the detail view. attachOrderDetailContext
            // is additive on top of that -- it doesn't touch user_id/driver_id
            // at all, it adds the four virtual fields above alongside them.
            list: { after: [stripSensitive, attachUserNames('user_id')] },
            show: { after: [stripSensitive, attachOrderDetailContext, attachDisputeContext] },
            // Read-only — orders are created and mutated through the real
            // app/driver flows and the order state machine
            // (orderStateMachineService.js), never by an admin editing a row
            // directly. Phase 1's own scope was "a real order list with
            // filtering," not order mutation. The three real exceptions
            // below are the store accept/reject/ready-for-pickup gate
            // (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §0) -- real,
            // single-purpose custom actions calling the real state-machine
            // functions directly, same shape as return_requests'
            // approveReturn/rejectReturn above, not a generic status editor.
            edit: { isAccessible: false },
            new: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            acceptOrder: {
              actionType: 'record',
              component: false,
              guard: 'Accept this order? It will move to Preparing.',
              isAccessible: ({ record }) => record.param('status') === 'pending_store_acceptance',
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await acceptOrder(record.id(), { actorId: currentAdmin.id, actorRole: 'admin' });
                AdminAction.log(currentAdmin.id, 'order_accept', 'orders', record.id());
                record.set('status', 'preparing');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Order accepted — now preparing.', type: 'success' } };
              },
            },
            // Same documented, deliberate scope cut as return_requests'
            // rejectReturn above: a real per-rejection text-input reason
            // needs a custom AdminJS frontend component, not proven yet in
            // this setup -- a fixed, generic reason is used instead,
            // matching that exact precedent. This is still a real record
            // (order_cancellations.reason), not just a status flip.
            rejectOrder: {
              actionType: 'record',
              component: false,
              guard: 'Reject this order? The customer will be refunded in full.',
              isAccessible: ({ record }) => record.param('status') === 'pending_store_acceptance',
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await rejectPendingAcceptance(record.id(), {
                  actorId:   currentAdmin.id,
                  actorRole: 'admin',
                  reason:    'Rejected by store via admin panel',
                });
                AdminAction.log(currentAdmin.id, 'order_reject', 'orders', record.id());
                record.set('status', 'cancelled');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Order rejected — customer refunded in full.', type: 'success' } };
              },
            },
            markReadyForPickup: {
              actionType: 'record',
              component: false,
              guard: 'Mark this order ready for pickup? Driver matching will begin immediately.',
              isAccessible: ({ record }) => record.param('status') === 'preparing',
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await markReadyForPickup(record.id(), { actorId: currentAdmin.id, actorRole: 'admin' });
                AdminAction.log(currentAdmin.id, 'order_mark_ready_for_pickup', 'orders', record.id());
                record.set('status', 'waiting_for_driver');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Order marked ready — driver matching started.', type: 'success' } };
              },
            },
            // PR G1 (#106), audit H7: refund a delivered, completed or
            // cancelled card order, in full or in part, with a typed reason
            // (adminRefundAction.js; audited in admin_actions).
            // Review of #109: strip like every custom action that returns a record.
            refundOrder: { ...refundOrderAction(components.RefundOrder), after: [stripSensitive] },
            // Step 1 (#102), founder rule: refunds stop retrying automatically
            // after 3 failures (an admin is alerted). This is the manual
            // retry, for a cancelled card order whose money hasn't gone back.
            // It uses the same amount rules as the automatic retry (a split
            // cancellation refunds only the customer's share).
            retryRefund: {
              actionType: 'record',
              component: false,
              guard: 'Retry this refund now? Paystack will be asked to refund the customer again.',
              isAccessible: ({ record }) => record.param('status') === 'cancelled'
                && record.param('payment_method') === 'card'
                && ['paid', 'refund_failed'].includes(record.param('payment_status')),
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                try {
                  await manualRetryOrderRefund(record.id());
                } catch (err) {
                  AdminAction.log(currentAdmin.id, 'order_refund_retry_failed', 'orders', record.id(), { error: err.message });
                  return { record: record.toJSON(currentAdmin), notice: { message: `Refund retry failed: ${err.message}`, type: 'error' } };
                }
                AdminAction.log(currentAdmin.id, 'order_refund_retry', 'orders', record.id());
                return { record: record.toJSON(currentAdmin), notice: { message: 'Refund submitted to Paystack. It shows as refunded once Paystack confirms.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.orders),
      },
      {
        resource: db.table('order_cancellations'),
        options: withChronologicalDefaults({
          listProperties: [
            'order_id', 'cancelled_by_role', 'cancelled_by_id', 'reason',
            'refund_mode', 'store_amount', 'driver_amount', 'created_at',
          ],
          properties: {
            // Responsive fix (see drivers.name above) — order_id already
            // resolves to a real, working order_number link (orders'
            // titleProperty), so it's the most useful single mobile column.
            order_id: { isTitle: true },
            refund_mode: { availableValues: REFUND_MODE_VALUES },
            cancelled_by_role: { availableValues: CANCELLED_BY_ROLE_VALUES },
          },
          // Fully read-only — this table is a record of what already
          // happened (real money already split at cancellation time,
          // orderController.cancelOrder), not something an admin edits.
          actions: {
            // cancelled_by_id is only ever a real users.id when
            // cancelled_by_role is 'user' (confirmed by reading the actual
            // INSERT statements in orderController.js/server.js — the
            // 'system' auto-cancel path never sets this column) —
            // attachUserNames is null-safe, so it's fine to apply
            // unconditionally. stripSensitive covers the populated order_id
            // -> orders sub-record, which otherwise carries orders'
            // cash_otp_hash/cash_otp_plain along for the ride.
            list: { after: [attachUserNames('cancelled_by_id'), stripSensitive] },
            show: { after: [stripSensitive] },
            edit: { isAccessible: false },
            new: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.order_cancellations),
      },
      {
        resource: suppressReference(db.table('return_requests'), 'user_id'),
        options: withChronologicalDefaults({
          listProperties: ['order_id', 'user_id', 'driver_id', 'status', 'reason', 'refund_amount', 'credit_amount', 'created_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            order_id: { isTitle: true },
            status: { availableValues: RETURN_STATUS_VALUES },
            // PR G2 (#108): type, remedy, late-report flag and signed photo
            // links, filled by attachReturnEvidence (adminReturnActions.js).
            return_evidence: { type: 'richtext', isVisible: { list: false, show: true, edit: false, filter: false } },
          },
          actions: {
            // Same as orders — attachUserNames only on `list`, show keeps
            // the raw user_id UUID for anyone who needs it. stripSensitive
            // covers the populated driver_id -> drivers (password_hash) and
            // order_id -> orders (cash_otp_hash/cash_otp_plain) sub-records.
            list: { after: [attachUserNames('user_id'), stripSensitive] },
            show: { after: [stripSensitive, attachReturnEvidence] },
            // Generic new/edit/delete disabled — every real mutation on a
            // return goes through the three actions below, which call the
            // exact same Return.js model methods the JSON API's
            // returnController.js already uses (approveReturn creates a
            // real reverse-delivery order; finalizeRefund calls
            // RefundService for a real Paystack refund) — this file wraps
            // that existing logic, it does not reimplement it.
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            approveReturn: {
              actionType: 'record',
              // PR G2 (#108): stage 1 of 2 (send a driver to collect); stage 2
              // is "Decide after inspection" below.
              label: 'Approve collection',
              component: false,
              guard: 'Approve this return? This dispatches a real reverse-delivery order.',
              isAccessible: ({ record }) => record.param('status') === 'requested',
              // Review of #109: like every custom action that returns a record.
              after: [stripSensitive],
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await Return.approveReturn(record.id(), currentAdmin.id);
                AdminAction.log(currentAdmin.id, 'return_approve', 'return_requests', record.id());
                record.set('status', 'approved');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Return approved — reverse-delivery order dispatched.', type: 'success' } };
              },
            },
            // Second review of #109: a typed reason; Part B returns only before
            // collection (reason required, customer told); see
            // adminReturnActions.js. Replaces the generic-reason prototype.
            rejectReturn: { ...rejectReturnAction(components.RejectReturn), after: [stripSensitive] },
            // PR G2 (#108): stage 2 for returns under the Terms, Part B.
            decideReturn: { ...decideReturnAction(components.ReturnDecision), after: [stripSensitive] },
            // Old-flow returns only (made before v46); Return.finalizeRefund
            // refuses a Terms Part B return.
            finalizeReturnRefund: {
              actionType: 'record',
              component: false,
              guard: "Finalize this refund? This charges the customer's original payment method for real.",
              isAccessible: ({ record }) => record.param('status') === 'approved',
              after: [stripSensitive],
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await Return.finalizeRefund(record.id(), currentAdmin.id);
                AdminAction.log(currentAdmin.id, 'return_finalize_refund', 'return_requests', record.id());
                record.set('status', 'refunded');
                return { record: record.toJSON(currentAdmin), notice: { message: 'Refund finalized.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.return_requests),
      },
      {
        // Phase 3's own top-priority item (ADMIN_PANEL_AUDIT_AND_VISION.md
        // §1.4/§3): "the single most safety-relevant gap in this whole
        // audit" -- before this, a triggered SOS alert only ever reached a
        // live Socket.io connection to the 'admin' room; missed entirely if
        // nobody had the panel open at that exact moment. order_id is a
        // real FK to orders -- automatically shows the real order_number as
        // a working reference link, same as every other order_id column in
        // this file, no extra code needed.
        resource: db.table('sos_alerts'),
        options: withChronologicalDefaults({
          listProperties: [
            'order_id', 'triggered_by_role', 'triggered_by_id', 'location_link',
            'acknowledged_at', 'acknowledged_by', 'created_at',
          ],
          properties: {
            // Responsive fix (see drivers.name above).
            order_id: { isTitle: true },
            triggered_by_role: { availableValues: TRIGGERED_BY_ROLE_VALUES },
            // Virtual -- no such column on sos_alerts.
            location_link: { type: 'richtext', isVisible: { list: true, show: true, edit: false, filter: false } },
          },
          actions: {
            list: { after: [attachTriggeredByName, attachAcknowledgedByName, attachLocationLink, stripSensitive] },
            show: { after: [attachLocationLink, stripSensitive] },
            // Fully read-only except for the one real action below -- this
            // table is either an active emergency or a record of one that
            // already happened, not something an admin free-edits.
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            acknowledge: {
              actionType: 'record',
              component: false,
              guard: 'Acknowledge this SOS alert? This marks it as handled by you.',
              // Only actionable while genuinely unacknowledged -- matches
              // SosAlert.acknowledge's own WHERE acknowledged_at IS NULL
              // guard, so the button disappears once someone has already
              // handled it instead of inviting a second, meaningless click.
              isAccessible: ({ record }) => !record.param('acknowledged_at'),
              after: [stripSensitive],
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                const updated = await SosAlert.acknowledge(record.id(), currentAdmin.id);
                if (!updated) {
                  return { record: record.toJSON(currentAdmin), notice: { message: 'Already acknowledged by someone else.', type: 'error' } };
                }
                AdminAction.log(currentAdmin.id, 'sos_acknowledge', 'sos_alerts', record.id());
                record.set('acknowledged_at', updated.acknowledged_at);
                record.set('acknowledged_by', currentAdmin.id);
                return { record: record.toJSON(currentAdmin), notice: { message: 'SOS alert acknowledged.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.sos_alerts),
      },
      // Production-readiness audit §2.7 -- chat block/report. A report never
      // auto-actions anyone (same "human confirms before any consequence"
      // principle as sos_alerts' acknowledge and the driver-fraud work in
      // §2.4); the one real custom action here (resolve) just records what
      // an admin decided, it never suspends/penalizes automatically.
      {
        // message_id -> messages and reviewed_by -> admins are both real,
        // live FKs, neither table ever registered as a resource here --
        // both crash the list populator the same way user_id/store_id do
        // above, even though neither column is in listProperties below
        // (confirmed directly against AdminJS's own populator.ts: it walks
        // every flattened property via getFlattenProperties(), not just the
        // ones listProperties renders).
        resource: suppressReference(suppressReference(db.table('chat_reports'), 'message_id'), 'reviewed_by'),
        options: withChronologicalDefaults({
          listProperties: [
            'order_id', 'reporter_role', 'reporter_id', 'reported_role', 'reported_id',
            'reason', 'status', 'created_at',
          ],
          properties: {
            order_id: { isTitle: true },
            reporter_role: { availableValues: TRIGGERED_BY_ROLE_VALUES },
            reported_role: { availableValues: TRIGGERED_BY_ROLE_VALUES },
            status: {
              availableValues: [
                { value: 'pending', label: 'Pending review' },
                { value: 'reviewed', label: 'Reviewed' },
                { value: 'actioned', label: 'Actioned' },
                { value: 'dismissed', label: 'Dismissed' },
              ],
            },
          },
          actions: {
            list: { after: [attachChatReportNames, stripSensitive] },
            show: { after: [attachChatReportNames, stripSensitive] },
            // Read-only except for the one real action below -- same
            // reasoning as sos_alerts: this is either an open report or a
            // record of a resolved one, not something an admin free-edits.
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            // FI-307: this had `component: false` and only a confirm, and for
            // such an action the panel sends a GET with no body, so no
            // outcome ever arrived and nothing could be resolved. It now
            // uses the Feed's Resolve form (FeedModeration.jsx: one button
            // per outcome, optional notes), which POSTs status and notes.
            // Opening the form (GET) changes nothing.
            resolve: {
              actionType: 'record',
              component: components.FeedModeration || false,
              guard: components.FeedModeration ? undefined : 'Resolve this report?',
              isAccessible: ({ record }) => record.param('status') === 'pending',
              after: [stripSensitive],
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                if (request.method !== 'post') return { record: record.toJSON(currentAdmin) };
                const { status } = request.payload || {};
                const notes = typeof request.payload?.notes === 'string' ? request.payload.notes.trim() || null : null;
                const validStatuses = ['reviewed', 'actioned', 'dismissed'];
                if (!validStatuses.includes(status)) {
                  return { record: record.toJSON(currentAdmin), notice: { message: 'Choose reviewed, actioned, or dismissed.', type: 'error' } };
                }
                const updated = await ChatReport.resolve(record.id(), currentAdmin.id, status, notes);
                if (!updated) {
                  return { record: record.toJSON(currentAdmin), notice: { message: 'Already resolved by someone else.', type: 'error' } };
                }
                AdminAction.log(currentAdmin.id, 'chat_report_resolve', 'chat_reports', record.id(), { status, notes });
                record.set('status', updated.status);
                record.set('admin_notes', updated.admin_notes);
                record.set('reviewed_by', currentAdmin.id);
                record.set('reviewed_at', updated.reviewed_at);
                return { record: record.toJSON(currentAdmin), notice: { message: 'Report resolved.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.chat_reports),
      },
      {
        resource: db.table('user_blocks'),
        options: withChronologicalDefaults({
          listProperties: ['blocker_role', 'blocker_id', 'blocked_role', 'blocked_id', 'created_at'],
          properties: {
            blocker_role: { availableValues: TRIGGERED_BY_ROLE_VALUES },
            blocked_role: { availableValues: TRIGGERED_BY_ROLE_VALUES },
          },
          actions: {
            list: { after: [attachUserBlockNames, stripSensitive] },
            show: { after: [attachUserBlockNames, stripSensitive] },
            // A block is a fact a user/driver recorded about themselves --
            // not something an admin creates or edits on their behalf.
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.user_blocks),
      },
      // Phase 2 (§3/§4.3) -- the four tables backing driver wallet/payout
      // visibility. Each is a live balance/ledger/transaction record of
      // real money movement, not something an admin hand-edits -- fully
      // read-only, same reasoning as order_cancellations. driver_id
      // references drivers everywhere below and works automatically
      // (drivers.titleProperty is already 'name', set earlier in this
      // file) -- no extra code needed for that part.
      {
        resource: db.table('driver_wallets'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'wallet_balance', 'pending_balance', 'cash_commission_debt', 'unpaid_cash_deliveries', 'updated_at'],
          properties: {
            // Responsive fix (see drivers.name above) — driver_id already
            // resolves to a real, working driver-name link.
            driver_id: { isTitle: true },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_wallets),
      },
      {
        resource: db.table('driver_wallet_ledger'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'order_id', 'entry_type', 'amount', 'note', 'created_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
            entry_type: { availableValues: WALLET_LEDGER_ENTRY_TYPE_VALUES },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_wallet_ledger),
      },
      {
        // §2.13 audit — previously visible only as an aggregate total
        // ("Cash commission owed: RX") on a driver's own page
        // (attachWalletSummary above). Real money owed to Flash by
        // drivers, the exact data the production-readiness audit's §2.8
        // commission-debt work found and corrected two real rows of by
        // querying raw SQL directly, since no browsable view existed --
        // this resource is that view. order_id already resolves to a real
        // order-number link since orders is a registered resource.
        resource: db.table('driver_commission_debts'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'order_id', 'commission_amount', 'status', 'created_at', 'settled_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
            status: { availableValues: DRIVER_COMMISSION_DEBT_STATUS_VALUES },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_commission_debts),
      },
      {
        // §2.13 audit — previously visible only as an aggregate count +
        // total ("Penalties: 2 (R40.00 total)") on a driver's own page
        // (attachTrustedDriverScorecard above) -- the individual `reason`
        // text for each penalty (e.g. the detailed auto-suspension message
        // §2.10's stuck-order cron writes) was invisible anywhere in the
        // panel. Central to fraud/dispute reconstruction (§2.4's own "admin
        // must be able to reconstruct what happened" principle).
        resource: db.table('driver_penalties'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'order_id', 'amount', 'reason', 'status', 'created_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
            reason: { type: 'textarea' },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_penalties),
      },
      {
        resource: db.table('driver_payout_requests'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'amount', 'status', 'created_at', 'updated_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
            status: { availableValues: PAYOUT_REQUEST_STATUS_VALUES },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_payout_requests),
      },
      {
        // The real Paystack transfer trail (Addendum 1 §4.3: "the one cost
        // line with a genuinely real, auditable multi-table trail already").
        resource: db.table('payout_transactions'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'amount', 'status', 'reference', 'created_at', 'completed_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
            status: { availableValues: PAYOUT_TRANSACTION_STATUS_VALUES },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.payout_transactions),
      },
      {
        // §2.13 audit — real recurring revenue, previously visible only as
        // platform-wide dashboard aggregates (Admin.getFinancials()'s
        // subscription-revenue/active-count totals) with no way to look up
        // one driver's own subscription status/history. Read-only —
        // subscription state changes go through the real subscription
        // flows (subscriptionService.js), never a raw admin edit.
        resource: db.table('driver_subscriptions'),
        options: withChronologicalDefaults({
          listProperties: ['driver_id', 'plan_type', 'price', 'status', 'deliveries_used', 'deliveries_limit', 'expires_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_subscriptions),
      },
      {
        // Same §2.13 fix as driver_subscriptions above, customer side.
        // user_id references users, which can't be a registered resource
        // (see suppressReference's own comment elsewhere in this file) --
        // same attachUserNames treatment as every other user_id column
        // here.
        resource: suppressReference(db.table('premium_subscriptions'), 'user_id'),
        options: withChronologicalDefaults({
          listProperties: ['user_id', 'price', 'status', 'starts_at', 'expires_at', 'cancelled_at'],
          actions: {
            list: { after: [stripSensitive, attachUserNames('user_id')] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.premium_subscriptions),
      },
      // Critical-flow/edge-case audit §2.7 -- previously payments/
      // payment_refunds only fed dashboard aggregate totals (adminCoverage.js's
      // "financial-picture view"/"refunds-issued total" phrasing), with no
      // way to search or click into an individual transaction or refund.
      // user_id references users, which can't be a registered resource (see
      // suppressReference's own comment above) -- same fix as every other
      // user_id column in this file. order_id resolves to the real orders
      // resource automatically (orders.titleProperty is already set).
      {
        resource: suppressReference(db.table('payments'), 'user_id'),
        options: withChronologicalDefaults({
          listProperties: ['order_id', 'amount', 'method', 'provider', 'status', 'type', 'created_at'],
          properties: {
            status: { availableValues: PAYMENT_STATUS_VALUES },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            // Step 1 (#102): manual retry of an extra payment's refund.
            retryStrayRefund: {
              actionType: 'record',
              component: false,
              guard: 'Retry the refund of this extra payment now?',
              isAccessible: ({ record }) => record.param('status') === RefundService.STRAY,
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                try {
                  await RefundService.refundStrayPayment(record.id(), { manual: true });
                } catch (err) {
                  AdminAction.log(currentAdmin.id, 'stray_refund_retry_failed', 'payments', record.id(), { error: err.message });
                  return { record: record.toJSON(currentAdmin), notice: { message: `Refund retry failed: ${err.message}`, type: 'error' } };
                }
                AdminAction.log(currentAdmin.id, 'stray_refund_retry', 'payments', record.id());
                return { record: record.toJSON(currentAdmin), notice: { message: 'Refund submitted to Paystack.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.payments),
      },
      {
        // payment_id resolves to the payments resource just registered above.
        resource: suppressReference(db.table('payment_refunds'), 'user_id'),
        options: withChronologicalDefaults({
          listProperties: ['order_id', 'payment_id', 'amount', 'status', 'refund_reference', 'created_at', 'completed_at'],
          properties: {
            status: { availableValues: PAYMENT_REFUND_STATUS_VALUES },
          },
          actions: {
            list: { after: [stripSensitive] },
            show: { after: [stripSensitive] },
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.payment_refunds),
      },
      {
        // Phase 3 (§3's original text: "driver-rating trends (aggregation
        // query over existing rating data)"). order_id/driver_id are real
        // FKs to already-registered resources and work automatically
        // (orders.titleProperty='order_number', drivers.titleProperty='name'
        // -- both set earlier in this file). user_id is the same broken-
        // reference situation as everywhere else user_id appears (users
        // can't be registered -- see suppressReference's own comment above)
        // -- same fix.
        resource: suppressReference(db.table('driver_ratings'), 'user_id'),
        options: withChronologicalDefaults({
          listProperties: ['order_id', 'driver_id', 'user_id', 'rating', 'comment', 'created_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            driver_id: { isTitle: true },
            rating: { availableValues: RATING_VALUES },
          },
          actions: {
            // attachUserNames only on list -- show keeps the raw user_id
            // UUID, same convention as every other resource in this file.
            // stripSensitive covers the populated driver_id -> drivers
            // (password_hash) and order_id -> orders (cash_otp fields)
            // sub-records.
            list: { after: [attachUserNames('user_id'), stripSensitive] },
            show: { after: [stripSensitive] },
            // Fully read-only -- a real historical record of what a
            // customer actually rated, never admin-edited.
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.driver_ratings),
      },
      {
        // Phase 3 (§2's original text: "a flagged-accounts view
        // (flagged_for_cash_abuse, cash_refusal_count -- trivial new
        // query)"). Real columns already written to by paymentController.js,
        // never surfaced anywhere for a human to see until now. Synced from
        // users into this small, uniquely-named table by server.js's new
        // cron job (every 15 min) -- see migrate.js v20's comment for why
        // users itself can't be a resource directly.
        resource: suppressReference(db.table('flagged_accounts'), 'user_id'),
        options: withChronologicalDefaults({
          listProperties: ['user_id', 'flagged_for_cash_abuse', 'cash_refusal_count', 'synced_at'],
          properties: {
            // Responsive fix (see drivers.name above) — user_id is
            // rewritten to a real "Name — Phone" string by attachUserNames
            // below (list only), making it a genuinely useful mobile title
            // despite the reference itself being suppressed.
            user_id: { isTitle: true },
          },
          actions: {
            // attachUserNames only on list, same convention as everywhere
            // else. stripSensitive is a defensive no-op today (user_id's
            // reference is suppressed, so there's no populated sub-record
            // to leak from) -- kept for the same forward-looking reason
            // it's applied everywhere else: a future reference added to
            // this resource should not have to remember to add this back.
            list: { after: [attachUserNames('user_id'), stripSensitive] },
            show: { after: [stripSensitive] },
            // Read-only -- a synced view of real flag state living on
            // users, not something an admin hand-edits here. Reviewing,
            // not managing, per the explicit ask.
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.flagged_accounts),
      },
      {
        // store_id -> stores.id is a real, live FK (confirmed directly
        // against production) even though this table's own migration text
        // above never defines the column -- the live schema has more in it
        // than this file's migration history documents. Same suppression
        // needed as orders.store_id above.
        resource: suppressReference(db.table('flash_inventory'), 'store_id'),
        options: withChronologicalDefaults({
          listProperties: ['product_name', 'category', 'brand', 'price', 'is_active', 'coming_soon', 'created_at'],
          properties: {
            // Responsive fix (see drivers.name above).
            product_name: { isTitle: true },
            // cost_price is Flash's internal wholesale/margin data --
            // Inventory.js's own PUBLIC_COLUMNS already excludes it from
            // every public-facing read; hidden from the list here for the
            // same reason (still visible in show/edit -- an admin managing
            // stock legitimately needs to see and set it).
            cost_price: { isVisible: { list: false, show: true, edit: true, filter: false } },
            is_active: { isVisible: { edit: false }, availableValues: INVENTORY_ACTIVE_VALUES },
            // D5: read-only (shown, never in a form; dropped from every write).
            coming_soon: { isVisible: { list: true, show: true, edit: false, filter: true } },
          },
          actions: {
            list: {},
            show: {},
            // Real forms, real writes -- see clearInventoryCacheAfter's own
            // comment for why the after-hook is required here, unlike every
            // other resource in this file.
            // validateInventoryPrices runs SECOND, deliberately: the first
            // hook turns a cleared field's "" into null, and only then is a
            // null cost_price correctly "not recorded" rather than invalid.
            // prepareJsonbFields runs before both (#96, FI-115): sizes and
            // stock_by_size arrive flattened and would otherwise break the
            // save. The edit also drops is_active (FI-116): only the
            // deactivate/reactivate actions change it.
            new: {
              before: [dropFieldsHiddenFromEdit(INVENTORY_FIELDS_NOT_SETTABLE_ON_CREATE), prepareJsonbFields(JSONB_FIELDS.flash_inventory), nullifyEmptyNonTextFields, validateInventoryPrices],
              after: [clearInventoryCacheAfter],
            },
            edit: {
              before: [dropFieldsHiddenFromEdit(INVENTORY_FIELDS_NOT_EDITABLE), prepareJsonbFields(JSONB_FIELDS.flash_inventory), nullifyEmptyNonTextFields, validateInventoryPrices],
              after: [clearInventoryCacheAfter],
            },
            // Generic delete would be a real, permanent DELETE FROM --
            // Inventory.deleteProduct is a soft delete (is_active=false),
            // matching this codebase's "never drop data unless explicitly
            // requested" rule. Disabled in favor of the real action below.
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            deactivateProduct: {
              actionType: 'record',
              component: false,
              guard: 'Deactivate this product? It will stop showing to customers, but stays in the system.',
              isAccessible: ({ record }) => record.param('is_active') !== false,
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                await Inventory.deleteProduct(record.id());
                await clearCache('cache:*/inventory*');
                AdminAction.log(currentAdmin.id, 'inventory_delete_product', 'flash_inventory', record.id());
                record.set('is_active', false);
                return { record: record.toJSON(currentAdmin), notice: { message: 'Product deactivated.', type: 'success' } };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.flash_inventory),
      },
      {
        // Early-access signups from the public marketing site (migrate.js v29).
        resource: db.table('marketing_waitlist'),
        options: withChronologicalDefaults({
          listProperties: ['email', 'role', 'created_at'],
          properties: {
            email: { isTitle: true },
          },
          actions: {
            list: {},
            show: {},
            // Only ever created by a real public signup — no legitimate
            // reason for an admin to hand-add a fake one.
            new: { isAccessible: false },
            edit: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.marketing_waitlist),
      },
      {
        // COMMISSION RATES (Phase 2b) — READ-ONLY, deliberately.
        //
        // Admins need to see which rate is active and which one produced a
        // given order's stamped commission; orders.commission_rate_id points
        // straight at a row here, so a dispute is reconstructable.
        //
        // But new/edit/delete are all disabled, and that is the point.
        // FINANCIAL_DOMAIN_SPECIFICATION.md 2.4 is explicit that changing a
        // rate is an INSERT of a new row with the old one deactivated, NEVER an
        // UPDATE -- the table IS its own audit trail, and editing a row in
        // place would destroy the history that makes a past commission
        // explicable. An editable AdminJS form would quietly permit exactly
        // that.
        //
        // Creating rates through the panel is a deliberate future piece, not an
        // omission: inserting a second active global row violates the unique
        // partial index (one active global at a time) and would surface as a
        // raw database error in the UI, so it needs a real action with real
        // validation rather than a default form. Until then a rate change is an
        // intentional ops action.
        resource: db.table('commission_rates'),
        options: withChronologicalDefaults({
          listProperties: ['scope_type', 'rate', 'store_id', 'is_active', 'starts_at', 'ends_at', 'created_at'],
          properties: {
            reason: { type: 'textarea' },
            store_id: { isVisible: { list: true, show: true, edit: false, filter: true } },
          },
          actions: {
            list: {},
            show: {},
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.commission_rates),
      },
      {
        // EMAIL DELIVERY EVENTS — the admin-visible half of bounce visibility.
        //
        // Before this, a bounced email was invisible to Flash: sendEmail()
        // resolves when Resend ACCEPTS a message, and the bounce arrives
        // asynchronously afterwards with nothing listening. A real store
        // password-reset bounced on 24 Sep 2026 and sat undetected until
        // someone went looking in Resend's own dashboard.
        //
        // Deliberately covers EVERY recipient, not just store owners: the
        // transport is shared by customer password resets, email verification,
        // SOS alerts, order escalation and admin mail, so a systemic delivery
        // problem should be visible here whoever it affects.
        //
        // Read-only: these are received facts about what a mail provider did.
        // Editing one would be falsifying a delivery record.
        resource: db.table('email_events'),
        options: withChronologicalDefaults({
          listProperties: ['event_type', 'recipient', 'subject', 'reason', 'created_at'],
          properties: {
            recipient: { isTitle: true },
            reason: { type: 'textarea' },
            // The raw provider payload, kept for diagnosis but hidden from the
            // list so it cannot drown the columns that matter.
            payload: { type: 'textarea', isVisible: { list: false, show: true, edit: false, filter: false } },
            svix_id: { isVisible: { list: false, show: true, edit: false, filter: false } },
            resend_email_id: { isVisible: { list: false, show: true, edit: false, filter: true } },
          },
          actions: {
            list: {},
            show: {},
            new: { isAccessible: false },
            edit: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.email_events),
      },
      {
        // Contact page submissions from the public marketing site.
        resource: db.table('marketing_contact_messages'),
        options: withChronologicalDefaults({
          listProperties: ['name', 'email', 'subject', 'created_at'],
          properties: {
            name: { isTitle: true },
            message: { type: 'textarea' },
          },
          actions: {
            list: {},
            show: {},
            new: { isAccessible: false },
            edit: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.marketing_contact_messages),
      },
      {
        // Driver/seller application form submissions from the public marketing site.
        resource: db.table('marketing_applications'),
        options: withChronologicalDefaults({
          listProperties: ['applicant_type', 'name', 'email', 'city', 'created_at'],
          properties: {
            name: { isTitle: true },
            message: { type: 'textarea' },
          },
          actions: {
            list: {},
            show: {},
            new: { isAccessible: false },
            edit: { isAccessible: false },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.marketing_applications),
      },
      {
        // Phase 3 — the store-onboarding review queue. This is the screen the
        // whole self-service signup flow depends on: without it an application
        // can be submitted but never approved.
        //
        // reviewed_by is a real FK to admins, and admins is deliberately NOT a
        // registered resource here. Left alone, @adminjs/sql auto-detects that
        // FK and AdminJS.findResource('admins') throws, killing the entire list
        // request -- the exact failure that took four admin list views down
        // earlier in this project. Registering a new resource with an FK to an
        // unregistered table is precisely when that bug reappears.
        resource: suppressReference(db.table('stores'), 'reviewed_by'),
        options: withChronologicalDefaults({
          listProperties: ['name', 'status', 'owner_name', 'owner_email', 'owner_phone', 'created_at'],
          properties: {
            name: { isTitle: true },
            status: { isVisible: { edit: false }, availableValues: STORE_STATUS_VALUES },
            description: { type: 'textarea' },
            rejection_reason: { type: 'textarea', isVisible: { edit: false } },
            // The lifecycle columns are readable but never hand-editable: they
            // may only change through the two real actions below, which record
            // who decided and when. Same reasoning as drivers.status.
            is_active: { isVisible: { edit: false } },
            reviewed_by: { isVisible: { edit: false } },
            reviewed_at: { isVisible: { edit: false } },
          },
          actions: {
            list: {},
            show: {},
            // Stores are created by the public application endpoint, never by
            // hand -- a hand-made row would skip the owner account that
            // onboarding creates in the same transaction, producing a store
            // nobody can sign in to.
            new: { isAccessible: false },
            delete: { isAccessible: false },
            bulkDelete: { isAccessible: false },
            // Editing real details (name, address, logo) stays available; the
            // before-hook is the same one every other form here uses, so a
            // cleared lat/lng or timestamp stores NULL instead of "".
            // #96: the lifecycle fields are dropped from the payload (only
            // the actions below change them, FI-116), and
            // service_area_bounds is saved as one jsonb value (FI-115: its
            // flattened keys made every Flash Closet edit fail).
            // FI-371: guardStoreCoordinates runs LAST, after
            // nullifyEmptyNonTextFields, because the NULL coordinates it
            // refuses are the ones that hook produces from a cleared field.
            edit: { before: [dropFieldsHiddenFromEdit(STORE_FIELDS_NOT_EDITABLE), prepareJsonbFields(JSONB_FIELDS.stores), nullifyEmptyNonTextFields, guardStoreCoordinates] },

            approveStore: {
              actionType: 'record',
              component: false,
              guard: 'Approve this store? It becomes visible to customers and its owner is emailed a link to set their password.',
              isAccessible: ({ record }) => STORE_STATUS_TRANSITIONS.approve.includes(record.param('status')),
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                const result = await StoreOnboardingService.approve(record.id(), currentAdmin.id);
                if (!result.ok) {
                  const message = result.reason === 'no_owner'
                    ? 'This application has no owner account, so it cannot be approved. Flag it for investigation.'
                    : 'This store is no longer awaiting review — someone may have just actioned it.';
                  return { record: record.toJSON(currentAdmin), notice: { message, type: 'error' } };
                }
                const auditNotice = await auditLifecycle(currentAdmin.id, 'store_approve', record.id());
                record.set('status', 'approved');
                record.set('is_active', true);
                return {
                  record: record.toJSON(currentAdmin),
                  notice: auditNotice || { message: 'Store approved — the owner has been emailed a link to set their password.', type: 'success' },
                };
              },
            },

            // Stage 0 PR 9: this now has a FORM. Until this PR it was
            // `component: false`, which renders a confirm dialog with no form
            // at all -- so `request.payload.reason` was always undefined and
            // stores.rejection_reason was always written NULL. The reason the
            // column exists was never once collected. Same bug class as the
            // one PR 8 found in its own three actions.
            rejectStore: {
              actionType: 'record',
              component: components.StoreGateAction,
              isAccessible: ({ record }) => STORE_STATUS_TRANSITIONS.reject.includes(record.param('status')),
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                // The GET that renders the form must not reject anything.
                if (request.method !== 'post') {
                  return { record: record.toJSON(currentAdmin) };
                }
                const reason = sanitiseAdminReason((request.payload || {}).reason);
                if (!reason) {
                  return {
                    record: record.toJSON(currentAdmin),
                    notice: { message: 'Type the reason first — the applicant is sent it.', type: 'error' },
                  };
                }
                const result = await StoreOnboardingService.reject(record.id(), currentAdmin.id, reason);
                if (!result.ok) {
                  return {
                    record: record.toJSON(currentAdmin),
                    notice: { message: 'This store is no longer awaiting review — someone may have just actioned it.', type: 'error' },
                  };
                }
                const auditNotice = await auditLifecycle(currentAdmin.id, 'store_reject', record.id(), { reason });
                record.set('status', 'rejected');
                record.set('is_active', false);
                // Say what actually happened to the email, rather than
                // implying one went out. owner_email is NULL in production for
                // Flash Closet, so "nobody to tell" is an ordinary outcome.
                const emailed = {
                  sent: 'Application rejected and the applicant has been emailed the reason.',
                  no_address: 'Application rejected. No email was sent — there is no owner address on file.',
                  failed: 'Application rejected, but the email to the applicant did not go out.',
                }[result.emailed] || 'Application rejected.';
                return {
                  record: record.toJSON(currentAdmin),
                  notice: auditNotice || { message: emailed, type: 'success' },
                };
              },
            },

            // ── PARTNER STORES STAGE 0 PR 8: THE FIVE APPROVAL GATES ──────
            //
            // approveStore above keeps its own meaning -- "your application is
            // accepted, come and set your shop up" -- and gains NO new gate.
            // It has to: authenticateStore refuses any store that is not
            // 'approved', so gating approval on four owner actions the owner
            // cannot perform until they can log in would deadlock every
            // application (founder decision, 2026-12-28, option A).
            //
            // The five gates decide CUSTOMER VISIBILITY instead, enforced in
            // services/partnerStores.js. Gate 5 is the mark below, so marking
            // it IS the go-live decision -- no new status, no new column.

            // GATE 5 and the test window that makes it reachable. The
            // handlers live in adminStoreGateActions.js: two of the three need
            // a typed value (an email address, an order number), and an
            // AdminJS action with no component shows a confirm dialog with no
            // form -- so they post from adminComponents/StoreGateAction.jsx,
            // the same pattern as the refund and return actions.
            openTestWindow: openTestWindowAction(components.StoreGateAction),
            closeTestWindow: closeTestWindowAction(),
            markTestOrderVerified: markTestOrderVerifiedAction(components.StoreGateAction),

            // THE KILL SWITCH. Before this, nothing anywhere could move a
            // store out of 'approved' — a live store could not be cut off for
            // fraud, a chargeback dispute or a closure without hand-written
            // SQL against production.
            //
            // isAccessible reads STORE_STATUS_TRANSITIONS rather than
            // restating the states, because an isAccessible that disagreed
            // with the model's WHERE clause is exactly how the original gap
            // hid: the action was silently unreachable and nothing failed.
            // Stage 0 PR 9: a form, for the same reason as rejectStore above
            // -- `component: false` meant the suspension reason was never
            // captured either. Unlike a rejection it is NOT emailed anywhere;
            // it is the back-office record of why a live shop was cut off.
            suspendStore: {
              actionType: 'record',
              component: components.StoreGateAction,
              isAccessible: ({ record }) => STORE_STATUS_TRANSITIONS.suspend.includes(record.param('status')),
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                if (request.method !== 'post') {
                  return { record: record.toJSON(currentAdmin) };
                }
                const reason = sanitiseAdminReason((request.payload || {}).reason);
                if (!reason) {
                  return {
                    record: record.toJSON(currentAdmin),
                    notice: { message: 'Type why this shop is being suspended first.', type: 'error' },
                  };
                }
                const result = await Store.suspend(record.id(), currentAdmin.id, reason);
                if (!result) {
                  return {
                    record: record.toJSON(currentAdmin),
                    notice: { message: 'This store is not currently active, so it cannot be suspended — someone may have just actioned it.', type: 'error' },
                  };
                }
                const auditNotice = await auditLifecycle(currentAdmin.id, 'store_suspend', record.id(), { reason });
                record.set('status', 'suspended');
                record.set('is_active', false);
                return {
                  record: record.toJSON(currentAdmin),
                  notice: auditNotice || { message: 'Store suspended — it is off the customer app and its staff can no longer use the portal.', type: 'success' },
                };
              },
            },

            // Deliberately NOT approveStore. That path runs through
            // StoreOnboardingService, which mints a fresh invite token and
            // emails a welcome message — both wrong for an owner who already
            // has a working password. Store.reactivate() touches no tokens
            // and sends no email.
            reactivateStore: {
              actionType: 'record',
              component: false,
              guard: 'Reactivate this store? It becomes visible to customers again and its existing staff logins start working immediately. No new password email is sent.',
              isAccessible: ({ record }) => STORE_STATUS_TRANSITIONS.reactivate.includes(record.param('status')),
              handler: async (request, response, context) => {
                const { record, currentAdmin } = context;
                const result = await Store.reactivate(record.id(), currentAdmin.id);
                if (!result) {
                  return {
                    record: record.toJSON(currentAdmin),
                    notice: { message: 'This store is not suspended, so it cannot be reactivated — someone may have just actioned it.', type: 'error' },
                  };
                }
                const auditNotice = await auditLifecycle(currentAdmin.id, 'store_reactivate', record.id());
                record.set('status', 'approved');
                record.set('is_active', true);
                return {
                  record: record.toJSON(currentAdmin),
                  notice: auditNotice || { message: 'Store reactivated — it is live again and its staff can sign in with their existing passwords.', type: 'success' },
                };
              },
            },
          },
        }, RESOURCE_TIMESTAMP_COLUMNS.stores),
      },
      // Kill switches (L0.5b, #98): see adminFeatureSwitches.js.
      buildFeatureSwitchResource(db, components),
      // Feed moderation (Feed phase 1, PR 3): see adminFeedModeration.js.
      ...buildFeedResources(db, components),
  ];
}

// ── Admin hardening (#87) ───────────────────────────────────────────────────
// A3: the session cookie is signed with its OWN secret, ADMIN_SESSION_SECRET,
// not ADMIN_JWT_SECRET (which signs admin API tokens): a leak of one no longer
// forges the other, and each can be rotated alone.
//   Production (NODE_ENV=production or RENDER=true): it must be set, be at
//   least 32 characters, and differ from ADMIN_JWT_SECRET. Otherwise this
//   throws, mountAdminPanel rejects, startServer logs
//   "[AdminPanel] Failed to mount: ...", and /admin-panel answers 404. The
//   JSON API (/api/admin/*) and everything else keep working.
//   Elsewhere: if unset, a random per-process secret (sessions don't survive
//   a restart, which is fine locally). Never ADMIN_JWT_SECRET.
const ADMIN_SESSION_COOKIE_NAME = 'flash_admin_session';
const ADMIN_SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000; // A2: 8 hours (founder decision)

const isProductionEnv = (env) => env.NODE_ENV === 'production' || env.RENDER === 'true';

function resolveAdminSessionSecret(env = process.env) {
  const secret = env.ADMIN_SESSION_SECRET;
  const usable = typeof secret === 'string' && secret.length >= 32 && secret !== env.ADMIN_JWT_SECRET;
  if (usable) return secret;
  if (isProductionEnv(env)) {
    throw new Error('ADMIN_SESSION_SECRET must be set in production, be at least 32 characters, and differ from ADMIN_JWT_SECRET. The admin panel is not mounted; the API is unaffected.');
  }
  if (secret) return secret; // local: accept any value someone set on purpose
  console.warn('[AdminPanel] ADMIN_SESSION_SECRET not set: using a random per-process secret (local only).');
  return require('crypto').randomBytes(32).toString('hex');
}

// A2: the session cookie. httpOnly; Secure in production (Render terminates
// TLS and sends X-Forwarded-Proto, which `trust proxy` reads); SameSite=Strict
// (no cross-site requests carry it); 8-hour lifetime; nothing stored until a
// successful login. Sessions stay in memory for launch (founder decision A5).
function buildAdminSessionOptions(env = process.env, secret) {
  return {
    secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: isProductionEnv(env),
      sameSite: 'strict',
      maxAge: ADMIN_SESSION_MAX_AGE_MS,
    },
  };
}

// The AdminJS login check: the same verifyAdminCredentials /api/admin/login
// uses (lockout A1b, role A4, dummy hash A7), plus A2's new session id at
// login. AdminJS passes { req, res } as the third argument and, when this
// returns a user, stores it on req.session -- so regenerating here means the
// logged-in admin lands on a fresh session id, never one an attacker could
// have planted before login (session fixation). A regenerate error fails the
// login rather than keeping the old id.
function createAdminJsAuthenticate(verify) {
  return async function authenticate(email, password, context) {
    const result = await verify(email, password);
    if (!result.ok) return null;
    const session = context && context.req && context.req.session;
    if (session && typeof session.regenerate === 'function') {
      await new Promise((resolve, reject) => session.regenerate((err) => (err ? reject(err) : resolve())));
    }
    const { id, email: adminEmail, name, role } = result.admin;
    return { id, email: adminEmail, name, role };
  };
}

async function mountAdminPanel(app) {
  // A3: decided first, before AdminJS is even loaded; throws in production
  // without a proper ADMIN_SESSION_SECRET (see resolveAdminSessionSecret).
  const sessionSecret = resolveAdminSessionSecret(process.env);
  const AdminJSModule = require('adminjs');
  const AdminJS = AdminJSModule.default;
  // Capture the real ValidationError for validateInventoryPrices (R10).
  // Done here because adminjs is already loaded, and because requiring it
  // inside the hook breaks under jest -- see buildValidationError.
  AdminValidationError = AdminJSModule.ValidationError;
  const { ComponentLoader } = AdminJSModule;
  const { buildAuthenticatedRouter } = await import('@adminjs/express');
  const { Adapter, Database, Resource } = await import('@adminjs/sql');

  // FOUND LIVE while verifying the chronological-search work (real testing,
  // not assumed): @adminjs/sql's own Resource.prototype.filterQuery
  // (lib/Resource.js, confirmed by reading it directly) unconditionally
  // calls Knex's q.whereBetween(key, [from, to]) for any date/datetime
  // filter with an object value -- it never checks whether BOTH bounds are
  // actually present. An admin filtering by an open-ended range ("everything
  // after this date," from-only, or "everything before this date," to-only
  // -- exactly the kind of query real scale needs, not just a fixed window)
  // gets a genuine 500: Knex's whereBetween throws "Undefined binding(s)
  // detected" the moment either bound is undefined. Confirmed live: a full
  // range (both from and to) returns 200 with the correct filtered total;
  // from-only or to-only both throw.
  //
  // Same technique as suppressReference above (a runtime prototype
  // patch, not a node_modules file edit) -- survives npm install/npm ci
  // untouched, and fixes this once, here, for every current and future
  // resource's date/datetime filters, not per-resource. Falls back to a
  // plain >=/<= comparison when only one bound is given; unchanged
  // otherwise (a real range still goes through whereBetween, and every
  // other filter type -- string ILIKE, availableValues equality, plain
  // equality -- is copied verbatim from the original method).
  const originalFilterQuery = Resource.prototype.filterQuery;
  Resource.prototype.filterQuery = function patchedFilterQuery(filter) {
    const knex = this.schemaName
      ? this.knex(this.tableName).withSchema(this.schemaName)
      : this.knex(this.tableName);
    const q = knex;
    if (!filter) return q;
    const { filters } = filter;
    Object.entries(filters ?? {}).forEach(([key, f]) => {
      if (typeof f.value === 'object' && ['date', 'datetime'].includes(f.property.type())) {
        const { from, to } = f.value;
        if (from != null && to != null) {
          q.whereBetween(key, [from, to]);
        } else if (from != null) {
          q.where(key, '>=', from);
        } else if (to != null) {
          q.where(key, '<=', to);
        }
        // Neither bound present: no-op, matching the original method's own
        // (undocumented) behavior of contributing nothing to the query for
        // an empty filter value.
      } else if (f.property.type() === 'string' && !f.property.availableValues()) {
        if (this.dialect === 'postgresql') {
          q.whereILike(key, `%${f.value}%`);
        } else {
          q.whereLike(key, `%${f.value}%`);
        }
      } else {
        q.where(key, f.value);
      }
    });
    return q;
  };
  // Referenced so a future reader can diff this against the real original
  // if @adminjs/sql ever fixes this upstream and the patch should be
  // dropped -- not dead code.
  void originalFilterQuery;

  AdminJS.registerAdapter({ Database, Resource });

  // FOUND while wiring in the real financial numbers below: AdminJS's own
  // default dashboard (default-dashboard.js, confirmed by reading it
  // directly) is a static "welcome to AdminJS" marketing page -- it never
  // renders anything a dashboard.handler returns. That means every number
  // getStats()/getFinancials() compute was already real and correct, but
  // only reachable by calling GET /admin-panel/api/dashboard directly --
  // nothing showed it in the actual panel a founder opens. This is the
  // first real custom AdminJS component in this codebase: registered here
  // via ComponentLoader, rendered by FinanceDashboard.jsx. react/react-dom
  // are already adminjs's own dependencies (confirmed in its package.json)
  // -- no new dependency added for this.
  const componentLoader = new ComponentLoader();
  const financeDashboardComponent = componentLoader.add(
    'FinanceDashboard',
    require('path').join(__dirname, 'adminComponents', 'FinanceDashboard.jsx'),
  );
  // Phase 4 -- individual user lookup and the Flash Fleet demand-cluster
  // view. Both are real AdminJS "pages" (AdminJSOptions.pages, confirmed
  // directly, not assumed), not resources -- neither is backed by a single
  // browsable table (user lookup is search-then-view; fleet clusters is a
  // computed aggregate), so the chronological-sort helper's "resource" model
  // genuinely doesn't apply to either -- a page has no list/sort concept at
  // all, confirmed by reading AdminPage's own type.
  const userLookupComponent = componentLoader.add(
    'UserLookup',
    path.join(__dirname, 'adminComponents', 'UserLookup.jsx'),
  );
  const fleetClustersComponent = componentLoader.add(
    'FleetClusters',
    path.join(__dirname, 'adminComponents', 'FleetClusters.jsx'),
  );
  // L0.5b (#98): the reason form for "Switch off" / "Switch on".
  const featureSwitchToggleComponent = componentLoader.add(
    'FeatureSwitchToggle',
    path.join(__dirname, 'adminComponents', 'FeatureSwitchToggle.jsx'),
  );
  // PR G1 (#106): the amount + reason form for an order's "Refund" action.
  const refundOrderComponent = componentLoader.add(
    'RefundOrder',
    path.join(__dirname, 'adminComponents', 'RefundOrder.jsx'),
  );
  // PR G2 (#108): the approve / reject form for a return after inspection.
  const returnDecisionComponent = componentLoader.add(
    'ReturnDecision',
    path.join(__dirname, 'adminComponents', 'ReturnDecision.jsx'),
  );
  // Second review of #109: Reject with a typed reason.
  const rejectReturnComponent = componentLoader.add(
    'RejectReturn',
    path.join(__dirname, 'adminComponents', 'RejectReturn.jsx'),
  );
  // Feed phase 1, PR 3: the reason / outcome form for Feed moderation.
  const feedModerationComponent = componentLoader.add(
    'FeedModeration',
    path.join(__dirname, 'adminComponents', 'FeedModeration.jsx'),
  );
  // Partner stores Stage 0 PR 8: the typed email / order number for the two
  // store gate actions.
  const storeGateActionComponent = componentLoader.add(
    'StoreGateAction',
    path.join(__dirname, 'adminComponents', 'StoreGateAction.jsx'),
  );

  // Stage 0 PR 9: the store review screen.
  const storeReviewComponent = componentLoader.add(
    'StoreReview',
    path.join(__dirname, 'adminComponents', 'StoreReview.jsx'),
  );

  const dbName = new URL(process.env.DATABASE_URL).pathname.replace(/^\//, '');
  // Explicit `schema: 'public'` (previously unset, silently falling back to
  // a runtime `current_schema()` query) — Supabase always ships several
  // non-public schemas (auth, storage, realtime) alongside ours, any of
  // which could contain a same-named table. This scopes table/column
  // discovery to public regardless of what current_schema() would resolve
  // to. Doesn't cover every cross-schema collision on its own — see
  // scripts/patch-adminjs-sql.js for the other half of this fix.
  const db = await new Adapter('postgresql', {
    connectionString: process.env.DATABASE_URL,
    database: dbName,
    schema: 'public',
  }).init();

  // §2.13 audit (full admin visibility) — captured once so the startup log
  // line below can report the real, current resource list instead of a
  // hand-maintained string that had already drifted out of date (missing
  // the marketing_* resources even before this section's own five
  // additions) — full visibility should extend to what the logs
  // themselves say is actually mounted, not just the panel's own UI.
  const resources = suppressReferencesToUnregisteredTables(buildResources(db, { FeatureSwitchToggle: featureSwitchToggleComponent, RefundOrder: refundOrderComponent, ReturnDecision: returnDecisionComponent, RejectReturn: rejectReturnComponent, FeedModeration: feedModerationComponent, StoreGateAction: storeGateActionComponent }));

  const admin = new AdminJS({
    rootPath: ADMIN_PANEL_PATH,
    componentLoader,
    // Real, documented AdminJS branding options (adminjs-options.interface.d.ts's
    // BrandingOptions -- confirmed directly, not assumed) -- no DOM hacking,
    // no patched compiled output. Deliberately restrained, per the founder's
    // explicit ask for "premium but simple, not too much": the real Flash
    // logo + name replacing AdminJS's own, one accent-color override (the
    // same amber already used as Flash's own highlight color throughout
    // both mobile apps -- confirmed live in flash-driver-app/app/driver/dashboard.js
    // and flash-user-app/screens/SplashScreen.js, not guessed), and turning
    // off AdminJS's own "made with love" self-promotion mark. Every other
    // color/spacing/font default is left untouched on purpose.
    branding: {
      companyName: 'Flash',
      logo: ADMIN_LOGO_URL,
      favicon: ADMIN_LOGO_URL,
      withMadeWithLove: false,
      theme: {
        colors: {
          primary100: '#f59e0b',
        },
      },
    },
    // FOUND LIVE via real screenshots (not caught by the earlier HTML-only
    // verification pass): AdminJS's own logo caps (login: max-width 200px,
    // sidebar: max-width 170px) only constrain width, not height. Against
    // the square source image that meant it rendered up to 200x200/170x170
    // in practice -- a large square block, not a compact header mark.
    // assets.styles is AdminJS's own real, documented mechanism for
    // appending a stylesheet to <head> (AdminJSOptions.assets, confirmed
    // directly) -- used here instead of any DOM/compiled-output hacking to
    // force a deterministic, genuinely small logo size in both spots. See
    // admin-branding.css for the exact rule and why alt="Flash" is the
    // selector.
    assets: {
      styles: [`${ADMIN_PANEL_PATH}/assets/admin-branding.css`],
    },
    // loginPath/logoutPath do NOT derive from rootPath — confirmed directly
    // against adminjs's own type definitions (adminjs-options.interface.d.ts),
    // not assumed. Left unset, they default to /admin/login and /admin/logout
    // regardless of rootPath — found live: the login page redirected to
    // /admin/login (a 404, since nothing is mounted there) instead of staying
    // under /admin-panel.
    loginPath: `${ADMIN_PANEL_PATH}/login`,
    logoutPath: `${ADMIN_PANEL_PATH}/logout`,
    resources,
    // component registered above (financeDashboardComponent) -- see the
    // comment by componentLoader's construction for why this replaced the
    // silent-no-op default dashboard. handler still returns real, correct
    // data via GET /admin-panel/api/dashboard, same as before -- now
    // actually rendered, plus the real financial picture (Admin.getFinancials(),
    // ADMIN_PANEL_AUDIT_AND_VISION.md §4.3), not just operational stats.
    dashboard: {
      component: financeDashboardComponent,
      handler: async () => {
        const [stats, financials, statusBreakdown, dailyTrends, ratingTrend] = await Promise.all([
          Admin.getStats(),
          Admin.getFinancials(),
          pgPool.query(
            `SELECT status, COUNT(*) as count FROM orders
             WHERE status NOT IN ('completed', 'cancelled')
             GROUP BY status ORDER BY count DESC`,
          ),
          Admin.getDailyTrends(14),
          Admin.getDriverRatingTrend(14),
        ]);
        return {
          ...stats,
          financials,
          activeOrdersByStatus: statusBreakdown.rows.map((r) => ({
            status: r.status,
            count: parseInt(r.count, 10),
          })),
          dailyTrends,
          ratingTrend,
        };
      },
    },
    pages: {
      userLookup: {
        label: 'User Lookup',
        icon: 'User',
        component: userLookupComponent,
        // request.query -- the same real object a dashboard handler
        // receives, confirmed via PageHandler's own type
        // (adminjs-options.interface.d.ts: (request, response, context) =>
        // Promise<any>) -- carries whatever the frontend's ApiClient.getPage
        // call passed as `params`.
        handler: async (request) => {
          const { q, userId } = request.query || {};
          if (userId) {
            return { profile: await Admin.getUserProfile(userId) };
          }
          if (q) {
            return { results: await Admin.searchUsers(q) };
          }
          return {};
        },
      },
      // Stage 0 PR 9: the partner-store review screen. Two modes on one
      // handler, exactly as userLookup does it -- no storeId means "the list",
      // a storeId means "that shop in full". The reads live in
      // services/storeReview.js; nothing about a gate is decided here.
      storeReview: {
        label: 'Store Review',
        icon: 'ShoppingBag',
        component: storeReviewComponent,
        handler: async (request, _response, context) => {
          const announcement = await handleAnnouncement(request, context);
          if (announcement) return announcement;
          const { storeId } = request.query || {};
          if (storeId) {
            // A uuid or nothing: the query is parameterised, but refusing
            // early turns a mistyped link into an empty screen rather than a
            // 500 from Postgres on an invalid uuid cast.
            if (!storeGates.safeUuid(storeId)) return { detail: null };
            return {
              detail: await storeReview.detailForStore(storeId),
              gateLabels: storeGates.GATE_ADMIN_LABELS,
              bucketLabels: storeReview.BUCKET_LABELS,
            };
          }
          const { stores } = await storeReview.listForReview();
          return {
            stores,
            gateLabels: storeGates.GATE_ADMIN_LABELS,
            bucketLabels: storeReview.BUCKET_LABELS,
          };
        },
      },
      fleetClusters: {
        label: 'Flash Fleet Demand',
        icon: 'TrendingUp',
        component: fleetClustersComponent,
        // Fleet.getClusters() is the real, existing read-only query
        // (fleetController.js's own GET /api/fleet/clusters uses the exact
        // same method) -- deliberately not runFleetIntelligence(), which
        // ALSO emits a real 'fleet_alert' socket event per cluster as a
        // side effect; a page a founder can load repeatedly just to look
        // must never re-trigger that alert each time.
        handler: async () => ({ clusters: await Fleet.getClusters() }),
      },
    },
  });

  // Uses the exact same check as /api/admin/login (services/adminCredentials:
  // the admins table, bcrypt, lockout, role, dummy hash) — one source of
  // truth for admin credentials, not a second parallel login. What differs is
  // only the session mechanism: this is a cookie session for AdminJS's own
  // server-rendered UI, not the JWT bearer token the JSON API uses.
  // Admin hardening (#87): the same check as /api/admin/login (lockout, role,
  // dummy hash), plus a new session id at login; the cookie signed with its
  // own ADMIN_SESSION_SECRET, httpOnly, Secure in production, SameSite=Strict,
  // 8 hours, under a non-default name. AdminJS's own per-IP maxRetries guard
  // stays; it now sees the real client IP (req.ip, middleware/clientIp.js).
  const { verifyAdminCredentials } = require('./services/adminCredentials');
  const authenticate = createAdminJsAuthenticate(verifyAdminCredentials);
  const router = buildAuthenticatedRouter(
    admin,
    {
      cookiePassword: sessionSecret,
      cookieName: ADMIN_SESSION_COOKIE_NAME,
      authenticate,
      maxRetries: 5,
    },
    null,
    buildAdminSessionOptions(process.env, sessionSecret),
  );

  // Mounted onto the placeholder router createApp() registered before the
  // global body parser and before notFound/errorHandler (server.js) — not
  // directly onto `app` — since by the time this async function finishes,
  // both would otherwise intercept every request here first (found live:
  // AdminJS's own express-formidable body parsing conflicts with the global
  // express.json() the same way webhooks already had to solve this once).
  const adminPanelRouter = app.locals.adminPanelRouter;

  // Serves the real Flash logo referenced by ADMIN_LOGO_URL above -- a
  // plain static file, same origin as everything else under this mount.
  adminPanelRouter.use('/assets', express.static(path.join(__dirname, 'adminAssets')));

  // Scoped CSP disable — only for this mount path. AdminJS ships its own
  // bundled React frontend (inline scripts/styles) that Helmet's default
  // CSP blocks; removing the header only here leaves the strict default
  // CSP untouched for every other route in the app.
  adminPanelRouter.use((req, res, next) => {
    res.removeHeader('Content-Security-Policy');
    next();
  });

  // FLASH — SECURITY AUDIT FIX: @adminjs/express's own login brute-force
  // guard (auth.maxRetries above) is a plain in-memory Map keyed by IP,
  // at module scope inside @adminjs/express itself (Retry.retriesContainer,
  // confirmed by reading login.handler.js directly) — not Redis-backed,
  // and not reachable to configure that way since it's third-party code.
  // Under more than one backend instance it would silently reset per
  // instance, the same class of gap this project already solved for every
  // other privileged endpoint via rateLimiter.js's adminLimiter (Redis-
  // backed when REDIS_URL is configured, in-memory fallback otherwise —
  // matching this app's current single-instance stage, same as every
  // other limiter here today). Wiring the existing, already-Redis-ready
  // adminLimiter in front of AdminJS's own /login POST — same real
  // middleware /api/admin/login already uses — closes that gap instead of
  // leaving this one login form as the sole exception to it. Registered as
  // its own middleware (not inside `router`, which is @adminjs/express's
  // own code) so it runs first and falls through via next() when allowed.
  const { adminLimiter } = require('./middleware/rateLimiter');
  adminPanelRouter.post('/login', adminLimiter);

  adminPanelRouter.use(router);

  console.log(`[AdminPanel] Mounted at ${ADMIN_PANEL_PATH} (${resources.map((r) => r.resource.tableName).join(', ')})`);
}

module.exports = {
  mountAdminPanel, ADMIN_PANEL_PATH, buildResources,
  // Admin hardening (#87), exported for unit tests.
  createAdminJsAuthenticate, buildAdminSessionOptions, resolveAdminSessionSecret,
  ADMIN_SESSION_COOKIE_NAME, ADMIN_SESSION_MAX_AGE_MS,
  // Exported for direct unit testing without booting the Express app or a
  // session -- same rationale as buildResources. The hook ORDER these two
  // run in is load-bearing (see validateInventoryPrices' comment), and
  // adminInventoryPriceValidation.test.js asserts it.
  nullifyEmptyNonTextFields, validateInventoryPrices,
  // #96, exported for unit tests.
  prepareJsonbFields, dropFieldsHiddenFromEdit, JSONB_FIELDS,
  // Coming-soon D5, exported for unit tests.
  INVENTORY_FIELDS_NOT_EDITABLE, INVENTORY_FIELDS_NOT_SETTABLE_ON_CREATE,
  // Stage 0 PR 9 (FI-371 and the reject/suspend reason), exported for unit
  // tests. guardStoreCoordinates MUST run after nullifyEmptyNonTextFields --
  // adminStoreCoordinates.test.js asserts both the order and all five paths.
  guardStoreCoordinates, sanitiseAdminReason, ADMIN_REASON_MAX, auditLifecycle,
  AUDIT_FAILED_NOTICE,
};
