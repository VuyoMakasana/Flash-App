'use strict';
/**
 * tests/unit/alertStageA2.test.js
 *
 * Stage A PR 2: the instant-tier events that alerted nobody (FI-346) now go
 * through alertService.raise(), and the four senders that already emailed are
 * routed through it too.
 *
 * Three properties are worth pinning mechanically, because a human reading a
 * diff will miss all three:
 *
 *   1. NO PERSONAL DATA IN ANY ALERT BODY (founder, 2026-12-25). Every
 *      raise() call in src/ is read from the source and checked for a name,
 *      an email address, a phone number, an address, a free-text reason or
 *      anything chat-shaped. This is the test that would have caught the
 *      driver-application alert, which carried the driver's name and email
 *      address for weeks.
 *   2. EVERY EVENT KEY EXISTS. raise() only warns on an unknown key, at
 *      runtime, on a path nobody watches -- so a typo would silently cost
 *      the alert. Every key used anywhere in src/ is checked against
 *      ALERT_EVENTS.
 *   3. ROUTING DID NOT SILENCE A WORKING ALERT. driver_connection_lost and
 *      driver_documents_submitted emailed before this PR, and both sat in the
 *      registry's WhatsApp tier with `channels: []`. Routing them through
 *      raise() while that stood would have sent nothing at all, so they were
 *      moved; this test fails if either loses its email channel again.
 *
 * Then the two cheapest call sites are driven for real (the SOS controller
 * and ChatReport.create), because those two bodies are the ones where
 * personal data would be most tempting and most harmful.
 *
 * SOS is the ONE exception, by the founder's decision of 2026-12-25, for
 * safety: its body carries the live-location maps link and a direct link to
 * the alert in the admin panel, because in an emergency speed beats the
 * rule. The tests below pin BOTH halves of that exception -- what it must
 * now carry, and the addresses and names that stay out even here.
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src');

// Files that raise alerts: the call sites the alert-centre PR added or
// routed, plus every alert site added since. A new file that raises alerts
// belongs here, so the no-personal-data sweep below covers it from the day it
// is written rather than the day somebody remembers.
const FILES = [
  'server.js',
  'controllers/sosController.js',
  'controllers/driverController.js',
  'controllers/orderController.js',
  'services/orderChargeService.js',
  'services/orderStateMachineService.js',
  'models/ChatReport.js',
  'models/Return.js',
  // Partner stores Stage 0 PR 8.
  'services/storeTestWindow.js',
  'jobs/storeGateWatchJob.js',
  'adminStoreGateActions.js',
  // Partner stores Stage 0 PR 9 (FI-374). storeProfileController is the one
  // that matters most here: the founder's instruction (2026-12-28) is that the
  // pin-moved alert carries NO COORDINATES, because a small shop may be
  // trading from someone's home. 'lat' and 'lng' are already in FORBIDDEN
  // below, so this sweep is what holds that promise.
  'controllers/storeProfileController.js',
  'controllers/storePayoutController.js',
];

const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

// Every raise({ ... }) call in a file, as source text. Brace-counted rather
// than regexed, so a nested template or object cannot end a block early.
function raiseCalls(text) {
  const calls = [];
  const marker = '.raise({';
  let at = text.indexOf(marker);
  while (at !== -1) {
    const start = at + marker.length - 1;
    let depth = 0;
    let end = start;
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    calls.push(text.slice(start, end + 1));
    at = text.indexOf(marker, end);
  }
  return calls;
}

// Only the `lines` and `title` a recipient actually sees, with the comments
// stripped: the comments above these calls say the words "name" and "address"
// on purpose, explaining what is deliberately absent.
function bodyOf(call) {
  return call
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

describe('no alert body carries personal data', () => {
  // Field names that would put a person into an alert. Matched against the
  // body text, so `order.pickup_address` and `d.name` are both caught.
  const FORBIDDEN = [
    'name', 'email', 'phone', 'address', 'lat', 'lng',
    'reason', 'comment', 'message_text', 'chat',
  ];

  // The only reads of a forbidden field that are allowed, each with the
  // reason it is not personal data. Anything NOT on this list fails, so a new
  // one cannot slip in -- it has to be added here, deliberately, with a
  // reason somebody can argue with in review.
  const ALLOWED = {
    // THE FOUNDER'S SAFETY EXCEPTION (2026-12-25), for SOS and nothing else:
    // an SOS body carries the live-location maps link, because in an
    // emergency speed beats the rule. The coordinates are read into
    // `mapsLink` above the raise() call, so they do not appear as a property
    // read inside the body -- the 'the SOS alert' tests below pin the
    // exception itself, against real coordinates, including the addresses
    // and names that stay out even here. Nothing is allowed through the
    // sweep for this file.

    // An INTERNAL enum ('duplicate', 'cancelled_order', ...) indexing a table
    // of fixed English titles. Never user text, never a person.
    'services/orderChargeService.js': ['.reason'],
  };

  test.each(FILES)('%s', (rel) => {
    const calls = raiseCalls(read(rel));
    expect(calls.length).toBeGreaterThan(0);
    const allowed = ALLOWED[rel] || [];
    for (const call of calls) {
      const body = bodyOf(call);
      for (const word of FORBIDDEN) {
        // `order_number`, `orderNumber` and `alertErr.message` are not
        // personal; the check is on property reads that would be.
        const hits = (body.match(new RegExp(`[.\\[]\\s*['"\`]?${word}\\b`, 'gi')) || [])
          .filter((hit) => !allowed.includes(hit.replace(/\s+/g, '')));
        expect({ file: rel, word, hits }).toEqual({ file: rel, word, hits: [] });
      }
    }
  });

  test('every raise body is made of lines, a title and an event only', () => {
    const allowed = new Set(['event', 'title', 'lines', 'link']);
    for (const rel of FILES) {
      for (const call of raiseCalls(read(rel))) {
        const keys = bodyOf(call).match(/^\s{2,}([a-zA-Z]+):/gm) || [];
        for (const raw of keys) {
          const key = raw.trim().replace(':', '');
          if (allowed.has(key)) continue;
          // Anything else would be a new shape raise() does not read.
          expect({ file: rel, key }).toEqual({ file: rel, key: '(an allowed key)' });
        }
      }
    }
  });
});

describe('every event key raised anywhere exists in the registry', () => {
  const { ALERT_EVENTS } = require('../../src/services/alertService');

  test('no typo can cost an alert silently', () => {
    const used = new Set();
    for (const rel of FILES) {
      for (const call of raiseCalls(read(rel))) {
        const m = bodyOf(call).match(/event:\s*'([a-z_]+)'/);
        if (m) used.add(m[1]);
      }
    }
    expect(used.size).toBeGreaterThanOrEqual(10);
    for (const key of used) {
      expect({ key, known: Object.keys(ALERT_EVENTS).includes(key) }).toEqual({ key, known: true });
    }
  });

  test('the ten events this PR wires are all instant-tier', () => {
    const wired = [
      'driver_reassigned', 'driver_suspended', 'order_stuck_delivered',
      'chat_report', 'return_requested', 'order_new_paid',
      'sos', 'payment_stray', 'driver_connection_lost', 'driver_documents_submitted',
    ];
    for (const key of wired) {
      expect(ALERT_EVENTS[key]).toBeDefined();
      expect(ALERT_EVENTS[key].tier).toBe('instant');
    }
  });

  test('routing a sender through raise() did not silence it', () => {
    // These two emailed before this PR, from their own call sites. If their
    // channel list were empty, raise() would find no adapter to call and
    // both alerts would go quiet -- the one regression this PR could cause.
    for (const key of ['driver_connection_lost', 'driver_documents_submitted', 'sos', 'payment_stray']) {
      expect(ALERT_EVENTS[key].channels).toContain('email');
    }
  });
});

describe('the SOS alert', () => {
  let alertService;
  let db;
  let SosAlert;
  let SosController;
  const NODE_ENV_BEFORE = process.env.NODE_ENV;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../src/config/database', () => ({ query: jest.fn() }));
    jest.doMock('../../src/models/SosAlert', () => ({ create: jest.fn() }));
    jest.doMock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({}) }));
    db = require('../../src/config/database');
    SosAlert = require('../../src/models/SosAlert');
    alertService = require('../../src/services/alertService');
    SosController = require('../../src/controllers/sosController');
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
    // The link tests set NODE_ENV; nothing may leak out of here.
    if (NODE_ENV_BEFORE === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = NODE_ENV_BEFORE;
  });

  const trigger = async () => {
    db.query.mockResolvedValue({
      rows: [{
        id: 'order-1',
        order_number: 'FLASH-TEST-0001',
        user_id: 'user-1',
        driver_id: 'driver-1',
        status: 'in_transit',
        pickup_address: '12 Secret Street, Sandton',
        dropoff_address: '99 Private Road, Rosebank',
      }],
    });
    SosAlert.create.mockResolvedValue({
      id: 'sos-1', lat: -26.1076, lng: 28.0567, created_at: new Date().toISOString(),
    });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await SosController.trigger(
      {
        params: { orderId: 'order-1' },
        body: { lat: -26.1076, lng: 28.0567 },
        userRole: 'user',
        userId: 'user-1',
        app: { get: () => null },
      },
      res,
    );
    return res;
  };

  test('is raised through alertService, not the old email sender', async () => {
    await trigger();
    expect(alertService.raise).toHaveBeenCalledTimes(1);
    const call = alertService.raise.mock.calls[0][0];
    expect(call.event).toBe('sos');
    expect(call.title).toContain('SOS ALERT');
    expect(call.title).toContain('FLASH-TEST-0001');
  });

  // THE FOUNDER'S SAFETY EXCEPTION (2026-12-25). SOS is the only alert whose
  // body may carry personal data, and only these two pieces of it: the live
  // location, and a link straight to the alert. Everything else about a
  // person still stays out, which is the half of the exception that is easy
  // to lose later -- so both halves are pinned here.
  test('carries the live-location maps link and a direct admin-panel link', async () => {
    process.env.NODE_ENV = 'production';
    await trigger();
    const call = alertService.raise.mock.calls[0][0];
    const body = call.lines.join('\n');
    expect(body).toContain('https://www.google.com/maps/search/?api=1&query=-26.1076,28.0567');
    expect(call.link).toBe(
      'https://api.flashdelivery.co.za/admin-panel/resources/sos_alerts/records/sos-1/show',
    );
  });

  // The link has to reach the ADMIN PANEL, which the backend serves at
  // api.flashdelivery.co.za -- NOT APP_URL, which is the public site
  // (founder, 2026-12-25: a link built on APP_URL would be dead).
  test('the production link starts with the API host and the admin-panel path', async () => {
    process.env.NODE_ENV = 'production';
    await trigger();
    expect(alertService.raise.mock.calls[0][0].link)
      .toMatch(/^https:\/\/api\.flashdelivery\.co\.za\/admin-panel\//);
  });

  test('says so plainly when no location was recorded, with no empty maps link', async () => {
    SosAlert.create.mockResolvedValue({ id: 'sos-2', lat: null, lng: null });
    db.query.mockResolvedValue({
      rows: [{ id: 'order-1', order_number: 'FLASH-TEST-0001', user_id: 'user-1', status: 'in_transit' }],
    });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await SosController.trigger(
      { params: { orderId: 'order-1' }, body: {}, userRole: 'user', userId: 'user-1', app: { get: () => null } },
      res,
    );
    const body = alertService.raise.mock.calls[0][0].lines.join('\n');
    expect(body).toContain('No live location was provided');
    expect(body).not.toContain('google.com/maps');
  });

  test('outside production the link is left out rather than pointing at localhost', async () => {
    process.env.NODE_ENV = 'test';
    await trigger();
    expect(alertService.raise.mock.calls[0][0].link).toBeNull();
  });

  test('carries no address and nobody\'s name, even with the exception', async () => {
    process.env.NODE_ENV = 'production';
    await trigger();
    const call = alertService.raise.mock.calls[0][0];
    const body = [call.title, ...call.lines, call.link].join('\n');
    expect(body).not.toContain('Secret Street');
    expect(body).not.toContain('Private Road');
    expect(body).not.toContain('Sandton');
    expect(body).not.toContain('Rosebank');
    // What it does carry: the order, the alert, and where to look.
    expect(body).toContain('FLASH-TEST-0001');
    expect(body).toContain('sos-1');
    expect(body).toContain('admin panel');
  });

  test('still answers the person in danger even if the alert throws', async () => {
    alertService.raise.mockRejectedValue(new Error('alert exploded'));
    const res = await trigger();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

describe('a chat report', () => {
  let alertService;
  let ChatReport;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../src/services/alertService', () => ({ raise: jest.fn().mockResolvedValue({}) }));
    alertService = require('../../src/services/alertService');
    ChatReport = require('../../src/models/ChatReport');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  const create = async (reason) => {
    ChatReport.query = jest.fn()
      .mockResolvedValueOnce({ rows: [{ user_id: 'user-1', driver_id: 'driver-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'report-1', created_at: new Date().toISOString() }] });
    return ChatReport.create('order-1', 'user-1', 'user', reason, null);
  };

  test('is raised, and the free-text reason never reaches the body', async () => {
    await create('The driver swore at me, call me on 082 555 1234, I live at 7 Oak Ave');
    expect(alertService.raise).toHaveBeenCalledTimes(1);
    const call = alertService.raise.mock.calls[0][0];
    expect(call.event).toBe('chat_report');
    const body = call.lines.join('\n');
    expect(body).not.toContain('082 555 1234');
    expect(body).not.toContain('Oak Ave');
    expect(body).not.toContain('swore');
    expect(body).toContain('report-1');
    expect(body).toContain('order-1');
    expect(body).toContain('admin panel');
  });

  test('a failed alert never fails the report', async () => {
    alertService.raise.mockRejectedValue(new Error('alert exploded'));
    await expect(create('anything')).resolves.toEqual(expect.objectContaining({ id: 'report-1' }));
  });
});
