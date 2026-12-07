import { renderHook, act } from '@testing-library/react-native';
import { AppState, Image } from 'react-native';

// Reduce Motion is read through Skeleton's hook; each test sets the value.
let mockReduceMotion = false;
jest.mock('../components/Skeleton', () => ({
  __esModule: true,
  default: () => null,
  useReduceMotion: () => mockReduceMotion,
}));

import useAutoCarousel, { AUTO_SLIDE_MS, RESUME_AFTER_MS } from '../hooks/useAutoCarousel';

const PHOTOS = ['https://x/1.jpg', 'https://x/2.jpg', 'https://x/3.jpg'];

let appStateListener;
let removeAppStateListener;

beforeEach(() => {
  jest.useFakeTimers();
  mockReduceMotion = false;
  appStateListener = undefined;
  removeAppStateListener = jest.fn();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((type, fn) => {
    appStateListener = fn;
    return { remove: removeAppStateListener };
  });
  Image.prefetch = jest.fn(() => Promise.resolve(true));
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function setup(props = {}) {
  return renderHook((p) => useAutoCarousel(p), {
    initialProps: { images: PHOTOS, active: true, ...props },
  });
}

// Each step is its own act(): React only schedules the next timer after the
// previous update has rendered, as on a device.
function advance(ms, step = 500) {
  for (let left = ms; left > 0; left -= step) {
    act(() => { jest.advanceTimersByTime(Math.min(step, left)); });
  }
}

test('moves to the next photo every 3.5 s', () => {
  const { result } = setup();
  expect(result.current.index).toBe(0);
  advance(AUTO_SLIDE_MS - 1);
  expect(result.current.index).toBe(0);
  advance(1);
  expect(result.current.index).toBe(1);
  advance(AUTO_SLIDE_MS);
  expect(result.current.index).toBe(2);
});

test('loops back to the first photo after the last', () => {
  const { result } = setup();
  advance(AUTO_SLIDE_MS * 3);
  expect(result.current.index).toBe(0);
});

test('a touch pauses it; it resumes about 5 s after the touch ends', () => {
  const { result } = setup();
  act(() => { result.current.onInteractionStart(); });
  expect(jest.getTimerCount()).toBe(0);
  advance(AUTO_SLIDE_MS * 4);
  expect(result.current.index).toBe(0);

  act(() => { result.current.onInteractionEnd(); });
  advance(RESUME_AFTER_MS - 1);
  expect(result.current.index).toBe(0);
  advance(1);
  expect(result.current.index).toBe(1);
  // Back to the normal pace afterwards.
  advance(AUTO_SLIDE_MS);
  expect(result.current.index).toBe(2);
});

test('a swipe sets the photo and the next step continues from there', () => {
  const { result } = setup();
  act(() => {
    result.current.onInteractionStart();
    result.current.onSwipedTo(2);
    result.current.onInteractionEnd();
  });
  expect(result.current.index).toBe(2);
  advance(RESUME_AFTER_MS);
  expect(result.current.index).toBe(0);
});

test('ignores a swipe to a photo that does not exist', () => {
  const { result } = setup();
  act(() => { result.current.onSwipedTo(7); });
  act(() => { result.current.onSwipedTo(-1); });
  expect(result.current.index).toBe(0);
});

test('stops when Home loses focus or the card scrolls out of view, and resumes on return', () => {
  const { result, rerender } = setup();
  rerender({ images: PHOTOS, active: false });
  expect(jest.getTimerCount()).toBe(0);
  advance(AUTO_SLIDE_MS * 3);
  expect(result.current.index).toBe(0);

  rerender({ images: PHOTOS, active: true });
  advance(AUTO_SLIDE_MS);
  expect(result.current.index).toBe(1);
});

test('stops when the app goes to the background, and resumes in the foreground', () => {
  const { result } = setup();
  act(() => { appStateListener('background'); });
  expect(jest.getTimerCount()).toBe(0);
  advance(AUTO_SLIDE_MS * 3);
  expect(result.current.index).toBe(0);

  act(() => { appStateListener('active'); });
  advance(AUTO_SLIDE_MS);
  expect(result.current.index).toBe(1);
});

test('clears its timer and its AppState listener on unmount', () => {
  const { unmount } = setup();
  expect(jest.getTimerCount()).toBe(1);
  unmount();
  expect(jest.getTimerCount()).toBe(0);
  expect(removeAppStateListener).toHaveBeenCalledTimes(1);
});

test('never runs more than one timer, through steps, touches and swipes', () => {
  const { result, rerender } = setup();
  const counts = [];
  const check = () => counts.push(jest.getTimerCount());
  check();
  for (let i = 0; i < 5; i += 1) { advance(AUTO_SLIDE_MS); check(); }
  act(() => { result.current.onInteractionStart(); }); check();
  act(() => { result.current.onSwipedTo(1); }); check();
  act(() => { result.current.onInteractionEnd(); }); check();
  act(() => { result.current.onInteractionEnd(); }); check();
  rerender({ images: PHOTOS, active: true }); check();
  advance(RESUME_AFTER_MS); check();
  expect(Math.max(...counts)).toBe(1);
});

test('one photo: no timer and no sliding', () => {
  const { result } = setup({ images: ['https://x/only.jpg'] });
  expect(jest.getTimerCount()).toBe(0);
  advance(AUTO_SLIDE_MS * 3);
  expect(result.current.index).toBe(0);
  expect(Image.prefetch).not.toHaveBeenCalled();
});

test('no photos: no timer', () => {
  const { result } = setup({ images: [] });
  expect(jest.getTimerCount()).toBe(0);
  expect(result.current.index).toBe(0);
});

test('Reduce Motion on: no auto-slide', () => {
  mockReduceMotion = true;
  const { result } = setup();
  expect(jest.getTimerCount()).toBe(0);
  advance(AUTO_SLIDE_MS * 3);
  expect(result.current.index).toBe(0);
});

test('Reduce Motion not known yet: treated as on, so no auto-slide', () => {
  mockReduceMotion = null;
  const { result } = setup();
  expect(jest.getTimerCount()).toBe(0);
  advance(AUTO_SLIDE_MS * 3);
  expect(result.current.index).toBe(0);
});

test('prefetches only the next photo', () => {
  const { result } = setup();
  expect(Image.prefetch).toHaveBeenCalledTimes(1);
  expect(Image.prefetch).toHaveBeenLastCalledWith(PHOTOS[1]);
  advance(AUTO_SLIDE_MS);
  expect(result.current.index).toBe(1);
  expect(Image.prefetch).toHaveBeenCalledTimes(2);
  expect(Image.prefetch).toHaveBeenLastCalledWith(PHOTOS[2]);
});

test('a failed prefetch never throws', () => {
  Image.prefetch = jest.fn(() => Promise.reject(new Error('offline')));
  const { result } = setup();
  advance(AUTO_SLIDE_MS);
  expect(result.current.index).toBe(1);
});

test('the photo list shrinking keeps the index in range', () => {
  const { result, rerender } = setup();
  advance(AUTO_SLIDE_MS * 2);
  expect(result.current.index).toBe(2);
  rerender({ images: PHOTOS.slice(0, 2), active: true });
  expect(result.current.index).toBeLessThan(2);
});
