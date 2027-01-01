// src/server.js
require("dotenv").config();
const cron = require("node-cron");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const helmet = require("helmet");
const pinoHttp = require("pino-http");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

// ADDED: Sentry error monitoring — previously the backend had zero crash reporting.
// Any unhandled error in production was invisible. Sentry captures all errors and
// sends alerts so issues are caught before customers complain.
const Sentry = require('@sentry/node');
if (process.env.SENTRY_DSN && process.env.NODE_ENV === 'production') {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV,
    tracesSampleRate: 0.1,
    sendDefaultPii: false,
    // Same standard as pino-http's redact list a few lines below (the C-1
    // fix) — this is the single place that owns what Sentry is allowed to
    // keep. Recursive, not just top-level of each object passed in —
    // caught during live verification that a single-level scrub misses a
    // sensitive key nested one level deeper (e.g. contexts.session.cookie),
    // silently letting it through.
    beforeSend(event) {
      const SENSITIVE_KEY = /^(authorization|cookie)$/i;
      const scrub = (obj, seen = new WeakSet()) => {
        if (!obj || typeof obj !== "object" || seen.has(obj)) return;
        seen.add(obj);
        for (const key of Object.keys(obj)) {
          if (SENSITIVE_KEY.test(key)) {
            delete obj[key];
          } else if (obj[key] && typeof obj[key] === "object") {
            scrub(obj[key], seen);
          }
        }
      };
      scrub(event.request);
      scrub(event.extra);
      return event;
    },
  });
}

const requiredEnv = ["DATABASE_URL", "JWT_SECRET"];
const missingEnv = requiredEnv.filter((name) => !process.env[name]);
if (missingEnv.length) {
  throw new Error(
    `[Config] Missing required environment variable(s): ${missingEnv.join(", ")}`,
  );
}

const pool = require("./config/database");
const logger = require("./config/logger");
const { errorHandler, notFound } = require("./middleware/errorHandler");
const {
  limiter,
  emailActionIpLimiter,
} = require("./middleware/rateLimiter");
const { corsMiddleware } = require("./middleware/cors");
const setupSocket = require("./socket/socketServer");
const {
  reconcilePendingPayments,
  cancelStalePendingPayments,
  reconcileCancelledOrderPayments,
  reconcileStuckRefunds,
  reconcileMissingRefunds,
  reconcileStrayRefunds,
} = require("./services/paymentReconciliationJob");

// Import routes
const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const driverRoutes = require("./routes/driverRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const trackingRoutes = require("./routes/trackingRoutes");
const adminRoutes = require("./routes/adminRoutes");
// Store Admin Portal (flash-store-portal). All namespaced under their own
// /api/store* prefixes and behind STORE_JWT_SECRET, so they add surface area
// without touching any existing user/driver/admin route.
const storeAuthRoutes = require("./routes/storeAuthRoutes");
const storeOrderRoutes = require("./routes/storeOrderRoutes");
const storeInventoryRoutes = require("./routes/storeInventoryRoutes");
const storeFeedRoutes = require("./routes/storeFeedRoutes");
const storeStaffRoutes = require("./routes/storeStaffRoutes");
const storeAnalyticsRoutes = require("./routes/storeAnalyticsRoutes");
const storePayoutRoutes = require("./routes/storePayoutRoutes");
const storefrontRoutes = require("./routes/storefrontRoutes");
const storeOnboardingRoutes = require("./routes/storeOnboardingRoutes");
const storeProfileRoutes = require("./routes/storeProfileRoutes");
const storeAgreementRoutes = require("./routes/storeAgreementRoutes");
const webhookRoutes = require("./routes/webhookRoutes");
const subscriptionRoutes = require("./routes/subscriptionRoutes");
const sizingRoutes = require("./routes/sizingRoutes");
const feedRoutes = require("./routes/feedRoutes");
const boostRoutes = require("./routes/boostRoutes");
const trendsRoutes = require("./routes/trendsRoutes");
const returnsRoutes = require("./routes/returnRoutes");
const fleetRoutes = require("./routes/fleetRoutes");
const inventoryRoutes = require("./routes/inventoryRoutes");
const messagesRoutes = require("./routes/messageRoutes");
const trustedDriverRoutes = require("./routes/trustedDriverRoutes");
const sosRoutes = require("./routes/sosRoutes");
const marketingRoutes = require("./routes/marketingRoutes");
const statusRoutes = require("./routes/statusRoutes");
const { createHealthRouter } = require("./routes/healthRoutes");
const { createPaymentReturnRouter } = require("./routes/paymentReturnRoutes");
const { createEmailLinkPagesRouter } = require("./routes/emailLinkPages");
const { redactRequestForLog } = require("./utils/redactUrl");
const { stripOrderSecretsMiddleware } = require("./middleware/stripOrderSecrets");
const { realClientIp } = require("./middleware/clientIp");
const { createCronRunner, dailySast } = require("./jobs/cronRunner");
const { checkStoreGates } = require("./jobs/storeGateWatchJob");

// L0.3 (#75) / FI-014: one runner per process. Cron jobs are registered only
// by startServer() (createApp({ withCronJobs: true })), at most once; every
// run logs start/finish and never overlaps itself. See src/jobs/cronRunner.js.
const cronRunner = createCronRunner({ cron, log: logger });

// options.withCronJobs: register the cron jobs (only startServer() does).
// Tests and other importers get the app without any scheduled job (FI-014).
function createApp({ withCronJobs = false } = {}) {
  const app = express();
  // Trust reverse proxy headers in production deployments (Render/Railway/Nginx).
  if (process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
  }

  // Admin hardening A0 (#87): req.ip = the real client (CF-Connecting-IP on
  // Render), before anything reads it -- every rate limiter keys on req.ip.
  // With `trust proxy 1` alone it was a Render-internal proxy address.
  // See src/middleware/clientIp.js for which header is trusted and why.
  app.use(realClientIp);

  const server = http.createServer(app);

  // Socket.IO CORS: in production, restrict to known app URLs.
  // Mobile apps (Expo Go / native) don't send an Origin header so they always pass through.
  // The wildcard is only dangerous for browser-based attackers, not mobile clients.
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
    : ['https://flash-app-hplc.onrender.com'];

  const io = new Server(server, {
    cors: {
      origin: process.env.NODE_ENV === 'production'
        ? (origin, cb) => {
            // Mobile apps send no origin — always allow
            if (!origin) return cb(null, true);
            if (allowedOrigins.includes(origin)) return cb(null, true);
            cb(new Error(`Socket CORS blocked: ${origin}`));
          }
        : '*',
      methods: ['GET', 'POST'],
    },
    maxHttpBufferSize: 1e6,
    perMessageDeflate: false,
    pingTimeout:  60000,
    pingInterval: 25000,
  });

  app.set("io", io);

// Security middleware
  app.use(helmet());
  app.use(corsMiddleware);

// Minimal standalone admin page (login + pending-returns queue + approve/
// reject/finalize) — there is no admin dashboard/app anywhere else in this
// codebase. A static page served same-origin so it works cleanly under
// helmet's default CSP (script-src 'self') with no inline scripts and no
// CSP relaxation needed; it calls the existing /api/admin and /api/returns
// endpoints directly via fetch().
  app.use("/admin", express.static(path.join(__dirname, "..", "public", "admin")));

// Webhook routes: each route applies its own body parser (raw for Paystack,
// JSON for Payflex) so we mount the router directly without global raw parsing.
  app.use("/api/webhooks", webhookRoutes);

// Admin panel (AdminJS) mount point — same reason as webhooks immediately
// above: AdminJS's own login form uses express-formidable to read the raw
// request body itself, which fails once the global express.json() below has
// already consumed it (confirmed live: "You probably used old body-parser
// middleware, which is not compatible with @adminjs/express" — AdminJS's own
// error message for exactly this ordering mistake). Registered as an empty
// placeholder router here, before the global body parser AND before
// notFound/errorHandler; routes added to this same router object later
// (once startServer()'s async mountAdminPanel() finishes) are reachable
// immediately, since Express resolves a mounted router's contents at
// request time, not at mount time — this doesn't require createApp()
// itself to become async. Anything hitting /admin-panel before that
// finishes (or in a test/mock-server context that never calls
// mountAdminPanel at all) correctly falls through to notFound, same as today.
  const adminPanelRouter = express.Router();
  app.locals.adminPanelRouter = adminPanelRouter;
  app.use("/admin-panel", adminPanelRouter);

// Body parsing
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: true }));

// Step 1 (#102), audit P0-5: no JSON response ever carries the customer's
// delivery code inside an order (middleware/stripOrderSecrets.js).
  app.use(stripOrderSecretsMiddleware);

// Health checks (L0.4, #82): GET /health (liveness, no database) and the
// token-protected GET /health/db. Mounted BEFORE the request logger, so the
// keep-awake pings add no log noise and the X-Health-Token header can never
// be logged. See src/routes/healthRoutes.js.
  app.use(createHealthRouter({ pool }));

// Step 1 (#102), FI-119: the static page Paystack returns the customer's
// browser to after paying. See src/routes/paymentReturnRoutes.js.
  app.use(createPaymentReturnRouter());

// Logging — structured JSON, with a request ID (req.id) attached to every
// log line for a given request, including anything logged via req.log
// inside a route handler. Replaces morgan's plain-text access log.
  app.use(pinoHttp({
    // Link tokens in URLs (e.g. /reset-password?token=…) are replaced before
    // the request line is logged (utils/redactUrl.js).
    serializers: { req: redactRequestForLog },
    logger,
    redact: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-health-token"]'],
  }));

// Rate limiting
  app.use("/api/", limiter);
  // C1: the /api/auth/* limits are set per route in authRoutes.js (sign-in
  // per account and per IP, email-sending per IP and per email; refresh,
  // logout and accept-terms have none). There is no longer one shared
  // 10-per-15-minutes counter for all of /api/auth/.
  // orderLimiter (order-creation-specific, 5/min) is applied directly on
  // POST /api/orders in orderRoutes.js, not here -- see that file's comment.

// The pages the verification and password-reset email buttons open:
// GET/POST /verify-email and /reset-password (src/routes/emailLinkPages.js).
// Mounted after the request logger (tokens are redacted there) and the body
// parser (the pages are plain HTML forms). The POSTs use the email-action
// limiter (20 per 15 minutes per IP, C1); the GETs use the general API
// limiter (C1b: per IP, 600 per 15 minutes, as these requests carry no token).
  app.use(createEmailLinkPagesRouter({ authLimiter: emailActionIpLimiter, generalLimiter: limiter }));

// Routes
  app.use("/api/auth", authRoutes);
  app.use("/api/users", userRoutes);
  app.use("/api/drivers", driverRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/payments", paymentRoutes);
  app.use("/api/tracking", trackingRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api/stores", storefrontRoutes);
  app.use("/api/store-onboarding", storeOnboardingRoutes);
  app.use("/api/store-auth", storeAuthRoutes);
  app.use("/api/store-orders", storeOrderRoutes);
  app.use("/api/store-inventory", storeInventoryRoutes);
  // Partner stores Stage 0 PR 5 (FI-321): the shop's own profile --
  // pickup pin, address, logo, cover photo, description. Owner-only.
  app.use("/api/store-profile", storeProfileRoutes);
  // Feed phase 1 (PR 2): a store's own Feed posts. Owner and store_manager.
  app.use("/api/store-feed", storeFeedRoutes);
  app.use("/api/store-staff", storeStaffRoutes);
  app.use("/api/store-analytics", storeAnalyticsRoutes);
  // Phase 2a — store payout destination. Owner-only; the router applies its
  // own auth chain, same as the other store-scoped routers.
  // Partner stores Stage 0 PR 6: "Get paid" -- the store's own Paystack
  // subaccount, so its share settles straight to its own bank. Replaces
  // /api/store-banking (a transfer recipient was the wrong shape: it is
  // somewhere Flash SENDS money from its own balance). The whole router is
  // behind the partner_stores switch, which is off.
  app.use("/api/store-payout", storePayoutRoutes);
  // Partner stores Stage 0 PR 8: the partner-store agreement, and the
  // five-gate checklist that answers "why isn't my shop live yet". Owner-only.
  // Deliberately NOT behind partner_stores, unlike /api/store-payout above:
  // accepting the agreement creates nothing at a payment provider, and it is
  // itself one of the gates the switch's own customer filter asks for, so
  // gating it on the switch would make that gate unsatisfiable.
  app.use("/api/store-agreement", storeAgreementRoutes);
  app.use("/api/subscriptions", subscriptionRoutes);
  app.use("/api/sizing", sizingRoutes);
  app.use("/api/feed", feedRoutes);
  app.use("/api/boost", boostRoutes);
  app.use("/api/trends", trendsRoutes);
  app.use("/api/returns", returnsRoutes);
  app.use("/api/fleet", fleetRoutes);
  app.use("/api/inventory", inventoryRoutes);
  app.use("/api/messages", messagesRoutes);
  app.use("/api/trusted-drivers", trustedDriverRoutes);
  app.use("/api/sos", sosRoutes);
  // Kill-switch status (L0.5b, #98): public, cached, no secrets.
  app.use("/api/status", statusRoutes);
// Public marketing-site forms (waitlist, contact, driver/seller applications)
// — no auth, same as flash-website-rebuild's original standalone backend;
// mounted at /api directly since the frontend already calls /api/waitlist,
// /api/contact, /api/applications/driver, /api/applications/seller.
  app.use("/api", marketingRoutes);

  // Operating hours status — used by both apps to show open/closed banner
  app.get("/api/status/hours", (req, res) => {
    const { isWithinOperatingHours, getNextOpenTime } = require('./services/operatingHoursService');
    const open = isWithinOperatingHours();
    res.json({
      open,
      openHour: '07:00',
      closeHour: '19:00',
      timezone: 'SAST (UTC+2)',
      nextOpenAt: open ? null : getNextOpenTime().toISOString(),
      message: open
        ? 'Flash is open for deliveries'
        : 'Flash is closed. Orders placed now will be delivered from 07:00.',
    });
  });

// 404 and error handlers
  app.use(notFound);
  app.use(errorHandler);

// Setup Socket.IO
  setupSocket(io);


// Capture io for use in crons — avoids referencing 'runtime' before assignment
let _io = io;

    // ADDED: Redis adapter for Socket.IO — activates when REDIS_URL is set
    // WHY: Without Redis, running two backend instances causes socket events (driver
    // location, order updates) to only reach users connected to the same instance.
    // Redis makes socket events broadcast across all instances.
    if (process.env.REDIS_URL && process.env.REDIS_URL !== 'disabled') {
      const { createAdapter } = require('@socket.io/redis-adapter');
      const { createClient } = require('redis');
      (async () => {
        try {
          const pubClient = createClient({ url: process.env.REDIS_URL });
          const subClient = pubClient.duplicate();
          await Promise.all([pubClient.connect(), subClient.connect()]);
          io.adapter(createAdapter(pubClient, subClient));
          console.log('[Redis]  Socket.IO Redis adapter connected');
        } catch (redisErr) {
          console.warn('[Redis]   Redis unavailable — running single-instance mode:', redisErr.message);
        }
      })();
    }

// Cron jobs. Only registered when asked, once per process (FI-014); see
// cronRunner. Daily jobs run inside the 06:45-19:45 SAST awake window
// (founder launch decision 7) and catch up on startup if their slot passed.
  const job = withCronJobs ? cronRunner.claimScheduler() : () => {};

  job("prune-driver-locations", dailySast("06:50"), async () => {
    try {
      const r = await pool.query(
        `DELETE FROM driver_locations WHERE recorded_at < NOW() - INTERVAL '30 days'`,
      );
      console.log(`[Cron] Pruned ${r.rowCount} old driver_locations rows`);
    } catch (e) {
      console.warn("[Cron] location cleanup error:", e.message);
    }
  });

  job("prune-browsing-events", dailySast("06:52"), async () => {
    try {
      const r = await pool.query(
        `DELETE FROM browsing_events WHERE created_at < NOW() - INTERVAL '60 days'`,
      );
      console.log(`[Cron] Pruned ${r.rowCount} old browsing_events rows`);
    } catch (e) {
      console.warn("[Cron] browsing cleanup error:", e.message);
    }
  });

  job("payment-reconciliation", "*/5 * * * *", async () => {
    try {
      await reconcilePendingPayments(io);
    } catch (e) {
      console.warn("[Cron] payment reconciliation error:", e.message);
    }
    try {
      await reconcileStuckRefunds();
    } catch (e) {
      console.warn("[Cron] stuck refund reconciliation error:", e.message);
    }
    try {
      await reconcileMissingRefunds(io);
    } catch (e) {
      console.warn("[Cron] missing refund reconciliation error:", e.message);
    }
    // Step 1 (#102): unpaid card orders with a definite "not paid" answer
    // from Paystack are cancelled (restocked once); stray charges whose
    // automatic refund didn't go through are retried (capped).
    try {
      await cancelStalePendingPayments(io);
    } catch (e) {
      console.warn("[Cron] stale payment cancellation error:", e.message);
    }
    try {
      await reconcileStrayRefunds();
    } catch (e) {
      console.warn("[Cron] stray refund reconciliation error:", e.message);
    }
  });

  // PUSH RECEIPTS (G-C / G6, decision E4): every 5 minutes, read Expo's
  // receipts for tickets at least 15 minutes old (Expo's advice; receipts
  // are kept 24 h). DeviceNotRegistered removes the token; other errors go
  // to Sentry with codes and counts only. Tickets are kept in this
  // process's memory (services/pushReceipts.js), so a restart skips the
  // receipts of the last ~15 minutes of sends.
  job("push-receipts", "*/5 * * * *", async () => {
    try {
      const { checkReceipts } = require("./services/pushReceipts");
      const counts = await checkReceipts();
      if (counts.checked || counts.requestFailures || counts.expired) {
        console.log(`[Cron] Push receipts: ${JSON.stringify(counts)}`);
      }
    } catch (e) {
      console.warn("[Cron] push receipts error:", e.message);
    }
  });

  // CANCELLED-ORDER PAYMENT SAFETY NET: every 5 minutes, as its own job
  // (FI-187 follow-up). A payment on an already-cancelled order whose webhook
  // was lost is recorded as stray and refunded (48-hour lookback). Separate
  // from payment-reconciliation so its Paystack calls never delay the
  // pending-payment and refund checks; the cron runner never lets a job
  // overlap itself (a tick while the previous run is going is skipped).
  // PARTNER-STORE GATE WATCH (Stage 0 PR 8): hourly. A shop Flash signed off
  // that has stopped meeting a gate is already HIDDEN from customers by the
  // filter in services/partnerStores.js -- that is the safe failure, and the
  // founder's decision (2026-12-28, option (a)). But it is a SILENT one: the
  // owner sees no orders and nobody at Flash knows why. This notices and
  // alerts, once a day per store per set of reasons. It returns immediately
  // while partner_stores is off, which it is.
  job("store-gate-watch", "0 * * * *", async () => {
    try {
      const r = await checkStoreGates();
      if (r.alerted.length) {
        console.warn(`[Cron] store-gate-watch: ${r.alerted.length} of ${r.checked} live shops are hidden`);
      }
    } catch (e) {
      console.warn("[Cron] store gate watch error:", e.message);
    }
  });

  job("cancelled-order-payments", "*/5 * * * *", async () => {
    try {
      await reconcileCancelledOrderPayments();
    } catch (e) {
      console.warn("[Cron] cancelled-order payment check error:", e.message);
    }
  });

/*cron.schedule('0 3 * * *', async () => {
  try {
    await pool.query(`
      DELETE FROM revoked_tokens
      WHERE expires_at < NOW()
    `);

    console.log(
      '[CRON] Cleaned expired revoked tokens'
    );
  } catch (err) {
    console.error(
      '[CRON] Failed revoked token cleanup:',
      err.message
    );
  }
});
*/
  

  
 // Daily at 06:54 SAST (was 01:30 UTC = 03:30 SAST, outside the awake window):
// purge expired tokens. Without this, refresh_tokens and revoked_tokens grow
// forever and slow auth queries.
job("purge-expired-tokens", dailySast("06:54"), async () => {
  try {
    const r1 = await pool.query('DELETE FROM refresh_tokens WHERE expires_at < NOW()');
    const r2 = await pool.query('DELETE FROM revoked_tokens WHERE expires_at < NOW()');
    console.log(`[TokenCleanup] Deleted ${r1.rowCount} refresh + ${r2.rowCount} revoked tokens`);
  } catch (e) {
    console.warn('[TokenCleanup] Error:', e.message);
  }
}); 



  // OPERATING HOURS: Every day at 07:00 SAST, release all orders
  // that were placed overnight and are waiting in 'scheduled_for_morning'.
  // These are converted to 'pending_store_acceptance', not directly to
  // 'waiting_for_driver' -- an order placed overnight still needs the same
  // real store accept/reject gate once the store opens
  // (docs/audits/FLASH_STORE_ADMIN_DESIGN.md §0), not a free pass into
  // driver matching just because of when it was placed.
  // Startup catch-up only during operating hours (07:00-19:00 SAST), so a
  // restart can never release overnight orders before the store opens.
  job("morning-release", dailySast("07:00", {
    catchUpIf: (now) => require('./services/operatingHoursService').isWithinOperatingHours(now),
  }), async () => {
    try {
      const { updateOrderStatus, notifyAdminNewOrderPendingAcceptance } = require('./services/orderStateMachineService');
      const scheduledOrders = await pool.query(
        `SELECT id, user_id FROM orders
         WHERE status = 'scheduled_for_morning'
           AND (scheduled_for IS NULL OR scheduled_for <= NOW())`
      );
      for (const order of scheduledOrders.rows) {
        try {
          const released = await updateOrderStatus(order.id, 'pending_store_acceptance', {
            actorId: 'system',
            actorRole: 'system',
            io: _io,
          });
          // FI-313: this was the ONE path into pending_store_acceptance that
          // raised no admin alert at all -- the card, cash and both recovery
          // paths all call this, only the overnight release did not, and an
          // overnight order is the likeliest of all to be missed. The store's
          // own email fires from updateOrderStatus's post-COMMIT hook (no
          // externalClient here), so only the admin side was missing.
          notifyAdminNewOrderPendingAcceptance(released, _io);
          if (_io) {
            _io.to(`user:${order.user_id}`).emit('order_update', {
              orderId: order.id,
              status: 'pending_store_acceptance',
              message: 'Good morning! Flash is now open. Your order is being reviewed by the store.',
            });
          }
          console.log(`[OperatingHours] Released scheduled order ${order.id} for store acceptance`);
        } catch (e) {
          console.warn(`[OperatingHours] Failed to release order ${order.id}:`, e.message);
        }
      }
      console.log(`[OperatingHours] Released ${scheduledOrders.rows.length} scheduled orders at open`);
    } catch (e) {
      console.warn('[OperatingHours] Morning release cron error:', e.message);
    }
  });
  // WHY: Drivers can accept an order and go offline with no consequence. Orders would
  // stay stuck in driver_assigned forever with no customer alert and no resolution.
  job("reassign-stuck-assigned-orders", "*/10 * * * *", async () => {
    try {
      // Find orders stuck in driver_assigned or driver_arrived_store for more than 45 minutes
      const stuckOrders = await pool.query(`
        SELECT o.id, o.order_number, o.driver_id, o.user_id, o.delivery_mode, o.status,
               o.driver_payout, o.delivery_fee,
               d.push_token as driver_push_token
        FROM orders o
        LEFT JOIN drivers d ON d.id = o.driver_id
        WHERE o.status IN ('driver_assigned', 'driver_arrived_store')
          AND o.updated_at < NOW() - INTERVAL '45 minutes'
          AND o.driver_id IS NOT NULL
      `);

      const { requeueOrderForDriverSearch, offerRequeuedOrder, releaseOrderRooms } = require('./services/orderStateMachineService');
      const DriverWallet = require('./models/DriverWallet');
      const ioInstance = _io;

      for (const order of stuckOrders.rows) {
        try {
          // Requeue and the driver's pending-wallet reversal now share one
          // transaction (same externalClient pattern as
          // orderController.cancelOrder / driverController.cancelAssignedOrder)
          // — previously these were two separate transactions, so a crash
          // between them could reverse the driver's pending payout while the
          // order stayed assigned to a driver who just timed out, or requeue
          // the order while leaving pending_balance permanently uncorrected.
          const payout = parseFloat(order.driver_payout || order.delivery_fee || 0);
          let requeued = null;
          const client = await pool.connect();
          try {
            await client.query('BEGIN');

            // Re-queue through the state machine FIRST: this takes a row lock
            // and re-validates the order is still driver_assigned/driver_arrived_store,
            // so a driver's in-flight status update (e.g. just tapped "Picked Up")
            // can't be clobbered by this cron. If the order has already moved
            // on, this throws and the whole transaction rolls back below — no
            // penalty, no wallet change — because the driver did not actually
            // go unavailable.
            requeued = await requeueOrderForDriverSearch(
              order.id,
              { actorId: 'system', actorRole: 'system' },
              client,
            );

            if (payout > 0) {
              await DriverWallet.reversePending(
                client, order.driver_id, payout, order.id, 'driver_timeout_reassigned',
              );
            }

            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK');
            throw err;
          } finally {
            client.release();
          }

          // FI-329 / FI-335 — the order is no longer this driver's, so they
          // leave its rooms and the socket layer's order-access cache entry
          // for this order is dropped. requeueOrderForDriverSearch ran on our
          // own client, so this side effect is ours, and it fires only after
          // the COMMIT above.
          releaseOrderRooms(ioInstance, order.id, requeued?.previous_driver_id || order.driver_id);

          // Penalise the driver — increment cancel count
          await pool.query(
            // FI-262: no updated_at here. updated_at is the "heard from this
            // driver" signal, and this cron acting on a silent driver is not
            // a sign of life (it would put them back into matching).
            `UPDATE drivers SET cancel_count = COALESCE(cancel_count, 0) + 1 WHERE id = $1`,
            [order.driver_id]
          );

          // Auto-suspend driver if cancel count reaches 5
          const driverCheck = await pool.query(
            `SELECT cancel_count FROM drivers WHERE id = $1`, [order.driver_id]
          );
          if ((driverCheck.rows[0]?.cancel_count || 0) >= 5) {
            await pool.query(
              `UPDATE drivers SET is_online = false, status = 'suspended', updated_at = NOW() WHERE id = $1`,
              [order.driver_id]
            );
            console.warn(`[Cron] Driver ${order.driver_id} auto-suspended after 5 cancellations`);

            // §2.4 audit — previously only a console.warn, leaving no
            // admin-visible record of why/when a system auto-suspension
            // happened. An admin looking at a suspended driver's own detail
            // page (which already sums driver_penalties for that driver,
            // adminPanel.js) had no way to see this without digging through
            // server logs — real friction for dispute resolution ("why was
            // I suspended?"). amount=0 since this isn't a financial penalty,
            // just a real, dated, reasoned row. Best-effort and isolated in
            // its own catch — this is a record of an action that already
            // happened; a failure to write it must never block the customer
            // notification/reassignment steps still to come below.
            try {
              await pool.query(
                `INSERT INTO driver_penalties (driver_id, order_id, amount, reason, status)
                 VALUES ($1, $2, 0, $3, 'applied')`,
                [
                  order.driver_id,
                  order.id,
                  `Auto-suspended by system: cancel_count reached ${driverCheck.rows[0].cancel_count} after order ${order.id} was stuck in ${order.status} for over 45 minutes.`,
                ],
              );
            } catch (penaltyErr) {
              console.warn(`[Cron] Failed to record auto-suspension penalty row for driver ${order.driver_id}:`, penaltyErr.message);
            }

            // Stage A PR 2: this alerted nobody (FI-346). At most once per
            // driver -- the UPDATE above sets status = 'suspended', and a
            // suspended driver cannot accept an order, so they cannot reach
            // this cron again. No name, no phone: the driver id and the
            // count are what an admin needs to find them in the panel.
            require('./services/alertService').raise({
              event: 'driver_suspended',
              lines: [
                `Driver: ${order.driver_id}`,
                `Cancellations: ${driverCheck.rows[0].cancel_count}`,
                `Order that triggered it: ${order.order_number || order.id}`,
                'Auto-suspended after 5 cancellations. They are offline and cannot accept orders until an admin reinstates them in the admin panel.',
              ],
            }).catch((alertErr) => console.warn('[Cron] Driver-suspended alert rejected:', alertErr.message));
          }

          // Notify user with a friendlier message than the generic order_update.
          // Side effects here only fire after the transaction above has
          // committed (its own COMMIT/ROLLBACK already resolved above).
          if (ioInstance) {
            ioInstance.to(`user:${order.user_id}`).emit('order_update', {
              orderId: order.id,
              status: 'waiting_for_driver',
              message: 'Your driver became unavailable. Finding a new driver now.',
            });
          }

          // Offer it to drivers again: socket, auto-match (fleet orders),
          // and a push when nobody was auto-assigned (G-C finding #6b:
          // before, only auto-match ran, with no socket event and no push).
          await offerRequeuedOrder(requeued || order, ioInstance).catch(() => null);

          console.log(`[Cron] Auto-reassigned stuck order ${order.id} from driver ${order.driver_id}`);

          // Stage A PR 2: this alerted nobody (FI-346). At most once per
          // order per stall -- the query above selects only
          // driver_assigned/driver_arrived_store and the order has just been
          // requeued to waiting_for_driver, so the same stall cannot be
          // picked up twice. Not awaited, with a .catch net: an alert must
          // never stall the loop or the next cron run.
          require('./services/alertService').raise({
            event: 'driver_reassigned',
            lines: [
              `Order: ${order.order_number || order.id}`,
              `Driver it was taken from: ${order.driver_id}`,
              `It was stuck in: ${order.status}`,
              'No movement for over 45 minutes, so the order was offered to other drivers again and the driver\'s cancellation count went up.',
            ],
          }).catch((alertErr) => console.warn('[Cron] Driver-reassigned alert rejected:', alertErr.message));
        } catch (orderErr) {
          console.warn(`[Cron] Failed to reassign order ${order.id}:`, orderErr.message);
        }
      }
    } catch (e) {
      console.warn('[Cron] Stuck order detection error:', e.message);
    }
  });

  // DRIVER-CONNECTION-LOST DETECTION: Runs every 10 minutes
  // WHY (critical-flow/edge-case audit §2.2): the reassignment cron above
  // only covers driver_assigned/driver_arrived_store (pre-pickup) — once
  // picked_up, the physical item is with that specific driver, so
  // auto-reassigning the order doesn't make physical sense, and nothing
  // detects the driver going silent (phone dies, loses connectivity)
  // either way. Same flag-for-review mechanism as the stuck-at-delivered
  // cron below (idempotent, admin-panel visible, live fleet_alert) — a
  // distinct column since this is a distinct root cause. 25 minutes is
  // well past normal ping cadence (~15s per CLAUDE.md) and comfortably
  // inside the same order of magnitude as the pre-pickup cron's 45-minute
  // window, without waiting that long on an order already in progress.
  job("flag-driver-connection-lost", "*/10 * * * *", async () => {
    // F1: one "silent" cutoff, shared with auto-match and the offer push.
    const { DRIVER_SILENT_MINUTES, remindSilentDrivers } = require('./services/driverAvailability');
    try {
      const staleActive = await pool.query(`
        SELECT o.id, o.order_number, o.driver_id, o.status
        FROM orders o
        JOIN drivers d ON d.id = o.driver_id
        WHERE o.status IN ('picked_up', 'in_transit')
          AND d.updated_at < NOW() - make_interval(mins => $1)
          AND o.driver_connection_flagged_at IS NULL
      `, [DRIVER_SILENT_MINUTES]);

      for (const order of staleActive.rows) {
        await pool.query(
          `UPDATE orders SET driver_connection_flagged_at = NOW() WHERE id = $1`,
          [order.id],
        );
        console.warn(`[Cron] Order ${order.id} (${order.order_number}) — driver ${order.driver_id} hasn't sent a location update in over ${DRIVER_SILENT_MINUTES} minutes while ${order.status}. Flagged for admin review.`);
        // FI-345: nothing is connected to the 'admin' socket room, so this
        // emit reaches nobody. Left in place deliberately; the alert below is
        // the real channel.
        if (_io) {
          _io.to('admin').emit('fleet_alert', {
            type: 'driver_connection_lost',
            orderId: order.id,
            orderNumber: order.order_number,
            message: `Order ${order.order_number}'s driver hasn't sent a location update in over ${DRIVER_SILENT_MINUTES} minutes while the order is ${order.status} — their connection may be lost.`,
          });
        }
        // FI-029 (#58): nothing listens on the 'admin' socket room; email is
        // the alert channel. Sent once per order (the flag above). Not
        // awaited (review of #110), so a slow mail provider never delays the
        // next order's flag; failures are logged.
        //
        // Stage A PR 2: this goes through alertService.raise() now instead of
        // calling the email sender directly, so Stage B can add WhatsApp here
        // without touching this cron. Same wording, same recipients -- raise()
        // hands off to the same sendAdminAlertEmail.
        try {
          const orderRef = order.id;
          require('./services/alertService').raise({
            event: 'driver_connection_lost',
            title: `driver connection lost on order ${order.order_number}`,
            lines: [
              `Order: ${order.order_number} (${order.id})`,
              `Status: ${order.status}`,
              `Driver: ${order.driver_id}`,
              `No location update from the driver for over ${DRIVER_SILENT_MINUTES} minutes while the order is with them. Contact the driver and the customer.`,
            ],
          }).catch((alertErr) => {
            console.warn(`[Cron] Could not raise the driver-connection alert for order ${orderRef}:`, alertErr.message);
          });
        } catch (alertErr) {
          console.warn(`[Cron] Could not raise the driver-connection alert for order ${order.id}:`, alertErr.message);
        }
      }
    } catch (e) {
      console.warn('[Cron] Driver-connection staleness detection error:', e.message);
    }

    // FI-262 (F2): ask online, idle drivers who have gone silent to open
    // Flash, once per silent spell, only while Flash is open for orders.
    // Its own try, so a failure here never hides the flagging above.
    try {
      const { reminded } = await remindSilentDrivers();
      if (reminded) console.log(`[Cron] Reminded ${reminded} silent online driver(s) to open Flash.`);
    } catch (e) {
      console.warn('[Cron] Silent-driver reminder error:', e.message);
    }
  });

  // STUCK-AT-DELIVERED DETECTION: Runs every 30 minutes
  // WHY (critical-flow/edge-case audit §2.1): the delivered->completed
  // transition requires a real OTP only the customer's own app can
  // retrieve (paymentController.confirmCashReceived verifies it
  // unconditionally, for both cash and card orders — confirmed live). If a
  // customer is genuinely unreachable specifically at the moment of
  // delivery and never reconnects, the order is stuck at 'delivered'
  // forever — no other timeout covers this (the cron above only covers
  // pre-pickup states), and the driver's payout for that delivery stays
  // pending indefinitely as a direct consequence (release is gated on
  // reaching 'completed'). This never auto-completes anything — it only
  // flags the order once, idempotently, mirroring the SOS-alert live-
  // notification pattern (io.to('admin').emit('fleet_alert', ...)) for
  // anyone with the panel open right now, plus a persistent, visible
  // column (orders.stuck_delivery_flagged_at) for anyone who isn't.
  job("flag-stuck-delivered", "*/30 * * * *", async () => {
    try {
      const stuckDelivered = await pool.query(`
        SELECT id, order_number, driver_id
        FROM orders
        WHERE status = 'delivered'
          AND delivered_at < NOW() - INTERVAL '2 hours'
          AND stuck_delivery_flagged_at IS NULL
      `);

      for (const order of stuckDelivered.rows) {
        await pool.query(
          `UPDATE orders SET stuck_delivery_flagged_at = NOW() WHERE id = $1`,
          [order.id],
        );
        console.warn(`[Cron] Order ${order.id} (${order.order_number}) stuck at 'delivered' for over 2 hours — driver ${order.driver_id}'s payout is pending until resolved. Flagged for admin review.`);
        // FI-345: nothing is connected to the 'admin' socket room (the admin
        // panel has no socket client), so this emit reaches nobody. Left in
        // place deliberately -- removing it is a separate decision about the
        // panel's future -- with the alert below as the real channel.
        if (_io) {
          _io.to('admin').emit('fleet_alert', {
            type: 'stuck_delivery',
            orderId: order.id,
            orderNumber: order.order_number,
            message: `Order ${order.order_number} has been stuck at 'delivered' for over 2 hours — the customer may be unreachable to confirm delivery. The driver's payout is pending until this is resolved.`,
          });
        }

        // Stage A PR 2: until now the dead socket room was the ONLY
        // notification (FI-346). At most once per order: the UPDATE above
        // sets stuck_delivery_flagged_at and the query requires it to be
        // NULL. No customer, no address, no phone.
        require('./services/alertService').raise({
          event: 'order_stuck_delivered',
          lines: [
            `Order: ${order.order_number || order.id}`,
            `Driver: ${order.driver_id}`,
            "Stuck at 'delivered' for over 2 hours: the customer has not confirmed delivery. The driver's payout stays pending until this is resolved in the admin panel.",
          ],
        }).catch((alertErr) => console.warn('[Cron] Stuck-delivered alert rejected:', alertErr.message));
      }
    } catch (e) {
      console.warn('[Cron] Stuck-at-delivered detection error:', e.message);
    }
  });

  // NO-DRIVER AUTO-CANCEL: Runs every 15 minutes. After 30 minutes in
  // waiting_for_driver with no driver, the order is cancelled: card orders
  // get a full refund, cash orders (never charged) are just cancelled, so
  // neither is left stranded. Logic in
  // orderStateMachineService.cancelNoDriverOrders (H1, #94: it now covers
  // cash orders too).
  job("cancel-no-driver-orders", "*/15 * * * *", async () => {
    try {
      const { cancelNoDriverOrders } = require('./services/orderStateMachineService');
      await cancelNoDriverOrders({ io: _io });
    } catch (e) {
      console.warn('[Cron] No-driver auto-cancel error:', e.message);
    }
  });

  // STORE-ACCEPTANCE TIMEOUT: Runs every 15 minutes, same cadence as the
  // no-driver auto-cancel cron directly above, for consistency (founder's
  // explicit instruction). WHY: a customer's money must not sit trapped
  // waiting on a store that never responds -- if an order has been awaiting
  // store accept/reject for more than 15 minutes, auto-cancel and refund it,
  // the same way an unmatched waiting_for_driver order already is above.
  // Reuses rejectPendingAcceptance (already handles the transaction, the
  // real order_cancellations record, and the refund call) rather than
  // duplicating that logic inline a third time -- cancelledByRole: 'system'
  // so this is recorded as a real timeout, not misattributed as a store
  // rejection nobody actually made.
  job("cancel-store-acceptance-timeout", "*/15 * * * *", async () => {
    try {
      const stuckAcceptanceOrders = await pool.query(`
        SELECT id
        FROM orders
        WHERE status = 'pending_store_acceptance'
          AND updated_at < NOW() - INTERVAL '15 minutes'
      `);

      for (const order of stuckAcceptanceOrders.rows) {
        try {
          const { rejectPendingAcceptance } = require('./services/orderStateMachineService');
          await rejectPendingAcceptance(order.id, {
            actorId: null,
            actorRole: 'system',
            cancelledByRole: 'system',
            reason: 'store_acceptance_timeout',
            io: _io,
          });
          console.log(`[Cron] Auto-cancelled unaccepted order ${order.id} after store-acceptance timeout`);
        } catch (orderErr) {
          console.warn(`[Cron] Failed to auto-cancel unaccepted order ${order.id}:`, orderErr.message);
        }
      }
    } catch (e) {
      console.warn('[Cron] Store-acceptance timeout error:', e.message);
    }
  });

  // PAYMENT-NEVER-INITIATED AUTO-CANCEL: Runs every 5 minutes (FI-187: 30-minute hold).
  // §2.10 audit (stuck-order state machine) — a customer who abandons
  // checkout before ever calling initializePayment leaves that order, and
  // the real flash_inventory stock Order.create() already decremented for
  // it, stuck at payment_pending forever with nothing else to catch it.
  // See orderStateMachineService.cancelAbandonedPaymentPendingOrders for
  // the real logic and reasoning — kept there, not here, so it's
  // independently unit-testable like paymentReconciliationJob.js's
  // functions already are.
  job("cancel-payment-never-initiated", "*/5 * * * *", async () => {
    try {
      const { cancelAbandonedPaymentPendingOrders } = require('./services/orderStateMachineService');
      await cancelAbandonedPaymentPendingOrders({ io: _io });
    } catch (e) {
      console.warn('[Cron] Payment-never-initiated auto-cancel error:', e.message);
    }
  });

  // STALE-PREPARING AUTO-CANCEL: Runs every 15 minutes.
  // §2.10 audit — a store accepting an order (-> 'preparing') but never
  // calling markReadyForPickup left it with no timeout at all, unlike
  // pending_store_acceptance and waiting_for_driver. See
  // orderStateMachineService.cancelStalePreparingOrders.
  job("cancel-stale-preparing", "*/15 * * * *", async () => {
    try {
      const { cancelStalePreparingOrders } = require('./services/orderStateMachineService');
      await cancelStalePreparingOrders({ io: _io });
    } catch (e) {
      console.warn('[Cron] Stale-preparing auto-cancel error:', e.message);
    }
  });

  // STUCK-AT-PAID RETRY: Runs every 15 minutes.
  // §2.10 audit — the paid -> pending_store_acceptance transition fires
  // automatically right after payment confirms, but both real call sites
  // swallow a failure to make that transition, and nothing else ever
  // scanned for an order stuck at status='paid'. See
  // orderStateMachineService.recoverStuckPaidOrders. Also finishes paid
  // orders left at 'payment_pending' (recoverPaidOrdersStuckAtPaymentPending, H6 #94).
  job("recover-stuck-paid", "*/15 * * * *", async () => {
    try {
      const { recoverStuckPaidOrders } = require('./services/orderStateMachineService');
      await recoverStuckPaidOrders({ io: _io });
    } catch (e) {
      console.warn('[Cron] Stuck-at-paid detection error:', e.message);
    }
    // H6 (#94): paid orders the webhook left at payment_pending.
    try {
      const { recoverPaidOrdersStuckAtPaymentPending } = require('./services/orderStateMachineService');
      await recoverPaidOrdersStuckAtPaymentPending({ io: _io });
    } catch (e) {
      console.warn('[Cron] Paid-but-payment_pending recovery error:', e.message);
    }
  });

  // ORDER-ACCEPTANCE ESCALATION: Runs every 5 minutes.
  // §2.12 audit (store missed-order reliability) — a real, growing risk of
  // an order sitting unaccepted with nothing telling anyone until the
  // 15-minute auto-cancel silently refunds it. Runs at 5-minute cadence
  // (not 15, like the timeout crons above) specifically so an order that
  // crosses the 5-minute escalation threshold gets a real chance to be
  // caught before the 15-minute cutoff, not just once right at the edge.
  // See orderStateMachineService.escalateStuckPendingAcceptanceOrders /
  // escalateStuckPreparingOrders for the real logic.
  job("escalate-acceptance-and-preparation", "*/5 * * * *", async () => {
    try {
      const { escalateStuckPendingAcceptanceOrders } = require('./services/orderStateMachineService');
      await escalateStuckPendingAcceptanceOrders();
    } catch (e) {
      console.warn('[Cron] Order-acceptance escalation error:', e.message);
    }
    try {
      const { escalateStuckPreparingOrders } = require('./services/orderStateMachineService');
      await escalateStuckPreparingOrders();
    } catch (e) {
      console.warn('[Cron] Order-preparation escalation error:', e.message);
    }
  });

  // WHY: users.flagged_for_cash_abuse/cash_refusal_count are real columns
  // already written to by paymentController.js (a customer flagged after
  // their second cash-payment refusal), but users can't be registered as a
  // real AdminJS resource (adapter introspection drops it -- schema
  // collision with Supabase's auth.users, see migrate.js v20's comment).
  // This keeps flagged_accounts -- a small, real, uniquely-named table the
  // admin panel CAN register -- in sync with the real, current flag state on
  // users, so admin-panel data is never more than ~15 minutes stale. Only
  // syncs the flag columns themselves; name/contact info is looked up live
  // elsewhere (adminPanel.js's attachUserNames), never duplicated here.
  job("sync-flagged-accounts", "*/15 * * * *", async () => {
    try {
      await pool.query(`
        INSERT INTO flagged_accounts (user_id, flagged_for_cash_abuse, cash_refusal_count, synced_at)
        SELECT id, flagged_for_cash_abuse, COALESCE(cash_refusal_count, 0), NOW()
        FROM users
        WHERE flagged_for_cash_abuse = true OR COALESCE(cash_refusal_count, 0) > 0
        ON CONFLICT (user_id) DO UPDATE SET
          flagged_for_cash_abuse = EXCLUDED.flagged_for_cash_abuse,
          cash_refusal_count = EXCLUDED.cash_refusal_count,
          synced_at = NOW()
      `);
      await pool.query(`
        DELETE FROM flagged_accounts
        WHERE user_id NOT IN (
          SELECT id FROM users WHERE flagged_for_cash_abuse = true OR COALESCE(cash_refusal_count, 0) > 0
        )
      `);
    } catch (e) {
      console.warn('[Cron] Flagged-accounts sync error:', e.message);
    }
  });

  // WHY: Addendum 1 §4.4 named this explicitly -- accuracy can't be assumed
  // forever, only checked. Daily 06:56 SAST (L0.3: was 02:00 UTC = 04:00
  // SAST, outside the awake window; still before the 07:00 open). Two real checks:
  //
  // 1. wallet_balance reconciliation, for EVERY driver with a wallet row,
  //    not a sample. The query and its 1-cent tolerance now live in
  //    DriverWallet.findLedgerMismatches(), beside the methods that move the
  //    balance, because the 19:30 evening digest reports the same figure and
  //    a money formula must not exist twice (Stage A PR 3, D5). The full
  //    accounting rule -- which ledger entry types count and which are
  //    deliberately excluded -- is written there, where the formula is.
  //
  // 2. A spot-check (this one genuinely sampled, per Addendum 1 §4.4's own
  //    wording, unlike the wallet check above) of recently-completed
  //    refunds against Paystack's own record via paystackService.fetchRefund
  //    -- the exact same method paymentReconciliationJob.js's existing
  //    reconcileStuckRefunds() already uses for 'processing' refunds, reused
  //    here for a different purpose: confirming already-'completed' rows
  //    are still actually correct, not trusting the local status alone.
  //
  // On any mismatch: log loudly AND Sentry.captureException -- the real,
  // already-proven-in-this-codebase Sentry mechanism (server.js's own
  // unhandledRejection handler and errorHandler.js both already use
  // exactly this, confirmed by reading them directly; it safely no-ops
  // with no SENTRY_DSN/non-prod, same as everywhere else it's used).
  job("wallet-and-refund-reconciliation", dailySast("06:56"), async () => {
    // FI-349: this emailed its mismatch alert three times on 2026-12-24 --
    // 06:56, then 13:33 and 19:17 after two deploys, because the startup
    // catch-up asks whether 06:56 has passed, never whether the job already
    // ran today. The whole job is claimed for the SAST day (founder's
    // decision (a), 2026-12-25): a run that fails AFTER claiming loses the
    // day rather than risking a second email, and the loss is bounded
    // because the 19:30 digest re-checks the wallets itself.
    const { claimed } = await require('./services/dailyRunService')
      .claimToday('wallet-and-refund-reconciliation');
    if (!claimed) return;

    // ALERT CENTRE event #16 (founder plan, 2026-12-24). Until now a wallet
    // that disagreed with its own ledger was captured to Sentry and nothing
    // else -- real money, visible only to whoever happened to open Sentry.
    //
    // ONE COMBINED EMAIL PER RUN, never one per driver (founder's answer 3):
    // the job runs daily, so an unresolved mismatch is a daily reminder, and
    // a per-driver email would turn one bad migration into an inbox full of
    // them. It carries the COUNT and the TOTAL amount only -- no driver id and
    // no name, because neither is needed to know something is wrong and both
    // are personal data (founder's condition 6). The admin panel has the
    // detail, and Sentry still has the per-driver exception below.
    let walletMismatches = 0;
    let walletMismatchTotal = 0;
    let refundMismatches = 0;

    try {
      // The query and its 1-cent tolerance moved to
      // DriverWallet.findLedgerMismatches() unchanged (founder's decision D5,
      // 2026-12-25) so the 19:30 digest can report the same figure without a
      // second copy of a money formula. This loop is what it always was: one
      // Sentry exception per mismatched driver, with the full detail.
      const DriverWallet = require('./models/DriverWallet');
      const mismatches = await DriverWallet.findLedgerMismatches();

      for (const row of mismatches.rows) {
        const mismatchErr = new Error(
          `[Reconciliation] Wallet balance mismatch for driver ${row.driverId}: ` +
          `wallet_balance=${row.actual.toFixed(2)}, expected from ledger=${row.expected.toFixed(2)} ` +
          `(credits=${row.credits.toFixed(2)}, payout_debits=${row.payoutDebits.toFixed(2)}, `
          + `commission_debits=${row.commissionDebits.toFixed(2)})`,
        );
        console.error(mismatchErr.message);
        Sentry.captureException(mismatchErr);
      }
      walletMismatches = mismatches.count;
      walletMismatchTotal = mismatches.total;
    } catch (e) {
      console.warn('[Cron] Wallet reconciliation error:', e.message);
    }

    try {
      const paystackService = require('./services/paystackService');
      const refunds = await pool.query(`
        SELECT id, refund_reference FROM payment_refunds
        WHERE status = 'completed' AND refund_reference IS NOT NULL
        ORDER BY updated_at DESC LIMIT 20
      `);

      for (const refund of refunds.rows) {
        try {
          const fetched = await paystackService.fetchRefund(refund.refund_reference);
          const realStatus = fetched?.data?.status;
          if (realStatus && realStatus !== 'processed') {
            const mismatchErr = new Error(
              `[Reconciliation] payment_refunds row ${refund.id} is marked 'completed' locally, ` +
              `but Paystack reports its real status as '${realStatus}' for refund_reference=${refund.refund_reference}`,
            );
            console.error(mismatchErr.message);
            Sentry.captureException(mismatchErr);
            refundMismatches += 1;
          }
        } catch (fetchErr) {
          console.warn(`[Cron] Reconciliation refund spot-check failed for refund ${refund.id}:`, fetchErr.message);
        }
      }
    } catch (e) {
      console.warn('[Cron] Refund reconciliation error:', e.message);
    }

    // Raised after BOTH checks so one run produces at most one email, whether
    // the mismatch is in a wallet, in a refund, or both. Not awaited, with a
    // .catch net: raise() never rejects, and an alert must never fail a cron
    // run (FI-313 pattern).
    if (walletMismatches > 0 || refundMismatches > 0) {
      const lines = [];
      if (walletMismatches > 0) {
        lines.push(`Wallets that disagree with their ledger: ${walletMismatches}`);
        lines.push(`Total difference: R${walletMismatchTotal.toFixed(2)}`);
      }
      if (refundMismatches > 0) {
        lines.push(`Refunds marked completed here but not processed at Paystack: ${refundMismatches}`);
      }
      lines.push('Each one is also in Sentry with its full detail. This repeats daily until it is resolved.');
      const alertService = require('./services/alertService');
      alertService.raise({ event: 'wallet_reconciliation_mismatch', lines })
        .catch((alertErr) => console.warn('[Cron] Reconciliation alert rejected:', alertErr.message));
    }
  });

  // WEEKLY SHOP EMAIL (partner stores Stage 0 PR 14): Mondays at 08:00 SAST.
  // Registered daily, because dailySast() has no weekday and that is what
  // carries the awake-window guard and the startup catch-up; the service
  // answers "not Monday" on the other six days. It sends nothing while
  // `partner_stores` is off. Each shop is claimed in public.daily_job_runs,
  // so the catch-up cannot send one twice. run() never throws.
  job("store-weekly-email", dailySast("08:00"), async () => {
    await require('./services/storeWeeklyEmailService').run();
  });

  // EVENING DIGEST (alert centre Stage A PR 3): one email a day at 19:30
  // SAST, covering the SAST calendar day so far. 19:30 is inside the awake
  // window, which ends at 19:45, so the founder's /health pings still have
  // the process up. The normal startup catch-up is deliberately kept: the
  // day is claimed in public.daily_job_runs INSIDE the job, so the 19:30
  // tick and a restart's catch-up cannot both send it (FI-349).
  //
  // If the process is down for the whole of 19:30-19:45, that day's digest
  // is never sent: a start at 19:46 or later is outside the window, so
  // dueForCatchUp() returns nothing, and the next morning 19:30 has not
  // passed yet. The founder knows and accepts that -- a missing digest is
  // itself a signal.
  //
  // The whole body is one service call: all of the work, and the
  // claim/release decision, is in eveningDigestService.run(), which never
  // throws.
  job("evening-digest", dailySast("19:30"), async () => {
    await require('./services/eveningDigestService').run();
  });

  return { app, server, io };
}

// Start server
function startServer() {
  const { app, server, io } = createApp({ withCronJobs: true });
  runtime = { app, server, io };
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log(`\n Flash Backend v3.0 (MVC) on port ${PORT}`);
    for (const j of cronRunner.listJobs()) {
      logger.info({ job: j.name, expr: j.expr, timezone: j.timezone }, "cron registered");
    }
    console.log(` Socket.IO ready for real-time events`);
    console.log(`Server is running!\n`);
    // Daily jobs whose slot already passed today run once now, if inside
    // the awake window (cronRunner.dueForCatchUp). Never blocks startup.
    cronRunner.runStartupCatchUp().catch((err) => {
      console.error("[Cron] startup catch-up failed:", err.message);
    });
  });

  // Fire-and-forget, mounted onto the already-running app — Express allows
  // routes to be added after listen() starts, so this never blocks or delays
  // server startup. Deliberately not awaited here: createApp()/startServer()
  // both stay synchronous (tests and mock-server depend on createApp()'s
  // existing contract), and a failure here must never crash the real server —
  // same "log loudly, don't take the process down" standard as the cron jobs.
  const { mountAdminPanel } = require("./adminPanel");
  mountAdminPanel(app).catch((err) => {
    console.error("[AdminPanel] Failed to mount:", err.message);
  });

  return { app, server, io };
}

// The app this process serves. Set by startServer(); created lazily (without
// cron jobs) only if something reads the exports below without starting the
// server, e.g. an integration test. Previously `require.main === module ?
// startServer() : createApp()` built an extra app at require time: production
// runs the root server.js wrapper, so require.main is never this module, and
// that extra app registered every cron a second time (FI-014), and graceful
// shutdown closed its never-listening server instead of the live one.
let runtime = null;
function getRuntime() {
  if (!runtime) runtime = createApp();
  return runtime;
}
if (require.main === module) startServer();

// G-C (founder addition): pushes are sent in the background, so a deploy
// could stop the process mid-send. Wait for sends already running (they
// may still need the DB to read or clear a token), then close the pool.
// Bounded so the whole shutdown stays inside the 10 s force-exit below.
const PUSH_DRAIN_MS = 6000;
async function drainPushesAndClosePool() {
  try {
    const { waitForInFlightPushes } = require("./services/notificationService");
    const drained = await waitForInFlightPushes(PUSH_DRAIN_MS);
    if (drained.pending) {
      console.log(`[Shutdown] ${drained.pending} push send(s) were running: ${drained.finished ? "all finished" : "stopped waiting after 6 s"}.`);
    }
  } catch (e) {
    console.warn("[Shutdown] push drain error:", e.message);
  }
  try {
    await pool.end();
    console.log("[Shutdown] DB pool closed. Goodbye.");
  } catch (e) {
    console.warn("[Shutdown] pool.end error:", e.message);
  }
}

// Graceful shutdown
async function gracefulShutdown(signal) {
  console.log(`\n[${signal}] Starting graceful shutdown...`);
  if (!runtime) {
    await drainPushesAndClosePool();
    process.exit(0);
  }
  runtime.server.close(async () => {
    await drainPushesAndClosePool();
    process.exit(0);
  });
  setTimeout(() => {
    console.error("[Shutdown] Timeout — forcing exit");
    process.exit(1);
  }, 10000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  // Previously only console.error'd — every unhandled rejection in
  // production was invisible to Sentry, the same blind spot Sentry was
  // added to close for synchronous/request-path errors. Sentry.captureException
  // safely no-ops if Sentry.init() was never called (no SENTRY_DSN/non-prod).
  logger.error({ err: reason }, "Unhandled promise rejection");
  Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)));
});

module.exports = {
  createApp,
  startServer,
  cronJobs: () => cronRunner.listJobs(),
  drainPushesAndClosePool,
  get app() { return getRuntime().app; },
  get server() { return getRuntime().server; },
  get io() { return getRuntime().io; },
};