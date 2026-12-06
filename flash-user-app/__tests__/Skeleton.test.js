/**
 * UI skeletons PR: the shared placeholder pulses with React Native Animated,
 * and stays a static grey block when the phone has Reduce Motion on.
 */
import React from 'react';
import { AccessibilityInfo, Animated } from 'react-native';
import { render, screen, waitFor, act } from '@testing-library/react-native';
import Skeleton from '../components/Skeleton';

jest.setTimeout(30000);
const HIDDEN = { includeHiddenElements: true };

let loopSpy;
let stopSpy;

beforeEach(() => {
  stopSpy = jest.fn();
  loopSpy = jest.spyOn(Animated, 'loop').mockImplementation(() => ({ start: jest.fn(), stop: stopSpy, reset: jest.fn() }));
});

afterEach(() => {
  loopSpy.mockRestore();
  jest.restoreAllMocks();
});

test('pulses when Reduce Motion is off, and stops the pulse when removed', async () => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);

  const { unmount } = render(<Skeleton width={100} height={20} testID="bone" />);

  await waitFor(() => expect(loopSpy).toHaveBeenCalledTimes(1));
  const style = [].concat(screen.getByTestId('bone', HIDDEN).props.style).flat();
  expect(style).toEqual(expect.arrayContaining([expect.objectContaining({ width: 100, height: 20 })]));

  unmount();
  expect(stopSpy).toHaveBeenCalled();
});

test('stays static when Reduce Motion is on', async () => {
  const query = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);

  render(<Skeleton width={100} height={20} testID="bone" />);

  // Let the resolved setting reach state before checking nothing animated.
  await act(async () => {});
  expect(query).toHaveBeenCalled();
  expect(screen.getByTestId('bone', HIDDEN)).toBeTruthy();
  expect(loopSpy).not.toHaveBeenCalled();
});

test('does not animate before the setting is known', () => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(() => {}));

  render(<Skeleton width={100} height={20} testID="bone" />);

  expect(screen.getByTestId('bone', HIDDEN)).toBeTruthy();
  expect(loopSpy).not.toHaveBeenCalled();
});

test('is hidden from screen readers', async () => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  render(<Skeleton width={10} height={10} testID="bone" />);
  await act(async () => {});
  const bone = screen.getByTestId('bone', HIDDEN);
  expect(bone.props.accessible).toBe(false);
  expect(bone.props.importantForAccessibility).toBe('no-hide-descendants');
});

test('a Reduce Motion change event wins over a late first answer', async () => {
  let answer;
  let onChange;
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockReturnValue(new Promise(r => { answer = r; }));
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((_event, handler) => {
    onChange = handler;
    return { remove: jest.fn() };
  });

  render(<Skeleton width={10} height={10} testID="bone" />);

  await act(async () => { onChange(true); });   // user turns Reduce Motion on
  await act(async () => { answer(false); });    // the first query answers late
  expect(loopSpy).not.toHaveBeenCalled();
});
