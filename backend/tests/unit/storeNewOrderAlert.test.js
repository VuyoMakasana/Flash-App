'use strict';
/**
 * tests/unit/storeNewOrderAlert.test.js
 *
 * FI-313 — the store's own new-order alert.
 *
 * A paid order reaching pending_store_acceptance fired four signals and not one
 * reached the store: the customer got a push, the 'admin' room got a socket
 * alert, and the 5-minute escalation email went to admins only. On 2026-12-23 a
 * real R400 Flash Closet order was auto-cancelled and refunded because nobody
 * had the portal open.
 *
 * Covered here:
 *   - who is told (owner_email plus the three order-visible roles, active only,
 *     de-duplicated ignoring case);
 *   - stores.owner_email being NULL, which is its real production value for
 *     Flash Closet — the store_users rows must still be found;
 *   - an empty recipient list never throws, and logs the store id and nothing
 *     else;
 *   - the email carries no customer name, address or phone;
 *   - the accept-by time is updated_at + 15 minutes, the conservative window;
 *   - sendAdminAlert's per-recipient behaviour, including a partial failure.
 */
jest.mock('../../src/config/database');

const pool = require('../../src/config/database');
const email = require('../../src/services/emailService');

const STORE_ID = '11111111-1111-1111-1111-111111111111';

// The two lookups getStoreOrderRecipients makes, in order: stores, then
// store_users. Driven by the SQL so a reordering inside the function cannot
// silently pass with the wrong rows.
function mockLookups({ ownerEmail = null, staff = [], storeFails = false, staffFails = false }) {
  pool.query = jest.fn(async (sql) => {
    if (/FROM stores/.test(sql)) {
      if (storeFails) throw new Error('connection reset');
      return { rows: [{ owner_email: ownerEmail }] };
    }
    if (/FROM store_users/.test(sql)) {
      if (staffFails) throw new Error('connection reset');
      return { rows: staff };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('getStoreOrderRecipients', () => {
  test('owner_email plus the active order-visible staff', async () => {
    mockLookups({
      ownerEmail: 'owner@store.test',
      staff: [{ email: 'manager@store.test' }, { email: 'sales@store.test' }],
    });
    expect(await email.getStoreOrderRecipients(STORE_ID)).toEqual([
      'owner@store.test', 'manager@store.test', 'sales@store.test',
    ]);
  });

  test('owner_email NULL: the store_users rows are still used (Flash Closet in production)', async () => {
    mockLookups({ ownerEmail: null, staff: [{ email: 'owner@store.test' }] });
    expect(await email.getStoreOrderRecipients(STORE_ID)).toEqual(['owner@store.test']);
  });

  test('de-duplicated ignoring case — owner_email is usually also a store_users row', async () => {
    mockLookups({
      ownerEmail: 'Owner@Store.test',
      staff: [{ email: 'owner@store.test' }, { email: 'sales@store.test' }],
    });
    expect(await email.getStoreOrderRecipients(STORE_ID)).toEqual(['Owner@Store.test', 'sales@store.test']);
  });

  test('only active rows, and only the three order-visible roles, are asked for', async () => {
    mockLookups({ ownerEmail: null, staff: [] });
    await email.getStoreOrderRecipients(STORE_ID);
    const staffCall = pool.query.mock.calls.find(([sql]) => /FROM store_users/.test(sql));
    expect(staffCall[0]).toMatch(/is_active = true/);
    expect(staffCall[1][1]).toEqual(['owner', 'store_manager', 'sales_staff']);
  });

  test('no store id: no queries, empty list', async () => {
    mockLookups({});
    expect(await email.getStoreOrderRecipients(null)).toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('the stores lookup failing does not cost the staff addresses', async () => {
    mockLookups({ storeFails: true, staff: [{ email: 'owner@store.test' }] });
    expect(await email.getStoreOrderRecipients(STORE_ID)).toEqual(['owner@store.test']);
  });

  test('the staff lookup failing does not cost owner_email', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staffFails: true });
    expect(await email.getStoreOrderRecipients(STORE_ID)).toEqual(['owner@store.test']);
  });

  test('both failing: an empty list, no throw', async () => {
    mockLookups({ storeFails: true, staffFails: true });
    expect(await email.getStoreOrderRecipients(STORE_ID)).toEqual([]);
  });
});

describe('sendStoreNewOrderEmail', () => {
  const ORDER = {
    storeId:     STORE_ID,
    orderNumber: 'FLASH-TEST-0001',
    total:       '400.00',
    itemCount:   3,
    acceptBy:    new Date('2026-12-23T10:15:00.000Z'), // 12:15 SAST
  };

  // FI-313: the store email is ONE SEND PER RECIPIENT, so every send is
  // collected. `sent` stays as the first one for the content assertions, which
  // all use a single recipient.
  async function send(order = ORDER, { fetchImpl } = {}) {
    const sends = [];
    const logs = [];
    await jest.isolateModulesAsync(async () => {
      const savedKey = process.env.RESEND_API_KEY;
      process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
      global.fetch = jest.fn(async (url, init) => {
        sends.push(JSON.parse(init.body));
        if (fetchImpl) return fetchImpl(url, init);
        return { ok: true, json: async () => ({ id: 'em_1' }) };
      });
      console.log.mockImplementation((...args) => logs.push(args.join(' ')));
      const db = require('../../src/config/database');
      db.query = pool.query;
      const m = jest.requireActual('../../src/services/emailService');
      await m.sendStoreNewOrderEmail(order);
      if (savedKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = savedKey;
    });
    return { sent: sends[0], sends, recipients: sends.flatMap((x) => x.to), logs };
  }

  test('no recipients: returns null, sends nothing, throws nothing', async () => {
    mockLookups({ ownerEmail: null, staff: [] });
    global.fetch = jest.fn();
    await expect(email.sendStoreNewOrderEmail(ORDER)).resolves.toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('the "no recipients" warning gives the store id and no address', async () => {
    mockLookups({ ownerEmail: null, staff: [] });
    await email.sendStoreNewOrderEmail(ORDER);
    const warning = console.warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(warning).toContain(STORE_ID);
    expect(warning).not.toMatch(/@/);
  });

  test('the order number, item count and total are in the email', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    const { sent } = await send();
    expect(sent.subject).toBe('New Flash order FLASH-TEST-0001 — action needed');
    expect(sent.text).toContain('FLASH-TEST-0001');
    expect(sent.text).toContain('3 items');
    expect(sent.text).toContain('R400.00');
    expect(sent.html).toContain('R400.00');
  });

  test('one item is not "1 items"', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    const { sent } = await send({ ...ORDER, itemCount: 1 });
    expect(sent.text).toContain('1 item\n');
    expect(sent.text).not.toContain('1 items');
  });

  test('the accept-by time is shown in South African time', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    const { sent } = await send();
    // 10:15 UTC is 12:15 SAST.
    expect(sent.text).toContain('12:15');
    expect(sent.html).toContain('12:15');
  });

  test('no accept-by time: the deadline sentence drops the figure rather than guessing', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    const { sent } = await send({ ...ORDER, acceptBy: null });
    expect(sent.text).toContain('Accept or reject it soon');
    expect(sent.text).not.toMatch(/Invalid Date|NaN/);
  });

  test('carries no customer name, address or phone', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    const { sent } = await send({
      ...ORDER,
      // Even if a caller passed these through, nothing renders them.
      customerName: 'Neo Douw',
      address: '12 Example Road',
      phone: '0821234567',
    });
    const body = `${sent.subject}\n${sent.text}\n${sent.html}`;
    for (const personal of ['Neo Douw', '12 Example Road', '0821234567']) {
      expect(body).not.toContain(personal);
    }
  });

  test('links to the portal Orders page', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    const { sent } = await send();
    expect(sent.html).toMatch(/href="[^"]+\/orders"/);
    expect(sent.text).toMatch(/\/orders/);
  });

  test('goes to every recipient, as one send each', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [{ email: 'sales@store.test' }] });
    const { sends, recipients } = await send();
    expect(recipients).toEqual(['owner@store.test', 'sales@store.test']);
    expect(sends).toHaveLength(2);
    // The point (founder, 2026-12-24): Flash Closet's recipients are both of
    // the founder's own addresses, and one combined email to exactly that pair
    // is what Resend suppressed. They must never share a request again.
    for (const one of sends) expect(one.to).toHaveLength(1);
  });

  test('one failed recipient does not stop the others', async () => {
    mockLookups({ ownerEmail: 'blocked@store.test', staff: [{ email: 'works@store.test' }] });
    const { sends } = await send(ORDER, {
      fetchImpl: (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.to[0] === 'blocked@store.test') {
          return { ok: false, status: 422, json: async () => ({ message: 'suppressed' }) };
        }
        return { ok: true, json: async () => ({ id: 'em_ok' }) };
      },
    });
    // Both were attempted; the working address still got the order.
    expect(sends.map((x) => x.to[0])).toEqual(['blocked@store.test', 'works@store.test']);
  });

  test('sends are logged by store id and recipient index, never by address', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [{ email: 'sales@store.test' }] });
    const { logs } = await send();
    for (const index of [0, 1]) {
      expect(logs.some((l) => l.includes(`store ${STORE_ID}: recipient ${index} sent`))).toBe(true);
    }
    expect(logs.join('\n')).not.toMatch(/@/);
  });

  test('every recipient failing is reported, and the caller never sees a silent success', async () => {
    mockLookups({ ownerEmail: 'owner@store.test', staff: [] });
    await expect(send(ORDER, {
      fetchImpl: () => ({ ok: false, status: 500, json: async () => ({ message: 'down' }) }),
    })).rejects.toThrow(new RegExp(`store ${STORE_ID}: all 1 recipient`));
  });
});

describe('sendAdminAlert: one send per recipient', () => {
  function emailModule() {
    return jest.requireActual('../../src/services/emailService');
  }

  async function withApiKey(fn) {
    const savedKey = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 're_test_key_for_unit_tests';
    try {
      return await fn();
    } finally {
      if (savedKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = savedKey;
    }
  }

  test('three recipients produce three sends of one address each', async () => {
    await jest.isolateModulesAsync(async () => {
      const sends = [];
      global.fetch = jest.fn(async (_url, init) => {
        sends.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ id: 'em_1' }) };
      });
      await withApiKey(async () => {
        const result = await emailModule().sendAdminAlert({
          alertType: 'test_alert',
          to: ['a@x.test', 'b@x.test', 'c@x.test'],
          subject: 's', text: 't', html: '<p>h</p>',
        });
        expect(result).toMatchObject({ sent: 3, total: 3 });
      });
      expect(sends.map((s) => s.to)).toEqual([['a@x.test'], ['b@x.test'], ['c@x.test']]);
    });
  });

  test('one recipient failing does not stop the others', async () => {
    await jest.isolateModulesAsync(async () => {
      const seen = [];
      global.fetch = jest.fn(async (_url, init) => {
        const body = JSON.parse(init.body);
        seen.push(body.to[0]);
        if (body.to[0] === 'blocked@x.test') {
          return { ok: false, status: 422, json: async () => ({ message: 'suppressed' }) };
        }
        return { ok: true, json: async () => ({ id: 'em_ok' }) };
      });
      await withApiKey(async () => {
        const result = await emailModule().sendAdminAlert({
          alertType: 'test_alert',
          to: ['blocked@x.test', 'works@x.test'],
          subject: 's', text: 't', html: '<p>h</p>',
        });
        // This is the whole reason for the change: the working address still
        // got the alert.
        expect(result.sent).toBe(1);
        expect(result.total).toBe(2);
        expect(result.results[0]).toMatchObject({ index: 0, ok: false });
        expect(result.results[1]).toMatchObject({ index: 1, ok: true });
      });
      expect(seen).toEqual(['blocked@x.test', 'works@x.test']);
    });
  });

  test('a failure is logged by alert type and index, never by address', async () => {
    await jest.isolateModulesAsync(async () => {
      // Resend's own message quotes the address it rejected. It must not reach
      // a log line just because the provider put it there.
      global.fetch = jest.fn(async () => ({
        ok: false, status: 422,
        json: async () => ({ message: 'The recipient blocked@x.test is on the suppression list' }),
      }));
      await withApiKey(async () => {
        await expect(emailModule().sendAdminAlert({
          alertType: 'test_alert',
          to: ['blocked@x.test'],
          subject: 's', text: 't', html: '<p>h</p>',
        })).rejects.toThrow(/all 1 recipient/);
      });
      const warnings = console.warn.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(warnings).toContain('test_alert: recipient 0 failed');
      expect(warnings).not.toContain('blocked@x.test');
      expect(warnings).toContain('[address]');
      expect(warnings).not.toMatch(/@/);
    });
  });

  test('every recipient failing still throws, so callers see a failed alert', async () => {
    await jest.isolateModulesAsync(async () => {
      global.fetch = jest.fn(async () => ({ ok: false, status: 500, json: async () => ({ message: 'down' }) }));
      await withApiKey(async () => {
        await expect(emailModule().sendAdminAlert({
          alertType: 'test_alert',
          to: ['a@x.test', 'b@x.test'],
          subject: 's', text: 't', html: '<p>h</p>',
        })).rejects.toThrow(/all 2 recipient\(s\) failed/);
      });
    });
  });

  test('an empty recipient list sends nothing and does not throw', async () => {
    await jest.isolateModulesAsync(async () => {
      global.fetch = jest.fn();
      await withApiKey(async () => {
        const result = await emailModule().sendAdminAlert({
          alertType: 'test_alert', to: [], subject: 's', text: 't', html: '<p>h</p>',
        });
        expect(result).toMatchObject({ sent: 0, total: 0 });
      });
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});
