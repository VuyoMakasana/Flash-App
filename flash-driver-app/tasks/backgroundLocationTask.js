// flash-driver-app/tasks/backgroundLocationTask.js
//
// PURPOSE:
//   Defines the Expo background location task that runs while the driver
//   app is minimised, the screen is locked, or Android kills the foreground
//   process. This file MUST be imported at the root of the app (_layout.js)
//   before any navigation occurs, so that the native side can register the
//   handler at cold-start. Importing it only inside a screen is not
//   sufficient and will cause the task to silently fail on Android.
//
// REQUIREMENTS:
//   expo-location  ~19.0.8   (already in package.json)
//   expo-task-manager          ← ADD TO PACKAGE.JSON (see instructions below)
//
// INSTALLATION:
//   npx expo install expo-task-manager
//   Then rebuild the native binary:  eas build --platform android
//   (Background tasks require a native build — Expo Go will not work)
//
// Android app.json already has ACCESS_BACKGROUND_LOCATION permission.
// iOS app.json already has NSLocationAlwaysAndWhenInUseUsageDescription.

import * as TaskManager from 'expo-task-manager';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import Constants from 'expo-constants';
import { resolveApiAddress } from '../services/apiAddress';
import { refreshSessionForBackground } from '../services/api';

// ─── CONSTANTS ───────────────────────────────────────────────────────────────

export const BACKGROUND_LOCATION_TASK = 'FLASH_DRIVER_BACKGROUND_LOCATION';

// Shared by every call site in this file and by DriverContext.js's
// hydration effect, which independently calls Location.hasStartedLocationUpdatesAsync()
// and hit the exact same native-bridge-level crash this was originally
// written to guard startBackgroundLocation() against — a single definition
// here means both call sites can never drift out of sync with each other.
export function isExpoGoRuntime() {
  return Constants.appOwnership === 'expo' || Constants.executionEnvironment === 'storeClient';
}

// How often the OS delivers location updates (milliseconds).
// 10 000 ms == every ~10 seconds. Fine-grained enough for customer tracking,
// conservative enough to respect battery on long shifts.
const LOCATION_INTERVAL_MS = 10_000;

// Minimum movement before an update is delivered (metres).
const LOCATION_DISTANCE_METERS = 20;

// Backend URL: the same rules as services/api.js (C2, FI-118). This used to
// fall back to the old Render address; a release bundle now uses the
// production address, never localhost or the old one.
// (REACT_NATIVE_API_BASE_URL was dropped: only EXPO_PUBLIC_ variables are
// ever put into the bundle, so it was always empty on a phone.)
const { url: BASE_URL } = resolveApiAddress({
  value: process.env.EXPO_PUBLIC_API_BASE_URL,
  isDev: typeof __DEV__ !== 'undefined' && __DEV__,
});

const TOKEN_KEY        = 'FLASH_DRIVER_TOKEN';
const ACTIVE_ORDER_KEY = 'FLASH_DRIVER_ACTIVE_ORDER_ID';

// FI-330: the OS does not always deliver one fix at a time. When the phone
// has been asleep, or Android has been batching to save battery, several
// queued fixes arrive together in `data.locations`, and the array's order is
// not part of expo-location's contract. This file used to take index 0, so a
// batch could post a position the driver had already left — the customer's
// map would show the driver going backwards, or sitting somewhere they left
// minutes ago, while looking exactly as "live" as a fresh fix.
//
// Pick the newest fix by its own timestamp. A fix without a usable timestamp
// never beats one that has it; if none of them do, the last element wins,
// because expo-location appends newer fixes in practice — a guess only in
// the case where there is nothing better to go on.
export function newestLocation(locations) {
  if (!Array.isArray(locations) || locations.length === 0) return null;

  let newest = null;
  for (const loc of locations) {
    if (!loc || !loc.coords) continue;
    if (!newest) { newest = loc; continue; }

    const t    = Number(loc.timestamp);
    const best = Number(newest.timestamp);
    const tOk    = Number.isFinite(t);
    const bestOk = Number.isFinite(best);

    // A timestamped fix always beats an untimestamped one. Two timestamped
    // fixes compare by time. Two untimestamped ones fall back to "later in
    // the array wins", which is what taking the last element would do.
    if (tOk && !bestOk)            newest = loc;
    else if (tOk && bestOk && t > best) newest = loc;
    else if (!tOk && !bestOk)      newest = loc;
  }

  return newest;
}

// ─── TASK DEFINITION ─────────────────────────────────────────────────────────
//
// TaskManager.defineTask MUST be called at module-level (not inside a
// function, hook, or effect). The native bridge calls this handler when a
// new location arrives, even when the app is fully backgrounded.

// CRITICAL FIX: this file's own header comment already documents
// "Background tasks require a native build — Expo Go will not work."
// defineTask() runs unconditionally at module load (required — see
// comment above), so if it throws in an environment without full native
// support, it takes the whole app down before anything else renders.
// Guarded defensively; background location genuinely won't work under
// Expo Go regardless, this only prevents a hard crash on load.
try {
TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
  if (error) {
    console.error('[BG Location] Task error:', error.message);
    return;
  }

  if (!data?.locations?.length) return;

  // FI-330: the newest fix in the batch, not the first one in the array.
  const newest = newestLocation(data.locations);
  if (!newest) return;

  const { latitude: lat, longitude: lng } = newest.coords;

  try {
    // The auth token lives in SecureStore (services/api.js's saveTokens),
    // not AsyncStorage — this task used to read it from AsyncStorage under
    // the same key name, which never matched anything after the token
    // storage was migrated to SecureStore, so `token` was always null here
    // and every background ping silently returned before ever POSTing.
    // SecureStore's native module calls work fine from a TaskManager
    // background callback (this task runs as a foreground service on
    // Android and a location-mode background context on iOS, both of which
    // keep the JS/native bridge alive) — only the active-order id, which is
    // written for exactly this purpose, stays in AsyncStorage.
    const [token, orderId] = await Promise.all([
      SecureStore.getItemAsync(TOKEN_KEY),
      AsyncStorage.getItem(ACTIVE_ORDER_KEY),
    ]);

    if (!token) {
      // Driver logged out — nothing to do; the task will be stopped by
      // stopBackgroundLocation() called during logout.
      return;
    }

    // FI-019: the access token lasts 15 minutes, so a backgrounded driver's
    // pings used to start failing with 401 and never recovered. Now a 401
    // refreshes the session through the app's single shared refresh
    // (services/api.js, FI-209: never a second refresh at the same moment)
    // and the ping is sent again once with the new token. A connection
    // problem keeps the tokens; the next location update tries again.
    const body = JSON.stringify({ lat, lng, orderId: orderId || undefined });
    const post = (bearer) => fetch(`${BASE_URL}/api/drivers/location`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearer}`,
      },
      body,
    });
    try {
      const res = await post(token);
      if (res.status === 401) {
        const refreshed = await refreshSessionForBackground(token);
        if (refreshed) {
          const fresh = await SecureStore.getItemAsync(TOKEN_KEY);
          if (fresh) await post(fresh);
        }
      }
    } catch (err) {
      console.warn('[BG Location] POST failed:', err.message);
    }
  } catch (err) {
    console.warn('[BG Location] Storage read failed:', err.message);
  }
});
} catch (_) {}

// ─── START ───────────────────────────────────────────────────────────────────

/**
 * startBackgroundLocation()
 *
 * Call this when the driver toggles online.
 *
 * Handles:
 *  - permission request (always-on / background)
 *  - duplicate-start guard
 *  - Android battery optimisation disclaimer (shown by the OS automatically
 *    when ACCESS_BACKGROUND_LOCATION is requested on Android 10+)
 *
 * Returns true if started, false if permissions denied.
 */
export async function startBackgroundLocation() {
  // CRITICAL FIX: found live -- a driver going online under Expo Go
  // exited the app immediately, every time, with no error screen. Root
  // cause: this file's own header has always documented "Background
  // tasks require a native build — Expo Go will not work," but nothing
  // actually checked for that before calling Location.startLocationUpdatesAsync()
  // below, which needs expo-task-manager's native task registration —
  // absent from Expo Go's fixed client binary. That failure happens at
  // the native/bridge layer, not as a normal JS exception, so it isn't
  // caught by this function's own try/catch or by the .catch() on the
  // caller's fire-and-forget call in DriverContext.js — it takes the
  // whole app down instead of logging a warning like every other error
  // path here assumes. Detecting Expo Go and returning before any of
  // this function's steps run (including the permission requests, in
  // case those are also part of what's unsupported) is the only fix that
  // actually prevents it, matching the same "Expo Go can't do this,
  // skip gracefully" precedent already used for defineTask() above.
  if (isExpoGoRuntime()) {
    console.warn('[BG Location] Skipped — background location requires a native build (EAS build), not supported in Expo Go.');
    return false;
  }

  try {
    // 1. Check / request foreground permission first (required before
    //    background permission can be requested on Android).
    const { status: fgStatus } = await Location.requestForegroundPermissionsAsync();
    if (fgStatus !== 'granted') {
      console.warn('[BG Location] Foreground permission denied');
      return false;
    }

    // 2. Request background permission.
    const { status: bgStatus } = await Location.requestBackgroundPermissionsAsync();
    if (bgStatus !== 'granted') {
      console.warn('[BG Location] Background permission denied');
      return false;
    }

    // 3. Guard against duplicate registration.
    const alreadyRunning = await Location.hasStartedLocationUpdatesAsync(
      BACKGROUND_LOCATION_TASK
    ).catch(() => false);

    if (alreadyRunning) {
      console.log('[BG Location] Task already running — skipping start');
      return true;
    }

    // 4. Start the task.
    await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: LOCATION_INTERVAL_MS,
      distanceInterval: LOCATION_DISTANCE_METERS,
      // showsBackgroundLocationIndicator: true renders the blue status-bar
      // indicator on iOS so the user knows location is active.
      showsBackgroundLocationIndicator: true,
      // foregroundService keeps the task alive on Android even when the
      // OS tries to kill the app to reclaim memory.
      foregroundService: {
        notificationTitle: 'Flash Delivery',
        notificationBody: 'Your location is being shared with customers.',
        notificationColor: '#f59e0b',
      },
      // pausesUpdatesAutomatically: false prevents iOS from pausing
      // location updates when the device is stationary.
      pausesUpdatesAutomatically: false,
    });

    console.log('[BG Location] Task started');
    return true;
  } catch (err) {
    console.error('[BG Location] startBackgroundLocation error:', err.message);
    return false;
  }
}

// ─── STOP ────────────────────────────────────────────────────────────────────

/**
 * stopBackgroundLocation()
 *
 * Call this when the driver toggles offline OR logs out.
 * Silently no-ops if the task is not running.
 */
export async function stopBackgroundLocation() {
  try {
    const isRunning = await Location.hasStartedLocationUpdatesAsync(
      BACKGROUND_LOCATION_TASK
    ).catch(() => false);

    if (isRunning) {
      await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      console.log('[BG Location] Task stopped');
    }
  } catch (err) {
    console.warn('[BG Location] stopBackgroundLocation error:', err.message);
  }
}