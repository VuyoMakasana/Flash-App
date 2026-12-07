/**
 * Auto-sliding photos for ONE Home product card (`launch/home-card`).
 * Not used by ProductGallery (the product screen never auto-slides).
 *
 * - Moves to the next photo every `intervalMs` (3.5 s), looping to the first.
 * - A touch, swipe or drag pauses it (`onInteractionStart`); it resumes
 *   `resumeDelayMs` (5 s) after the interaction ends (`onInteractionEnd`).
 * - It runs only while ALL of these hold: more than one photo, `active`
 *   (the caller passes "Home is focused AND this card is at least 60 %
 *   visible"), the app is in the foreground (AppState), and Reduce Motion is
 *   known to be OFF. Reduce Motion on, or not known yet, never auto-slides;
 *   swiping still works.
 * - Exactly one timer per card. The timer belongs to one effect run, so any
 *   change (a step, a pause, blur, background, unmount) clears it before a
 *   new one can start. Timers never pile up.
 * - When the photo changes, only the NEXT photo is prefetched.
 *
 * Returns { index, onInteractionStart, onInteractionEnd, onSwipedTo }.
 * `onSwipedTo(i)` records where the customer's own swipe landed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Image } from 'react-native';
import { useReduceMotion } from '../components/Skeleton';

export const AUTO_SLIDE_MS = 3500;
export const RESUME_AFTER_MS = 5000;

function isForeground(state) {
  // Unknown (null / 'unknown') at start-up counts as foreground; iOS
  // 'inactive' (control centre, app switcher) counts as background.
  return state !== 'background' && state !== 'inactive';
}

export default function useAutoCarousel({
  images,
  active,
  intervalMs = AUTO_SLIDE_MS,
  resumeDelayMs = RESUME_AFTER_MS,
}) {
  const count = Array.isArray(images) ? images.length : 0;
  const [index, setIndex] = useState(0);
  const [interacting, setInteracting] = useState(false);
  const [foreground, setForeground] = useState(isForeground(AppState.currentState));
  // Bumped when an interaction ends, so the timer restarts with the resume delay.
  const [resumeToken, setResumeToken] = useState(0);
  const waitLonger = useRef(false);
  const reduceMotion = useReduceMotion();

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setForeground(isForeground(state)));
    return () => sub?.remove?.();
  }, []);

  // The photo list got shorter (e.g. a refresh): stay inside it.
  const safeIndex = count > 0 ? index % count : 0;

  const running = count > 1 && Boolean(active) && foreground && reduceMotion === false && !interacting;

  useEffect(() => {
    if (!running) return undefined;
    const delay = waitLonger.current ? resumeDelayMs : intervalMs;
    const timer = setTimeout(() => {
      waitLonger.current = false;
      setIndex((i) => ((i % count) + 1) % count);
    }, delay);
    return () => clearTimeout(timer);
  }, [running, safeIndex, count, intervalMs, resumeDelayMs, resumeToken]);

  // Prefetch only the next photo, never the whole list.
  useEffect(() => {
    if (count < 2) return;
    const next = images[(safeIndex + 1) % count];
    try {
      const p = Image.prefetch?.(next);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {
      // A prefetch failure only means the photo loads when shown.
    }
  }, [images, safeIndex, count]);

  const onInteractionStart = useCallback(() => setInteracting(true), []);
  const onInteractionEnd = useCallback(() => {
    waitLonger.current = true;
    setInteracting(false);
    setResumeToken((t) => t + 1);
  }, []);
  const onSwipedTo = useCallback((i) => {
    if (Number.isInteger(i) && i >= 0 && i < count) setIndex(i);
  }, [count]);

  return { index: safeIndex, onInteractionStart, onInteractionEnd, onSwipedTo };
}
