import { useCallback, useEffect, useRef, useState } from 'react';

// FI-313 — the audible half of the new-order alert.
//
// Why no audio file: a two-tone beep from an oscillator needs no asset, so
// nothing binary is added to a public repo, nothing extra is fetched before the
// sound can play, and there is no new dependency.
//
// THE AUTOPLAY RULE, which decides whether this works at all: browsers refuse
// to start audio that no user gesture asked for, and a page reload resets that
// permission. So the sound cannot be silently automatic -- the toggle IS the
// unlock. Turning it on creates and resumes the AudioContext inside that very
// click, which is a real gesture, and the choice is remembered. After a reload
// the choice comes back but the permission does not, so `blocked` goes true and
// the page says so rather than pretending a beep is coming.
//
// Off by default (founder, 2026-12-23).

const STORAGE_KEY = 'flash.store.orderSound';
// Two short tones. Enough to carry across a shop counter, short enough not to
// be the thing an owner turns off on day one.
const TONES = [
  { frequency: 880, startAt: 0, duration: 0.18 },
  { frequency: 1320, startAt: 0.22, duration: 0.26 },
];
// A burst of orders must not become a burst of beeps.
const MIN_GAP_MS = 3000;

function readStoredPreference() {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'on';
  } catch (_err) {
    // Private mode, or storage disabled by policy: the toggle still works for
    // this session, it just will not be remembered.
    return false;
  }
}

export function useNewOrderSound() {
  const [enabled, setEnabled] = useState(readStoredPreference);
  const [blocked, setBlocked] = useState(false);
  const contextRef = useRef(null);
  const lastPlayedRef = useRef(0);

  // Created lazily, and only ever from inside a user gesture (see toggle).
  const ensureContext = useCallback(() => {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!contextRef.current) {
      try {
        contextRef.current = new Ctor();
      } catch (_err) {
        return null;
      }
    }
    return contextRef.current;
  }, []);

  const play = useCallback(() => {
    if (!enabled) return;

    const now = Date.now();
    if (now - lastPlayedRef.current < MIN_GAP_MS) return;

    const ctx = contextRef.current;
    // No context yet means the gesture never happened (a reload), so there is
    // nothing to play through. Say so instead of failing quietly.
    if (!ctx) {
      setBlocked(true);
      return;
    }
    if (ctx.state === 'suspended') {
      // Resuming outside a gesture usually fails; try, and report if it does.
      ctx.resume().catch(() => setBlocked(true));
      if (ctx.state === 'suspended') {
        setBlocked(true);
        return;
      }
    }

    try {
      for (const tone of TONES) {
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.value = tone.frequency;
        // Ramped, not switched: an instant start or stop on a sine wave is an
        // audible click on most speakers.
        const start = ctx.currentTime + tone.startAt;
        const end = start + tone.duration;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, end);
        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.start(start);
        oscillator.stop(end + 0.02);
      }
      lastPlayedRef.current = now;
      setBlocked(false);
    } catch (_err) {
      setBlocked(true);
    }
  }, [enabled]);

  // Called from the toggle's own onClick, so the context is unlocked by a real
  // gesture. Turning it on plays nothing: the owner finds out it works when the
  // next order arrives, and a confirmation beep on every page visit is its own
  // kind of annoying.
  const toggle = useCallback(() => {
    setEnabled((wasEnabled) => {
      const next = !wasEnabled;
      if (next) {
        const ctx = ensureContext();
        if (!ctx) {
          setBlocked(true);
        } else {
          if (ctx.state === 'suspended') ctx.resume().catch(() => {});
          setBlocked(false);
        }
      } else {
        setBlocked(false);
      }
      try {
        window.localStorage.setItem(STORAGE_KEY, next ? 'on' : 'off');
      } catch (_err) {
        // Not remembered; still applies for this session.
      }
      return next;
    });
  }, [ensureContext]);

  // Release the audio hardware when the page goes away.
  useEffect(() => () => {
    const ctx = contextRef.current;
    contextRef.current = null;
    if (ctx && typeof ctx.close === 'function') ctx.close().catch(() => {});
  }, []);

  return { enabled, blocked, toggle, play };
}

export const NEW_ORDER_SOUND_STORAGE_KEY = STORAGE_KEY;
export const NEW_ORDER_SOUND_MIN_GAP_MS = MIN_GAP_MS;
