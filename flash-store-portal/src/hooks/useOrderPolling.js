import { useCallback, useEffect, useRef } from 'react';

// E3 (pre-TestFlight): the Orders page must notice a new order even when the
// real-time socket has silently dropped (sleeping laptop, flaky Wi-Fi). The
// socket stays the fast path; this is the safety net.
//
//   - polls every 20 s while the tab is visible, every 60 s while hidden
//     (a hidden tab still has to notice orders, the title shows the count);
//   - fetches at once when the tab becomes visible again;
//   - never overlaps requests: while a load is running, a refresh asked for
//     meanwhile (socket event, after Accept/Reject) waits for it and then
//     runs ONE more load, so its caller always sees data fetched after it
//     asked;
//   - a failed load keeps whatever the page already shows (`load` decides
//     that) and the next poll simply tries again.
//
// Returns `refresh()`, a stable function the page uses for every load.
export const VISIBLE_POLL_MS = 20_000;
export const HIDDEN_POLL_MS = 60_000;

export function useOrderPolling(load, { visibleMs = VISIBLE_POLL_MS, hiddenMs = HIDDEN_POLL_MS } = {}) {
  const loadRef = useRef(load);
  loadRef.current = load;
  const inFlightRef = useRef(null);
  const followUpRef = useRef(null);
  const timerRef = useRef(null);
  const activeRef = useRef(false);
  const refreshRef = useRef(null);

  const schedule = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = null;
    if (!activeRef.current) return;
    const ms = document.visibilityState === 'hidden' ? hiddenMs : visibleMs;
    timerRef.current = setTimeout(() => { refreshRef.current(); }, ms);
  }, [visibleMs, hiddenMs]);

  const refresh = useCallback(function refreshNow() {
    if (!activeRef.current) return Promise.resolve();
    if (inFlightRef.current) {
      if (!followUpRef.current) {
        followUpRef.current = inFlightRef.current.then(() => {
          followUpRef.current = null;
          return refreshNow();
        });
      }
      return followUpRef.current;
    }
    clearTimeout(timerRef.current);
    timerRef.current = null;
    const run = (async () => {
      try {
        await loadRef.current();
      } catch (_err) {
        // The page keeps its list; the next poll retries.
      } finally {
        inFlightRef.current = null;
        schedule();
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [schedule]);
  refreshRef.current = refresh;

  useEffect(() => {
    activeRef.current = true;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
      else if (!inFlightRef.current) schedule(); // switch to the slower pace
    };
    document.addEventListener('visibilitychange', onVisibility);
    refresh(); // first load
    return () => {
      activeRef.current = false;
      clearTimeout(timerRef.current);
      timerRef.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh, schedule]);

  return refresh;
}
