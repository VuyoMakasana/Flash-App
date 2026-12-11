/**
 * C2 (FI-118): a release can never be published, or run, against localhost.
 */
const fs = require('fs');
const path = require('path');

const {
  PRODUCTION_API_BASE_URL,
  resolveApiAddress,
  assertPublishableApiAddress,
  reportApiAddressProblem,
} = require('../services/apiAddress');

const APP_ROOT = path.join(__dirname, '..');

describe('resolveApiAddress (what the app talks to)', () => {
  test('development: no address means the local backend', () => {
    expect(resolveApiAddress({ value: undefined, isDev: true }))
      .toEqual({ url: 'http://localhost:3000', problem: null });
  });

  test('development: a LAN address is kept', () => {
    expect(resolveApiAddress({ value: 'http://192.168.1.5:3000/', isDev: true }).url)
      .toBe('http://192.168.1.5:3000');
  });

  test('release: the production address is used as is', () => {
    expect(resolveApiAddress({ value: 'https://api.flashdelivery.co.za/', isDev: false }))
      .toEqual({ url: PRODUCTION_API_BASE_URL, problem: null });
  });

  test.each([
    [undefined, 'missing'],
    ['', 'missing'],
    ['   ', 'missing'],
    ['http://localhost:3000', 'not_https'],
    ['https://localhost:3000', 'local'],
    ['https://127.0.0.1', 'local'],
    ['https://192.168.1.5:3000', 'local'],
    ['https://10.0.0.2', 'local'],
    ['https://172.20.1.1', 'local'],
    ['http://api.flashdelivery.co.za', 'not_https'],
    ['api.flashdelivery.co.za', 'invalid'],
  ])('release: %p never reaches the app; the production address is used (%s)', (value, problem) => {
    expect(resolveApiAddress({ value, isDev: false }))
      .toEqual({ url: PRODUCTION_API_BASE_URL, problem });
  });
});

describe('assertPublishableApiAddress (the publish/build guard)', () => {
  test.each(['development', 'test'])('a %s run is never stopped', (NODE_ENV) => {
    expect(() => assertPublishableApiAddress({ NODE_ENV })).not.toThrow();
  });

  test.each([
    ['production (expo export / eas update)', 'production'],
    ['no NODE_ENV (eas-cli reading the config)', undefined],
  ])('%s without the address stops with a clear message', (_label, NODE_ENV) => {
    expect(() => assertPublishableApiAddress({ NODE_ENV }))
      .toThrow(/Stopped: EXPO_PUBLIC_API_BASE_URL is not set/);
    expect(() => assertPublishableApiAddress({ NODE_ENV }))
      .toThrow(/\$env:EXPO_PUBLIC_API_BASE_URL = "https:\/\/api\.flashdelivery\.co\.za"/);
  });

  test('localhost from an .env file is stopped', () => {
    expect(() => assertPublishableApiAddress({
      NODE_ENV: 'production', EXPO_PUBLIC_API_BASE_URL: 'http://localhost:3000',
    })).toThrow(/does not start with https/);
    expect(() => assertPublishableApiAddress({
      NODE_ENV: 'production', EXPO_PUBLIC_API_BASE_URL: 'https://192.168.1.5:3000',
    })).toThrow(/local network/);
  });

  test('another https server (e.g. the old Render address) needs an explicit yes', () => {
    const env = { NODE_ENV: 'production', EXPO_PUBLIC_API_BASE_URL: 'https://flash-app-hplc.onrender.com' };
    expect(() => assertPublishableApiAddress(env)).toThrow(/not the production address/);
    expect(() => assertPublishableApiAddress({ ...env, FLASH_ALLOW_NON_PRODUCTION_API: 'true' })).not.toThrow();
  });

  test('the production address passes, with or without a trailing slash', () => {
    expect(() => assertPublishableApiAddress({
      NODE_ENV: 'production', EXPO_PUBLIC_API_BASE_URL: 'https://api.flashdelivery.co.za',
    })).not.toThrow();
    expect(() => assertPublishableApiAddress({
      NODE_ENV: 'production', EXPO_PUBLIC_API_BASE_URL: 'https://api.flashdelivery.co.za/',
    })).not.toThrow();
  });
});

describe('app.config.js runs the guard', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    jest.resetModules();
  });

  test('a release config without the address stops', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.EXPO_PUBLIC_API_BASE_URL;
    const config = require('../app.config.js');
    expect(() => config()).toThrow(/Stopped: EXPO_PUBLIC_API_BASE_URL is not set/);
  });

  test('with the address the config is unchanged (same runtime policy)', () => {
    process.env.NODE_ENV = 'production';
    process.env.EXPO_PUBLIC_API_BASE_URL = 'https://api.flashdelivery.co.za';
    const { expo } = require('../app.config.js')();
    expect(expo.runtimeVersion).toEqual({ policy: 'appVersion' });
    expect(typeof expo.version).toBe('string');
  });
});

describe('reportApiAddressProblem (decision E3)', () => {
  test('a fallback is reported to Sentry with the kind of problem only', () => {
    const sentry = { captureMessage: jest.fn() };
    expect(reportApiAddressProblem('missing', sentry)).toBe(true);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    const [message, context] = sentry.captureMessage.mock.calls[0];
    expect(message).toMatch(/using the production address/);
    expect(context).toEqual({ level: 'error', tags: { api_address_problem: 'missing' } });
  });

  test('nothing is reported when the address is fine', () => {
    const sentry = { captureMessage: jest.fn() };
    expect(reportApiAddressProblem(null, sentry)).toBe(false);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });
});

describe('no other fallback address is left in the app', () => {
  const files = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (['node_modules', '__tests__', '.expo', 'dist', 'ios', 'android'].includes(name) || name.startsWith('.')) continue;
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (/\.(js|jsx|ts|tsx)$/.test(name)) files.push(full);
    }
  };
  walk(APP_ROOT);

  test.each(['localhost:3000', 'onrender.com'])('only services/apiAddress.js mentions %s', (needle) => {
    const hits = files
      .filter((f) => fs.readFileSync(f, 'utf8').includes(needle))
      .map((f) => path.relative(APP_ROOT, f).replace(/\\/g, '/'));
    expect(hits.filter((f) => f !== 'services/apiAddress.js' && !f.startsWith('scripts/'))).toEqual([]);
  });
});
