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
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'src');

// Files that raise alerts, with the call sites this PR added or routed.
const FILES = [
  'server.js',
  'controllers/sosController.js',
  'controllers/driverController.js',
  'services/orderChargeService.js',
  'services/orderStateMachineService.js',
  'models/ChatReport.js',
  'models/Return.js',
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
    // A null CHECK on the coordinates, choosing between two fixed sentences.
    // Neither sentence contains a coordinate: the 'carries neither address
    // nor the live coordinates' test below proves that against real values.
    'controllers/sosController.js': ['.lat', '.lng'],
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

  test('carries neither address nor the live coordinates', async () => {
    await trigger();
    const body = alertService.raise.mock.calls[0][0].lines.join('\n');
    expect(body).not.toContain('Secret Street');
    expect(body).not.toContain('Private Road');
    expect(body).not.toContain('Sandton');
    expect(body).not.toContain('-26.1076');
    expect(body).not.toContain('28.0567');
    expect(body).not.toContain('google.com/maps');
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
