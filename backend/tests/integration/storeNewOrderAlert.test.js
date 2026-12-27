'use strict';
/**
 * tests/integration/storeNewOrderAlert.test.js
 *
 * FI-313 — the store's new-order alert, against a REAL local Postgres.
 *
 * The unit test pins the shape of the email and who is chosen. This pins what
 * only a real database can show: that the recipient SQL actually matches the
 * live schema (stores.owner_email nullable, store_users.is_active, the role
 * CHECK constraint's exact values), and that a real paid ->
 * pending_store_acceptance transition carries the alert all the way out.
 *
 * The production case this exists for: Flash Closet's stores.owner_email is
 * NULL and its only active order-visible account is an owner row in
 * store_users. A lookup that treated owner_email as the source would find
 * nobody and send nothing -- which is indistinguishable, from the outside,
 * from the bug this whole change is fixing.
 *
 * No email leaves the machine: global.fetch is replaced, so the Resend call is
 * captured rather than made. Every row this file creates is tagged and deleted
 * in afterAll. Skipped without DATABASE_URL (tests/setup/testEnv.js refuses
 * anything that is not a local database).
 */
const crypto = require('crypto');

const hasDb = Boolean(process.env.DATABASE_URL);
const d = hasDb ? describe : describe.skip;

// emailService reads RESEND_API_KEY once, at module load, to decide between the
// Resend API and SMTP. So it has to be set before the first require of it --
// setting it in beforeEach is too late, and the sends fall through to the
// dev-mode console branch instead of the (stubbed) fetch.
const SAVED_RESEND_KEY = process.env.RESEND_API_KEY;
process.env.RESEND_API_KEY = 're_test_key_for_integration_tests';

d('FI-313 store new-order alert', () => {
  const tag = `fi313-${crypto.randomBytes(4).toString('hex')}`;
  let pool;
  let updateOrderStatus;
  let getStoreOrderRecipients;
  let storeId;
  let userId;
  let sends;

  const email = (local) => `${tag}-${local}@example.test`;
  const CUSTOMER_NAME = 'Qq Shopper Qq';

  // The alert is fired WITHOUT await (founder, 2026-12-24), so updateOrderStatus
  // returns before the recipient lookups and sends have run. These wait for the
  // real work rather than assuming a fixed number of microtasks.
  const waitForSends = async (n, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (sends.length < n && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return sends.length;
  };
  // For "nothing should be sent": give it a real chance to send, then assert.
  const settle = () => new Promise((r) => setTimeout(r, 300));
  const recipientsOf = () => sends.flatMap((x) => x.to);

  const addStoreUser = (local, role, isActive = true) => pool.query(
    `INSERT INTO store_users (store_id, name, email, password_hash, role, is_active)
     VALUES ($1, $2, $3, 'x', $4, $5) RETURNING id`,
    [storeId, `${tag}-${local}`, email(local), role, isActive],
  );

  const makePaidOrder = async (n, { items = [] } = {}) => {
    const o = await pool.query(
      `INSERT INTO orders (user_id, store_id, order_number, subtotal, delivery_fee, total,
                           status, payment_status, payment_method,
                           pickup_address, dropoff_address)
       VALUES ($1, $2, $3, 310.00, 90.00, 400.00, 'paid', 'paid', 'card', 'Store', 'Home')
       RETURNING id, order_number`,
      [userId, storeId, `${tag}-${n}`],
    );
    for (const item of items) {
      await pool.query(
        `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, total_price)
         VALUES ($1, 'p-1', 'Flash Tee', $2, 100.00, $3)`,
        [o.rows[0].id, item, 100 * item],
      );
    }
    return o.rows[0];
  };

  beforeAll(async () => {
    pool = require('../../src/config/database');
    ({ updateOrderStatus } = require('../../src/services/orderStateMachineService'));
    ({ getStoreOrderRecipients } = require('../../src/services/emailService'));

    const s = await pool.query(
      `INSERT INTO stores (name, status, is_active, is_flash_owned) VALUES ($1, 'approved', true, true) RETURNING id`,
      [tag],
    );
    storeId = s.rows[0].id;

    // A name that shares nothing with the tag, because the tag is also the
    // order-number prefix and the order number is SUPPOSED to be in the email.
    const u = await pool.query(
      `INSERT INTO users (name, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
      [CUSTOMER_NAME, email('customer')],
    );
    userId = u.rows[0].id;
  });

  beforeEach(() => {
    sends = [];
    global.fetch = jest.fn(async (_url, init) => {
      sends.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ id: 'em_test' }) };
    });
  });

  afterEach(async () => {
    await pool.query('DELETE FROM store_users WHERE store_id = $1', [storeId]);
    await pool.query('UPDATE stores SET owner_email = NULL WHERE id = $1', [storeId]);
  });

  afterAll(async () => {
    if (SAVED_RESEND_KEY === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = SAVED_RESEND_KEY;
    if (!pool) return;
    await pool.query(
      'DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE store_id = $1)',
      [storeId],
    );
    await pool.query('DELETE FROM orders WHERE store_id = $1', [storeId]);
    await pool.query('DELETE FROM store_users WHERE store_id = $1', [storeId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.query('DELETE FROM stores WHERE id = $1', [storeId]);
  });

  // ── The recipient SQL, against the real schema ───────────────────────────

  test('owner_email NULL with one active owner in store_users: that owner is found (Flash Closet)', async () => {
    await addStoreUser('owner', 'owner');
    expect(await getStoreOrderRecipients(storeId)).toEqual([email('owner')]);
  });

  test('all three order-visible roles are included, the other three are not', async () => {
    await addStoreUser('owner', 'owner');
    await addStoreUser('manager', 'store_manager');
    await addStoreUser('sales', 'sales_staff');
    await addStoreUser('finance', 'finance');
    await addStoreUser('stock', 'inventory_staff');
    await addStoreUser('marketing', 'marketing');

    const recipients = await getStoreOrderRecipients(storeId);
    expect(recipients.sort()).toEqual([email('manager'), email('owner'), email('sales')].sort());
  });

  test('an inactive order-visible user is excluded', async () => {
    await addStoreUser('owner', 'owner');
    await addStoreUser('gone', 'sales_staff', false);
    expect(await getStoreOrderRecipients(storeId)).toEqual([email('owner')]);
  });

  test('owner_email set and also present as a store_users row: counted once', async () => {
    await addStoreUser('owner', 'owner');
    await pool.query('UPDATE stores SET owner_email = $2 WHERE id = $1', [storeId, email('OWNER').toUpperCase()]);
    const recipients = await getStoreOrderRecipients(storeId);
    expect(recipients).toHaveLength(1);
  });

  test('a store with nobody at all: an empty list, no throw', async () => {
    expect(await getStoreOrderRecipients(storeId)).toEqual([]);
  });

  // ── The whole path: a real transition sends a real request ───────────────

  test('a real paid -> pending_store_acceptance transition emails the store', async () => {
    await addStoreUser('owner', 'owner');
    await addStoreUser('sales', 'sales_staff');
    const order = await makePaidOrder('a', { items: [2, 1] });

    const updated = await updateOrderStatus(order.id, 'pending_store_acceptance');
    expect(updated.status).toBe('pending_store_acceptance');

    // One send per recipient, so two recipients means two requests.
    await waitForSends(2);
    expect(sends).toHaveLength(2);
    for (const one of sends) expect(one.to).toHaveLength(1);
    expect(recipientsOf().sort()).toEqual([email('owner'), email('sales')].sort());
    expect(sends[0].subject).toContain(order.order_number);
    // 2 + 1 units, summed from order_items by the real SQL.
    expect(sends[0].text).toContain('3 items');
    expect(sends[0].text).toContain('R400.00');
  });

  test('the email carries no customer name, address or phone', async () => {
    await addStoreUser('owner', 'owner');
    const order = await makePaidOrder('b', { items: [1] });

    await updateOrderStatus(order.id, 'pending_store_acceptance');
    await waitForSends(1);

    const body = `${sends[0].subject}\n${sends[0].text}\n${sends[0].html}`;
    expect(body).not.toContain(CUSTOMER_NAME);
    expect(body).not.toContain(email('customer'));
    expect(body).not.toContain('Home'); // the dropoff address
    // The order number, which is tagged, IS supposed to be there.
    expect(body).toContain(order.order_number);
  });

  test('a store with no recipients: the transition still succeeds and nothing is sent', async () => {
    const order = await makePaidOrder('c', { items: [1] });

    const updated = await updateOrderStatus(order.id, 'pending_store_acceptance');
    await settle();

    expect(updated.status).toBe('pending_store_acceptance');
    expect(sends).toHaveLength(0);
  });

  test('the order is emailed once: the state machine cannot re-enter the state', async () => {
    await addStoreUser('owner', 'owner');
    const order = await makePaidOrder('d', { items: [1] });

    await updateOrderStatus(order.id, 'pending_store_acceptance');
    await waitForSends(1);
    expect(sends).toHaveLength(1);

    // pending_store_acceptance -> pending_store_acceptance is not a real
    // transition, which is exactly why no idempotency flag is needed.
    await updateOrderStatus(order.id, 'pending_store_acceptance');
    await settle();
    expect(sends).toHaveLength(1);
  });
});
