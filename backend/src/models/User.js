const BaseModel = require("./BaseModel");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { hideDriverContactUnlessActive, ORDER_ROW_FIELDS } = require("../utils/driverContact");

class User extends BaseModel {
  static tableName = "users";

  static async findByEmail(email) {
    const result = await this.query("SELECT * FROM users WHERE email = $1", [
      email,
    ]);
    return result.rows[0];
  }

  static async create(userData) {
    const { name, email, password, phone, date_of_birth } = userData;
    const password_hash = await bcrypt.hash(password, 12);
    return await super.create(this.tableName, {
      name, email, password_hash, phone: phone || null, terms_accepted: false,
      date_of_birth: date_of_birth || null,
    });
  }

  // Creates a user who registered via Apple Sign In.
  // The placeholder password is cryptographically random — they never use it.
  // apple_id (Apple's sub) is stored so we can find their account on every future sign-in.
  static async createWithApple({ name, email, appleId, placeholderPassword, emailVerified = false }) {
    const password_hash = await bcrypt.hash(placeholderPassword, 12);
    return await super.create(this.tableName, {
      name,
      email,
      password_hash,
      apple_id:       appleId,
      email_verified: emailVerified,
      terms_accepted: false,
    });
  }

  static async verifyPassword(email, password) {
    const user = await this.findByEmail(email);
    if (!user) return null;

    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) return null;

    const { password_hash, ...safeUser } = user;
    return safeUser;
  }

  static async updateProfile(userId, data) {
    const { name, phone, address, email } = data;

    const payload = { name, phone, address };

    if (email) {
      const existing = await this.query(
        "SELECT id FROM users WHERE email = $1 AND id != $2",
        [email, userId],
      );
      if (existing.rows.length) {
        throw new Error("Email already in use");
      }
      payload.email = email;
    }

    return await super.update(this.tableName, userId, payload);
  }

  static async acceptTerms(userId) {
    return await super.update(this.tableName, userId, {
      terms_accepted: true,
      terms_accepted_at: new Date(),
    });
  }

  // H8 FIX: account deletion — anonymizes PII rather than a hard DELETE.
  // A hard delete would cascade (ON DELETE CASCADE) through orders,
  // payment_methods, messages, etc., destroying financial/transactional
  // records that may be needed for accounting, disputes, or tax purposes —
  // "delete my account" should remove personal data, not the business's
  // own transaction history. Scrubs name/email/phone/address/social-login
  // ids/push token, sets an unusable random password hash, and revokes
  // every refresh token so no existing session can keep acting as this
  // user (their short-lived access token still expires within 15 minutes
  // regardless).
  // (That block describes deleteAccount, below, not rateApp — it predates
  // this function being placed between the two. Left where it is rather
  // than moved, to keep this change to FI-311.)

  // FI-311: one app rating per user per 60 seconds. This used to be a bare
  // INSERT, so the endpoint accepted any number of ratings from one user --
  // two real rows 0.68 s apart (FI-310) got in that way. The client side of
  // that is fixed (#149), but a retry, a double tap on an older build, or a
  // script can still post twice.
  //
  // Both statements below run on the transaction's own client, never
  // this.query/the pool: an advisory lock is only held for the transaction
  // that took it, so a lock taken on a different connection would protect
  // nothing. Why an advisory lock rather than a row lock: there is no row
  // yet to lock, and under READ COMMITTED two concurrent transactions each
  // take their snapshot before the other commits, so both WHERE NOT EXISTS
  // checks see nothing and both insert. Same primitive, same reasoning and
  // the same hashtext() keying as assignDriver in orderStateMachineService.
  //
  // Returns true if a row was written, false if one was skipped inside the
  // window. The caller answers 201 either way (userController.rateApp): the
  // user rated, and whether their second tap reached the table is not
  // something the app should have to handle.
  static async rateApp(userId, rating, comment) {
    const text = comment ? String(comment).trim() || null : null;
    return await this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [userId]);
      const result = await client.query(
        `INSERT INTO app_ratings (user_id, rating, comment)
         SELECT $1::uuid, $2::smallint, $3::text
         WHERE NOT EXISTS (
           SELECT 1 FROM app_ratings
           WHERE user_id = $1::uuid
             AND created_at > NOW() - INTERVAL '60 seconds'
         )`,
        [userId, rating, text],
      );
      return result.rowCount === 1;
    });
  }

  static async deleteAccount(userId) {
    // Unlike Driver.deleteAccount, this previously had no active-order
    // guard at all — a customer could delete mid-delivery, which nulls
    // phone/address immediately and would strand a driver already en
    // route with no way to reach them.
    const activeOrder = await this.query(
      `SELECT id FROM orders WHERE user_id = $1
       AND status NOT IN ('completed', 'cancelled')
       LIMIT 1`,
      [userId],
    );
    if (activeOrder.rows.length) {
      throw new Error("ACTIVE_ORDER");
    }

    // Same filter as Subscription.getPremiumStatus (status='active' AND
    // expires_at>NOW()) -- see Driver.deleteAccount's matching guard for
    // why status is checked alongside expires_at, not expires_at alone.
    const activeSub = await this.query(
      `SELECT expires_at FROM premium_subscriptions
       WHERE user_id = $1 AND status = 'active' AND expires_at > NOW()
       LIMIT 1`,
      [userId],
    );
    if (activeSub.rows.length) {
      const err = new Error("ACTIVE_SUBSCRIPTION");
      err.expiresAt = activeSub.rows[0].expires_at;
      throw err;
    }

    const anonymizedEmail = `deleted-${userId}@flash.invalid`;
    const password_hash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);

    const result = await this.query(
      `UPDATE users
       SET name = 'Deleted User', email = $2, password_hash = $3,
           phone = NULL, address = NULL, apple_id = NULL, google_id = NULL,
           push_token = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING id`,
      [userId, anonymizedEmail, password_hash],
    );

    if (!result.rows.length) {
      throw new Error("User not found");
    }

    await this.query(
      `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
  }

  static async getOrders(userId, page = 1, limit = 20) {
    const offset = (page - 1) * limit;
    const sql = `
      SELECT o.*, d.name as driver_name, d.phone as driver_phone,
             d.vehicle_type as driver_vehicle, d.profile_photo_url as driver_photo,
             d.rating as driver_rating,
             d.current_lat as driver_lat, d.current_lng as driver_lng,
             EXISTS(SELECT 1 FROM driver_ratings dr WHERE dr.order_id = o.id) as has_rating,
             json_agg(json_build_object(
               'id', oi.id, 'product_id', oi.product_id, 'product_name', oi.product_name,
               'size', oi.size, 'quantity', oi.quantity, 'unit_price', oi.unit_price, 
               'total_price', oi.total_price
             )) as items
      FROM orders o
      LEFT JOIN drivers d ON d.id = o.driver_id
      LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.user_id = $1
      GROUP BY o.id, d.id
      ORDER BY o.created_at DESC
      LIMIT $2 OFFSET $3
    `;
    const result = await this.query(sql, [userId, limit, offset]);
    // FI-028: the driver's phone and position only on orders a driver has now.
    result.rows.forEach((row) => hideDriverContactUnlessActive(row, { fields: ORDER_ROW_FIELDS }));
    return result.rows;
  }
}

module.exports = User;
