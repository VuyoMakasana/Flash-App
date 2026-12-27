const BaseModel = require("./BaseModel");
const crypto = require("crypto");
const { encrypt, decrypt, getKey } = require("../utils/paymentCrypto");
const { orderIsCardOnly, CardOnlyError } = require("../services/partnerStores");

class Payment extends BaseModel {
  static tableName = "payments";

  static async createPayment(
    orderId,
    userId,
    amount,
    method,
    provider,
    transactionId,
    type = "store",
  ) {
    return await super.create(this.tableName, {
      order_id: orderId,
      user_id: userId,
      amount,
      method,
      provider,
      provider_transaction_id: transactionId,
      status: "paid",
      type,
    });
  }

  static async getSavedCards(userId) {
    const result = await this.query(
      `SELECT id, provider, last4, brand,
              exp_month, exp_year, is_default
       FROM payment_methods WHERE user_id=$1`,
      [userId],
    );
    const cards = result.rows;
    cards.sort((a, b) => (a.is_default === b.is_default ? 0 : a.is_default ? -1 : 1));
    return cards;
  }

  static async getSavedCardById(cardId, userId) {
    const result = await this.query(
      `SELECT id, provider, authorization_code, last4, brand,
              exp_month, exp_year, is_default
       FROM payment_methods WHERE id=$1 AND user_id=$2`,
      [cardId, userId],
    );
    if (!result.rows[0]) return null;
    let authorizationCode = null;
    try {
      authorizationCode = decrypt(result.rows[0].authorization_code);
    } catch (_) {
      authorizationCode = result.rows[0].authorization_code;
    }
    return {
      ...result.rows[0],
      authorization_code: authorizationCode,
    };
  }

  static async markOrderPaidByCard(orderId, userId, amount, transactionId) {
    return await this.transaction(async (client) => {
      // Lock the order row first. If two saved-card charge requests arrive
      // simultaneously, the second waits here until the first commits.
      // After the first commits, the second sees payment_status = 'paid'
      // and throws safely — preventing a double charge.
      const orderCheck = await client.query(
        `SELECT id, payment_status FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [orderId, userId],
      );

      if (!orderCheck.rows.length) {
        throw new Error("Order not found");
      }

      if (orderCheck.rows[0].payment_status === "paid") {
        throw new Error("Order already paid");
      }

      await client.query(
        `UPDATE orders
         SET payment_status = 'paid', payment_method = 'card',
             delivery_payment_status = 'pending_driver', store_paid = true, updated_at = NOW()
         WHERE id = $1 AND user_id = $2`,
        [orderId, userId],
      );

      // ON CONFLICT DO NOTHING: if the webhook already inserted a record for
      // this transaction, skip the duplicate safely.
      await client.query(
        `INSERT INTO payments
           (order_id, user_id, amount, method, provider, provider_transaction_id, status, type)
         VALUES ($1, $2, $3, 'card', 'paystack', $4, 'paid', 'store')
         ON CONFLICT (provider_transaction_id) DO NOTHING`,
        [orderId, userId, amount, String(transactionId)],
      );
    });
  }

  static authCodeFingerprint(userId, authorizationCode) {
    // Reuses paymentCrypto's key derivation (required in production, no
    // fallback to JWT_SECRET) instead of re-deriving its own secret here.
    // The previous fallback chain (PAYMENT_METHOD_ENCRYPTION_KEY ||
    // JWT_SECRET || a hardcoded literal) undermined the whole point of
    // keeping payment-data secrets independent of JWT_SECRET, and the
    // hardcoded literal would have been a publicly-known HMAC key if
    // PAYMENT_METHOD_ENCRYPTION_KEY were ever unset in production.
    return crypto
      .createHmac("sha256", getKey())
      .update(`${userId}:${authorizationCode}`)
      .digest("hex");
  }

  static async saveCard(userId, auth) {
    const encryptedAuthorizationCode = encrypt(auth.authorization_code);
    const fingerprint = this.authCodeFingerprint(userId, auth.authorization_code);
    const result = await this.query(
      `INSERT INTO payment_methods
         (user_id, provider, authorization_code, auth_fingerprint, last4, brand, exp_month, exp_year, is_default)
       VALUES ($1,'paystack',$2,$3,$4,$5,$6,$7,false)
       ON CONFLICT (user_id, provider, auth_fingerprint) DO NOTHING
       RETURNING *`,
      [
        userId,
        encryptedAuthorizationCode,
        fingerprint,
        auth.last4,
        auth.card_type,
        auth.exp_month,
        auth.exp_year,
      ],
    );
    return result.rows[0];
  }

  static async removeCard(cardId, userId) {
    const cardResult = await this.query(
      "SELECT id, is_default FROM payment_methods WHERE id=$1 AND user_id=$2",
      [cardId, userId],
    );

    if (!cardResult.rows.length) {
      throw new Error("Card not found");
    }

    await this.query("DELETE FROM payment_methods WHERE id=$1", [cardId]);

    if (cardResult.rows[0].is_default) {
      await this.query(
        `UPDATE payment_methods SET is_default=true
         WHERE user_id=$1 AND id=(SELECT id FROM payment_methods WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1)`,
        [userId],
      );
    }
  }

  static async setDefaultCard(cardId, userId) {
    return await this.transaction(async (client) => {
      await client.query("UPDATE payment_methods SET is_default=false WHERE user_id=$1", [userId]);

      let result = await client.query(
        "UPDATE payment_methods SET is_default=true WHERE id=$1 AND user_id=$2 RETURNING id",
        [cardId, userId],
      );
      if (!result.rows.length) {
        throw new Error("Card not found");
      }
    });
  }

  // CRITICAL FIX: accepts an optional externalClient so paymentController's
  // cashOnDelivery can run this alongside its subsequent status transitions
  // inside ONE transaction instead of several independently-committed ones —
  // see paymentController.js for why that matters. Falls back to its own
  // transaction when called with no externalClient, unchanged for any other
  // caller.
  static async cashOnDelivery(orderId, userId, io, externalClient = null) {
    const run = async (client) => {
      const orderResult = await client.query(
        "SELECT id, delivery_fee, driver_payout, total, user_id, status FROM orders WHERE id=$1",
        [orderId],
      );

      if (!orderResult.rows.length) {
        throw new Error("Order not found");
      }

      const order = orderResult.rows[0];
      if (order.user_id !== userId) {
        throw new Error("Not your order");
      }

      // FI-312, partner stores Stage 0 PR 4: the SECOND of the two card-only
      // guards. The controller refuses this before anything is written, with
      // a 409 and the customer message; this one exists so that no future
      // caller of the model can write cash onto a partner store's order by
      // taking a different route in. It reads inside this transaction, on
      // this client, under the same snapshot as the UPDATE below.
      //
      // Why cash can never be right here: cash_to_collect is the WHOLE order
      // total, item money included, so the driver would collect a partner
      // store's takings on its behalf -- Flash holding a store's money, which
      // is the one thing Stage 0 forbids outright. Unconditional on the
      // `partner_stores` switch, deliberately.
      const { cardOnly, storeId } = await orderIsCardOnly(orderId, client, { userId });
      if (cardOnly) {
        throw new CardOnlyError(storeId);
      }

      await client.query(
        `UPDATE orders SET payment_method='cash', payment_status='pending_cash',
         delivery_payment_method='cash', delivery_payment_status='pending_driver',
         is_cash_delivery=true, cash_to_collect=$2, updated_at=NOW()
         WHERE id=$1`,
        [orderId, order.total],
      );

      await client.query(
        `INSERT INTO payments (order_id, user_id, amount, method, provider, status, type)
         VALUES ($1,$2,$3,'cash','cash_on_delivery','pending_cash','delivery')`,
        [orderId, userId, order.total],
      );

      // FI-366: the payment-time driver broadcast that used to live here is
      // GONE, along with the preferred_driver re-fetch that existed only to
      // scope it. It emitted new_order_available the moment the customer chose
      // cash, for an order this very transaction then moves to
      // pending_store_acceptance — or to scheduled_for_morning when Flash is
      // closed, i.e. hours before anyone could act on it. A driver could
      // neither see it (Driver.getAvailableOrders requires
      // status = 'waiting_for_driver') nor accept it (assignDriver refuses any
      // other state), so the event was wrong for EVERY driver, not only a
      // trusted one. It also fired before COMMIT, on the controller's
      // externalClient, so a rollback left drivers notified about an order
      // that never reached that state at all.
      //
      // paymentController.cashOnDelivery's own comment already said this
      // notification had moved to markReadyForPickup(); only the emit was left
      // behind. markReadyForPickup does cover cash orders — it passes
      // `isCashDelivery: updatedOrder.payment_method === 'cash'` on the socket
      // event and the same flag to notifyDriversNewOrder — so nothing is
      // lost by removing this. Nothing here sent a push, so no push is lost.
      //
      // `io` is still accepted so every caller's signature is unchanged.

      return {
        success: true,
        paymentMethod: "cash",
        isCashDelivery: true,
        deliveryFee: order.delivery_fee,
      };
    };

    if (externalClient) {
      return await run(externalClient);
    }
    return await this.transaction(run);
  }

}

module.exports = Payment;