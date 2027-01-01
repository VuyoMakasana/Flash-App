// Admin panel table-coverage registry — Phase 0
// (docs/audits/ADMIN_PANEL_AUDIT_AND_VISION.md, Addendum 1 §4.2, Addendum 3 §5).
//
// The whole point of this file: every real table in the database must have
// an entry in exactly one of the two buckets below. A real integration test
// (backend/tests/integration/adminCoverage.test.js — an integration test, not
// a unit test, since it needs the live schema via information_schema.tables,
// not the mocked pg Pool unit tests use) fails the build if any real table
// exists in neither — so a future migration that adds a table without
// anyone deciding what happens to it admin-visibility-wise gets caught
// immediately, not discovered by accident months later the way several of
// the entries below were found tonight.
//
// `covered` does NOT mean "has a finished admin UI today" — most of Phase
// 1-4 hasn't been built yet. It means a real, specific decision has been
// made about this table: either it already has a real admin-visible query
// (cite it), or it's explicitly scheduled in a named phase of the plan.
// `intentionallyExcluded` means the opposite kind of real decision: this
// table genuinely has no admin-visibility need, ever, and the one-line
// reason says why — so an exclusion can never be a silent rubber stamp.
//
// Populated once, by hand, against every table that existed as of this
// commit (49 — the 47 counted in Addendum 3 §5, plus admins/admin_actions
// themselves, added by this same migration). Four turned out to be dead —
// referenced by no controller or model anywhere in the backend — found only
// by doing this enumeration carefully, not assumed: store_credits and
// driver_payouts (already flagged in Addendum 1 §4.4), and saved_cards +
// order_stops (found new, during this exact pass — see their entries below).
//
// A SECOND, related requirement lives right next to this one, same spirit:
// once a table here is actually registered as a real AdminJS resource (in
// buildResources(), backend/src/adminPanel.js), it must also go through
// withChronologicalDefaults() (backend/src/config/adminResourceDefaults.js)
// with the real, correct timestamp column for that table added to
// RESOURCE_TIMESTAMP_COLUMNS there — a resource that skips this fails
// backend/tests/unit/adminChronologicalSort.test.js the same way an
// undecided table fails the check below. Every future phase's resources
// (Phase 3's remaining items, Phase 4 in full) must go through both checks,
// not just this one — a table decision alone isn't the whole requirement
// once that table becomes a real, browsable admin resource.

module.exports = {
  covered: {
    feature_switches: 'Kill switches (L0.5b, #98): list and show only, plus dedicated "Switch off" / "Switch on" record actions that need a typed reason and write admin_actions (feature_switch_changed). No generic edit, new or delete; messages are fixed in code.',
    // ── Already real today ──────────────────────────────────────────────
    return_requests:                'Returns queue (admin.js) — approve/reject/finalize-refund, real endpoints.',
    return_request_items:           'Line-item detail behind the returns queue (Return.getPendingForAdmin joins this).',
    order_cancellations:            'Pre-pickup cancellations view (admin.js) — real store/driver/customer split.',
    order_cancellation_store_shares:'Joined into the cancellations view (Admin.getCancellations).',
    drivers:                        'Phase 1 — GET/PUT /api/admin/drivers* already real backend, UI not yet built.',
    orders:                         'Phase 1 — GET /api/admin/orders already real backend (last 100, no filters yet), UI not yet built.',
    order_items:                    'Phase 1 — line items shown as part of the order-detail view.',
    order_stops:                    'Phase 1, alongside the stores-table work (Addendum 2 §1) — DEAD TABLE, found during this pass: created by migration v9 for multi-store pickup stops, referenced by no controller or model anywhere. Needs the same retire-or-document decision as store_credits/driver_payouts before any order-detail view is built on top of it.',
    users:                          'Phase 1 (count, already real via getStats) + Phase 3 (flagged_for_cash_abuse/cash_refusal_count now surfaced via the synced flagged_accounts table, below) + Phase 4 (full individual lookup — profile, orders, addresses).',
    addresses:                      'Phase 4 — part of the individual user-lookup screen (saved address book).',
    flash_inventory:                'Phase 4 — real admin CRUD already exists (inventoryRoutes.js), UI not yet built.',

    // ── Phase 0 — this table and its own audit trail ─────────────────────
    admins:        'Phase 0 — the account itself. A "manage other admins" screen is a natural Phase 4 addition once there\'s a real second admin (Addendum 3 §4\'s role decision).',
    commission_rates: 'Phase 2b — real, browsable AdminJS resource, but READ-ONLY. Admins need to see which rate is active and which row produced the stamped commission on a given order (orders.commission_rate_id points here), so a dispute is reconstructable. new/edit/delete are disabled on purpose: FINANCIAL_DOMAIN_SPECIFICATION.md 2.4 requires a rate change to be an INSERT with the old row deactivated, never an in-place edit, because this table IS its own audit trail. Creating rates through the panel needs a real action with validation (a second active global violates the unique partial index), so it is deliberately deferred rather than exposed as a default form.',
    email_events: 'Bounce visibility — real, browsable AdminJS resource (read-only). Every Resend delivery event Flash receives lands here, for every recipient, not just store owners: the transport is shared by customer password resets, email verification, SOS alerts and order escalation, so a systemic delivery failure is visible here whoever it hits. This is the surface that replaces having to go and look in Resend, which is how the 24 Sep 2026 bounce was found.',
    stores: 'Phase 3 — real, browsable AdminJS resource: the store-onboarding review queue. Public applications (POST /api/store-onboarding/apply) land here as pending, and the approveStore/rejectStore actions are the only way a store goes live. Moved here from intentionallyExcluded, exactly as that entry said it should be once onboarding existed.',
    admin_actions: 'Phase 0 — real, browsable, read-only AdminJS resource, now built and verified live (production-readiness audit §2.13, full admin visibility). AdminAction.getRecent() remains the backend read path other code uses; this resource is the human-facing browse/search view over the same table.',

    // ── Phase 2 — financial and dispute visibility ──────────────────────
    payments:                'Phase 2 — real, browsable AdminJS resource (critical-flow/edge-case audit §2.7), per-transaction, not just dashboard totals.',
    payment_refunds:         'Phase 2 — real, browsable AdminJS resource (critical-flow/edge-case audit §2.7), per-refund, not just the aggregate reconciliation-check target (Addendum 1 §4.4).',
    driver_commission_debts: 'Phase 2 — cash-order commission revenue line (Addendum 1 §4.3); previously aggregate-only (a driver-page summary total). Now ALSO a real, browsable, read-only AdminJS resource in its own right (production-readiness audit §2.13) — per-order debt records (driver, order, amount, status, settled_at), not just the total, so a real dispute ("why do I owe this much?") can actually be reconstructed without raw DB access.',
    driver_wallet_ledger:    'Phase 2 — real AdminJS resource + inline summary on a driver\'s own page, now built and verified live.',
    driver_wallets:          'Phase 2 — real AdminJS resource + inline summary on a driver\'s own page, now built and verified live.',
    driver_penalties:        'Phase 2 — cost-offset line (nets against payouts, per Addendum 1 §4.3); previously aggregate-only (a driver-page count + total). Now ALSO a real, browsable, read-only AdminJS resource (§2.13) — the individual reason text for each penalty is now visible, not just a count.',
    driver_payout_requests:  'Phase 2 — real AdminJS resource, now built and verified live.',
    payout_transactions:     'Phase 2 — real AdminJS resource, real Paystack transfer trail, now built and verified live.',
    driver_subscriptions:    'Phase 2 — subscription status/history (added in Addendum 3 §1, fixing the inconsistency where the revenue was counted without the record). Previously dashboard-aggregate-only (totals/counts via Admin.getFinancials()); now ALSO a real, browsable, read-only AdminJS resource (§2.13) — per-driver subscription status/history, not just platform-wide totals.',
    premium_subscriptions:   'Phase 2 — same fix as driver_subscriptions, Addendum 3 §1. Same §2.13 promotion to a real, browsable, read-only AdminJS resource.',
    premium_subscription_payments: 'Phase 2 — real append-only payment log (migrate.js v25) already queried directly by Admin.getStats() (cumulative Premium revenue) and the admin revenue-trend chart; premium_subscriptions itself can\'t be summed for revenue since renewals upsert the same row. Found missing from this registry during the production-readiness audit (§2.1/§2.14) despite already being real, live admin-visible data.',
    driver_documents:        'Phase 2/1 — document review via signed URLs; Admin.getDriverById already does this correctly, no UI yet.',
    messages:                'Phase 2 — order chat now shown inline on the order-detail screen alongside pickup/dropoff photos, now built and verified live.',

    // ── Phase 3 — trust and safety ───────────────────────────────────────
    sos_alerts:       'Phase 3 — real AdminJS resource + SosAlert.getAll/acknowledge + an immediate SOS email (Addendum 2 §4) now built and verified live.',
    driver_ratings:   'Phase 3 — real AdminJS resource + a driver-rating-trend dashboard chart, now built and verified live.',
    flagged_accounts: 'Phase 3 — new table (migrate.js v20), a periodically-synced snapshot of users.flagged_for_cash_abuse/cash_refusal_count kept current by a real cron job (server.js) since users itself can\'t be a resource — real AdminJS resource now built and verified live.',
    chat_reports: 'Production-readiness audit §2.7 (migrate.js v30 (reconciled numbering; v37 on the original production-readiness-audit line)) — real AdminJS resource with a resolve action (reviewed/actioned/dismissed + notes, through the FeedModeration.jsx form since FI-307), same "human confirms before any consequence" pattern as sos_alerts\' acknowledge.',
    user_blocks:  'Production-readiness audit §2.7 (migrate.js v30 (reconciled numbering; v37 on the original production-readiness-audit line)) — real AdminJS resource, read-only (a block is a fact, not something an admin edits); relevant to reconstructing why a driver/customer stopped being matched together.',

    // ── Phase 4 — rounding out ───────────────────────────────────────────
    app_ratings:          'Phase 4 (Addendum 3 §1 — was orphaned, now placed alongside content moderation).',
    size_profiles:        'Phase 4 (Addendum 3 §1) — data-quality/usage visibility, explicitly low priority.',
    brand_size_mappings:  'Phase 4 — same as size_profiles.',
    feed_posts:           'Real AdminJS resource (Feed phase 1, PR 3, adminFeedModeration.js): read-only list and page with the author and photos, plus "Remove post" (typed reason; removed_by_admin, so the store sees "Removed by Flash") and, on a removed post, "Restore post" (typed reason), each written to admin_actions in the same transaction.',
    feed_comments:        'Real AdminJS resource (Feed phase 1, PR 3): read-only list and page, plus "Remove comment" (typed reason; soft delete, deleted_by admin, kept as evidence; the post\'s count is recounted) and, on a comment Flash removed, "Restore comment" (typed reason; never one its author deleted), each written to admin_actions in the same transaction.',
    feed_reports:         'Real AdminJS resource (Feed phase 1, PR 3): the Feed report queue, showing what was reported and whether it is still visible, with "Resolve" (reviewed / actioned / dismissed + notes) and "Remove and resolve" (removes the reported comment, or the post for a post report). Each writes admin_actions in the same transaction. A report never removes anything by itself.',
    store_boosts:         'Phase 4 — founder\'s decision (final completion pass, §4): build the real effect. purchaseBoost now requires a real product_id, charges through Paystack (paystackService.initializeGenericCharge, activated by webhookController.handleBoostCharge on charge.success — no row exists until payment is confirmed), and an active boost genuinely ranks its product first in Inventory.getProducts(). Product-scoped rather than store-scoped because this codebase has no stores table (store_id is a free-text tag, always "flash_closet") — a store-level boost has nothing to rank above and could never produce an observable effect.',
    store_promotions:     'Phase 4 — founder\'s decision (final completion pass, §4): build the real effect. createPromotion never had a price/plan to charge for (a free discount config, not a purchase) — its discount_percent now actually reduces the price of flash_inventory items in Order.create() while a promotion is active.',
    browsing_events:      'Phase 4 — backs the Flash Fleet demand-cluster view (fleetIntelligenceService.js), zero new backend needed.',

    // ── Marketing site leads (migrate.js v29) ────────────────────────────
    marketing_waitlist:           'Real AdminJS resource — early-access signups from the public marketing site, also triggers an admin email on each new signup.',
    marketing_contact_messages:   'Real AdminJS resource — Contact page submissions from the public marketing site, also triggers an admin email.',
    marketing_applications:      'Real AdminJS resource — driver/seller application form submissions from the public marketing site, also triggers an admin email.',
  },

  intentionallyExcluded: {
    // ── Internal auth/infra plumbing — no business content to view ──────
    refresh_tokens:  'Internal auth-flow infrastructure (refresh token storage) — no business-visibility need.',
    revoked_tokens:  'Internal auth-flow infrastructure (JWT revocation list) — no business-visibility need.',
    email_tokens:    'Internal auth-flow infrastructure (email verification/reset tokens) — no business-visibility need.',
    webhook_events:  'Internal Paystack webhook-idempotency ledger (unique constraint on paystack_event_id) — infrastructure only, no content to view.',
    schema_migrations_ledger: 'Schema-migration ledger (v42, L0.2 #71): which standalone migration files were applied and their sha256. Deploy infrastructure only, no business content; the founder reads it in step E of docs/PROD_MIGRATIONS.md.',
    alert_email_budget: 'The day\'s alert-email counter (v51, alert centre Stage A, FI-347): one row holding the SAST date plus how many alert emails were sent and suppressed, so the 60-a-day guard survives a restart. Infrastructure only, no business content, and nothing an admin could usefully act on in a table browse — when the guard trips it is logged once and reported in the 19:30 SAST digest (Stage A PR 3), which is where the founder is meant to see it.',
    daily_job_runs: 'Which daily SAST cron jobs have already run today (v53, FI-349): one row per job per SAST day, claimed with INSERT ... ON CONFLICT DO NOTHING so a restart\'s catch-up cannot send the 19:30 digest or the wallet-reconciliation alert twice. Since Stage 0 PR 14 it also holds one row per partner shop for the Monday shop email and for the "partner shops are open" announcement, by store id only. No other business content, and an admin has nothing to act on or change in it -- deleting one would only cause a duplicate email. The founder reads it, when they need to, with the read-only SELECT in docs/PROD_MIGRATIONS.md.',
    admin_mfa_recovery_codes: 'Admin MFA recovery codes (v45, #91): sha256 hashes of single-use login codes. Security infrastructure, never browsable: even a hash list tells an attacker how many unused codes remain. The admin sees only "N codes left" on the MFA page (a later PR).',

    store_transfer_recipients: 'Phase 2a — holds a PAYMENT CREDENTIAL (Paystack recipient_code), which is why it is excluded rather than browsable: an AdminJS resource exposes every column by default, and a transfer recipient code is the thing that authorises sending money to an account. The account number itself is deliberately not stored at all (migration v38), so the only genuinely useful support question -- "which account is on file for this store?" -- is answerable from bank_name + account_last4 + account_name. If that becomes a real support need, add a column-limited read-only view that excludes recipient_code, never a default resource over this table.',
    store_subaccounts: 'Partner stores Stage 0 (v54) — holds a PAYMENT CREDENTIAL (the Paystack subaccount_code), so it is excluded for exactly the reason store_transfer_recipients above is: an AdminJS resource exposes every column by default, and the subaccount code is what routes a customer\'s money to a store\'s bank. The full account number is deliberately not stored at all, so the only real support question -- "which account does this store get paid into?" -- is answerable from bank_name + account_last4 + account_name. The store sees its own in the portal (PR 6). If Flash ever needs a cross-store view, build a column-limited read-only view that excludes subaccount_code, never a default resource over this table.',
    store_agreement_acceptances: 'Partner stores Stage 0 (v54) — who accepted which version of the store agreement, and when. Not a table browse: it is read as part of ONE question, "is this store allowed to be approved?", which PR 8\'s store review screen answers in words next to the four other gates (location, subaccount, 3 products, agreement). A raw browse would invite editing it, and an acceptance record that can be edited is not evidence. Nothing here is personal beyond the store user who clicked, which the portal already shows that store.',
    store_refund_recoveries: 'Partner stores Stage 0 (v54) — what a store owes Flash for a refund or chargeback Flash absorbed (founder decision 8: recorded, NEVER auto-deducted). It will need a real Flash-facing screen, because somebody has to mark a recovery as recovered or written off after invoicing; PR 7 adds it, scoped and read-mostly. Excluded as a raw resource meanwhile: a default AdminJS resource over it would let any admin change an amount owed with no audit trail, which is the one thing a money record must not allow.',
    store_password_tokens: 'Internal auth-flow infrastructure (store-portal password reset tokens) — same reasoning as refresh_tokens/email_tokens above. Short-lived secrets, no business content.',
    driver_password_reset_tokens: 'Internal auth-flow infrastructure (v48, G-B: driver password reset links, sha256 hashes only) — same reasoning as email_tokens/store_password_tokens above. Short-lived secrets, no business content.',

    // ── Store Admin Portal tables — a partner store\'s own tenant data ──────
    // These reached production via an earlier deploy and are now created by
    // migrate.js v34, so they need an explicit decision here rather than an
    // implicit one. None is currently registered as an AdminJS resource.
    store_users:  'Partner-store staff accounts, including bcrypt password hashes. Deliberately out of the Flash admin panel: these are a tenant\'s own users, managed by that store\'s Owner through the Store Admin Portal (storeStaffController), not by Flash staff. Browsing them platform-wide would also put another tenant\'s credentials table in a Flash-facing UI for no operational need.',
    store_actions: 'The Store Admin Portal\'s own audit log — the store-scoped counterpart of admin_actions. Answerable per store inside the portal (StoreAction.getRecent). No Flash-side browse view yet; if a cross-tenant dispute ever needs one, it should be a purpose-built, store-filtered screen rather than a raw table browse.',

    // ── Dead/legacy tables that need no view because nothing writes to them ──
    saved_cards: 'DEAD TABLE, found new during this pass — superseded by payment_methods (migrate.js\'s own one-time data migration copies rows FROM saved_cards INTO payment_methods). No controller or model reads or writes saved_cards anymore.',
    store_credits: 'CONFIRMED DEAD TABLE (Addendum 1 §4.4, re-confirmed at the final completion pass by searching the entire backend source) — moved here from `covered`, where it had been sitting despite being dead. No INSERT/UPDATE anywhere; the one real read path (Return.getCredits, GET /api/returns/credits) can only ever return empty since nothing creates a balance > 0 row. Superseded by the current real-refund return model. Kept, not dropped, per this project\'s own rule — see migrate.js\'s own comment on the table definition. Must never be read from for a real admin number (e.g. "outstanding store credit liability" would always silently report zero).',
    driver_payouts: 'CONFIRMED DEAD TABLE (Addendum 1 §4.4, re-confirmed at the final completion pass) — moved here from `covered` for the same reason as store_credits above. No INSERT/UPDATE/SELECT anywhere in the backend — fully orphaned, not just under-used. Superseded by driver_payout_requests + payout_transactions, the real, actively-used pair. Kept, not dropped — see migrate.js\'s own comment on the table definition.',

    // ── Real, live tables with a genuine reason to stay out of the admin panel ──
    payment_methods:      'Users\' saved payment methods — no legitimate day-to-day admin business need to browse; card data minimization is deliberate (see the AppSec audit\'s PCI-scope reasoning). Visible only indirectly (last4/brand) if a support case ever needs it via direct DB access, not a standing UI.',
    transfer_recipients:  'Driver bank/payout-destination records — sensitive banking data with no routine admin browsing need. If a payout dispute ever needs manual verification, that should be a narrow, need-to-know lookup added deliberately then, not a standing list view.',
    trusted_drivers:      'User-driver trust relationship records — no standalone admin business need identified; visible indirectly via the Phase 4 user-lookup screen if ever needed, not as its own view.',
    feed_likes:           'Pure like-count join table, no independent content to moderate beyond the post itself (feed_posts, Phase 4).',
    feed_post_products:   'Tagged-product metadata on a feed post, no independent moderation need beyond the post itself (feed_posts, Phase 4).',
    payflex_webhook_events: 'Legacy Payflex integration history, preserved only per the CRITICAL-3 FIX that removed Payflex entirely — no new rows are ever written, and there is no admin action possible on dead-integration history.',
    driver_locations:       'Raw location ping history, pruned after 30 days by the existing daily cron — no planned aggregate view. Live online/offline status and current position come from drivers.is_online/current_lat/current_lng directly, not this history table.',
  },
};
