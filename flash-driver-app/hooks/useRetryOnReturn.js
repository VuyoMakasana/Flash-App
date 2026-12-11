/**
 * flash-driver-app/hooks/useRetryOnReturn.js
 *
 * G1 (launch readiness): when a screen's last load failed, try it again,
 * quietly and once, when the driver comes back to it:
 *   - the screen regains focus (back from another screen or tab), or
 *   - the app returns to the foreground.
 * Nothing happens while the last load succeeded, and never more than one
 * retry per return (no loop: a retry that fails waits for the next return,
 * a pull to refresh or "Try again").
 *
 * useRetryOnReturn(retry, failed)
 *   retry:  the screen's own load function (may return a promise)
 *   failed: true when the last load failed
 */
import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

export default function useRetryOnReturn(retry, failed) {
  const retryRef = useRef(retry);
  const failedRef = useRef(failed);
  const runningRef = useRef(false);
  const firstFocusRef = useRef(true);
  retryRef.current = retry;
  failedRef.current = failed;

  const retryOnce = useCallback(() => {
    if (!failedRef.current || runningRef.current) return;
    runningRef.current = true;
    Promise.resolve()
      .then(() => retryRef.current && retryRef.current())
      .catch(() => {})
      .finally(() => { runningRef.current = false; });
  }, []);

  // The first focus is the screen opening; its own mount load covers that.
  useFocusEffect(useCallback(() => {
    if (firstFocusRef.current) {
      firstFocusRef.current = false;
      return undefined;
    }
    retryOnce();
    return undefined;
  }, [retryOnce]));

  useEffect(() => {
    let last = AppState.currentState;
    const sub = AppState.addEventListener('change', (next) => {
      const cameBack = next === 'active' && last !== 'active';
      last = next;
      if (cameBack) retryOnce();
    });
    return () => sub.remove();
  }, [retryOnce]);
}
