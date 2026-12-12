/**
 * flash-driver-app/hooks/useOnlineHeartbeat.js
 *
 * FI-262 (G-C): the server only offers orders to drivers it has heard from
 * in the last 25 minutes (drivers.updated_at). On iPhone the background
 * location task reports only after the phone moves 20 m, so a driver who is
 * online but parked with Flash open would slowly drop out of matching.
 *
 * While the driver is online and Flash is in the foreground, this sends the
 * current position:
 *   - when Flash comes to the foreground (and when going online), and
 *   - every 5 minutes after that.
 * It never asks for location permission (going online already did); without
 * it, nothing is sent. Failures are ignored: the next beat tries again.
 * One request per 5 minutes keeps it far inside the API's per-IP limit.
 *
 * useOnlineHeartbeat({ isOnline, activeOrderId })
 */
import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import * as Location from 'expo-location';
import driverApi from '../services/api';

export const HEARTBEAT_MS = 5 * 60 * 1000;
// A position this recent is good enough; it avoids waking the GPS.
const LAST_KNOWN_MAX_AGE_MS = 2 * 60 * 1000;

async function currentPosition() {
  const { status } = await Location.getForegroundPermissionsAsync();
  if (status !== 'granted') return null;
  const recent = await Location.getLastKnownPositionAsync({ maxAge: LAST_KNOWN_MAX_AGE_MS }).catch(() => null);
  if (recent?.coords) return recent.coords;
  const fresh = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
  return fresh?.coords || null;
}

export async function sendHeartbeat(activeOrderId) {
  try {
    const coords = await currentPosition();
    if (!coords) return false;
    await driverApi.driver.updateLocation(coords.latitude, coords.longitude, activeOrderId || undefined);
    return true;
  } catch (_) {
    return false;
  }
}

export default function useOnlineHeartbeat({ isOnline, activeOrderId }) {
  const orderRef = useRef(activeOrderId);
  orderRef.current = activeOrderId;

  useEffect(() => {
    if (!isOnline) return undefined;

    let timer = null;
    let sending = false;
    const beat = () => {
      if (sending) return;
      sending = true;
      sendHeartbeat(orderRef.current).finally(() => { sending = false; });
    };
    const start = () => {
      if (timer) return;
      beat();
      timer = setInterval(beat, HEARTBEAT_MS);
    };
    const stop = () => {
      if (timer) { clearInterval(timer); timer = null; }
    };

    if (AppState.currentState === 'active') start();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') start();
      else stop();
    });

    return () => {
      stop();
      sub.remove();
    };
  }, [isOnline]);
}
