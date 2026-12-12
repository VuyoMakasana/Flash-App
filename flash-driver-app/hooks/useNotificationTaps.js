/**
 * flash-driver-app/hooks/useNotificationTaps.js
 *
 * G-C (G6): tapping a notification opens the right screen, whether Flash
 * was closed (cold start), in the background or open.
 *
 * useNotificationTaps({ ready, open })
 *   ready: true once the driver can be taken somewhere (signed in, approved,
 *          already on a driver screen, so the sign-in redirect can't
 *          override the tap's screen). A tap before that waits for it.
 *   open(data): opens the screen for the notification's data.
 * Each notification is handled once (a cold-start tap is also reported by
 * the listener on some versions).
 */
import { useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';

export default function useNotificationTaps({ ready, open }) {
  const readyRef = useRef(ready);
  const openRef = useRef(open);
  const pendingRef = useRef(null);
  const handledRef = useRef(new Set());
  readyRef.current = ready;
  openRef.current = open;

  const flush = () => {
    if (!readyRef.current || !pendingRef.current) return;
    const data = pendingRef.current;
    pendingRef.current = null;
    try { openRef.current(data); } catch (_) {}
  };

  useEffect(() => {
    let mounted = true;
    const take = (response) => {
      const request = response?.notification?.request;
      const id = request?.identifier;
      if (!id || handledRef.current.has(id)) return;
      handledRef.current.add(id);
      pendingRef.current = request.content?.data || {};
      flush();
    };
    Notifications.getLastNotificationResponseAsync()
      .then((response) => { if (mounted && response) take(response); })
      .catch(() => {});
    const sub = Notifications.addNotificationResponseReceivedListener(take);
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (ready) flush();
  }, [ready]);
}
