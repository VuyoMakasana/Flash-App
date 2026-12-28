'use strict';

/**
 * The rejection email's CONTENT -- partner stores Stage 0 PR 9.
 *
 * Two things were broken before this PR, not one:
 *   1. the reason was never captured (the action had no form, so
 *      request.payload.reason was always undefined and rejection_reason was
 *      always written NULL), and
 *   2. nothing was ever sent to the applicant at all.
 *
 * This is also the ONLY email in this codebase whose body carries text an
 * admin typed, going to someone outside Flash. The founder's condition
 * (2026-12-28): escape it in the HTML part, strip control characters in the
 * text part, cap the length. Tested here with real markup and a real link.
 *
 * HOW THE BODY IS CAPTURED. sendEmail() is module-local, so spying on the
 * module's exports does not intercept it -- a spy there would have passed
 * while testing nothing. Instead this sets a fake RESEND_API_KEY before the
 * module loads and mocks global fetch, which is the real delivery path
 * (sendViaResendApi), and reads the JSON body that would have been posted.
 */

const FAKE_KEY = 're_test_not_a_real_key';

let emailService;

beforeAll(() => {
  process.env.RESEND_API_KEY = FAKE_KEY;
  jest.resetModules();
  emailService = require('../../src/services/emailService');
});

afterAll(() => {
  delete process.env.RESEND_API_KEY;
});

beforeEach(() => {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ id: 'msg_test_1' }),
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  delete global.fetch;
});

/** What would have been posted to Resend. */
function posted() {
  expect(global.fetch).toHaveBeenCalledTimes(1);
  return JSON.parse(global.fetch.mock.calls[0][1].body);
}

// The reason an admin might plausibly type, and the kind a careless one might.
const MARKUP_REASON = 'We could not verify <b>your address</b> & the photos '
  + '<script>alert("x")</script> looked wrong. See https://example.com/help?a=1&b=2';

describe('sendStoreApplicationRejectedEmail', () => {
  test('it goes to the applicant with a subject that is not a slap', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', {
      ownerName: 'Thandi', reason: 'Not enough stock lines.',
    });

    const body = posted();
    expect(body.to).toEqual(['a@b.test']);
    expect(body.subject).toBe('About your Flash store application');
  });

  test('the reason reaches the applicant verbatim in the text part', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', {
      ownerName: 'Thandi', reason: 'We could not verify the business address you gave us.',
    });

    const { text } = posted();
    expect(text).toContain('Hi Thandi,');
    expect(text).toContain('We could not verify the business address you gave us.');
    expect(text).toMatch(/aren't able to approve it/);
  });

  test('MARKUP AND LINKS: escaped in the HTML part, never live tags', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', {
      ownerName: 'Thandi', reason: MARKUP_REASON,
    });

    const { html, text } = posted();

    // The admin's markup is shown as characters, not interpreted.
    expect(html).toContain('&lt;b&gt;your address&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>your address</b>');
    // Ampersands, in the prose and inside the link, are escaped too.
    expect(html).toContain('&amp;');
    expect(html).not.toMatch(/help\?a=1&b=2/);
    expect(html).toContain('help?a=1&amp;b=2');

    // The text part is plain by definition and carries it as typed.
    expect(text).toContain('<b>your address</b>');
    expect(text).toContain('https://example.com/help?a=1&b=2');
  });

  test('a name with markup in it is escaped as well', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', {
      ownerName: '<img src=x onerror=alert(1)>', reason: 'No.',
    });

    expect(posted().html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(posted().html).not.toContain('<img src=x');
  });

  test('no reason given: the email still makes sense and shows no empty box', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', { ownerName: 'Thandi' });

    const { text, html } = posted();
    expect(text).toMatch(/aren't able to approve it/);
    expect(text).toMatch(/welcome to apply again/);
    // The reason block is omitted entirely rather than rendered empty.
    expect(html).not.toContain('white-space:pre-wrap');
  });

  test('no name given: it still addresses them', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', { reason: 'No.' });
    expect(posted().text).toContain('Hi there,');
  });

  test('NO INTERNAL DETAIL: no gate names, no provider, no portal link', async () => {
    await emailService.sendStoreApplicationRejectedEmail('a@b.test', {
      ownerName: 'Thandi', reason: 'Could not verify the address.',
    });

    const { text, html } = posted();
    const body = `${text}\n${html}`.toLowerCase();

    for (const leak of ['gate', 'subaccount', 'paystack', 'admin-panel',
      'set-password', 'is_flash_owned', 'suspended']) {
      expect(body).not.toContain(leak);
    }
  });
});
