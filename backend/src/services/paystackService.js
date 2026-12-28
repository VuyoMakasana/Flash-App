const https = require("https");
const crypto = require("crypto");
const pool = require("../config/database");
const { getOptional, isProd } = require("../config/env");
const { paymentReturnUrl } = require("../routes/paymentReturnRoutes");
const { splitForOrder } = require("./storeSplitService");

class PaystackService {
  constructor() {
    // Validate Paystack configuration at startup
    const secretKey = getOptional("PAYSTACK_SECRET_KEY", "paystack");
    if (!secretKey && isProd) {
      console.error(
        "[Paystack] CRITICAL: PAYSTACK_SECRET_KEY required in production for payment processing",
      );
    } else if (!secretKey) {
      console.warn(
        "[Paystack] PAYSTACK_SECRET_KEY not configured. Payment features will be unavailable.",
      );
    }
  }

  async request(method, path, body = null) {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;

    // Check if secret is available and not placeholder
    if (!secretKey || secretKey.startsWith("sk_test_")) {
      if (isProd) {
        throw new Error(
          "[Paystack] CRITICAL: PAYSTACK_SECRET_KEY not configured for production. Payment processing unavailable.",
        );
      }
      // In dev, allow test keys but warn
      if (secretKey?.startsWith("sk_test_")) {
        console.warn(
          "[Paystack] Using test secret key. Payments are simulated.",
        );
      }
    }

    return new Promise((resolve, reject) => {
      const options = {
        hostname: "api.paystack.co",
        port: 443,
        path,
        method,
        headers: {
          Authorization: `Bearer ${secretKey || "sk_test_placeholder"}`,
          "Content-Type": "application/json",
        },
      };
      const req = https.request(options, (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error("Invalid Paystack response"));
          }
        });
      });
      req.on("error", reject);
      req.setTimeout(30000);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Paystack API request timeout"));
      });
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  // Production-readiness audit §2.8 — this previously did a plain SELECT
  // (no lock) then, only after a slow external Paystack call, an UPDATE.
  // The mobile app's own request timeout (20s, api.js) is shorter than
  // this service's own outbound Paystack timeout (30s, this.request
  // above) by design margin -- meaning Paystack can genuinely still be
  // in flight when the app gives up and re-enables "Pay", and a retry's
  // SELECT would see the same pre-update state the first attempt saw,
  // independently calling Paystack a second time. Two real, valid
  // Paystack references could exist for one order, with orders.paystack_
  // reference (a single column) silently overwritten by whichever UPDATE
  // landed last -- meaning a real successful charge on the *other*
  // reference could arrive as a webhook that no longer matches anything
  // (`WHERE ... AND paystack_reference = $2`), leaving a genuinely
  // charged customer's order stuck unpaid with no reconciliation path
  // (the reconciliation cron re-verifies whatever reference is *currently*
  // stored, not the one that was actually completed).
  //
  // Fixed with the exact pattern chargeSavedCard already uses correctly:
  // generate our own reference, lock the order row, commit the reference
  // *before* calling Paystack (not after) -- a concurrent second call
  // blocks on the row lock, then sees the just-committed reference and
  // short-circuits instead of ever reaching Paystack. If the external
  // call itself then fails, the reference is reverted (scoped to the
  // exact reference we just set, so a concurrent successful attempt's
  // reference is never clobbered) so a retry can proceed cleanly.
  // E7 (pre-TestFlight): options.saveCard === true only when the customer
  // ticked "Save this card for next time"; the webhook saves the card only then.
  async initializePayment(orderId, userId, { saveCard = false } = {}) {
    // Resolved before the transaction below touches anything -- a missing
    // APP_URL in production must fail with zero DB side effects, exactly
    // like before this fix, not leave a committed "pending" reference
    // behind that was never actually sent to Paystack.
    let callbackUrl = process.env.APP_URL;
    if (!callbackUrl) {
      if (isProd) {
        throw new Error(
          "[Paystack] APP_URL must be configured in production for payment callbacks",
        );
      }
      callbackUrl = "http://localhost:8081/payment/callback"; // Safe dev fallback
      console.warn(
        "[Paystack] APP_URL not set. Using development default.",
      );
    }

    let reference;
    let order;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const orderResult = await client.query(
        "SELECT id, total, subtotal, delivery_fee, premium_discount_applied, store_id, user_id, "
        + "payment_status, paystack_reference, updated_at FROM orders WHERE id=$1 FOR UPDATE",
        [orderId],
      );

      if (!orderResult.rows.length) {
        await client.query("ROLLBACK");
        throw new Error("Order not found");
      }
      order = orderResult.rows[0];
      if (order.user_id !== userId) {
        await client.query("ROLLBACK");
        throw new Error("Not your order");
      }
      if (order.payment_status === "paid") {
        await client.query("ROLLBACK");
        throw new Error("Order already paid");
      }

      // If a payment is already pending with a reference, avoid re-initializing
      // and risking duplicate charge attempts while webhook confirmation is in-flight.
      // Staleness check (2 min, matching paymentReconciliationJob.js's own
      // threshold for consistency): a legitimate Paystack init completes
      // well within that window (this.request's own 30s timeout above), so
      // a reference still sitting 'pending' past it likely means the
      // caller who set it never actually reached Paystack successfully
      // (e.g. its own outbound call failed *after* this row was already
      // committed but *before* a concurrent second caller's short-circuit
      // read it here -- a real, if narrow, gap this fix closes: without
      // this check, that second caller would be handed a reference no
      // webhook will ever arrive for, stuck "awaiting confirmation"
      // forever). Past the threshold, fall through and safely supersede it
      // with a fresh reference instead of trusting a possibly-dead one.
      const referenceAgeMs = order.updated_at ? Date.now() - new Date(order.updated_at).getTime() : Infinity;
      const referenceIsFresh = referenceAgeMs < 2 * 60 * 1000;
      if (order.payment_status === "pending" && order.paystack_reference && referenceIsFresh) {
        await client.query("ROLLBACK");
        return {
          reference: order.paystack_reference,
          amount: order.total,
          awaitingWebhook: true,
          message: "Payment already initiated. Waiting for confirmation.",
        };
      }

      reference = `flash_${orderId}_${crypto.randomBytes(8).toString("hex")}`;
      await client.query(
        "UPDATE orders SET paystack_reference=$1, payment_status='pending', updated_at=NOW() WHERE id=$2",
        [reference, orderId],
      );

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const userResult = await pool.query("SELECT email FROM users WHERE id=$1", [
      userId,
    ]);
    const email = userResult.rows[0]?.email;
    const amountInCents = Math.round(parseFloat(order.total) * 100);

    // Partner stores Stage 0 PR 7 -- the split.
    //
    // A partner store's share settles straight into its own bank account, so
    // the three split fields are attached HERE, to this one charge. They are
    // deliberately not remembered by Paystack between charges: a charge sent
    // without them comes back with fees_split null and Flash keeping
    // everything (measured, 2026-12-27), which is why they are recomputed on
    // every attempt rather than reused -- a retry after the 2-minute
    // supersede above goes through this same line.
    //
    // splitForOrder returns null for a Flash-owned store, and the request
    // body below is then byte-for-byte what it was before this feature: no
    // subaccount, no transaction_charge, no bearer. It THROWS
    // SplitRefusedError when a partner-store split cannot be formed safely,
    // and that refusal happens before any money moves -- never a charge
    // without a split, never a fallback to percentage_charge.
    try {
      const split = await splitForOrder(pool, order);
      const paystackRes = await this.request("POST", "/transaction/initialize", {
        email,
        amount: amountInCents,
        currency: "ZAR",
        reference,
        callback_url: paymentReturnUrl(), // Step 1 (#102), FI-119
        metadata: {
          orderId,
          userId,
          platform: "flash",
          ...(saveCard === true ? { saveCard: true } : {}),
        },
        ...(split ? split.params : {}),
      });

      if (!paystackRes.status) {
        throw new Error(paystackRes.message || "Paystack initialization failed");
      }

      return {
        authorizationUrl: paystackRes.data.authorization_url,
        reference: paystackRes.data.reference,
        amount: order.total,
      };
    } catch (err) {
      // Also the path for a refused partner-store split (PR 7): the reference
      // committed above is reverted, so the order is left exactly as it was
      // and the customer can try again once the cause is fixed. Nothing was
      // sent to Paystack and nothing was charged.
      await pool.query(
        "UPDATE orders SET payment_status='pending', paystack_reference=NULL, updated_at=NOW() WHERE id=$1 AND paystack_reference=$2",
        [orderId, reference],
      ).catch((e) => console.error("[Paystack] initializePayment cleanup revert failed:", e.message));
      throw err;
    }
  }

  // Generic (non-order) Paystack charge initialization — used for driver
  // subscriptions and Flash Premium, which have no `orders` row to attach to.
  // Unlike initializePayment(orderId, userId), this never touches the orders
  // table; the caller is responsible for finalizing whatever it represents
  // once payment completes (see webhookController's charge.success handler).
  async initializeGenericCharge(email, amountInCents, metadata = {}, reference) {
    let callbackUrl = process.env.APP_URL;
    if (!callbackUrl) {
      if (isProd) {
        throw new Error(
          "[Paystack] APP_URL must be configured in production for payment callbacks",
        );
      }
      callbackUrl = "http://localhost:8081/payment/callback"; // Safe dev fallback
      console.warn(
        "[Paystack] APP_URL not set. Using development default.",
      );
    }

    const paystackRes = await this.request("POST", "/transaction/initialize", {
      email,
      amount: amountInCents,
      currency: "ZAR",
      reference: reference || `flash_${metadata.type || "charge"}_${Date.now()}`,
      callback_url: paymentReturnUrl(), // Step 1 (#102), FI-119
      metadata,
    });

    if (!paystackRes.status) {
      throw new Error(paystackRes.message || "Paystack initialization failed");
    }

    return {
      authorizationUrl: paystackRes.data.authorization_url,
      reference: paystackRes.data.reference,
    };
  }

  async verifyPayment(reference, io, callerUserId) {
    let paystackRes = null;
    let orderId = null;
    try {
      // Verify with Paystack directly. Never trust the frontend.
      paystackRes = await this.request(
        "GET",
        `/transaction/verify/${encodeURIComponent(reference)}`,
      );

      if (!paystackRes.status || paystackRes.data?.status !== "success") {
        throw new Error("Payment not successful");
      }

      orderId = paystackRes.data?.metadata?.orderId;
    } catch (err) {
      const fallbackOrder = await pool.query(
        `SELECT id, user_id, payment_status
         FROM orders
         WHERE paystack_reference = $1`,
        [reference],
      );

      if (!fallbackOrder.rows.length) {
        throw err;
      }

      const row = fallbackOrder.rows[0];
      if (row.user_id !== callerUserId) {
        throw new Error("Not your order");
      }

      return {
        success: row.payment_status === "paid",
        orderId: row.id,
        paymentStatus: row.payment_status,
        providerStatus: "fallback",
        awaitingWebhook: row.payment_status !== "paid",
      };
    }

    if (!orderId) throw new Error("No order linked to this payment");

    // Webhook is the source of truth for finalization. Verify endpoint only
    // checks provider status and current server-side order state.
    const orderCheck = await pool.query(
      `SELECT id, user_id, payment_status, paystack_reference
       FROM orders
       WHERE id = $1`,
      [orderId],
    );

    if (!orderCheck.rows.length) {
      throw new Error("Order not found");
    }

    const order = orderCheck.rows[0];

    // Enforce ownership against the authenticated caller, not untrusted metadata.
    if (order.user_id !== callerUserId) {
      throw new Error("Not your order");
    }

    if (order.paystack_reference !== reference) {
      throw new Error("Payment reference does not match this order");
    }

    return {
      success: order.payment_status === "paid",
      orderId,
      paymentStatus: order.payment_status,
      providerStatus: paystackRes?.data?.status || "unknown",
      // M8 (#94): what Paystack actually collected, so a caller that marks
      // the order paid (reconcilePendingPayments) can check it first.
      providerAmount: paystackRes?.data?.amount ?? null,
      providerCurrency: paystackRes?.data?.currency ?? null,
      awaitingWebhook: order.payment_status !== "paid",
    };
  }

  // Step 1 (#102): a strict read of a transaction's status for the
  // reconciliation job. Unlike verifyPayment, it never falls back to the
  // database: `definite` is true only when Paystack itself answered with a
  // final status. A network error, a timeout, an unexpected reply or an
  // in-flight status ('ongoing', 'pending', 'processing', 'queued') is NOT
  // definite, and callers must never cancel an order on it.
  async fetchTransactionStatus(reference) {
    let res;
    try {
      res = await this.request("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
    } catch (err) {
      return { definite: false, status: null, error: err.message };
    }
    const status = res?.status === true ? res?.data?.status || null : null;
    // PRIVACY (partner stores Stage 0 PR 7): verify's payload carries the
    // store's FULL BANK ACCOUNT NUMBER and its business name inside
    // `data.subaccount`, so only the two fields the split check needs are
    // lifted out of it here -- the code and the cents. The payload itself is
    // never returned, logged, stored or sent to Sentry.
    return {
      definite: ["success", "failed", "abandoned", "reversed"].includes(status),
      status,
      transactionId: res?.data?.id ?? null,
      amount: res?.data?.amount ?? null,
      currency: res?.data?.currency ?? null,
      orderId: res?.data?.metadata?.orderId ?? null,
      feesSplit: res?.data?.fees_split ?? null,
      subaccountCode: res?.data?.subaccount?.subaccount_code ?? null,
    };
  }

  // M8 (#94): true only if Paystack collected exactly the order total (in
  // cents; Paystack amounts are in the currency's subunit) and in ZAR.
  // A missing amount or currency is a mismatch, never a pass.
  amountMatchesOrder(providerData, orderTotal) {
    const expectedCents = Math.round(parseFloat(orderTotal) * 100);
    const amount = Number(providerData?.amount);
    const currency = String(providerData?.currency || "").toUpperCase();
    return Number.isFinite(expectedCents) && Number.isInteger(amount)
      && amount === expectedCents && currency === "ZAR";
  }

  // splitParams: partner stores Stage 0 PR 7. { subaccount, transaction_charge,
  // bearer } for a partner-store order, or null/undefined for a Flash-owned
  // one -- in which case the body is exactly what it was before the feature.
  //
  // PROVEN (2026-12-27): a saved-card charge splits identically to a fresh
  // card charge when these are present, and NOT AT ALL when they are absent
  // (fees_split null, no subaccount, Flash keeps the store's money). They are
  // therefore passed on every single charge, never assumed to persist with
  // the authorization.
  async chargeAuthorization(authCode, email, amount, metadata, reference, splitParams = null) {
    const body = {
      authorization_code: authCode,
      email,
      amount,
      currency: "ZAR",
      metadata,
      ...(splitParams || {}),
    };
    if (reference) body.reference = reference;
    return await this.request("POST", "/transaction/charge_authorization", body);
  }

  async refundTransaction(transactionId, amountInCents = null, reason = "customer_cancellation") {
    const body = {
      transaction: String(transactionId),
      merchant_note: reason,
      customer_note: "Your refund has been initiated by Flash.",
    };
    if (Number.isFinite(Number(amountInCents)) && Number(amountInCents) > 0) {
      body.amount = Math.round(Number(amountInCents));
    }
    return await this.request("POST", "/refund", body);
  }

  // Polling fallback for refund.processed/refund.failed webhooks — mirrors
  // verifyPayment()'s role for charge.success (webhook-primary, poll as a
  // safety net in case a webhook is missed). refundId is the Paystack refund
  // id returned by refundTransaction() (stored as payment_refunds.refund_reference).
  async fetchRefund(refundId) {
    return await this.request("GET", `/refund/${encodeURIComponent(refundId)}`);
  }

  // FIX 7: Creates a Paystack transfer recipient (a store's or a driver's
  // bank account) — required before any bank transfer can be initiated.
  // M4 (#94): South African bank accounts are type "basa" (Banking
  // Association South Africa) in Paystack's Transfer Recipient API; this sent
  // "nuban", Nigeria's type.
  async createTransferRecipient({ name, accountNumber, bankCode, description = "" }) {
    return await this.request("POST", "/transferrecipient", {
      type: "basa",
      name,
      account_number: accountNumber,
      bank_code: bankCode,
      currency: "ZAR",
      description,
    });
  }

  // Verify a bank account number against a bank code before saving.
  // Returns account_name from Paystack so the driver can confirm it's correct.
  async verifyBankAccount(accountNumber, bankCode) {
    return await this.request(
      "GET",
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    );
  }

  // Fetch the list of supported banks (used in onboarding picklist).
  //
  // THE COUNTRY NAME TAKES A SPACE, NOT AN UNDERSCORE. "south_africa" is not
  // an error to Paystack: it answers HTTP 200 with an EMPTY list, so every
  // caller saw a successful response with no banks in it and nothing in the
  // logs. Proven against the real test API on 2026-12-27 (Stage 0 PR 6):
  //   /bank?country=south_africa&per_page=100  -> 200, 0 banks
  //   /bank?country=south africa               -> 200, 33 banks
  //   /bank?currency=ZAR                       -> 200, 33 banks
  // This is why the store portal's payout page was shelved as "the test key's
  // fault" (roleNav.js) and why the driver app's bank dropdown is empty in
  // production today. It was one underscore.
  //
  // perPage (camelCase) is Paystack's documented pagination parameter; the
  // old per_page was simply ignored, which did not matter at 33 banks and
  // still does not, but it is spelled correctly now.
  async getBankList() {
    return await this.request("GET", "/bank?country=south%20africa&perPage=100");
  }

  // ── Partner stores, Stage 0 (PR 6) ─────────────────────────────────────
  //
  // A store's own Paystack SUBACCOUNT. This is the opposite shape from
  // createTransferRecipient above: a recipient is somewhere Flash SENDS money
  // from its own balance, a subaccount is a destination Paystack settles to
  // DIRECTLY, so a store's share never passes through Flash at all. That is
  // the non-negotiable Stage 0 rule, and it is why the recipient path is
  // retired for stores (drivers still use it; see the three transfer methods
  // above, which are untouched).
  //
  // Field names and behaviour proven against the real TEST API, 2026-12-27:
  //   - exactly four fields are required: business_name, bank_code (the name
  //     settlement_bank is also accepted), account_number, percentage_charge;
  //   - currency is derived from the bank (ZAR for every ZA bank code); it is
  //     not sent;
  //   - percentage_charge is what the MAIN account keeps, not the
  //     subaccount's share. Proven by a R100.00 test charge: with
  //     percentage_charge 10 the subaccount received R90.00 and Flash R5.51
  //     (R10.00 less the R4.49 inc-VAT Paystack fee). Paystack's own v2
  //     split-payments page says the opposite and is wrong;
  //   - Paystack does NOT deduplicate: the same account number creates a
  //     second subaccount. One-per-store is enforced by v54's indexes;
  //   - the response echoes the FULL account number. Nothing here persists,
  //     logs or returns it.
  async createSubaccount({ businessName, bankCode, accountNumber, percentageCharge }) {
    return await this.request("POST", "/subaccount", {
      business_name: businessName,
      bank_code: bankCode,
      account_number: accountNumber,
      percentage_charge: percentageCharge,
    });
  }

  // Switch a subaccount off at Paystack, so it can never receive a split
  // again (founder, 2026-12-27). Used when a store replaces its bank account
  // and when a subaccount Paystack created could not be attached to a store
  // row -- an orphan that must not stay live.
  async deactivateSubaccount(subaccountCode) {
    return await this.request("PUT", `/subaccount/${encodeURIComponent(subaccountCode)}`, {
      active: false,
    });
  }

  // FIX 7: Initiates a real Paystack bank transfer — replaces the simulated payout that wrote "Simulated payout completed" with no actual money movement
  async initiateTransfer({ recipientCode, amountRands, reference, reason = "Flash driver payout" }) {
    const amountKobo = Math.round(parseFloat(amountRands) * 100);
    return await this.request("POST", "/transfer", {
      source: "balance",
      amount: amountKobo,
      recipient: recipientCode,
      reason,
      currency: "ZAR",
      reference,
    });
  }

  // Fetch the current status of a transfer by its reference.
  // Used to poll for final status if the transfer webhook hasn't arrived yet.
  async verifyTransfer(reference) {
    return await this.request("GET", `/transfer/verify/${encodeURIComponent(reference)}`);
  }

  // ADDED: Paystack balance check before payout transfers
  // WHY: Paystack transfers pull from the Flash Paystack account balance, not from
  // the customer's payment directly. If the balance is R0 and a driver requests R500,
  // the transfer fails silently with no alert. This check prevents that.
  async getBalance() {
    try {
      return await this.request('GET', '/balance');
    } catch (e) {
      console.warn('[Paystack] Balance check failed:', e.message);
      return null;
    }
  }
}

module.exports = new PaystackService();
