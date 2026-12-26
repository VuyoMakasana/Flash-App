/**
 * FI-330 (T-02): the background location task must post the NEWEST fix in a
 * batch, not whichever one happens to sit at index 0.
 *
 * When the phone has been asleep, or Android has been batching location
 * updates to save battery, several queued fixes arrive together in
 * `data.locations`. Taking index 0 could post a position the driver had
 * already left, so the customer's map showed them going backwards — looking
 * exactly as "live" as a fresh fix.
 *
 * Both halves are covered here: the pure chooser, and the real task handler
 * (captured from TaskManager.defineTask) posting the chosen coordinates.
 */

jest.mock('expo-task-manager', () => ({
  defineTask: jest.fn(),
  isTaskRegisteredAsync: jest.fn(async () => false),
}));
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3, High: 4 },
  startLocationUpdatesAsync: jest.fn(),
  stopLocationUpdatesAsync: jest.fn(),
  hasStartedLocationUpdatesAsync: jest.fn(async () => false),
  requestForegroundPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  requestBackgroundPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => 'test-token'),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(),
  removeItem: jest.fn(),
}));
jest.mock('../services/api', () => ({
  refreshSessionForBackground: jest.fn(async () => false),
}));

import * as TaskManager from 'expo-task-manager';
import { newestLocation } from '../tasks/backgroundLocationTask';

// The task registers itself at module load, so the handler is the second
// argument of the one and only defineTask call. Held in a const here, before
// any beforeEach runs: jest.clearAllMocks() would otherwise wipe mock.calls.
// (Capturing it from inside the factory does not work — jest hoists
// jest.mock() above every declaration in this file, so a variable assigned
// by the factory is overwritten when its own declaration finally runs.)
const taskHandler = TaskManager.defineTask.mock.calls[0][1];

const fix = (lat, lng, timestamp) => ({ coords: { latitude: lat, longitude: lng }, timestamp });

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn(async () => ({ status: 200 }));
});

describe('newestLocation', () => {
  it('picks the newest fix when the batch arrives out of order', () => {
    const batch = [
      fix(-33.80, 25.50, 1_000),   // oldest, but first in the array
      fix(-33.95, 25.70, 3_000),   // newest
      fix(-33.88, 25.60, 2_000),
    ];
    expect(newestLocation(batch).coords).toEqual({ latitude: -33.95, longitude: 25.70 });
  });

  it('is unchanged for the ordinary single-fix batch', () => {
    const only = fix(-33.88, 25.60, 1_000);
    expect(newestLocation([only])).toBe(only);
  });

  it('prefers a timestamped fix over one with no usable timestamp', () => {
    const noStamp = { coords: { latitude: -33.10, longitude: 25.10 } };
    const stamped = fix(-33.95, 25.70, 5_000);
    expect(newestLocation([stamped, noStamp])).toBe(stamped);
    expect(newestLocation([noStamp, stamped])).toBe(stamped);
  });

  it('falls back to the last element when nothing carries a timestamp', () => {
    const a = { coords: { latitude: -33.10, longitude: 25.10 } };
    const b = { coords: { latitude: -33.20, longitude: 25.20 } };
    expect(newestLocation([a, b])).toBe(b);
  });

  it('ignores entries with no coords at all', () => {
    const good = fix(-33.88, 25.60, 1_000);
    expect(newestLocation([{ timestamp: 9_999 }, good])).toBe(good);
  });

  it('returns null for an empty or missing batch', () => {
    expect(newestLocation([])).toBeNull();
    expect(newestLocation(undefined)).toBeNull();
    expect(newestLocation(null)).toBeNull();
  });
});

describe('the task handler', () => {
  const runTask = async (payload) => {
    expect(typeof taskHandler).toBe('function');
    await taskHandler(payload);
  };

  it('posts the newest fix from an out-of-order batch, not the first one', async () => {
    await runTask({
      data: {
        locations: [
          fix(-33.80, 25.50, 1_000),
          fix(-33.95, 25.70, 3_000),
          fix(-33.88, 25.60, 2_000),
        ],
      },
    });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.lat).toBe(-33.95);
    expect(body.lng).toBe(25.70);
  });

  it('still posts nothing when the batch is empty', async () => {
    await runTask({ data: { locations: [] } });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('posts nothing when the batch holds no usable fix', async () => {
    await runTask({ data: { locations: [{ timestamp: 1_000 }] } });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('posts nothing when the task is handed an error', async () => {
    await runTask({ error: { message: 'location unavailable' } });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
