/**
 * G1: a failed load is retried once, quietly, when the customer comes back
 * to the screen or to the app — never on the first focus, never while the
 * last load worked, never twice at once.
 */
import React from 'react';
import { AppState } from 'react-native';
import { render, act } from '@testing-library/react-native';

let mockFocusCallbacks = [];
jest.mock('@react-navigation/native', () => {
  const ReactActual = jest.requireActual('react');
  return {
    useFocusEffect: (cb) => {
      ReactActual.useEffect(() => { mockFocusCallbacks.push(cb); }, [cb]);
    },
  };
});

import useRetryOnReturn from '../hooks/useRetryOnReturn';

let appStateListener;
beforeEach(() => {
  mockFocusCallbacks = [];
  appStateListener = null;
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, fn) => {
    appStateListener = fn;
    return { remove: jest.fn() };
  });
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
});
afterEach(() => jest.restoreAllMocks());

function Probe({ retry, failed }) {
  useRetryOnReturn(retry, failed);
  return null;
}

const focus = () => mockFocusCallbacks[mockFocusCallbacks.length - 1]();
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

test('the first focus (the screen opening) does not retry', async () => {
  const retry = jest.fn();
  render(<Probe retry={retry} failed />);
  focus();
  await flush();
  expect(retry).not.toHaveBeenCalled();
});

test('coming back to the screen retries once, only when failed', async () => {
  const retry = jest.fn();
  const { rerender } = render(<Probe retry={retry} failed={false} />);
  focus(); // opening
  focus(); // back, but nothing failed
  await flush();
  expect(retry).not.toHaveBeenCalled();

  rerender(<Probe retry={retry} failed />);
  focus();
  await flush();
  expect(retry).toHaveBeenCalledTimes(1);
});

test('returning to the app retries once; a background blip without failure does not', async () => {
  const retry = jest.fn();
  const { rerender } = render(<Probe retry={retry} failed={false} />);
  act(() => { appStateListener('background'); appStateListener('active'); });
  await flush();
  expect(retry).not.toHaveBeenCalled();

  rerender(<Probe retry={retry} failed />);
  act(() => { appStateListener('background'); appStateListener('active'); });
  await flush();
  expect(retry).toHaveBeenCalledTimes(1);
});

test('no second retry while one is still running', async () => {
  let resolve;
  const retry = jest.fn(() => new Promise((r) => { resolve = r; }));
  render(<Probe retry={retry} failed />);
  focus(); // opening
  focus();
  await flush();
  focus();
  act(() => { appStateListener('background'); appStateListener('active'); });
  await flush();
  expect(retry).toHaveBeenCalledTimes(1);
  await act(async () => { resolve(); });
});
