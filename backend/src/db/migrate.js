'use strict';


const { Pool } = require('pg');
const { applyMigrationFile } = require('./migrationFile');
require('dotenv').config();

// Previously logged the full DATABASE_URL, including its embedded password,
// to stdout on every migration run (local, CI, or a deploy step) — anyone
// with access to those logs could read the live database password.
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set');
} else {
  const redacted = process.env.DATABASE_URL.replace(/:\/\/[^@]+@/, '://***:***@');
  console.log('DATABASE_URL loaded:', redacted);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ─── v7: Refresh tokens, revoked tokens, Apple/Google IDs ─────────────────────
async function migrateV7(client) {
  await client.query('BEGIN');

  await client.query(`CREATE TABLE IF NOT EXISTS refresh_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'user',
    token VARCHAR(200) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);

  await client.query(`CREATE INDEX IF NOT EXISTS idx_refresh_tokens_token
    ON refresh_tokens(token)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id
    ON refresh_tokens(user_id)`);

  await client.query(`CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti VARCHAR(200) PRIMARY KEY,
    revoked_at TIMESTAMPTZ DEFAULT NOW(),
    user_id UUID,
    expires_at TIMESTAMPTZ
  )`);

  await client.query(`CREATE INDEX IF NOT EXISTS idx_revoked_tokens_jti
    ON revoked_tokens(jti)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires
    ON revoked_tokens(expires_at)`);

  await client.query(`ALTER TABLE users    ADD COLUMN IF NOT EXISTS apple_id  TEXT`);
  await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS apple_id  TEXT`);
  await client.query(`ALTER TABLE users    ADD COLUMN IF NOT EXISTS google_id TEXT`);
  await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS google_id TEXT`);
  await client.query(`ALTER TABLE users    ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT false`);

  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_id
    ON users(apple_id) WHERE apple_id IS NOT NULL`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_apple_id
    ON drivers(apple_id) WHERE apple_id IS NOT NULL`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id
    ON users(google_id) WHERE google_id IS NOT NULL`);
  await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_google_id
    ON drivers(google_id) WHERE google_id IS NOT NULL`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_updated_at
    ON orders(updated_at)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_drivers_online
    ON drivers(is_online, status) WHERE is_online = true`);

  await client.query('COMMIT');
  console.log('Flash database migration v7 completed: refresh_tokens, revoked_tokens, Apple/Google IDs');
}

// ─── v8: Driver cash commission debt system ────────────────────────────────────
async function migrateV8(client) {
  await client.query('BEGIN');

  // commission_blocked flag on drivers — set true when debt >= R200 or 10+ deliveries
  await client.query(`ALTER TABLE drivers
    ADD COLUMN IF NOT EXISTS commission_blocked BOOLEAN NOT NULL DEFAULT false`);

  // Two new columns on driver_wallets
  await client.query(`ALTER TABLE driver_wallets
    ADD COLUMN IF NOT EXISTS cash_commission_debt      DECIMAL(10,2) NOT NULL DEFAULT 0`);
  await client.query(`ALTER TABLE driver_wallets
    ADD COLUMN IF NOT EXISTS unpaid_cash_deliveries    INTEGER       NOT NULL DEFAULT 0`);

  // Commission debt ledger — one row per cash delivery
  await client.query(`CREATE TABLE IF NOT EXISTS driver_commission_debts (
    id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_id         UUID          NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
    order_id          UUID          NOT NULL REFERENCES orders(id)  ON DELETE CASCADE UNIQUE,
    commission_amount DECIMAL(10,2) NOT NULL DEFAULT 20.00,
    status            VARCHAR(20)   NOT NULL DEFAULT 'outstanding'
                      CHECK (status IN ('outstanding','collected_wallet','collected_payout','waived')),
    created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    settled_at        TIMESTAMPTZ
  )`);

  await client.query(`CREATE INDEX IF NOT EXISTS idx_commission_debts_driver
    ON driver_commission_debts(driver_id, status)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_commission_debts_order
    ON driver_commission_debts(order_id)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_commission_debts_status
    ON driver_commission_debts(status) WHERE status = 'outstanding'`);

  await client.query('COMMIT');
  console.log('Flash database migration v8 completed: driver cash commission debt system');
  console.log('   New column:  drivers.commission_blocked');
  console.log('   New columns: driver_wallets.cash_commission_debt, driver_wallets.unpaid_cash_deliveries');
  console.log('   New table:   driver_commission_debts');
}

// ─── Main migration runner ─────────────────────────────────────────────────────
async function migrate() {
  const client = await pool.connect();
  try {
    // ── v1–v4: Core schema ───────────────────────────────────────────────────
    await client.query('BEGIN');

    await client.query(`CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      phone VARCHAR(50),
      address TEXT,
      terms_accepted BOOLEAN DEFAULT false,
      terms_accepted_at TIMESTAMP,
      paystack_customer_code VARCHAR(255),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS drivers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      phone VARCHAR(50),
      vehicle_type VARCHAR(100),
      vehicle_plate VARCHAR(50),
      profile_photo_url TEXT,
      status VARCHAR(50) DEFAULT 'pending_documents',
      is_online BOOLEAN DEFAULT false,
      current_lat DECIMAL(10,8),
      current_lng DECIMAL(11,8),
      paystack_customer_code VARCHAR(255),
      rating DECIMAL(3,2) DEFAULT 5.00,
      total_deliveries INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_documents (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID REFERENCES drivers(id) ON DELETE CASCADE,
      document_type VARCHAR(100) NOT NULL,
      file_url TEXT NOT NULL,
      file_name VARCHAR(255),
      verified BOOLEAN DEFAULT false,
      verified_at TIMESTAMP,
      verified_by UUID,
      notes TEXT,
      uploaded_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(driver_id, document_type)
    )`);

    // Access-security audit (2026-07-11): documents were stored and served
    // via a permanently-valid Cloudinary URL (file_url) instead of a
    // short-lived signed one. Fixing that means generating the signed URL
    // on demand from public_id + resource_type instead of storing/returning
    // a permanent one — file_url is no longer written for new uploads, so
    // it can no longer be NOT NULL. Existing rows keep their historical
    // (permanent) file_url untouched; only new uploads populate public_id/
    // resource_type going forward.
    await client.query(`ALTER TABLE driver_documents ALTER COLUMN file_url DROP NOT NULL`);
    await client.query(`ALTER TABLE driver_documents ADD COLUMN IF NOT EXISTS public_id VARCHAR(500)`);
    await client.query(`ALTER TABLE driver_documents ADD COLUMN IF NOT EXISTS resource_type VARCHAR(20)`);

    await client.query(`CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_number VARCHAR(50) UNIQUE NOT NULL,
      user_id UUID REFERENCES users(id),
      driver_id UUID REFERENCES drivers(id),
      store_id VARCHAR(100),
      preferred_driver_id UUID REFERENCES drivers(id),
      status VARCHAR(50) DEFAULT 'created',
      delivery_mode VARCHAR(20) DEFAULT 'fleet',
      time_slot VARCHAR(50),
      subtotal DECIMAL(10,2) NOT NULL,
      delivery_fee DECIMAL(10,2) NOT NULL,
      total DECIMAL(10,2) NOT NULL,
      driver_payout DECIMAL(10,2),
      payment_method VARCHAR(50),
      payment_status VARCHAR(50) DEFAULT 'pending',
      delivery_payment_method VARCHAR(20),
      delivery_payment_status VARCHAR(30),
      store_paid BOOLEAN DEFAULT false,
      driver_paid BOOLEAN DEFAULT false,
      cash_to_collect DECIMAL(10,2),
      cash_received_at TIMESTAMPTZ,
      is_return_order BOOLEAN DEFAULT false,
      parent_order_id UUID REFERENCES orders(id),
      is_cash_delivery BOOLEAN DEFAULT false,
      paystack_reference VARCHAR(255),
      payflex_order_id VARCHAR(255),
      pickup_address TEXT,
      dropoff_address TEXT,
      pickup_lat DECIMAL(10,8),
      pickup_lng DECIMAL(11,8),
      dropoff_lat DECIMAL(10,8),
      dropoff_lng DECIMAL(11,8),
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS order_items (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID REFERENCES orders(id) ON DELETE CASCADE,
      product_id VARCHAR(100) NOT NULL,
      product_name VARCHAR(255) NOT NULL,
      size VARCHAR(20),
      quantity INTEGER NOT NULL,
      unit_price DECIMAL(10,2) NOT NULL,
      total_price DECIMAL(10,2) NOT NULL
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS return_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID REFERENCES orders(id),
      user_id UUID REFERENCES users(id),
      driver_id UUID REFERENCES drivers(id),
      reason TEXT,
      status VARCHAR(50) DEFAULT 'requested',
      credit_issued BOOLEAN DEFAULT false,
      credit_amount DECIMAL(10,2),
      pickup_scheduled_at TIMESTAMP,
      picked_up_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(order_id)
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_locations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID REFERENCES drivers(id) ON DELETE CASCADE,
      order_id UUID REFERENCES orders(id),
      lat DECIMAL(10,8) NOT NULL,
      lng DECIMAL(11,8) NOT NULL,
      recorded_at TIMESTAMP DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID REFERENCES orders(id),
      user_id UUID REFERENCES users(id),
      amount DECIMAL(10,2) NOT NULL,
      currency VARCHAR(10) DEFAULT 'ZAR',
      method VARCHAR(50),
      provider VARCHAR(50),
      provider_transaction_id VARCHAR(255),
      status VARCHAR(50) DEFAULT 'pending',
      type VARCHAR(20) DEFAULT 'store',
      metadata JSONB,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )`);

    // Idempotent unique constraint on provider_transaction_id. Previously ran
    // as a single DO $$ block whose DELETE was silent — no record anywhere of
    // which rows (or how many) were removed from a financial-transactions
    // table. Split into separate statements so the deleted rows can be
    // logged before the constraint is added.
    const constraintExists = await client.query(`
      SELECT 1 FROM pg_constraint WHERE conname = 'payments_provider_transaction_id_key'
    `);
    if (!constraintExists.rows.length) {
      const deleted = await client.query(`
        DELETE FROM payments p
        USING payments p2
        WHERE p.provider_transaction_id IS NOT NULL
          AND p.provider_transaction_id = p2.provider_transaction_id
          AND p.ctid > p2.ctid
        RETURNING p.id, p.provider_transaction_id
      `);
      if (deleted.rows.length) {
        console.warn(
          `[Migration] Removed ${deleted.rows.length} duplicate payments row(s) before adding unique constraint on provider_transaction_id:`,
          deleted.rows.map((r) => ({ id: r.id, provider_transaction_id: r.provider_transaction_id })),
        );
      }
      await client.query(`
        ALTER TABLE payments
          ADD CONSTRAINT payments_provider_transaction_id_key
          UNIQUE (provider_transaction_id)
      `);
    }

    await client.query(`CREATE TABLE IF NOT EXISTS webhook_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      paystack_event_id VARCHAR(255) NOT NULL UNIQUE,
      event_type VARCHAR(100) NOT NULL,
      processed_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS saved_cards (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      paystack_authorization_code VARCHAR(255) UNIQUE,
      last4 VARCHAR(4) NOT NULL,
      card_type VARCHAR(50),
      bank VARCHAR(100),
      exp_month INTEGER NOT NULL,
      exp_year INTEGER NOT NULL,
      nickname VARCHAR(100),
      is_default BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS payment_methods (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider VARCHAR(50) NOT NULL,
      authorization_code TEXT NOT NULL,
      auth_fingerprint VARCHAR(64),
      last4 VARCHAR(4) NOT NULL,
      brand VARCHAR(50),
      exp_month INTEGER NOT NULL,
      exp_year INTEGER NOT NULL,
      is_default BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await client.query(`ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS auth_fingerprint VARCHAR(64)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_methods_user_provider_auth
      ON payment_methods(user_id, provider, authorization_code)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_methods_user_provider_fingerprint
      ON payment_methods(user_id, provider, auth_fingerprint)`);

    await client.query(`CREATE TABLE IF NOT EXISTS payment_refunds (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
      amount DECIMAL(10,2) NOT NULL,
      provider VARCHAR(50),
      refund_reference VARCHAR(255),
      status VARCHAR(30) NOT NULL DEFAULT 'processing',
      reason TEXT,
      provider_response JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_payout_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      amount DECIMAL(12,2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'requested',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    // CONFIRMED DEAD (ADMIN_PANEL_AUDIT_AND_VISION.md Addendum 1 §4.4, re-confirmed
    // again during the final admin-panel completion pass by searching the entire
    // backend source): no INSERT/UPDATE anywhere writes to this table, and nothing
    // reads from it either -- fully orphaned, not just under-used. Superseded by
    // driver_payout_requests + payout_transactions, which are the real, actively-used
    // pair backing every real payout today (payoutService.js). Per this project's own
    // "never drop data without being explicitly asked" rule, the table is kept, not
    // dropped -- but it must not be read from or written to going forward. Registered
    // in adminCoverage.js's intentionallyExcluded bucket with this exact reasoning, so
    // a future admin-panel resource can never be built on top of it by accident.
    await client.query(`CREATE TABLE IF NOT EXISTS driver_payouts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payout_request_id UUID REFERENCES driver_payout_requests(id) ON DELETE SET NULL,
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      amount DECIMAL(12,2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'processing',
      reference VARCHAR(255),
      notes TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_wallets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE UNIQUE,
      wallet_balance DECIMAL(12,2) NOT NULL DEFAULT 0,
      pending_balance DECIMAL(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_wallet_ledger (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      order_id UUID REFERENCES orders(id),
      amount DECIMAL(12,2) NOT NULL,
      entry_type VARCHAR(30) NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_penalties (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      order_id UUID REFERENCES orders(id),
      amount DECIMAL(10,2) NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'applied',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS order_cancellations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      cancelled_by_id UUID,
      cancelled_by_role VARCHAR(20) NOT NULL,
      reason TEXT,
      refund_mode VARCHAR(30),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS driver_subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      plan_type VARCHAR(20) NOT NULL,
      price DECIMAL(10,2) NOT NULL,
      deliveries_limit INTEGER,
      deliveries_used INTEGER DEFAULT 0,
      starts_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      status VARCHAR(20) DEFAULT 'active',
      paystack_reference VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS size_profiles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
      height_cm INTEGER, weight_kg DECIMAL(5,1),
      chest_cm DECIMAL(5,1), waist_cm DECIMAL(5,1), hips_cm DECIMAL(5,1),
      shoulder_cm DECIMAL(5,1), inseam_cm DECIMAL(5,1),
      reference_brand_1 VARCHAR(100), reference_size_1 VARCHAR(20),
      reference_brand_2 VARCHAR(100), reference_size_2 VARCHAR(20),
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS brand_size_mappings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id VARCHAR(100) NOT NULL, brand_name VARCHAR(100) NOT NULL,
      category VARCHAR(50) NOT NULL, size_label VARCHAR(20) NOT NULL,
      chest_min DECIMAL(5,1), chest_max DECIMAL(5,1),
      waist_min DECIMAL(5,1), waist_max DECIMAL(5,1),
      hips_min DECIMAL(5,1), hips_max DECIMAL(5,1),
      height_min INTEGER, height_max INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS feed_posts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      image_url TEXT NOT NULL, caption TEXT,
      likes_count INTEGER DEFAULT 0, comments_count INTEGER DEFAULT 0,
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS feed_post_products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
      product_id VARCHAR(100) NOT NULL, product_name VARCHAR(255), price DECIMAL(10,2),
      store_id VARCHAR(100), tap_x DECIMAL(5,4), tap_y DECIMAL(5,4)
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS feed_likes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(post_id, user_id)
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS feed_comments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS store_boosts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id VARCHAR(100) NOT NULL, store_name VARCHAR(255),
      boost_type VARCHAR(50) NOT NULL, price_paid DECIMAL(10,2) NOT NULL,
      starts_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      status VARCHAR(20) DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS store_promotions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      store_id VARCHAR(100) NOT NULL, title VARCHAR(255) NOT NULL, description TEXT,
      discount_percent INTEGER,
      starts_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      is_active BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS premium_subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
      price DECIMAL(10,2) DEFAULT 99.00, status VARCHAR(20) DEFAULT 'active',
      paystack_reference VARCHAR(255),
      starts_at TIMESTAMPTZ DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    // CONFIRMED DEAD (ADMIN_PANEL_AUDIT_AND_VISION.md Addendum 1 §4.4, re-confirmed
    // again during the final admin-panel completion pass): no INSERT/UPDATE anywhere
    // writes to this table -- confirmed by searching the entire backend source, not
    // assumed. A real READ path still exists (Return.getCredits(), reachable via
    // GET /api/returns/credits) but since nothing ever creates a row with
    // balance > 0, that endpoint can only ever return an empty result -- a remnant
    // of the old store-credit, driver-claims-instantly return model, explicitly
    // superseded by the current real-refund model (returnRoutes.js's own comment:
    // "the old store-credit... model has been removed"). Per this project's own
    // "never drop data without being explicitly asked" rule, the table is kept, not
    // dropped -- but it must not be written to going forward, and any dashboard
    // number built on it (e.g. "outstanding store credit liability") would always,
    // silently, incorrectly report zero. Registered in adminCoverage.js's
    // intentionallyExcluded bucket with this exact reasoning.
    await client.query(`CREATE TABLE IF NOT EXISTS store_credits (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      return_id UUID REFERENCES return_requests(id),
      amount DECIMAL(10,2) NOT NULL, balance DECIMAL(10,2) NOT NULL,
      reason TEXT, expires_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS flash_inventory (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_name VARCHAR(255) NOT NULL, category VARCHAR(100), brand VARCHAR(100),
      price DECIMAL(10,2) NOT NULL, cost_price DECIMAL(10,2),
      sizes JSONB DEFAULT '[]', stock_by_size JSONB DEFAULT '{}',
      image_url TEXT, description TEXT, is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS browsing_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      product_id VARCHAR(100), category VARCHAR(100),
      lat DECIMAL(10,8), lng DECIMAL(11,8), city VARCHAR(100),
      duration_seconds INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      sender_id UUID NOT NULL,
      sender_role VARCHAR(10) NOT NULL CHECK (sender_role IN ('user','driver')),
      content TEXT NOT NULL, read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS trusted_drivers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      status VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined')),
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, driver_id)
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS transfer_recipients (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      recipient_code VARCHAR(100) NOT NULL,
      account_number VARCHAR(20) NOT NULL,
      bank_code VARCHAR(10) NOT NULL,
      account_name VARCHAR(255) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(driver_id, account_number, bank_code)
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS payout_transactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payout_request_id UUID REFERENCES driver_payout_requests(id) ON DELETE SET NULL,
      driver_id UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      amount DECIMAL(12,2) NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'initiated',
      reference VARCHAR(255) NOT NULL UNIQUE,
      recipient_code VARCHAR(100), transfer_code VARCHAR(100),
      provider_response JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS payflex_webhook_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payflex_event_id VARCHAR(255) NOT NULL UNIQUE,
      order_id VARCHAR(255), event_status VARCHAR(50),
      processed_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    // ADD COLUMNs (idempotent)
    await client.query(`ALTER TABLE users    ADD COLUMN IF NOT EXISTS push_token TEXT`);
    await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS push_token TEXT`);
    await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS paystack_recipient_code TEXT`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS preferred_driver_id UUID REFERENCES drivers(id)`);
    // FIXED (trusted driver exclusivity): powers the time-boxed exclusivity
    // window — while in the future, only preferred_driver_id may see/accept
    // this order. See Driver.js / orderStateMachineService.js.
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS preferred_driver_expires_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS store_paid BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS driver_paid BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_to_collect DECIMAL(10,2)`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_received_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_otp_hash VARCHAR(255)`);
    // Plaintext code, time-boxed alongside cash_otp_expires_at and cleared on
    // use/expiry — the hash alone can't be reversed to show the customer
    // their code on demand, which is what the fetch-on-demand screen needs.
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_otp_plain VARCHAR(6)`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_otp_expires_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_otp_sent_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_otp_verified_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cash_otp_attempts INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS is_return_order BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS parent_order_id UUID REFERENCES orders(id)`);
    await client.query(`ALTER TABLE orders   ADD COLUMN IF NOT EXISTS cancellation_penalty DECIMAL(10,2) DEFAULT 0`);
    await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS cancel_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE drivers  ADD COLUMN IF NOT EXISTS suspension_reason TEXT`);
    await client.query(`ALTER TABLE users    ADD COLUMN IF NOT EXISTS cash_refusal_count INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE users    ADD COLUMN IF NOT EXISTS flagged_for_cash_abuse BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS approved_by UUID`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS return_order_id UUID REFERENCES orders(id)`);

    // Migrate saved_cards → payment_methods
    await client.query(`
      INSERT INTO payment_methods
        (user_id, provider, authorization_code, last4, brand, exp_month, exp_year, is_default, created_at)
      SELECT sc.user_id, 'paystack', sc.paystack_authorization_code,
             sc.last4, sc.card_type, sc.exp_month, sc.exp_year, sc.is_default, sc.created_at
      FROM saved_cards sc
      WHERE sc.paystack_authorization_code IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM payment_methods pm
          WHERE pm.user_id = sc.user_id
            AND pm.provider = 'paystack'
            AND pm.authorization_code = sc.paystack_authorization_code
        )
      ON CONFLICT DO NOTHING
    `);

    // ── v5: scheduled_for + email_tokens ─────────────────────────────────────
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ`);

    await client.query(`CREATE TABLE IF NOT EXISTS email_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token VARCHAR(128) NOT NULL UNIQUE,
      type VARCHAR(30) NOT NULL CHECK (type IN ('email_verification', 'password_reset')),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ`);

    // ── Indexes ───────────────────────────────────────────────────────────────
    const indexes = [
      `CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_driver_id ON orders(driver_id)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_locations_driver_id ON driver_locations(driver_id)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_documents_driver_id ON driver_documents(driver_id)`,
      `CREATE INDEX IF NOT EXISTS idx_saved_cards_user ON saved_cards(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_subs_driver ON driver_subscriptions(driver_id)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_subs_status ON driver_subscriptions(status, expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_feed_posts_active ON feed_posts(is_active, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_browsing_events_location ON browsing_events(lat, lng, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_store_boosts_active ON store_boosts(status, expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_premium_subs_user ON premium_subscriptions(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_store_credits_user ON store_credits(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_browsing_category ON browsing_events(category, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
      `CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id)`,
      `CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id)`,
      `CREATE INDEX IF NOT EXISTS idx_browsing_events_user_id ON browsing_events(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_order_id ON messages(order_id)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(order_id, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_trusted_drivers_user ON trusted_drivers(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_trusted_drivers_driver ON trusted_drivers(driver_id)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_locations_recorded ON driver_locations(recorded_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_feed_comments_post ON feed_comments(post_id, created_at ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(order_id, sender_role, read_at)`,
      `CREATE INDEX IF NOT EXISTS idx_trusted_status ON trusted_drivers(driver_id, status)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_preferred_driver ON orders(preferred_driver_id)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_preferred_driver_expiry ON orders(preferred_driver_expires_at) WHERE preferred_driver_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS idx_payment_methods_user ON payment_methods(user_id, is_default)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_wallet_ledger_driver ON driver_wallet_ledger(driver_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_penalties_driver ON driver_penalties(driver_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_order_cancellations_order ON order_cancellations(order_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_payment_refunds_order ON payment_refunds(order_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_driver_payouts_driver ON driver_payouts(driver_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_transfer_recipients_driver ON transfer_recipients(driver_id, is_active)`,
      `CREATE INDEX IF NOT EXISTS idx_payout_transactions_driver ON payout_transactions(driver_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_payout_transactions_request ON payout_transactions(payout_request_id)`,
      `CREATE INDEX IF NOT EXISTS idx_payflex_webhook_events_id ON payflex_webhook_events(payflex_event_id)`,
      `CREATE INDEX IF NOT EXISTS idx_orders_scheduled ON orders(scheduled_for) WHERE scheduled_for IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS idx_email_tokens_token ON email_tokens(token)`,
      `CREATE INDEX IF NOT EXISTS idx_email_tokens_user ON email_tokens(user_id, type)`,
      // Inventory.getProducts() is the highest-traffic read in the app (every
      // product-listing page load) and had no supporting index at all beyond
      // the primary key — every call was a full sequential scan + sort.
      // Two indexes because the query has two shapes: with a category filter
      // and without. Leading is_active on both matches the WHERE clause both
      // queries always include.
      `CREATE INDEX IF NOT EXISTS idx_flash_inventory_active_created ON flash_inventory(is_active, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_flash_inventory_active_category_created ON flash_inventory(is_active, category, created_at DESC)`,
      // Trends.getCityTrends/getCategoryTrends and Fleet.getClusters all
      // filter primarily on `created_at > NOW() - INTERVAL '...'` — the
      // existing browsing_events indexes lead with lat/lng or category, so
      // none of them actually match this shape. This one does.
      `CREATE INDEX IF NOT EXISTS idx_browsing_events_created_at ON browsing_events(created_at DESC)`,
    ];

    for (const idx of indexes) {
      await client.query(idx);
    }

    await client.query('COMMIT');
    console.log('Flash database migration v1–v6 completed successfully');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v1–v6 failed:', err.message);
    throw err;
  } finally {
    client.release();
  }

  // ── v7 ─────────────────────────────────────────────────────────────────────
  // Each version gets its own client + transaction to prevent a single-version
  // failure from rolling back the entire migration history.
  const client7 = await pool.connect();
  try {
    await migrateV7(client7);
  } catch (err) {
    console.error('Migration v7 failed:', err.message);
    throw err;
  } finally {
    client7.release();
  }

  // ── v8 ─────────────────────────────────────────────────────────────────────
  const client8 = await pool.connect();
  try {
    await migrateV8(client8);
  } catch (err) {
    console.error('Migration v8 failed:', err.message);
    throw err;
  } finally {
    client8.release();
  }

  // ── v9 ─────────────────────────────────────────────────────────────────────
  const client9 = await pool.connect();
  try {
    await migrateV9(client9);
  } catch (err) {
    console.error('Migration v9 failed:', err.message);
    throw err;
  } finally {
    client9.release();
  }

  // ── v10 ────────────────────────────────────────────────────────────────────
  const client10 = await pool.connect();
  try {
    await migrateV10(client10);
  } catch (err) {
    console.error('Migration v10 failed:', err.message);
    throw err;
  } finally {
    client10.release();
  }

  // ── v11 ────────────────────────────────────────────────────────────────────
  const client11 = await pool.connect();
  try {
    await migrateV11(client11);
  } catch (err) {
    console.error('Migration v11 failed:', err.message);
    throw err;
  } finally {
    client11.release();
  }

  // ── v12 ────────────────────────────────────────────────────────────────────
  const client12 = await pool.connect();
  try {
    await migrateV12(client12);
  } catch (err) {
    console.error('Migration v12 failed:', err.message);
    throw err;
  } finally {
    client12.release();
  }

  // ── v13 ────────────────────────────────────────────────────────────────────
  const client13 = await pool.connect();
  try {
    await migrateV13(client13);
  } catch (err) {
    console.error('Migration v13 failed:', err.message);
    throw err;
  } finally {
    client13.release();
  }

  // ── v14 ────────────────────────────────────────────────────────────────────
  const client14 = await pool.connect();
  try {
    await migrateV14(client14);
  } catch (err) {
    console.error('Migration v14 failed:', err.message);
    throw err;
  } finally {
    client14.release();
  }

  // ── v15 ────────────────────────────────────────────────────────────────────
  const client15 = await pool.connect();
  try {
    await migrateV15(client15);
  } catch (err) {
    console.error('Migration v15 failed:', err.message);
    throw err;
  } finally {
    client15.release();
  }

  // ── v16 ────────────────────────────────────────────────────────────────────
  const client16 = await pool.connect();
  try {
    await migrateV16(client16);
  } catch (err) {
    console.error('Migration v16 failed:', err.message);
    throw err;
  } finally {
    client16.release();
  }

  // ── v17 ────────────────────────────────────────────────────────────────────
  const client17 = await pool.connect();
  try {
    await migrateV17(client17);
  } catch (err) {
    console.error('Migration v17 failed:', err.message);
    throw err;
  } finally {
    client17.release();
  }

  // ── v18 ────────────────────────────────────────────────────────────────────
  const client18 = await pool.connect();
  try {
    await migrateV18(client18);
  } catch (err) {
    console.error('Migration v18 failed:', err.message);
    throw err;
  } finally {
    client18.release();
  }

  // ── v19 ────────────────────────────────────────────────────────────────────
  const client19 = await pool.connect();
  try {
    await migrateV19(client19);
  } catch (err) {
    console.error('Migration v19 failed:', err.message);
    throw err;
  } finally {
    client19.release();
  }

  // ── v20 ────────────────────────────────────────────────────────────────────
  const client20 = await pool.connect();
  try {
    await migrateV20(client20);
  } catch (err) {
    console.error('Migration v20 failed:', err.message);
    throw err;
  } finally {
    client20.release();
  }

  // ── v21 ────────────────────────────────────────────────────────────────────
  const client21 = await pool.connect();
  try {
    await migrateV21(client21);
  } catch (err) {
    console.error('Migration v21 failed:', err.message);
    throw err;
  } finally {
    client21.release();
  }

  // ── v22 ────────────────────────────────────────────────────────────────────
  const client22 = await pool.connect();
  try {
    await migrateV22(client22);
  } catch (err) {
    console.error('Migration v22 failed:', err.message);
    throw err;
  } finally {
    client22.release();
  }

  // ── v23 ────────────────────────────────────────────────────────────────────
  const client23 = await pool.connect();
  try {
    await migrateV23(client23);
  } catch (err) {
    console.error('Migration v23 failed:', err.message);
    throw err;
  } finally {
    client23.release();
  }

  // ── v24 ────────────────────────────────────────────────────────────────────
  const client24 = await pool.connect();
  try {
    await migrateV24(client24);
  } catch (err) {
    console.error('Migration v24 failed:', err.message);
    throw err;
  } finally {
    client24.release();
  }

  // ── v25 ────────────────────────────────────────────────────────────────────
  const client25 = await pool.connect();
  try {
    await migrateV25(client25);
  } catch (err) {
    console.error('Migration v25 failed:', err.message);
    throw err;
  } finally {
    client25.release();
  }

  // ── v26 ────────────────────────────────────────────────────────────────────
  const client26 = await pool.connect();
  try {
    await migrateV26(client26);
  } catch (err) {
    console.error('Migration v26 failed:', err.message);
    throw err;
  } finally {
    client26.release();
  }

  // ── v27 ────────────────────────────────────────────────────────────────────
  const client27 = await pool.connect();
  try {
    await migrateV27(client27);
  } catch (err) {
    console.error('Migration v27 failed:', err.message);
    throw err;
  } finally {
    client27.release();
  }

  // ── v28 ────────────────────────────────────────────────────────────────────
  const client28 = await pool.connect();
  try {
    await migrateV28(client28);
  } catch (err) {
    console.error('Migration v28 failed:', err.message);
    throw err;
  } finally {
    client28.release();
  }

  // ── v29 ────────────────────────────────────────────────────────────────────
  const client29 = await pool.connect();
  try {
    await migrateV29(client29);
  } catch (err) {
    console.error('Migration v29 failed:', err.message);
    throw err;
  } finally {
    client29.release();
  }

  // ── v30 ─────────────────────────────────────────────────────────────────────────────────
  // Note (security-fixes reconciliation, 2026-09-15): numbered v37 on the
  // unmerged production-readiness-audit line, where v30-v36 were multi-tenant
  // Store Admin schema migrations (stores, store_users, store-scoped
  // inventory/staff/images) that are deliberately NOT part of this
  // reconciliation -- see docs/audits/SECURITY_REMEDIATION_LOG.md, Phase 0.
  // Renumbered to the next free slot on this line (v30) since the tables
  // this migration creates (user_blocks, chat_reports) have no dependency
  // on any multi-tenant schema.
  const client30 = await pool.connect();
  try {
    await migrateV30(client30);
  } catch (err) {
    console.error('Migration v30 failed:', err.message);
    throw err;
  } finally {
    client30.release();
  }

  // ── v31 ─────────────────────────────────────────────────────────────────────────────────
  // Note (security-fixes reconciliation): numbered v38 on the unmerged
  // production-readiness-audit line (v31-v37 there were multi-tenant Store
  // Admin migrations, deliberately excluded here -- see
  // docs/audits/SECURITY_REMEDIATION_LOG.md, Phase 0). Renumbered to v31,
  // the next free slot on this line; purely additive indexes, no schema
  // dependency on anything excluded.
  const client31 = await pool.connect();
  try {
    await migrateV31(client31);
  } catch (err) {
    console.error('Migration v31 failed:', err.message);
    throw err;
  } finally {
    client31.release();
  }

  // ── v32 ─────────────────────────────────────────────────────────────────────────────────
  // Note (security-fixes reconciliation): numbered v39 on the unmerged
  // production-readiness-audit line (v32-v38 there were multi-tenant Store
  // Admin migrations, deliberately excluded here -- see
  // docs/audits/SECURITY_REMEDIATION_LOG.md, Phase 0). Renumbered to v32,
  // the next free slot on this line; purely additive columns/indexes on
  // orders, no schema dependency on anything excluded.
  const client32 = await pool.connect();
  try {
    await migrateV32(client32);
  } catch (err) {
    console.error('Migration v32 failed:', err.message);
    throw err;
  } finally {
    client32.release();
  }

  // ── v33 ─────────────────────────────────────────────────────────────────────────────────
  // Note (security-fixes reconciliation): numbered v40 on the unmerged
  // production-readiness-audit line (v33-v39 there were multi-tenant Store
  // Admin migrations, deliberately excluded here -- see
  // docs/audits/SECURITY_REMEDIATION_LOG.md, Phase 0). Renumbered to v33,
  // the next free slot on this line; purely additive indexes on existing
  // platform tables, no schema dependency on anything excluded.
  const client33 = await pool.connect();
  try {
    await migrateV33(client33);
  } catch (err) {
    console.error('Migration v33 failed:', err.message);
    throw err;
  } finally {
    client33.release();
  }

  const client34 = await pool.connect();
  try {
    await migrateV34(client34);
  } catch (err) {
    console.error('Migration v34 failed:', err.message);
    throw err;
  } finally {
    client34.release();
  }

  const client35 = await pool.connect();
  try {
    await migrateV35(client35);
  } catch (err) {
    console.error('Migration v35 failed:', err.message);
    throw err;
  } finally {
    client35.release();
  }

  const client36 = await pool.connect();
  try {
    await migrateV36(client36);
  } catch (err) {
    console.error('Migration v36 failed:', err.message);
    throw err;
  } finally {
    client36.release();
  }

  const client37 = await pool.connect();
  try {
    await migrateV37(client37);
  } catch (err) {
    console.error('Migration v37 failed:', err.message);
    throw err;
  } finally {
    client37.release();
  }

  const client38 = await pool.connect();
  try {
    await migrateV38(client38);
  } catch (err) {
    console.error('Migration v38 failed:', err.message);
    throw err;
  } finally {
    client38.release();
  }

  const client39 = await pool.connect();
  try {
    await migrateV39(client39);
  } catch (err) {
    console.error('Migration v39 failed:', err.message);
    throw err;
  } finally {
    client39.release();
  }

  const client40 = await pool.connect();
  try {
    await migrateV40(client40);
  } catch (err) {
    console.error('Migration v40 failed:', err.message);
    throw err;
  } finally {
    client40.release();
  }

  const client41 = await pool.connect();
  try {
    await migrateV41(client41);
  } catch (err) {
    console.error('Migration v41 failed:', err.message);
    throw err;
  } finally {
    client41.release();
  }

  const client42 = await pool.connect();
  try {
    await migrateV42(client42);
  } catch (err) {
    console.error('Migration v42 failed:', err.message);
    throw err;
  } finally {
    client42.release();
  }

  const client43 = await pool.connect();
  try {
    await migrateV43(client43);
  } catch (err) {
    console.error('Migration v43 failed:', err.message);
    throw err;
  } finally {
    client43.release();
  }

  const client44 = await pool.connect();
  try {
    await migrateV44(client44);
  } catch (err) {
    console.error('Migration v44 failed:', err.message);
    throw err;
  } finally {
    client44.release();
  }

  const client45 = await pool.connect();
  try {
    await migrateV45(client45);
  } catch (err) {
    console.error('Migration v45 failed:', err.message);
    throw err;
  } finally {
    client45.release();
  }

  const client46 = await pool.connect();
  try {
    await migrateV46(client46);
  } catch (err) {
    console.error('Migration v46 failed:', err.message);
    throw err;
  } finally {
    client46.release();
  }

  const client47 = await pool.connect();
  try {
    await migrateV47(client47);
  } catch (err) {
    console.error('Migration v47 failed:', err.message);
    throw err;
  } finally {
    client47.release();
  }

  const client48 = await pool.connect();
  try {
    await migrateV48(client48);
  } catch (err) {
    console.error('Migration v48 failed:', err.message);
    throw err;
  } finally {
    client48.release();
  }

  const client49 = await pool.connect();
  try {
    await migrateV49(client49);
  } catch (err) {
    console.error('Migration v49 failed:', err.message);
    throw err;
  } finally {
    client49.release();
  }

  const client50 = await pool.connect();
  try {
    await migrateV50(client50);
  } catch (err) {
    console.error('Migration v50 failed:', err.message);
    throw err;
  } finally {
    client50.release();
  }

  const client51 = await pool.connect();
  try {
    await migrateV51(client51);
  } catch (err) {
    console.error('Migration v51 failed:', err.message);
    throw err;
  } finally {
    client51.release();
  }

  const client52 = await pool.connect();
  try {
    await migrateV52(client52);
  } catch (err) {
    console.error('Migration v52 failed:', err.message);
    throw err;
  } finally {
    client52.release();
  }

  const client53 = await pool.connect();
  try {
    await migrateV53(client53);
  } catch (err) {
    console.error('Migration v53 failed:', err.message);
    throw err;
  } finally {
    client53.release();
  }

  // pool.end() moved from v53's finally to here when v54 was added - it must
  // stay on whichever migration runs last, or the process would not drain.
  const client54 = await pool.connect();
  try {
    await migrateV54(client54);
  } catch (err) {
    console.error('Migration v54 failed:', err.message);
    throw err;
  } finally {
    client54.release();
    await pool.end();
  }

  console.log('All Flash database migrations completed successfully.');
}

// OPEN_FOLLOWUPS #22. Guarded so that merely REQUIRING this file does not run
// every migration against whatever DATABASE_URL happens to be set. Before
// this, `require('./src/db/migrate')` -- from a test, a helper script, or a
// stray import during a refactor -- executed the entire chain, which against a
// developer's shell could have been production.
//
// Safe because every real invocation runs the file directly, so
// require.main === module is true in all of them:
//   package.json           "migrate": "node src/db/migrate.js"
//   .github/workflows/ci.yml  node src/db/migrate.js
//   scripts/ensure-docker.ps1 docker compose exec backend npm run migrate
// and Render's own build/start commands are `npm install` / `node server.js`
// with no reference to this file at all (confirmed in the Render dashboard,
// 2026-10-01) -- migrations there are applied manually, which is #16's
// premise. Nothing anywhere imports this module: a repo-wide search for
// require(...db/migrate...) returns only prose in docs and a test that reads
// the file with fs.readFileSync.
//
// The payoff is larger than the diff: with the module importable, a migration
// can be tested BEHAVIOURALLY against a real Postgres instead of by reading
// its source, which is all v40's constraints could get (see
// PRODUCT_PRICE_INTEGRITY_RECORD.md §7).
if (require.main === module) {
  migrate().catch((err) => {
    console.error('Fatal migration error:', err.message);
    process.exit(1);
  });
}

// ─── v9: order_stops table (multi-mall / multi-shop support) ─────────────────
async function migrateV9(client) {
  await client.query('BEGIN');
  try {
    // order_stops tracks each pickup location in a multi-store order.
    // Each row = one pickup stop for the driver.
    await client.query(`
      CREATE TABLE IF NOT EXISTS order_stops (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id        UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        stop_number     INTEGER NOT NULL,           -- 1 = first pickup, 2 = second, etc.
        store_name      VARCHAR(255),
        pickup_address  TEXT NOT NULL,
        pickup_lat      DOUBLE PRECISION,
        pickup_lng      DOUBLE PRECISION,
        items_json      JSONB DEFAULT '[]',         -- line items at this stop
        status          VARCHAR(50) DEFAULT 'pending',  -- pending | arrived | picked_up
        arrived_at      TIMESTAMPTZ,
        picked_up_at    TIMESTAMPTZ,
        notes           TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (order_id, stop_number)
      )
    `);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_order_stops_order_id ON order_stops(order_id)`
    );

    // Add pickup_lat/lng to orders table for single-stop distance pricing
    await client.query(`
      ALTER TABLE orders
        ADD COLUMN IF NOT EXISTS pickup_lat    DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS pickup_lng    DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS dropoff_lat   DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS dropoff_lng   DOUBLE PRECISION,
        ADD COLUMN IF NOT EXISTS extra_stops   INTEGER DEFAULT 0,
        ADD COLUMN IF NOT EXISTS has_heavy_items BOOLEAN DEFAULT false
    `);

    await client.query('COMMIT');
    console.log('Flash database migration v9 completed: order_stops table + lat/lng columns');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v9 failed:', err.message);
    throw err;
  }
}

async function migrateV10(client) {
  await client.query('BEGIN');
  try {
    // Item 4 (Phase 4 audit): drivers.rating had no submission flow at all —
    // it was a static DEFAULT 5.00 column nothing ever wrote to. This table
    // stores one rating per completed order; the driver's aggregate rating
    // is recomputed from these rows (see Rating.js) rather than being a
    // manually-set field.
    await client.query(`
      CREATE TABLE IF NOT EXISTS driver_ratings (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id   UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        driver_id  UUID NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
        rating     SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment    TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (order_id)
      )
    `);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_driver_ratings_driver_id ON driver_ratings(driver_id)`
    );

    // Separate from driver_ratings — rating Flash itself, not a specific
    // delivery. No UNIQUE constraint (kept simple; the client only prompts
    // once per device via AsyncStorage, this doesn't need to enforce it).
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_ratings (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rating     SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment    TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query('COMMIT');
    console.log('Flash database migration v10 completed: driver_ratings table');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v10 failed:', err.message);
    throw err;
  }
}

async function migrateV11(client) {
  await client.query('BEGIN');
  try {
    // Item 5 (Phase 4 audit): one-tap SOS/safety action, available to both
    // customer and driver during an active delivery. Kept deliberately
    // simple — one row per trigger, no separate workflow/status machine —
    // since this needs to work reliably under stress, not be feature-rich.
    await client.query(`
      CREATE TABLE IF NOT EXISTS sos_alerts (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id          UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        triggered_by_role VARCHAR(10) NOT NULL CHECK (triggered_by_role IN ('user','driver')),
        triggered_by_id   UUID NOT NULL,
        lat               DOUBLE PRECISION,
        lng               DOUBLE PRECISION,
        acknowledged_at   TIMESTAMPTZ,
        acknowledged_by   UUID,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sos_alerts_order_id ON sos_alerts(order_id)`
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sos_alerts_unacknowledged ON sos_alerts(created_at) WHERE acknowledged_at IS NULL`
    );

    await client.query('COMMIT');
    console.log('Flash database migration v11 completed: sos_alerts table');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v11 failed:', err.message);
    throw err;
  }
}

// ─── v12: addresses table (saved address book) ────────────────────────────────
async function migrateV12(client) {
  await client.query('BEGIN');
  try {
    // AddressScreen.js (flash-user-app) was already fully built against this
    // exact shape - label/street/apartment/suburb/city/gate_code/landmark/
    // is_default - with no backend behind it at all (every action 404'd).
    // Matching the existing frontend contract exactly rather than inventing
    // a new one.
    await client.query(`
      CREATE TABLE IF NOT EXISTS addresses (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label         VARCHAR(50) NOT NULL DEFAULT 'Home',
        street        TEXT NOT NULL,
        apartment     TEXT,
        suburb        TEXT,
        city          TEXT,
        gate_code     TEXT,
        landmark      TEXT,
        full_address  TEXT,
        is_default    BOOLEAN NOT NULL DEFAULT false,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Nullable — existing addresses saved before this fix just fall back to
    // live GPS at checkout, same as they always have, until re-saved.
    await client.query(`ALTER TABLE addresses ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION`);
    await client.query(`ALTER TABLE addresses ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION`);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_addresses_user ON addresses(user_id)`
    );

    await client.query('COMMIT');
    console.log('Flash database migration v12 completed: addresses table');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v12 failed:', err.message);
    throw err;
  }
}

// ─── v13: drivers.terms_accepted (driver app had no terms-acceptance
// mechanism of any kind - no column, no gate, no screen) ──────────────────────
async function migrateV13(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN NOT NULL DEFAULT false`);
    await client.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ`);

    await client.query('COMMIT');
    console.log('Flash database migration v13 completed: drivers.terms_accepted');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v13 failed:', err.message);
    throw err;
  }
}

// ─── v14: users.date_of_birth / drivers.date_of_birth (both live legal
// pages claim 18+, but nothing enforced it at registration) ──────────────────
async function migrateV14(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth DATE`);
    await client.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS date_of_birth DATE`);

    await client.query('COMMIT');
    console.log('Flash database migration v14 completed: users/drivers.date_of_birth');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v14 failed:', err.message);
    throw err;
  }
}

// ─── v15: orders.delivered_at (no immutable "when did this actually arrive"
// timestamp existed anywhere — only updated_at, which gets overwritten on
// every subsequent status transition. Standalone from the returns rebuild
// since it's generally useful, not returns-specific) ──────────────────────────
async function migrateV15(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`);

    await client.query('COMMIT');
    console.log('Flash database migration v15 completed: orders.delivered_at');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v15 failed:', err.message);
    throw err;
  }
}

// ─── v16: returns rebuild — item-level selection, real fee, card refunds
// instead of store credit. New columns on return_requests (old store-credit
// columns left untouched — never dropped, just unused by the new flow) plus
// a new return_request_items line-item table. Also closes the
// docs/audits/RETURNS_AND_LEGAL_AUDIT.md MEDIUM finding (return_requests.user_id
// had no supporting index, confirmed live Seq Scan) while this table is
// already being touched. ────────────────────────────────────────────────────
async function migrateV16(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS fee_amount DECIMAL(10,2)`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS refund_amount DECIMAL(10,2)`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS rejected_by UUID`);
    await client.query(`ALTER TABLE return_requests ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_return_requests_user_id ON return_requests(user_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS return_request_items (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        return_id           UUID NOT NULL REFERENCES return_requests(id) ON DELETE CASCADE,
        order_item_id       UUID NOT NULL REFERENCES order_items(id),
        quantity_returned   INTEGER NOT NULL,
        unit_price          DECIMAL(10,2) NOT NULL,
        line_refund_amount  DECIMAL(10,2) NOT NULL,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (return_id, order_item_id)
      )
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_return_request_items_return_id ON return_request_items(return_id)`);

    await client.query('COMMIT');
    console.log('Flash database migration v16 completed: return_requests columns + return_request_items table');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v16 failed:', err.message);
    throw err;
  }
}

// ─── v17: pickup/drop-off photo proof, and the pre-pickup cancellation
// split's own audit columns. order_cancellation_store_shares is the explicit
// multi-store extension point — one row per store today (store_id is always
// NULL until multi-store orders exist), one row per store later, without
// changing how a cancellation is recorded. ────────────────────────────────
async function migrateV17(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_photo_public_id VARCHAR(255)`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_photo_resource_type VARCHAR(20)`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_photo_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dropoff_photo_public_id VARCHAR(255)`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dropoff_photo_resource_type VARCHAR(20)`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dropoff_photo_at TIMESTAMPTZ`);

    await client.query(`ALTER TABLE order_cancellations ADD COLUMN IF NOT EXISTS item_value_at_cancellation DECIMAL(10,2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE order_cancellations ADD COLUMN IF NOT EXISTS store_amount DECIMAL(10,2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE order_cancellations ADD COLUMN IF NOT EXISTS driver_amount DECIMAL(10,2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE order_cancellations ADD COLUMN IF NOT EXISTS customer_item_refund DECIMAL(10,2) NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE order_cancellations ADD COLUMN IF NOT EXISTS delivery_fee_refunded DECIMAL(10,2) NOT NULL DEFAULT 0`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS order_cancellation_store_shares (
        id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_cancellation_id  UUID NOT NULL REFERENCES order_cancellations(id) ON DELETE CASCADE,
        store_id               UUID,
        amount                 DECIMAL(10,2) NOT NULL,
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_cancellation_store_shares_cancellation_id ON order_cancellation_store_shares(order_cancellation_id)`);

    await client.query('COMMIT');
    console.log('Flash database migration v17 completed: pickup/dropoff photo columns, cancellation split columns + order_cancellation_store_shares');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v17 failed:', err.message);
    throw err;
  }
}

// ─── v18: real individual admin accounts + admin action audit log ───────────
// Admin panel Phase 0 (docs/audits/ADMIN_PANEL_AUDIT_AND_VISION.md). Replaces
// the single shared ADMIN_EMAIL/ADMIN_PASSWORD_HASH identity with real rows,
// same shape as users/drivers (id, name, email UNIQUE, password_hash, phone
// nullable, created_at/updated_at). `role` exists from day one — every row
// defaults to 'admin' today — so a future distinction (e.g. a read-only
// support role) is a data change later, not a schema migration.
// admin_actions is the audit trail the doc named as directly connected to
// this same table: append-only, same shape as driver_wallet_ledger, one row
// per real admin-mutating action (approve/reject a return, update a driver's
// status, etc.) — never updated or deleted after insert.
async function migrateV18(client) {
  await client.query('BEGIN');
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS admins (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name          VARCHAR(255) NOT NULL,
        email         VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        phone         VARCHAR(50),
        role          VARCHAR(20) NOT NULL DEFAULT 'admin',
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS admin_actions (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_id     UUID NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
        action_type  VARCHAR(50) NOT NULL,
        target_table VARCHAR(50),
        target_id    UUID,
        metadata     JSONB,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_admin_actions_admin_id ON admin_actions(admin_id, created_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v18 completed: admins + admin_actions tables');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v18 failed:', err.message);
    throw err;
  }
}

// ─── v19: chronological-sort indexes for the admin panel ────────────────────
// (docs/audits/ADMIN_PANEL_AUDIT_AND_VISION.md — the chronological-ordering
// pass). Every admin-panel resource now defaults its list view to sorting by
// a real timestamp column, most recent first — and at real scale (thousands
// to millions of rows), sorting or filtering on an unindexed column gets
// slower as the table grows, never faster. Checked every EXISTING index on
// each of these eight tables before adding anything, not assumed: orders
// already has a real standalone idx_orders_created_at (v1–v6) — not
// duplicated here. The other seven either had no index on the relevant
// column at all (drivers, return_requests, driver_wallets,
// driver_payout_requests), or only a COMPOSITE index led by a different
// column — idx_order_cancellations_order leads with order_id,
// idx_driver_wallet_ledger_driver and idx_payout_transactions_driver lead
// with driver_id — which does not help Postgres avoid a full sort for the
// admin panel's own global "every row, most recent first" query, since that
// query has no leading-column filter to match the composite index against.
// idx_sos_alerts_unacknowledged is also insufficient for this specific
// purpose: it's a PARTIAL index (WHERE acknowledged_at IS NULL), so it
// never covers already-acknowledged rows in a global list view.
//
// Plain CREATE INDEX (inside this function's existing transaction), not
// CREATE INDEX CONCURRENTLY, matching every other migration in this file —
// CONCURRENTLY cannot run inside a transaction block at all, and singling
// out just this one migration to run non-transactionally, at current table
// sizes, would be inconsistent for no real present benefit. Worth
// revisiting if/when a table here grows large enough that a brief
// index-build lock becomes an actual deployment concern.
async function migrateV19(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE INDEX IF NOT EXISTS idx_drivers_created_at ON drivers(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_order_cancellations_created_at ON order_cancellations(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_return_requests_created_at ON return_requests(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sos_alerts_created_at ON sos_alerts(created_at DESC)`);
    // driver_wallets is a one-row-per-driver live snapshot, not an event
    // log -- updated_at (last balance change), not created_at (the row's
    // arbitrary first-insert time), is the column the admin panel actually
    // sorts by here. See adminPanel.js's RESOURCE_TIMESTAMP_COLUMNS for the
    // same reasoning.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_wallets_updated_at ON driver_wallets(updated_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_wallet_ledger_created_at ON driver_wallet_ledger(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_payout_requests_created_at ON driver_payout_requests(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_payout_transactions_created_at ON payout_transactions(created_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v19 completed: chronological-sort indexes for the admin panel');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v19 failed:', err.message);
    throw err;
  }
}

// ─── v20: flagged_accounts (Phase 3 — flagged-account review) ───────────────
// users.flagged_for_cash_abuse/cash_refusal_count are real columns already
// written to by real code (paymentController.js flags a customer after
// their second cash-payment refusal) but were never surfaced anywhere for a
// human to see (ADMIN_PANEL_AUDIT_AND_VISION.md §2). users itself can't be
// registered as a real AdminJS resource -- @adminjs/sql's own introspection
// drops it entirely, confirmed live: this database has two tables named
// "users" (public.users, the real app table, and Supabase-managed
// auth.users), and the adapter's own unqualified-by-schema queries throw
// "more than one row returned" for any table name that collides across
// schemas, so it silently excludes them (same root cause already documented
// in adminPanel.js's attachUserNames comment).
//
// flagged_accounts is a small, periodically-synced snapshot of just the
// flagged subset (server.js's new cron job keeps it current) -- a real,
// uniquely-named table @adminjs/sql's introspection has no reason to drop,
// so it CAN be registered directly. Deliberately doesn't duplicate
// name/email/phone here -- those stay looked up live via the same
// attachUserNames pattern already used everywhere else in adminPanel.js,
// so there's no separate copy of contact info that could drift stale;
// only the flag data itself (which lives on users and is otherwise
// unreachable) needs syncing.
async function migrateV20(client) {
  await client.query('BEGIN');
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS flagged_accounts (
        id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
        flagged_for_cash_abuse  BOOLEAN NOT NULL DEFAULT false,
        cash_refusal_count      INTEGER NOT NULL DEFAULT 0,
        synced_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_flagged_accounts_synced_at ON flagged_accounts(synced_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v20 completed: flagged_accounts table');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v20 failed:', err.message);
    throw err;
  }
}

// ─── v21: chronological-sort index for the flash_inventory admin resource ───
// Phase 4 (ADMIN_PANEL_AUDIT_AND_VISION.md §3 — inventory management, backend
// already fully built, no admin UI until now). Checked the existing indexes
// on flash_inventory first, not assumed: idx_flash_inventory_active_created
// and idx_flash_inventory_active_category_created both lead with is_active
// (real, correct indexes for the customer-facing "active products only"
// query) — neither helps Postgres avoid a full sort for the admin panel's
// own global "every product, active or not, most recent first" list, which
// has no is_active filter to match a composite index's leading column
// against. Same reasoning as migration v19.
async function migrateV21(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE INDEX IF NOT EXISTS idx_flash_inventory_created_at ON flash_inventory(created_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v21 completed: flash_inventory chronological-sort index');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v21 failed:', err.message);
    throw err;
  }
}

// Final admin-panel completion pass, §4 (boost/promotions — build the real
// effect, founder's decision). store_boosts previously had no per-product
// target at all — it was store-level only, and this codebase is genuinely
// single-vendor (no `stores` table; store_id is a free-text tag, always
// "flash_closet"), so a store-level boost had nothing to rank above — it
// couldn't produce any observable effect even if wired up correctly. A real
// ranking effect requires a real product to target, hence product_id here
// (nullable — legacy/store-level rows, if any exist, remain valid, they
// simply never match the boosted-first ORDER BY in Inventory.getProducts).
// paystack_reference mirrors driver_subscriptions/premium_subscriptions —
// the payment audit trail for the real charge now wired into purchaseBoost.
async function migrateV22(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE store_boosts ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES flash_inventory(id)`);
    await client.query(`ALTER TABLE store_boosts ADD COLUMN IF NOT EXISTS paystack_reference VARCHAR(255)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_store_boosts_product_active ON store_boosts(product_id, status, expires_at)`);

    await client.query('COMMIT');
    console.log('Flash database migration v22 completed: store_boosts product_id + paystack_reference (real boost effect)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v22 failed:', err.message);
    throw err;
  }
}

// Critical-flow/edge-case audit §2.1 — the delivered->completed transition
// requires a real OTP only the customer's own app can retrieve
// (GET /api/payments/cash/otp/:orderId is requireRole('user')), for both
// cash and card orders (confirmed live: paymentController.confirmCashReceived
// verifies the OTP unconditionally before branching on payment_method). If a
// customer is genuinely unreachable at exactly the moment of delivery and
// never reconnects, the order is stuck at 'delivered' forever today — no
// cron covers this (the existing two only cover pre-pickup states), and the
// orders AdminJS resource is fully read-only, so there was no way for this
// to ever surface to a human. This column is set once, idempotently, by the
// new cron in server.js — never auto-completes anything, just makes the
// stuck order (and the driver's pending payout, gated on 'completed')
// impossible to miss in the admin panel.
async function migrateV23(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stuck_delivery_flagged_at TIMESTAMPTZ`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_stuck_delivery_check ON orders(status, delivered_at) WHERE stuck_delivery_flagged_at IS NULL`);

    await client.query('COMMIT');
    console.log('Flash database migration v23 completed: orders.stuck_delivery_flagged_at (stuck-at-delivered detection)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v23 failed:', err.message);
    throw err;
  }
}

// Critical-flow/edge-case audit §2.2 — a driver who goes silent mid-delivery
// (phone dies, loses connectivity) has no admin-visible signal at all today.
// The 45-minute reassignment cron only covers driver_assigned/
// driver_arrived_store (pre-pickup) — once picked_up, the physical item is
// with that specific driver, so auto-reassigning the order doesn't make
// physical sense; nothing exists to detect the silence either way. Same
// pattern as stuck_delivery_flagged_at above (idempotent flag, admin-panel
// visible, live fleet_alert) — a distinct column since this is a distinct
// root cause (driver-connection loss during active delivery, vs. a
// customer-unreachable-at-completion gap), reusing the same mechanism.
async function migrateV24(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS driver_connection_flagged_at TIMESTAMPTZ`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_driver_connection_check ON orders(status, driver_id) WHERE driver_connection_flagged_at IS NULL`);

    await client.query('COMMIT');
    console.log('Flash database migration v24 completed: orders.driver_connection_flagged_at (driver-silent-mid-delivery detection)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v24 failed:', err.message);
    throw err;
  }
}

// Flash Premium delivery-fee-discount perk (SUBSCRIPTION_LIFECYCLE_AUDIT.md
// follow-up, founder-approved 25%-off design). Two things:
//
//   1. orders.premium_discount_applied — the actual R amount discounted off
//      that specific order's delivery fee, recorded explicitly at
//      Order.create() time rather than re-derived later (same "store the
//      real number" pattern as order_cancellations.driver_amount/
//      store_amount from v17), so getFinancials() can report it as its own
//      honest cost line instead of it disappearing into a silently-reduced
//      delivery_fee column.
//
//   2. premium_subscription_payments — an append-only history log, same
//      pattern as order_cancellation_store_shares from v17. Needed because
//      premium_subscriptions.user_id is UNIQUE and Subscription.activatePremium
//      does ON CONFLICT (user_id) DO UPDATE on renewal, overwriting the same
//      row -- so SUM(price) FROM premium_subscriptions (the query
//      getFinancials() used before this fix) only ever counted one payment
//      per user, ever, undercounting any customer who renews more than
//      once. driver_subscriptions never had this problem since it inserts a
//      fresh row per renewal instead of upserting. This table is the fix:
//      one row per real, webhook-confirmed charge, never updated or deleted.
async function migrateV25(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS premium_discount_applied DECIMAL(10,2) NOT NULL DEFAULT 0`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS premium_subscription_payments (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount              DECIMAL(10,2) NOT NULL,
        paystack_reference  VARCHAR(255),
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_premium_subscription_payments_user_id ON premium_subscription_payments(user_id)`);

    await client.query('COMMIT');
    console.log('Flash database migration v25 completed: orders.premium_discount_applied + premium_subscription_payments (Flash Premium 25%-off perk + real cumulative revenue tracking)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v25 failed:', err.message);
    throw err;
  }
}

// Subscription cancellation (both driver_subscriptions and
// premium_subscriptions). cancelled_at is deliberately a separate column
// from status/expires_at, never touched by either -- cancelling must not
// cut short time already paid for (founder-confirmed: access continues
// until expires_at, matching the standard, expected behavior for this
// kind of product), so every existing eligibility check
// (checkDriverSubscriptionAllowed, the premium discount check in
// Order.create(), the account-deletion guards in Driver.js/User.js) keeps
// working unchanged -- they all key off status='active' AND
// expires_at>NOW(), neither of which this touches. cancelled_at is real,
// not decorative: it's the honest record of "the customer explicitly
// opted out," visible in the admin panel and distinct from a subscription
// that simply hasn't been renewed yet -- and it's forward-compatible with
// a future auto-renewal mechanism, which would check this before
// attempting to renew. Reset to NULL on a fresh purchase (see
// Subscription.activatePremium/activateDriverPlan), since a new purchase
// clearly supersedes any earlier cancellation intent.
async function migrateV26(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE driver_subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE premium_subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`);

    await client.query('COMMIT');
    console.log('Flash database migration v26 completed: driver_subscriptions/premium_subscriptions.cancelled_at (real cancellation, access continues until expires_at)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v26 failed:', err.message);
    throw err;
  }
}

// orders.store_id was VARCHAR(100), a free-text tag, never a real foreign
// key -- inconsistent with order_cancellation_store_shares.store_id, which
// was already the correct UUID type from the start (v17). Standardizing on
// UUID here, matching every other real ID column in this schema. Confirmed
// safe before writing this: every real row in production has
// store_id=NULL today (orderController.createOrder passes the client's raw
// req.body.store_id straight through with zero validation, but no real
// client anywhere in either app ever actually populates that field --
// confirmed by reading flash-user-app's checkout flow directly), so
// `USING store_id::uuid` is a no-op cast on an all-NULL column, not a real
// data migration. orderController.js is updated in the same change to stop
// trusting that raw client value at all (matching how pickup_lat/pickup_lng
// right next to it already refuse client input for the same "no real
// multi-vendor concept yet" reason) -- otherwise this type change alone
// would turn a currently-harmless unused client field into a real 500 the
// moment any client ever sent a non-UUID string for it.
async function migrateV27(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ALTER COLUMN store_id TYPE UUID USING store_id::uuid`);

    await client.query('COMMIT');
    console.log('Flash database migration v27 completed: orders.store_id VARCHAR->UUID (type consistency with order_cancellation_store_shares.store_id)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v27 failed:', err.message);
    throw err;
  }
}

// Defense-in-depth underneath orderStateMachineService.js's ALLOWED_TRANSITIONS:
// orders.status was VARCHAR(50) with no CHECK constraint (confirmed directly
// against production before writing this), so any string could be written by
// a future bug bypassing the state machine entirely. This enum includes every
// value in ORDER_STATES (the full canonical list, not just the 4 values
// observed live today) plus the legacy 'en_route' string, which
// LEGACY_STATE_MAP still documents as a real historical possibility even
// though no current row carries it -- keeping it out would risk a hard
// failure on some future untouched historical row and costs nothing to keep.
// CREATE TYPE has no native IF NOT EXISTS, so the DO block below is the
// standard idempotent guard; the DROP/SET DEFAULT around the type change
// avoids Postgres's "default cannot be cast automatically" error.
async function migrateV28(client) {
  await client.query('BEGIN');
  try {
    await client.query(`
      DO $$ BEGIN
        CREATE TYPE order_status_enum AS ENUM (
          'created',
          'payment_pending',
          'paid',
          'scheduled_for_morning',
          'pending_store_acceptance',
          'preparing',
          'waiting_for_driver',
          'driver_assigned',
          'driver_arrived_store',
          'picked_up',
          'in_transit',
          'delivered',
          'completed',
          'cancelled',
          'en_route'
        );
      EXCEPTION WHEN duplicate_object THEN null;
      END $$;
    `);

    await client.query(`ALTER TABLE orders ALTER COLUMN status DROP DEFAULT`);
    await client.query(`ALTER TABLE orders ALTER COLUMN status TYPE order_status_enum USING status::order_status_enum`);
    await client.query(`ALTER TABLE orders ALTER COLUMN status SET DEFAULT 'created'::order_status_enum`);

    await client.query('COMMIT');
    console.log('Flash database migration v28 completed: orders.status VARCHAR->ENUM (order_status_enum), defense-in-depth underneath ALLOWED_TRANSITIONS');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v28 failed:', err.message);
    throw err;
  }
}

// ─── v29: Marketing website leads (waitlist, contact, driver/seller applications) ─
// The public marketing site (flash-website-rebuild) has its own waitlist,
// contact, and driver/seller application forms. These previously called a
// separate, undeployed Node service (flash-server) that wrote to a local
// JSON file — no notification path, no admin view, and (separately) never
// actually deployed anywhere, so every real submission has been silently
// lost. Moved into this backend's real Postgres database instead: one place
// to see everything (the AdminJS panel already in daily use), and a real
// email notification via the existing admin-email path (emailService's
// getAdminEmails), rather than running and maintaining a second backend
// service for three small public forms.
async function migrateV29(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS marketing_waitlist (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email VARCHAR(255) NOT NULL UNIQUE,
      role VARCHAR(20) NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','seller','driver')),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS marketing_contact_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      subject VARCHAR(100) NOT NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE TABLE IF NOT EXISTS marketing_applications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      applicant_type VARCHAR(10) NOT NULL CHECK (applicant_type IN ('driver','seller')),
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      city VARCHAR(100),
      message TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_marketing_waitlist_created ON marketing_waitlist(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_marketing_contact_created ON marketing_contact_messages(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_marketing_applications_created ON marketing_applications(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_marketing_applications_type ON marketing_applications(applicant_type, created_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v29 completed: marketing_waitlist, marketing_contact_messages, marketing_applications');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v29 failed:', err.message);
    throw err;
  }
}

// ─── v30: chat block/report — §2.7 production-readiness audit ────────────────
// Section 2.2 deferred "blocking/reporting" as a real design decision rather
// than a chat-only bolt-on; §2.7 is where that design was approved and built.
// Two small, purpose-built tables rather than overloading trusted_drivers
// (which already means the opposite thing -- a customer requesting a
// preferred driver again; a 'blocked' status there would conflate two
// opposite concepts under one UNIQUE(user_id, driver_id) constraint).
//
// user_blocks: one-directional "don't pair us again" record. Symmetric --
// either party can block the other. Enforced going forward (autoMatchService.js
// fleet auto-assignment, Driver.getNearby() pick-a-driver mode) AND
// immediately against any currently-active order between the two parties
// (Message.sendMessage -- a block ends chat right away, not just future
// matching; see UserBlock.isBlockedPair). Indexed for the exact three real
// query shapes this table gets, not the columns alone -- see below.
//
// chat_reports: a real, admin-reviewed queue -- reporting never
// auto-suspends anyone (same "a human confirms before any consequence"
// principle as the driver-fraud work in §2.4), just creates a real,
// investigatable record. message_id is nullable and ON DELETE SET NULL
// (not CASCADE) so a report survives even if the underlying message is
// ever removed -- the report itself is the durable record, not the message.
async function migrateV30(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS user_blocks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      blocker_id UUID NOT NULL,
      blocker_role VARCHAR(10) NOT NULL CHECK (blocker_role IN ('user','driver')),
      blocked_id UUID NOT NULL,
      blocked_role VARCHAR(10) NOT NULL CHECK (blocked_role IN ('user','driver')),
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(blocker_id, blocked_id)
    )`);
    // The UNIQUE(blocker_id, blocked_id) constraint above already gives a
    // composite index covering UserBlock.isBlockedPair's exact-pair lookup
    // in both directions (each OR-branch is a direct hit on this same
    // index, just with swapped literal params) -- no separate index needed
    // for that query. These two are for the *other* real query shape,
    // UserBlock.getBlockedDriverIdsForUser: "all of this person's blocks in
    // one specific direction" -- composite on (id, opposite_role) rather
    // than a single-column index, so the role filter is answered by the
    // same index lookup instead of a separate heap recheck. Every block is
    // always user<->driver (never user-user or driver-driver, enforced by
    // UserBlock.blockOtherPartyInOrder always setting opposite roles), so
    // these two indexes are exactly the two directions ever queried.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_user_blocks_blocker ON user_blocks(blocker_id, blocked_role)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id, blocker_role)`);

    await client.query(`CREATE TABLE IF NOT EXISTS chat_reports (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      reporter_id UUID NOT NULL,
      reporter_role VARCHAR(10) NOT NULL CHECK (reporter_role IN ('user','driver')),
      reported_id UUID NOT NULL,
      reported_role VARCHAR(10) NOT NULL CHECK (reported_role IN ('user','driver')),
      message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
      reason TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','reviewed','actioned','dismissed')),
      admin_notes TEXT,
      reviewed_by UUID REFERENCES admins(id),
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    // Covers the three real admin-side lookups: the pending queue (status +
    // recency, one composite index answers both the filter and the sort),
    // "every report against this person" (reported_id), and "every report
    // this person has filed" (reporter_id) -- the latter matters for
    // spotting a bad-faith serial reporter, the same "admin can reconstruct
    // what happened" principle as §2.4/§2.13.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chat_reports_order ON chat_reports(order_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chat_reports_status ON chat_reports(status, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chat_reports_reported ON chat_reports(reported_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_chat_reports_reporter ON chat_reports(reporter_id)`);

    await client.query('COMMIT');
    console.log('Flash database migration v30 completed: user_blocks + chat_reports tables (chat block/report, §2.7)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v30 failed:', err.message);
    throw err;
  }
}
// §2.11 audit (traffic-scaling path) — the three §2.10 stuck-order timeout
// crons (cancelAbandonedPaymentPendingOrders, cancelStalePreparingOrders,
// recoverStuckPaidOrders, orderStateMachineService.js) each query
// `WHERE status = <one literal> AND updated_at < NOW() - interval`.
// Before this, orders only had status and updated_at indexed separately
// (idx_orders_status, idx_orders_updated_at) — usable individually, but
// not as efficient as one composite index scan, and neither is as
// selective on its own once the table has real long-term volume (most
// orders are completed/cancelled at any given time; only a small,
// fast-draining fraction ever sit in payment_pending/preparing/paid). A
// single non-partial composite index (not three narrow partial ones, the
// pattern used for idx_orders_stuck_delivery_check/idx_orders_driver_
// connection_check) serves all three crons' different status literals at
// once, and is reusable by any future staleness-detection query too —
// the same complementary shape as the existing idx_orders_status_created
// (status, created_at DESC), just keyed on updated_at instead. Verified
// with real EXPLAIN ANALYZE against 80,000 synthetic orders (realistic
// long-term volume, only ~0.1% in each transient status — see
// docs/audits/SECTION_2.11_TRAFFIC_SCALING_AUDIT.md): all three cron
// queries use this index, sub-millisecond, not a sequential scan.
async function migrateV31(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_status_updated ON orders(status, updated_at)`);

    // Second, independently-discovered fix bundled into the same migration:
    // orders.parent_order_id (self-referential FK to orders.id, written once
    // by Return.js when creating a return's reverse-delivery order, never
    // read back anywhere -- the return<->original-order relationship is
    // actually looked up via return_requests.order_id/return_order_id
    // instead) had NO supporting index. Postgres does not automatically
    // index foreign key columns, and every DELETE (or key-changing UPDATE,
    // though orders.id is a UUID PK and is never updated in practice) of an
    // orders row requires checking whether any OTHER row's parent_order_id
    // points at it -- without an index, that check is a full sequential
    // scan of the entire orders table, once PER ROW deleted. No live
    // application code path deletes from orders today (confirmed by
    // grepping the whole backend), so this wasn't biting real traffic, but
    // it will bite the next bulk-cleanup/data-retention script that ever
    // needs to delete order rows -- confirmed directly, not theoretically:
    // a routine synthetic-data cleanup during this section's own scale
    // verification stalled for 12+ minutes deleting ~71,000 rows and had
    // to be cancelled, and pg_stat_activity showed the exact query it was
    // stuck on was Postgres's own internal parent_order_id FK-integrity
    // check. Trivial, purely additive, zero behavior change to add.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_parent_order_id ON orders(parent_order_id) WHERE parent_order_id IS NOT NULL`);

    await client.query('COMMIT');
    console.log('Flash database migration v31 completed: orders(status, updated_at) + orders(parent_order_id) indexes (§2.11, scale + FK-check fixes)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v31 failed:', err.message);
    throw err;
  }
}

// §2.12 audit (store missed-order reliability) — a new order reaching
// pending_store_acceptance had ZERO proactive admin-facing signal: no
// io.to('admin') socket alert (every other real admin alert in this
// codebase -- SOS, stuck-delivery, driver-connection-lost, refund-failed
// -- has one; this transition never did), and no email fallback either
// (emailService.js already has the exact proven pattern for "don't rely
// solely on a live socket connection", sendSosAlertEmail/
// sendReturnAwaitingReviewEmail -- nothing equivalent existed here). Worse,
// when the 15-minute store-acceptance-timeout cron (or the 30-minute
// stale-preparing one, §2.10) actually auto-cancelled a genuinely missed
// order -- a real lost sale -- that also produced nothing but a
// console.log, breaking the "admin can reconstruct what happened"
// principle already enforced everywhere else in this audit.
//
// These two idempotent escalation-flag columns (same shape as
// stuck_delivery_flagged_at/driver_connection_flagged_at) back a new,
// founder-confirmed design: an immediate socket alert on entry to
// pending_store_acceptance, a one-time escalation email if it's still
// unaccepted after 5 minutes (leaving a real 10-minute buffer before the
// 15-minute auto-cancel), the same shape for preparing at 20/30 minutes,
// and a distinct "you just missed this order" email when the timeout
// actually fires. See orderStateMachineService.js's
// escalateStuckPendingAcceptanceOrders/escalateStuckPreparingOrders.
async function migrateV32(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS acceptance_escalated_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS preparation_escalated_at TIMESTAMPTZ`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_acceptance_escalation_check ON orders(status, updated_at) WHERE acceptance_escalated_at IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_preparation_escalation_check ON orders(status, updated_at) WHERE preparation_escalated_at IS NULL`);

    await client.query('COMMIT');
    console.log('Flash database migration v32 completed: orders.acceptance_escalated_at + preparation_escalated_at (§2.12, store missed-order reliability)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v32 failed:', err.message);
    throw err;
  }
}

// §2.13 audit (full admin visibility) — driver_commission_debts and
// driver_penalties (real money owed to Flash by drivers, and the actual
// record of why a driver was penalized/auto-suspended) were previously
// visible only as an aggregate total on a driver's page — no per-row
// browse, so an admin investigating a real dispute had no path to the
// individual records without raw DB access. admin_actions (the admin
// panel's own audit log) and driver_subscriptions/premium_subscriptions
// (real recurring revenue, previously dashboard-aggregate-only) had the
// same gap. All five are being promoted to real, read-only, browsable
// AdminJS resources (adminPanel.js) — each needs a plain index on its own
// "when did this happen" column (RESOURCE_TIMESTAMP_COLUMNS,
// adminResourceDefaults.js) for the resource's default most-recent-first
// sort to stay a real index scan instead of a full-table sort as these
// tables grow, matching this audit's own §2.11 scale standard. The
// existing indexes on these five tables (driver_id/status/admin_id-scoped
// composites) don't cover a *global*, unscoped "most recent overall"
// sort — confirmed by checking each table's actual index list, not
// assumed.
async function migrateV33(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_commission_debts_created_at ON driver_commission_debts(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_penalties_created_at ON driver_penalties(created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_admin_actions_created_at ON admin_actions(created_at DESC)`);
    // driver_subscriptions/premium_subscriptions renew via UPSERT on the
    // same row (confirmed directly -- Admin.getFinancials()'s own comment:
    // "premium_subscriptions itself can't be [summed for revenue] since
    // renewals upsert the same row"), so updated_at (last real change --
    // a renewal or a cancellation), not created_at (this row's original,
    // one-time insert), is the column that actually answers "when did
    // something happen here" -- same reasoning already applied to
    // driver_wallets in RESOURCE_TIMESTAMP_COLUMNS.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_subscriptions_updated_at ON driver_subscriptions(updated_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_premium_subscriptions_updated_at ON premium_subscriptions(updated_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v33 completed: chronological-sort indexes for the five new §2.13 admin resources');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v33 failed:', err.message);
    throw err;
  }
}

// STORE PORTAL — schema reconciliation, not a fresh install.
//
// This database already carries most of the multi-tenant store schema from an
// earlier deploy of a different branch (stores, store_users, store_actions,
// flash_inventory.store_id all exist and are populated), so this migration is
// deliberately written as ALTER-and-fill-gaps rather than CREATE-from-scratch.
//
// The important case, confirmed directly against the live database rather than
// assumed: store_users EXISTS but predates force_password_reset /
// password_changed_at. A `CREATE TABLE IF NOT EXISTS store_users (...)` — which
// is what the originating branch's own migration does — is a silent no-op
// against that existing table and would NEVER add the two columns. Both are
// read on every authenticated store request (middleware/auth.js's
// authenticateStore and requireStorePasswordCurrent), so without the explicit
// ALTERs below the store portal would fail at runtime with
// `column "password_changed_at" does not exist` on literally every request.
//
// Every statement here is additive and idempotent: no drops, no rewrites, no
// data mutation. Safe to re-run, and safe to leave in place if the store
// portal deploy is rolled back — nothing else reads these objects.
async function migrateV34(client) {
  await client.query('BEGIN');
  try {
    // ── BASE STORE SCHEMA ──────────────────────────────────────────────────
    //
    // These four tables reached production via an earlier deploy of a different
    // branch, NOT via this migration file -- so this file never contained their
    // definitions at all. That made the ALTERs below fail outright on any
    // database that had not been through that other branch:
    //
    //   Migration v34 failed: relation "store_users" does not exist
    //
    // which is exactly what CI has been failing with on every push since the
    // store portal merged (CI builds a fresh postgres:15 and runs this file).
    // Production was unaffected because the tables were already there, so the
    // gap was invisible from the production side -- the direction I had been
    // checking. A fresh environment could not run the store portal at all.
    //
    // Definitions below mirror PRODUCTION's actual live shape column for
    // column, deliberately not the originating branch's version (which also
    // carries onboarding_verified_by/_at -- columns production does not have,
    // and reproducing them here would manufacture fresh drift rather than
    // remove it). Every statement is IF NOT EXISTS: a no-op against production,
    // and the real definition everywhere else.
    await client.query(`
      CREATE TABLE IF NOT EXISTS stores (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name                VARCHAR(200) NOT NULL,
        address             TEXT,
        lat                 DOUBLE PRECISION,
        lng                 DOUBLE PRECISION,
        service_area_bounds JSONB,
        owner_name          VARCHAR(200),
        owner_email         VARCHAR(255),
        owner_phone         VARCHAR(20),
        is_active           BOOLEAN NOT NULL DEFAULT true,
        logo_url            TEXT,
        banner_url          TEXT,
        description         TEXT,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS store_users (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        store_id      UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
        name          VARCHAR(200) NOT NULL,
        email         VARCHAR(255) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        role          VARCHAR(20)  NOT NULL CHECK (role IN ('owner','store_manager','inventory_staff','sales_staff','finance','marketing')),
        is_active     BOOLEAN NOT NULL DEFAULT true,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS store_actions (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        store_user_id UUID NOT NULL REFERENCES store_users(id) ON DELETE CASCADE,
        store_id      UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
        action_type   VARCHAR(50) NOT NULL,
        target_table  VARCHAR(50),
        target_id     UUID,
        metadata      JSONB,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_store_actions_store_user_id ON store_actions(store_user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_store_actions_store_id ON store_actions(store_id, created_at DESC)`);

    // Store-scoped inventory. flash_inventory is created far earlier in this
    // file WITHOUT store_id (it predates multi-tenancy), so on a fresh database
    // every store-scoped inventory query -- all of which filter on store_id --
    // would fail. Same additive treatment as the tables above.
    await client.query(`ALTER TABLE flash_inventory ADD COLUMN IF NOT EXISTS store_id UUID`);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'flash_inventory_store_id_fkey'
        ) THEN
          ALTER TABLE flash_inventory
            ADD CONSTRAINT flash_inventory_store_id_fkey
            FOREIGN KEY (store_id) REFERENCES stores(id);
        END IF;
      END $$;
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_flash_inventory_store_id ON flash_inventory(store_id)`);

    // ── RECONCILIATION ─────────────────────────────────────────────────────
    await client.query(`ALTER TABLE store_users ADD COLUMN IF NOT EXISTS force_password_reset BOOLEAN NOT NULL DEFAULT false`);
    await client.query(`ALTER TABLE store_users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_store_users_store_id ON store_users(store_id)`);

    // store_users' own forgot/reset-password flow, independent of the
    // user/driver one. Absent from this database entirely today.
    await client.query(`
      CREATE TABLE IF NOT EXISTS store_password_tokens (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        store_user_id UUID NOT NULL REFERENCES store_users(id) ON DELETE CASCADE,
        token         VARCHAR(128) NOT NULL UNIQUE,
        expires_at    TIMESTAMPTZ NOT NULL,
        used_at       TIMESTAMPTZ,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_store_password_tokens_store_user_id ON store_password_tokens(store_user_id)`);

    await client.query('COMMIT');
    console.log('Flash database migration v34 completed: store_users force_password_reset/password_changed_at + store_password_tokens (store portal schema reconciliation)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v34 failed:', err.message);
    throw err;
  }
}

// Backs the store portal's Orders screen: "this store's orders, newest first"
// (storeOrderController's only real list query). Purely additive.
//
// Named idx_orders_store_id_created_at, NOT idx_orders_store_id: a
// single-column btree(store_id) index under that latter name already exists on
// this database, and CREATE INDEX IF NOT EXISTS matches on NAME ONLY, never on
// definition. Reusing the name makes this statement a silent no-op -- no error,
// no warning, no composite index -- which is exactly what happened the first
// time this was run against production. Same trap as CREATE TABLE IF NOT
// EXISTS against an existing table with different columns (see v34).
//
// The older single-column index is left in place deliberately: it is now
// redundant (this composite's leading column covers it) but dropping an index
// other queries may plan against is a separate, deliberate cleanup decision,
// not a side-effect of shipping the store portal.
async function migrateV35(client) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_store_id_created_at ON orders(store_id, created_at DESC)`);
    await client.query('COMMIT');
    console.log('Flash database migration v35 completed: orders(store_id, created_at) index');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v35 failed:', err.message);
    throw err;
  }
}

// STORE SELF-SERVICE ONBOARDING (Phase 3).
//
// Gives `stores` a real review lifecycle, mirroring how drivers already work
// (public registration -> pending -> admin review -> approved/rejected), rather
// than inventing a second, different approval model.
//
// The backfill below is the part that needs care. Adding a NOT NULL column with
// DEFAULT 'pending' would mark every EXISTING store pending -- including the one
// live store currently serving real orders, which would immediately drop it out
// of the public storefront. So the column is added nullable, existing rows are
// backfilled to 'approved' (they predate onboarding and are live by definition),
// and only then does 'pending' become the default for genuinely new applications.
//
// `UPDATE ... WHERE status IS NULL` is what makes that backfill idempotent: on a
// re-run there are no NULLs left, so a later pending application is never
// silently approved by a repeat migration.
async function migrateV36(client) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS status VARCHAR(20)`);
    await client.query(`UPDATE stores SET status = 'approved' WHERE status IS NULL`);
    await client.query(`ALTER TABLE stores ALTER COLUMN status SET DEFAULT 'pending'`);
    await client.query(`ALTER TABLE stores ALTER COLUMN status SET NOT NULL`);

    // ADD CONSTRAINT has no IF NOT EXISTS, so it is guarded explicitly.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stores_status_check') THEN
          ALTER TABLE stores ADD CONSTRAINT stores_status_check
            CHECK (status IN ('pending','under_review','approved','rejected','suspended'));
        END IF;
      END $$;
    `);

    // Review provenance: who decided, when, and why if refused. reviewed_by is
    // a real FK to admins so an approval can always be traced to a person.
    await client.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES admins(id)`);
    await client.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE stores ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);

    // Backs the admin review queue ("pending applications, oldest first") and
    // the storefront's own "approved and active" filter. stores had no index at
    // all beyond its primary key before this.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_stores_status_created ON stores(status, created_at DESC)`);

    await client.query('COMMIT');
    console.log('Flash database migration v36 completed: stores review lifecycle (status + reviewed_by/at + rejection_reason), existing stores backfilled to approved');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v36 failed:', err.message);
    throw err;
  }
}

// EMAIL DELIVERY VISIBILITY.
//
// Flash could not see a bounce. sendEmail() resolves as soon as Resend ACCEPTS
// a message, but a bounce happens asynchronously afterwards, so every caller --
// including the fire-and-forget sendStoreWelcomeEmail -- logged success and
// moved on. Proven live, not theorised: a store password-reset sent to a real
// Gmail address on 24 Sep 2026 bounced, and nothing anywhere recorded it. It was
// found only by going and looking in Resend's dashboard.
//
// That matters most for onboarding, where the welcome email is the ONLY way an
// approved owner ever gets a password. A bounce leaves an active store whose
// owner cannot sign in, with the store, the account and the token all looking
// perfectly healthy in the database.
async function migrateV37(client) {
  await client.query('BEGIN');
  try {
    // The durable record, covering every recipient -- not just store owners.
    // The blast radius of the transport is platform-wide (customer password
    // resets, email verification, SOS alerts, order escalation, admin mail),
    // so the log is deliberately general even though the columns below are
    // store-specific.
    await client.query(`
      CREATE TABLE IF NOT EXISTS email_events (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        svix_id         VARCHAR(255) UNIQUE,
        resend_email_id VARCHAR(255),
        event_type      VARCHAR(64)  NOT NULL,
        recipient       VARCHAR(255),
        subject         TEXT,
        reason          TEXT,
        payload         JSONB,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // svix_id is UNIQUE because webhooks RETRY. Svix redelivers on any non-2xx
    // and on timeouts, so the same event will legitimately arrive more than
    // once; the unique constraint is what makes the handler idempotent rather
    // than accumulating duplicates of a single bounce.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_email_events_recipient_created ON email_events(recipient, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_email_events_type_created ON email_events(event_type, created_at DESC)`);

    // Denormalised onto the account the failure actually concerns, so
    // "did this owner ever receive their welcome email?" is a single read
    // rather than a join against a table that will be pruned eventually.
    // Nullable by design: NULL means "nothing has gone wrong that we know of",
    // which is the correct state for every existing row and avoids a backfill
    // that would invent history we do not have.
    await client.query(`ALTER TABLE store_users ADD COLUMN IF NOT EXISTS welcome_email_status VARCHAR(32)`);
    await client.query(`ALTER TABLE store_users ADD COLUMN IF NOT EXISTS welcome_email_status_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE store_users ADD COLUMN IF NOT EXISTS reset_email_status VARCHAR(32)`);
    await client.query(`ALTER TABLE store_users ADD COLUMN IF NOT EXISTS reset_email_status_at TIMESTAMPTZ`);

    await client.query('COMMIT');
    console.log('Flash database migration v37 completed: email_events + store_users delivery-status columns');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v37 failed:', err.message);
    throw err;
  }
}

// STORE PAYOUT DESTINATION (Phase 2a).
//
// Where a store's settlement money goes. Phase 2a only: no money moves until
// 2c, and by then the amount owed will already be independently computable and
// auditable from 2b's work.
//
// THE ACCOUNT NUMBER IS DELIBERATELY NOT STORED. Once
// paystackService.createTransferRecipient succeeds, Paystack holds the account
// and `recipient_code` is all Flash needs to pay it. Flash keeps only what it
// needs to SHOW the owner which account is on file: bank name, the last four
// digits, and the account holder's name.
//
// This is a deliberate departure from the driver equivalent
// (transfer_recipients), which stores the full account_number in plaintext
// despite utils/paymentCrypto.js existing in the same codebase — tracked as
// OPEN_FOLLOWUPS #17. Encrypting the number here was the obvious alternative,
// but not holding it is strictly stronger: data that was never persisted cannot
// be leaked by a database dump, written to a log, or returned across a
// tenant boundary by a future query that forgets to exclude a column.
async function migrateV38(client) {
  await client.query('BEGIN');
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS store_transfer_recipients (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        store_id        UUID NOT NULL REFERENCES stores(id),
        recipient_code  VARCHAR(255) NOT NULL,
        bank_code       VARCHAR(20)  NOT NULL,
        bank_name       VARCHAR(255),
        account_last4   VARCHAR(4)   NOT NULL,
        account_name    VARCHAR(255) NOT NULL,
        is_active       BOOLEAN      NOT NULL DEFAULT true,
        created_by      UUID REFERENCES store_users(id),
        created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      )
    `);

    // A store has AT MOST ONE active payout destination, enforced by the
    // database rather than by application discipline. A partial unique index is
    // what makes that a real invariant: two concurrent "change my bank account"
    // requests cannot both succeed and leave two active destinations, with a
    // later settlement then picking whichever row it happened to read first.
    //
    // The driver table has no equivalent constraint — it relies on the
    // controller deactivating the old row first, which is correct today but is
    // a convention, not a guarantee.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_store_transfer_recipients_one_active
        ON store_transfer_recipients(store_id) WHERE is_active = true
    `);

    // Superseded destinations are kept, never deleted: "which account was this
    // store's money sent to in March" must remain answerable, and a payout
    // history that silently loses its destinations is not an audit trail.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_store_transfer_recipients_store_created
        ON store_transfer_recipients(store_id, created_at DESC)
    `);

    await client.query('COMMIT');
    console.log('Flash database migration v38 completed: store_transfer_recipients (no account number stored)');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v38 failed:', err.message);
    throw err;
  }
}

// STORE COMMISSION, STAMPED AT COMPLETION (Phase 2b).
//
// Flash's cut of item value, resolved and frozen onto the order at the moment
// it completes. Still no money movement -- 2c does that -- but after this every
// rand a store is owed becomes computable and independently auditable, which is
// deliberately the step before anything is transferable.
//
// Three columns rather than one, because a bare amount is not auditable:
//
//   store_commission        the resolved amount. NUMERIC(10,2) to match every
//                           other money column, and specifically to match
//                           store_settlement_line_items.store_commission, which
//                           2c copies this into -- a precision mismatch there
//                           would round silently.
//   commission_rate_applied the rate used, so subtotal x rate = commission is
//                           verifiable by inspection years later.
//   commission_rate_id      WHICH commission_rates row produced it, and so its
//                           created_by and reason. Safe as a real FK because
//                           that table is append-only by design (spec 2.4: a
//                           rate change is a new row, never an edit), so the
//                           referenced row is never deleted or mutated.
//
// ALL THREE ARE NULLABLE, and no historical backfill is performed. That is a
// scope decision for 2b, not a claim that it would be impossible: the two
// already-completed orders keep NULL, which reads correctly as "completed
// before commission was computed". (One of them completed on 2026-07-16, two
// weeks before the global rate row existed at all, so any backfilled value
// there would have been invented outright -- but the decision stands
// independently of that, since the other completed a day after the rate was
// created and could in principle have been backfilled.)
async function migrateV39(client) {
  await client.query('BEGIN');
  try {
    // SELF-SUFFICIENT, and it has to be. commission_rates exists in production
    // -- seeded by a "v31" that lives on an unmerged branch -- but this repo's
    // migration chain never creates it, so a fresh database (CI, a new
    // environment) has no such table and the FK below fails outright. Exactly
    // the drift that broke v34 earlier in this project's history.
    //
    // Shape mirrors PRODUCTION, read directly from pg_constraint/pg_indexes
    // rather than from the unmerged branch, so an existing database is
    // unaffected (every statement is IF NOT EXISTS) and a fresh one ends up
    // identical to the real thing.
    await client.query(`
      CREATE TABLE IF NOT EXISTS commission_rates (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        scope_type VARCHAR(20) NOT NULL,
        store_id   UUID REFERENCES stores(id),
        rate       NUMERIC(5,4) NOT NULL,
        starts_at  TIMESTAMPTZ,
        ends_at    TIMESTAMPTZ,
        is_active  BOOLEAN NOT NULL DEFAULT true,
        created_by UUID REFERENCES admins(id),
        reason     TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT commission_rates_scope_type_check
          CHECK (scope_type IN ('global','store','promotional')),
        CONSTRAINT commission_rates_rate_check
          CHECK (rate >= 0 AND rate <= 1),
        -- A global rate applies to everyone so must NOT name a store; a store
        -- or promotional rate is meaningless without one.
        CONSTRAINT commission_rates_scope_store_check
          CHECK ((scope_type = 'global' AND store_id IS NULL)
              OR (scope_type IN ('store','promotional') AND store_id IS NOT NULL)),
        -- A promotional rate exists precisely to be time-boxed, so an open-ended
        -- one is a contradiction the database refuses rather than trusts.
        CONSTRAINT commission_rates_promotional_window_check
          CHECK (scope_type <> 'promotional'
              OR (starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at))
      )
    `);

    // Spec 2.2's "exactly one active global row at all times" as a real
    // database invariant rather than an assumption. Two active globals would
    // make rate resolution depend on created_at tie-breaking.
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_commission_rates_one_active_global
        ON commission_rates(scope_type) WHERE scope_type = 'global' AND is_active = true
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_commission_rates_store_id
        ON commission_rates(store_id) WHERE store_id IS NOT NULL
    `);

    // Seed the launch rate ONLY where no active global exists. Production
    // already has one (0.1000, founder-confirmed, 2026-08-01) so this is a
    // no-op there; a fresh database would otherwise resolve no rate at all and
    // silently stamp nothing.
    await client.query(`
      INSERT INTO commission_rates (scope_type, rate, is_active, reason)
      SELECT 'global', 0.1000, true,
             'Launch commission rate (founder-confirmed) -- seeded by migration v39 for environments created after v31'
      WHERE NOT EXISTS (
        SELECT 1 FROM commission_rates WHERE scope_type = 'global' AND is_active = true
      )
    `);

    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS store_commission NUMERIC(10,2)`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_rate_applied NUMERIC(5,4)`);
    await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS commission_rate_id UUID REFERENCES commission_rates(id)`);

    // Backs 2c's "which completed orders fall in this cycle" query. Partial,
    // because the only rows a settlement run will ever consider are those
    // carrying a stamped commission.
    //
    // Keyed on delivered_at, NOT updated_at: delivered_at is written exactly
    // once (COALESCE'd in updateOrderStatus so a later transition cannot
    // overwrite it) and is already the immutable anchor the 48-hour returns
    // window is computed from. updated_at is rewritten on every transition and
    // would silently move an order between settlement cycles. There is no
    // completed_at column -- confirmed against the live schema, not assumed.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_orders_store_commission_pending
        ON orders(store_id, delivered_at)
        WHERE store_commission IS NOT NULL
    `);

    await client.query('COMMIT');
    console.log('Flash database migration v39 completed: orders.store_commission + rate provenance columns');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v39 failed:', err.message);
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// v40 — OPEN_FOLLOWUPS #21: make a non-positive product price impossible at
// the schema level.
//
// Why the schema and not only the application: flash_inventory is one of only
// two AdminJS resources with new/edit ENABLED (drivers is the other), by
// design, because admins are expected to edit inventory. AdminJS's generic
// form writes columns directly, so NO application validator can ever cover
// that path. This constraint is the only possible guard on it.
//
// Nothing downstream would catch a bad value either. For a Flash inventory
// item, Order.create reads the row and trusts it
// (`serverPrice = parseFloat(invRow.rows[0].price)`, Order.js:174-176) --
// correctly, since the price is server-owned. validateExternalItemPrice's
// bounds apply only to external/partner items. So price flows straight into
// subtotal -> total -> store_commission.
//
// price > 0, but NO upper bound (founder-confirmed): a non-positive price is
// an invariant, never valid under any business model, and belongs here. The
// 100_000 ceiling is policy -- a genuinely expensive item is conceivable --
// and stays in the application, where changing it is a deploy rather than a
// migration.
//
// cost_price >= 0, not > 0: zero-cost stock (donated, gifted, promotional) is
// real, and unlike price it is never charged to anyone. NULL stays allowed --
// it means "not recorded".
//
// LOCK AND SCAN: ALTER TABLE ... ADD CONSTRAINT ... CHECK takes ACCESS
// EXCLUSIVE and scans the table to validate existing rows, blocking all reads
// and writes for the duration -- and GET /api/inventory is the highest-traffic
// read in the app. At the current table size (~16 rows) that scan is
// sub-millisecond and the endpoint's 60s cache masks it entirely, so the plain
// form is correct here. The NOT VALID + VALIDATE CONSTRAINT split, which takes
// only SHARE UPDATE EXCLUSIVE and does not block traffic, starts earning its
// extra complexity at tens of thousands of rows upward -- revisit then.
//
// FAILURE MODE: if any row violated either constraint, ADD CONSTRAINT fails
// outright and this transaction rolls back. No row is altered, coerced or
// deleted; the migration throws and stops. Verified beforehand against
// production (SELECT ... WHERE price <= 0 returned zero rows, 2026-09-30) and
// against a fresh database -- this file seeds no flash_inventory rows and no
// integration test touches the table, so CI's table is empty.
//
// No deploy-ordering hazard (cf. OPEN_FOLLOWUPS #16): the validators are safe
// without this constraint and this constraint is safe without them, so either
// order is consistent.
async function migrateV40(client) {
  await client.query('BEGIN');
  try {
    // ADD CONSTRAINT has no IF NOT EXISTS, so both are guarded explicitly --
    // same pattern as v36's stores_status_check. migrate.js must stay safe to
    // re-run; without the guard a second run would fail with 42710.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'flash_inventory_price_positive'
        ) THEN
          ALTER TABLE flash_inventory
            ADD CONSTRAINT flash_inventory_price_positive CHECK (price > 0);
        END IF;
      END $$;
    `);

    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'flash_inventory_cost_price_non_negative'
        ) THEN
          ALTER TABLE flash_inventory
            ADD CONSTRAINT flash_inventory_cost_price_non_negative
              CHECK (cost_price IS NULL OR cost_price >= 0);
        END IF;
      END $$;
    `);

    await client.query('COMMIT');
    console.log('Flash database migration v40 completed: flash_inventory price/cost_price CHECK constraints');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v40 failed:', err.message);
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// v41 — SCHEMA BASELINE (N-18): make a FRESH database match PRODUCTION.
// Full analysis, approvals and proofs: docs/SCHEMA_BASELINE.md.
//
// Production's definition is always the target. Every item checks the object
// first and acts only when it is in the exact fresh-database shape. On
// production (and on a restore of production's schema) every item finds the
// production shape and does nothing: no DDL, no data change, and no lock on an
// application table other than S1's read of `stores` (an accepted exception,
// SCHEMA_BASELINE.md §9). Approved items (founder, 2026-11-19): T1-T3, F1-F5,
// I1, D1-D2, S1.
//
// The whole version runs in ONE transaction, like v34-v40: if any step fails,
// everything rolls back, so a guarded drop-and-recreate can never leave a
// constraint missing.
//
// SKIPS ARE LOUD. When an item finds data that does not fit (for example
// Boost.js's 'flash_closet' in a store_id column), or an object in neither the
// fresh nor the production shape, it RAISEs a NOTICE starting 'v41:' and
// changes nothing. node-postgres drops NOTICEs unless someone listens, so this
// function listens for the duration of v41, prints every skip, and reports the
// count in its final line. scripts/schema-baseline/schema_check.sh treats any
// v41 skip as a failure.
//
// Deliberately NOT included (SCHEMA_BASELINE.md §4): the production-only
// settlement tables (accepted orphans), and the cosmetic CHECK-spelling and
// column-position differences (accepted).
// ─────────────────────────────────────────────────────────────────────────────
async function migrateV41(client) {
  const skips = [];
  const onNotice = (msg) => {
    if (msg && typeof msg.message === 'string' && msg.message.startsWith('v41:')) {
      skips.push(msg.message);
      console.warn(`[Migration v41] SKIPPED — ${msg.message}`);
    }
  };
  client.on('notice', onNotice);

  await client.query('BEGIN');
  try {
    // T1-T3: store_boosts / store_promotions / brand_size_mappings.store_id
    // varchar(100) -> uuid (production: `store_id uuid NOT NULL`, from the
    // unmerged production-readiness-audit v30). Acts only on the exact fresh
    // column definition, and only if every value is a UUID; otherwise NOTICE.
    await client.query(`
      DO $$
      DECLARE
        t     text;
        bad   boolean;
        typ   text;
        nn    boolean;
        hasd  boolean;
      BEGIN
        FOREACH t IN ARRAY ARRAY['store_boosts', 'store_promotions', 'brand_size_mappings'] LOOP
          -- pg_attribute only. The information_schema column_default column
          -- calls pg_get_expr(), which locks the table (B6 Proof 8).
          SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef INTO typ, nn, hasd
            FROM pg_attribute a
           WHERE a.attrelid = to_regclass(format('public.%I', t)) AND a.attname = 'store_id' AND NOT a.attisdropped;
          IF typ = 'character varying(100)' AND nn AND NOT hasd THEN
            EXECUTE format(
              'SELECT EXISTS (SELECT 1 FROM public.%I WHERE store_id !~* %L)',
              t, '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ) INTO bad;
            IF bad THEN
              RAISE NOTICE 'v41: skipped %.store_id varchar->uuid: non-UUID values present', t;
            ELSE
              EXECUTE format('ALTER TABLE public.%I ALTER COLUMN store_id TYPE uuid USING store_id::uuid', t);
            END IF;
          ELSIF NOT (typ IS NOT DISTINCT FROM 'uuid' AND nn AND NOT hasd) THEN
            RAISE NOTICE 'v41: skipped %.store_id: neither the fresh nor the production column shape', t;
          END IF;
        END LOOP;
      END $$;
    `);

    // F1-F5: production-only foreign keys to stores(id), with production's
    // exact names and definitions. Added only when the table exists, no
    // constraint of that name exists, store_id is uuid, and no row would
    // violate it. An existing constraint of that name must have production's
    // definition (NO ACTION / NO ACTION / MATCH SIMPLE -> stores); otherwise NOTICE.
    await client.query(`
      DO $$
      DECLARE
        t       text;
        rel     regclass;
        orphans boolean;
      BEGIN
        FOREACH t IN ARRAY ARRAY['orders', 'store_boosts', 'store_promotions', 'brand_size_mappings', 'order_cancellation_store_shares'] LOOP
          rel := to_regclass(format('public.%I', t));
          IF rel IS NULL THEN
            RAISE NOTICE 'v41: skipped %_store_id_fkey: table public.% does not exist', t, t;
            CONTINUE;
          END IF;
          IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_store_id_fkey' AND conrelid = rel) THEN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint c
               WHERE c.conname = t || '_store_id_fkey' AND c.conrelid = rel AND c.contype = 'f'
                 AND c.confrelid = to_regclass('public.stores')
                 AND c.confdeltype = 'a' AND c.confupdtype = 'a' AND c.confmatchtype = 's'
                 AND NOT c.condeferrable AND c.convalidated
            ) THEN
              RAISE NOTICE 'v41: skipped %_store_id_fkey: exists but differs from production', t;
            END IF;
            CONTINUE;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = rel AND a.attname = 'store_id' AND NOT a.attisdropped
               AND a.atttypid = 'uuid'::regtype
          ) THEN
            RAISE NOTICE 'v41: skipped %_store_id_fkey: store_id is not uuid', t;
            CONTINUE;
          END IF;
          EXECUTE format(
            'SELECT EXISTS (SELECT 1 FROM public.%I x WHERE x.store_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.stores s WHERE s.id = x.store_id))',
            t
          ) INTO orphans;
          IF orphans THEN
            RAISE NOTICE 'v41: skipped %_store_id_fkey: rows reference no store', t;
          ELSE
            EXECUTE format(
              'ALTER TABLE ONLY public.%I ADD CONSTRAINT %I FOREIGN KEY (store_id) REFERENCES public.stores(id)',
              t, t || '_store_id_fkey'
            );
          END IF;
        END LOOP;
      END $$;
    `);

    // I1: production-only index, production's exact definition. Checks the
    // catalog first instead of CREATE INDEX IF NOT EXISTS, which takes a SHARE
    // lock on orders before it checks the name -- so when the index already
    // exists (production), orders is never locked. An existing relation of
    // that name that is not production's index raises a NOTICE.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = 'idx_orders_store_id'
        ) THEN
          CREATE INDEX idx_orders_store_id ON public.orders USING btree (store_id);
        ELSIF NOT EXISTS (
          SELECT 1 FROM pg_index i
            JOIN pg_class ic ON ic.oid = i.indexrelid
            JOIN pg_namespace n ON n.oid = ic.relnamespace
            JOIN pg_am am ON am.oid = ic.relam
           WHERE n.nspname = 'public' AND ic.relname = 'idx_orders_store_id'
             AND i.indrelid = to_regclass('public.orders')
             AND am.amname = 'btree' AND NOT i.indisunique
             AND i.indnatts = 1 AND i.indpred IS NULL AND i.indexprs IS NULL
             AND i.indkey[0] = (SELECT attnum FROM pg_attribute WHERE attrelid = to_regclass('public.orders') AND attname = 'store_id')
        ) THEN
          RAISE NOTICE 'v41: skipped idx_orders_store_id: a relation of that name exists but is not production''s index';
        END IF;
      END $$;
    `);

    // D1-D2: guarded DROP-AND-RECREATE. A fresh DB has these FKs with
    // ON DELETE CASCADE; production has no ON DELETE clause. Acts only when the
    // catalog proves the EXACT fresh definition (CASCADE on delete, NO ACTION
    // on update, MATCH SIMPLE, store_id -> stores.id, not deferrable,
    // validated); does nothing on production's definition; NOTICE for anything
    // else. Whether these SHOULD cascade is a separate product decision.
    await client.query(`
      DO $$
      DECLARE
        r      record;
        rel    regclass;
        dtype  "char";
        hit    boolean;  -- NOT "found": that name would shadow PL/pgSQL's FOUND
      BEGIN
        FOR r IN SELECT * FROM (VALUES
          ('store_users',   'store_users_store_id_fkey'),
          ('store_actions', 'store_actions_store_id_fkey')
        ) AS v(tbl, con) LOOP
          rel := to_regclass(format('public.%I', r.tbl));
          IF rel IS NULL THEN
            RAISE NOTICE 'v41: skipped %: table public.% does not exist', r.con, r.tbl;
            CONTINUE;
          END IF;
          SELECT c.confdeltype INTO dtype
            FROM pg_constraint c
           WHERE c.conname       = r.con
             AND c.conrelid      = rel
             AND c.contype       = 'f'
             AND c.confrelid     = to_regclass('public.stores')
             AND c.confupdtype   = 'a'
             AND c.confmatchtype = 's'
             AND NOT c.condeferrable
             AND c.convalidated
             AND c.conkey  = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = rel AND attname = 'store_id')]::int2[]
             AND c.confkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = to_regclass('public.stores') AND attname = 'id')]::int2[];
          hit := FOUND;
          IF hit AND dtype = 'c' THEN
            EXECUTE format('ALTER TABLE ONLY public.%I DROP CONSTRAINT %I', r.tbl, r.con);
            EXECUTE format('ALTER TABLE ONLY public.%I ADD CONSTRAINT %I FOREIGN KEY (store_id) REFERENCES public.stores(id)', r.tbl, r.con);
          ELSIF NOT (hit AND dtype = 'a') THEN
            RAISE NOTICE 'v41: skipped %: neither the fresh (CASCADE) nor the production definition', r.con;
          END IF;
        END LOOP;
      END $$;
    `);

    // S1: flash_inventory.store_id -> production's `uuid NOT NULL DEFAULT
    // '91fff27c-...'::uuid` (production-readiness-audit v34). v41's ONLY data
    // change: the seeded "Flash Closet" store row that default points at,
    // keyed on production's exact UUID. Values from
    // e022cfa:backend/src/db/migrate.js:1813-1820 (carried unchanged on
    // production-readiness-audit:migrate.js:1909-1916); status 'approved'
    // mirrors v36's backfill of every pre-onboarding store (migrate.js:2370).
    // Production already has the row (verified read-only, 2026-11-19), so the
    // IF NOT EXISTS read is all that runs there: an AccessShareLock on stores,
    // the one accepted exception to "no app-table locks on production".
    await client.query(`
      DO $$
      DECLARE
        typ   text;
        nn    boolean;
        hasd  boolean;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM public.stores WHERE id = '91fff27c-c2bb-4f06-8147-c72cb9f8db7a'::uuid) THEN
          INSERT INTO public.stores (id, name, address, lat, lng, service_area_bounds, is_active, status)
          VALUES ('91fff27c-c2bb-4f06-8147-c72cb9f8db7a'::uuid,
                  'Flash Closet',
                  '12B Mkele Street, Kwazakhele, 6205',
                  -33.8842210,
                  25.5853185,
                  '{"minLat": -34.03, "maxLat": -33.76, "minLng": 25.55, "maxLng": 25.68}'::jsonb,
                  true,
                  'approved');
        END IF;

        -- pg_attribute only (no pg_get_expr, so no lock on flash_inventory).
        -- The production shape is checked as "uuid, NOT NULL, has a default";
        -- the default's exact value is verified by the schema check's dump
        -- comparison (scripts/schema-baseline/schema_check.sh), not here.
        SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull, a.atthasdef INTO typ, nn, hasd
          FROM pg_attribute a
         WHERE a.attrelid = to_regclass('public.flash_inventory') AND a.attname = 'store_id' AND NOT a.attisdropped;
        IF typ = 'uuid' AND NOT nn AND NOT hasd THEN
          IF EXISTS (SELECT 1 FROM public.flash_inventory WHERE store_id IS NULL) THEN
            RAISE NOTICE 'v41: skipped flash_inventory.store_id SET DEFAULT/NOT NULL: NULL values present';
          ELSE
            ALTER TABLE public.flash_inventory ALTER COLUMN store_id SET DEFAULT '91fff27c-c2bb-4f06-8147-c72cb9f8db7a'::uuid;
            ALTER TABLE public.flash_inventory ALTER COLUMN store_id SET NOT NULL;
          END IF;
        ELSIF NOT (typ IS NOT DISTINCT FROM 'uuid' AND nn AND hasd) THEN
          RAISE NOTICE 'v41: skipped flash_inventory.store_id: neither the fresh nor the production column shape';
        END IF;
      END $$;
    `);

    await client.query('COMMIT');
    if (skips.length) {
      console.warn(`Flash database migration v41 completed WITH ${skips.length} SKIP(S) — this database still differs from production; see the warnings above and docs/SCHEMA_BASELINE.md`);
    } else {
      console.log('Flash database migration v41 completed: schema baseline (fresh DB brought to production definition; no-op on production)');
    }
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration v41 failed:', err.message);
    throw err;
  } finally {
    client.removeListener('notice', onNotice);
  }
}

// ─── v42: schema_migrations_ledger (L0.2, #71) ───────────────────────────────
// From v42 on, every schema change is a standalone file in ./migrations/,
// applied here for fresh/CI databases and, byte-for-byte the same, to
// production by the founder (scripts/prod-migrations/D-Apply.ps1). This
// function only runs that file; the SQL lives in the file, not here.
async function migrateV42(client) {
  const m = await applyMigrationFile(client, 'v42_schema_migrations_ledger.sql');
  console.log(`Flash database migration v42 completed: schema_migrations_ledger (file sha256 ${m.sha})`);
}

// ─── v43: RLS on every public table; revoke anon/authenticated (FI-081, #73) ─
// The SQL lives in ./migrations/v43_rls_public_lockdown.sql; on fresh/CI
// databases (no Supabase roles) only the RLS part applies.
async function migrateV43(client) {
  const m = await applyMigrationFile(client, 'v43_rls_public_lockdown.sql');
  console.log(`Flash database migration v43 completed: rls_public_lockdown (file sha256 ${m.sha})`);
}

// ─── v44: feature_switches (L0.5a, #84) ──────────────────────────────────────
// The kill-switch table; the SQL lives in ./migrations/v44_feature_switches.sql.
async function migrateV44(client) {
  const m = await applyMigrationFile(client, 'v44_feature_switches.sql');
  console.log(`Flash database migration v44 completed: feature_switches (file sha256 ${m.sha})`);
}

// ─── v45: admin TOTP (admin MFA, #91) ────────────────────────────────────────
// TOTP columns on admins + admin_mfa_recovery_codes; the SQL lives in
// ./migrations/v45_admin_totp.sql. The code that uses them is a later PR.
async function migrateV45(client) {
  const m = await applyMigrationFile(client, 'v45_admin_totp.sql');
  console.log(`Flash database migration v45 completed: admin_totp (file sha256 ${m.sha})`);
}

// PR G2 (#108): returns per the Terms, Part B. See the file's header.
async function migrateV46(client) {
  const m = await applyMigrationFile(client, 'v46_returns_policy.sql');
  console.log(`Flash database migration v46 completed: returns_policy (file sha256 ${m.sha})`);
}

// Cap drop: up to 5 ordered photos per product (flash_inventory.image_urls).
// See the file's header.
async function migrateV47(client) {
  const m = await applyMigrationFile(client, 'v47_product_photos.sql');
  console.log(`Flash database migration v47 completed: product_photos (file sha256 ${m.sha})`);
}

async function migrateV48(client) {
  const m = await applyMigrationFile(client, 'v48_driver_password_reset_tokens.sql');
  console.log(`Flash database migration v48 completed: driver_password_reset_tokens (file sha256 ${m.sha})`);
}

async function migrateV49(client) {
  const m = await applyMigrationFile(client, 'v49_product_coming_soon.sql');
  console.log(`Flash database migration v49 completed: product_coming_soon (file sha256 ${m.sha})`);
}

async function migrateV50(client) {
  const m = await applyMigrationFile(client, 'v50_feed_store_posts.sql');
  console.log(`Flash database migration v50 completed: feed_store_posts (file sha256 ${m.sha})`);
}

async function migrateV51(client) {
  const m = await applyMigrationFile(client, 'v51_alert_email_budget.sql');
  console.log(`Flash database migration v51 completed: alert_email_budget (file sha256 ${m.sha})`);
}

async function migrateV52(client) {
  const m = await applyMigrationFile(client, 'v52_wallet_test_data_correction.sql');
  console.log(`Flash database migration v52 completed: wallet_test_data_correction (file sha256 ${m.sha})`);
}

async function migrateV53(client) {
  const m = await applyMigrationFile(client, 'v53_daily_job_runs.sql');
  console.log(`Flash database migration v53 completed: daily_job_runs (file sha256 ${m.sha})`);
}

async function migrateV54(client) {
  const m = await applyMigrationFile(client, 'v54_partner_stores.sql');
  console.log(`Flash database migration v54 completed: partner_stores (file sha256 ${m.sha})`);
}

module.exports = { migrateV7, migrateV8, migrateV9, migrateV10, migrateV11, migrateV12, migrateV13, migrateV14, migrateV15, migrateV16, migrateV17, migrateV18, migrateV19, migrateV20, migrateV21, migrateV22, migrateV23, migrateV24, migrateV25, migrateV26, migrateV27, migrateV28, migrateV29, migrateV30, migrateV31, migrateV32, migrateV33, migrateV34, migrateV35, migrateV36, migrateV37, migrateV38, migrateV39, migrateV40, migrateV41, migrateV42, migrateV43, migrateV44, migrateV45, migrateV46, migrateV47, migrateV48, migrateV49, migrateV50, migrateV51, migrateV52, migrateV53, migrateV54 };
