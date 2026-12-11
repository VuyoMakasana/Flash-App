/**
 * G7 (driver app): the animated splash on every cold start.
 *   - fades away once, and only when its intro has finished AND the session
 *     is restored (`ready`);
 *   - a hard maximum (MAX_SPLASH_MS) ends it even if it never is;
 *   - Reduce Motion: the still logo, then a short fade;
 *   - the held native splash is released the first time it lays out, once;
 *   - <StartupSplash> unmounts after the fade, for the rest of the session.
 */
import React from 'react';
import { AccessibilityInfo, Animated } from 'react-native';
import { render, screen, fireEvent, act } from '@testing-library/react-native';
import AnimatedSplash, { MAX_SPLASH_MS } from '../components/AnimatedSplash';
import StartupSplash from '../components/StartupSplash';

jest.setTimeout(30000);

// The native animation driver is a stub under jest and never reports an
// animation as finished, so each animation here "finishes" after its own
// duration on the fake clock, and the intro sequence after INTRO_MS.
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

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const advance = async (ms) => {
  for (let left = ms; left > 0; left -= 50) {
    const step = Math.min(50, left);
    await act(async () => { jest.advanceTimersByTime(step); });
  }
};
const reduceMotion = (value) =>
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(value);

test('not ready: the intro alone does not hide it; ready then hides it once', async () => {
  reduceMotion(false);
  const onFinish = jest.fn();
  const { rerender } = render(<AnimatedSplash ready={false} onFinish={onFinish} />);
  await settle();

  await advance(INTRO_MS + 500);
  expect(onFinish).not.toHaveBeenCalled();

  rerender(<AnimatedSplash ready onFinish={onFinish} />);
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
  render(<AnimatedSplash ready onFinish={onFinish} />);
  await settle();

  await advance(INTRO_MS - 500);
  expect(onFinish).not.toHaveBeenCalled();

  await advance(500 + 300); // intro end, then the 300 ms fade
  expect(onFinish).toHaveBeenCalledTimes(1);
});

test('never ready: the hard maximum hides it, once', async () => {
  reduceMotion(false);
  const onFinish = jest.fn();
  render(<AnimatedSplash ready={false} onFinish={onFinish} />);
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
  render(<AnimatedSplash ready onFinish={onFinish} />);
  await settle();

  await advance(700);
  expect(onFinish).not.toHaveBeenCalled();
  expect(Animated.sequence).not.toHaveBeenCalled();

  await advance(400);
  expect(onFinish).toHaveBeenCalledTimes(1);
});


test('the intro is short: 400 ms logo, 300 ms bar, 250 ms tagline, 300 ms hold, no pulse; 300 ms fade', async () => {
  reduceMotion(false);
  const spring = jest.spyOn(Animated, 'spring');
  const delay = jest.spyOn(Animated, 'delay');
  render(<AnimatedSplash ready onFinish={jest.fn()} />);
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

test('the native splash is released on the first layout only', async () => {
  reduceMotion(false);
  const onFirstLayout = jest.fn();
  render(<AnimatedSplash ready={false} onFirstLayout={onFirstLayout} />);
  await settle();

  const layout = { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 844 } } };
  fireEvent(screen.getByTestId('startup-splash'), 'layout', layout);
  fireEvent(screen.getByTestId('startup-splash'), 'layout', layout);
  expect(onFirstLayout).toHaveBeenCalledTimes(1);
});

test('<StartupSplash> is gone after the fade and stays gone', async () => {
  reduceMotion(false);
  const { rerender } = render(<StartupSplash ready={false} />);
  await settle();
  expect(screen.getByTestId('startup-splash')).toBeTruthy();

  rerender(<StartupSplash ready />);
  await advance(INTRO_MS + 300 + 100);
  expect(screen.queryByTestId('startup-splash')).toBeNull();

  rerender(<StartupSplash ready />);
  await advance(1000);
  expect(screen.queryByTestId('startup-splash')).toBeNull();
});
