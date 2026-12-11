/**
 * G7: the animated splash on every cold start.
 *   - fades away once, and only when its intro has finished AND the app is
 *     ready;
 *   - a hard maximum (MAX_SPLASH_MS) ends it even if the app never is ready;
 *   - Reduce Motion: the still logo, then a short fade;
 *   - signed-out customers see it once (it is no longer an AuthStack route).
 */
import React from 'react';
import fs from 'fs';
import path from 'path';
import { AccessibilityInfo, Animated } from 'react-native';
import { render, act } from '@testing-library/react-native';
import SplashScreen, { MAX_SPLASH_MS } from '../screens/SplashScreen';

jest.setTimeout(30000);

// The native animation driver is a stub under jest and never reports an
// animation as finished. Like Skeleton.test.js, Animated is replaced here:
// each animation "finishes" after its own duration on the fake clock, and
// the intro sequence after INTRO_MS (about the real intro's length).
const INTRO_MS = 1250; // 400 + 300 + 250 + 300 ms
const fakeAnimation = (ms) => ({
  start: (cb) => { setTimeout(() => cb && cb({ finished: true }), ms); },
  stop: jest.fn(),
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Animated, 'sequence').mockImplementation(() => fakeAnimation(INTRO_MS));
  jest.spyOn(Animated, 'timing').mockImplementation((_value, config) => fakeAnimation(config.duration));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// Lets the (mocked) Reduce Motion answer arrive, as it does on a phone well
// inside the splash's 150 ms wait.
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

// Moves the fake clock in small steps so React re-renders (and schedules
// the next animation) between them, as it would on a phone.
const advance = async (ms) => {
  for (let left = ms; left > 0; left -= 50) {
    const step = Math.min(50, left);
    await act(async () => { jest.advanceTimersByTime(step); });
  }
};

function reduceMotion(value) {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(value);
}

test('not ready: the intro finishing alone does not hide it; ready then hides it once', async () => {
  reduceMotion(false);
  const onFinish = jest.fn();
  const { rerender } = render(<SplashScreen ready={false} onFinish={onFinish} />);
  await settle();

  await advance(INTRO_MS + 500); // the whole intro, under the 5 s maximum
  expect(onFinish).not.toHaveBeenCalled();

  rerender(<SplashScreen ready onFinish={onFinish} />);
  await settle();
  await advance(299);
  expect(onFinish).not.toHaveBeenCalled(); // mid cross-fade
  await advance(1);
  expect(onFinish).toHaveBeenCalledTimes(1);

  await advance(10000);
  expect(onFinish).toHaveBeenCalledTimes(1);
});

test('ready at once: it still waits for the intro to finish', async () => {
  reduceMotion(false);
  const onFinish = jest.fn();
  render(<SplashScreen ready onFinish={onFinish} />);
  await settle();

  await advance(INTRO_MS - 500); // mid-intro
  expect(onFinish).not.toHaveBeenCalled();

  await advance(500 + 300); // intro end, then the 300 ms fade
  expect(onFinish).toHaveBeenCalledTimes(1);
});

test('never ready: the hard maximum hides it, once', async () => {
  reduceMotion(false);
  const onFinish = jest.fn();
  render(<SplashScreen ready={false} onFinish={onFinish} />);
  await settle();

  await advance(MAX_SPLASH_MS - 100);
  expect(onFinish).not.toHaveBeenCalled();

  await advance(100 + 300); // the maximum, then the 300 ms fade
  expect(onFinish).toHaveBeenCalledTimes(1);

  await advance(10000);
  expect(onFinish).toHaveBeenCalledTimes(1);
});

test('Reduce Motion: a still logo for a moment, then a short fade', async () => {
  reduceMotion(true);
  const onFinish = jest.fn();
  render(<SplashScreen ready onFinish={onFinish} />);
  await settle();

  await advance(700);
  expect(onFinish).not.toHaveBeenCalled(); // the still logo is held 800 ms
  expect(Animated.sequence).not.toHaveBeenCalled(); // no motion

  await advance(400); // past the 800 ms hold + 200 ms fade
  expect(onFinish).toHaveBeenCalledTimes(1);
});


test('the intro is short: 400 ms logo, 300 ms bar, 250 ms tagline, 300 ms hold, no pulse; 300 ms fade', async () => {
  reduceMotion(false);
  const spring = jest.spyOn(Animated, 'spring');
  const delay = jest.spyOn(Animated, 'delay');
  render(<SplashScreen ready onFinish={jest.fn()} />);
  await settle();

  const introDurations = Animated.timing.mock.calls.map(([, config]) => config.duration);
  expect(introDurations).toEqual([400, 400, 300, 250]);
  expect(delay.mock.calls.map(([ms]) => ms)).toEqual([300]);
  expect(spring).not.toHaveBeenCalled();

  await advance(INTRO_MS);
  const fade = Animated.timing.mock.calls[Animated.timing.mock.calls.length - 1][1];
  expect(fade.toValue).toBe(0);
  expect(fade.duration).toBe(300);
});

test('signed-out customers see it once: it is not a route in AuthStack', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'App.js'), 'utf8');
  const authStack = app.slice(app.indexOf('function AuthStack()'), app.indexOf('function TermsGateStack()'));
  expect(authStack).toMatch(/name="Login"/);
  expect(authStack).not.toMatch(/SplashScreen/);
  expect(app).not.toMatch(/name="Splash"/);
  // Mounted exactly once, above the navigator.
  expect(app.match(/<StartupSplash \/>/g)).toHaveLength(1);
});
