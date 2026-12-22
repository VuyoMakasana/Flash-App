// flash-user-app/__tests__/ErrorBoundary.test.js
//
// FI-318: the customer app's crash screen.
//
// The behaviour that matters, and is asserted here rather than assumed:
//   1. A render error shows the crash screen instead of unmounting the app.
//   2. "Try again" really remounts the children.
//   3. The screen renders WITHOUT a Sentry DSN. That is today's suspected
//      state (FI-263), so the crash screen must never depend on Sentry.
//   4. With a DSN, the error is reported exactly once, carrying the component
//      stack and nothing else -- no user, order, address or token data.
//   5. Unmounting the subtree runs its effect cleanups, so a retry cannot
//      leave a second socket or a duplicate listener behind. This is React's
//      documented behaviour; it is pinned here because the whole "retry is
//      safe" argument rests on it.
//
// React prints "The above error occurred in..." via console.error whenever a
// boundary catches. It is silenced per-test so the suite output stays
// readable; no assertion is suppressed by that.

import React from 'react';
import { Text } from 'react-native';
import { render, fireEvent } from '@testing-library/react-native';

jest.mock('@sentry/react-native', () => ({ captureException: jest.fn() }));
const Sentry = require('@sentry/react-native');

import ErrorBoundary from '../components/ErrorBoundary';

const TITLE = 'Something went wrong';
const BODY = 'Sorry about that. Your orders and payments are safe.';
const BUTTON = 'Try again';
const HINT = 'If this keeps happening, close Flash and open it again.';

function Boom() {
  throw new Error('render exploded');
}

let errorSpy;
const ORIGINAL_DSN = process.env.EXPO_PUBLIC_SENTRY_DSN;

beforeEach(() => {
  jest.clearAllMocks();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  delete process.env.EXPO_PUBLIC_SENTRY_DSN;
});

afterEach(() => {
  errorSpy.mockRestore();
  if (ORIGINAL_DSN === undefined) delete process.env.EXPO_PUBLIC_SENTRY_DSN;
  else process.env.EXPO_PUBLIC_SENTRY_DSN = ORIGINAL_DSN;
});

describe('normal operation', () => {
  test('renders its children and no crash screen', () => {
    const { getByText, queryByTestId } = render(
      <ErrorBoundary><Text>the real app</Text></ErrorBoundary>,
    );
    expect(getByText('the real app')).toBeTruthy();
    expect(queryByTestId('crash-screen')).toBeNull();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

describe('when a child throws while rendering', () => {
  test('shows the crash screen with the agreed wording', () => {
    const { getByText, getByTestId } = render(
      <ErrorBoundary><Boom /></ErrorBoundary>,
    );
    expect(getByTestId('crash-screen')).toBeTruthy();
    expect(getByText(TITLE)).toBeTruthy();
    expect(getByText(BODY)).toBeTruthy();
    expect(getByText(BUTTON)).toBeTruthy();
    expect(getByText(HINT)).toBeTruthy();
  });

  test('shows the customer nothing technical', () => {
    const { queryByText, toJSON } = render(
      <ErrorBoundary><Boom /></ErrorBoundary>,
    );
    expect(queryByText(/render exploded/)).toBeNull();
    // Nor anywhere in the rendered tree, not just as a whole text node.
    expect(JSON.stringify(toJSON())).not.toMatch(/render exploded|stack|Error:/i);
  });

  test('the button is reachable: button role and a tap target of at least 44pt', () => {
    const { getByTestId } = render(<ErrorBoundary><Boom /></ErrorBoundary>);
    const button = getByTestId('crash-retry');

    expect(button.props.accessibilityRole).toBe('button');

    const style = Object.assign({}, ...[].concat(button.props.style).filter(Boolean));
    expect(style.minHeight).toBeGreaterThanOrEqual(44);
  });

  test('the children are gone: the broken screen is not left half-rendered', () => {
    const { queryByText } = render(
      <ErrorBoundary>
        <Text>sibling content</Text>
        <Boom />
      </ErrorBoundary>,
    );
    expect(queryByText('sibling content')).toBeNull();
  });
});

describe('Try again', () => {
  test('remounts the children when the cause has gone', () => {
    let shouldThrow = true;
    function SometimesBroken() {
      if (shouldThrow) throw new Error('render exploded');
      return <Text>recovered</Text>;
    }

    const { getByTestId, getByText, queryByTestId } = render(
      <ErrorBoundary><SometimesBroken /></ErrorBoundary>,
    );
    expect(getByTestId('crash-screen')).toBeTruthy();

    shouldThrow = false;
    fireEvent.press(getByTestId('crash-retry'));

    expect(getByText('recovered')).toBeTruthy();
    expect(queryByTestId('crash-screen')).toBeNull();
  });

  test('shows the crash screen again, not a blank screen, if it crashes once more', () => {
    const { getByTestId } = render(<ErrorBoundary><Boom /></ErrorBoundary>);
    fireEvent.press(getByTestId('crash-retry'));
    expect(getByTestId('crash-screen')).toBeTruthy();
  });
});

describe('effect cleanup (why a retry cannot leak a socket or a listener)', () => {
  test('a mounted sibling runs its cleanup when the boundary catches', () => {
    const cleanup = jest.fn();
    function HasEffect() {
      React.useEffect(() => cleanup, []);
      return <Text>has an effect</Text>;
    }
    function LateBoom({ explode }) {
      if (explode) throw new Error('render exploded');
      return null;
    }

    const { rerender, getByTestId } = render(
      <ErrorBoundary>
        <HasEffect />
        <LateBoom explode={false} />
      </ErrorBoundary>,
    );
    expect(cleanup).not.toHaveBeenCalled();

    // Crash on a later render, once HasEffect is genuinely mounted.
    rerender(
      <ErrorBoundary>
        <HasEffect />
        <LateBoom explode />
      </ErrorBoundary>,
    );

    expect(getByTestId('crash-screen')).toBeTruthy();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('Sentry reporting', () => {
  test('with no DSN: the crash screen still renders and nothing is reported', () => {
    const { getByTestId } = render(<ErrorBoundary><Boom /></ErrorBoundary>);
    expect(getByTestId('crash-screen')).toBeTruthy();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  test('with a DSN: reported once, with the component stack and nothing else', () => {
    process.env.EXPO_PUBLIC_SENTRY_DSN = 'https://example.invalid/1';

    render(<ErrorBoundary><Boom /></ErrorBoundary>);

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, options] = Sentry.captureException.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('render exploded');

    // Exactly one context, holding exactly the component stack: no user,
    // order, address, cart or token data may ride along.
    expect(Object.keys(options)).toEqual(['contexts']);
    expect(Object.keys(options.contexts)).toEqual(['react']);
    expect(Object.keys(options.contexts.react)).toEqual(['componentStack']);
    expect(typeof options.contexts.react.componentStack).toBe('string');
  });

  test('a failure inside Sentry does not replace the crash screen with a crash', () => {
    process.env.EXPO_PUBLIC_SENTRY_DSN = 'https://example.invalid/1';
    Sentry.captureException.mockImplementation(() => { throw new Error('sentry is down'); });

    const { getByTestId, getByText } = render(<ErrorBoundary><Boom /></ErrorBoundary>);

    expect(getByTestId('crash-screen')).toBeTruthy();
    expect(getByText(TITLE)).toBeTruthy();
  });
});

describe('where App.js puts the boundary', () => {
  // A source-level check, not a render: mounting App.js in jest would need a
  // mock for every screen, the navigator and the native modules behind them.
  // What it pins is the one thing that is easy to get wrong and invisible in
  // review -- the ORDER. Inside SafeAreaProvider (so a retry does not rebuild
  // the safe-area context) and outside FlashProvider (so a crash in the
  // context provider or the splash is caught too, not only one in a screen).
  const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'App.js'), 'utf8');

  test('the boundary is used at all', () => {
    expect(source).toMatch(/import ErrorBoundary from '\.\/components\/ErrorBoundary'/);
    expect(source).toMatch(/<ErrorBoundary>/);
  });

  test('it sits inside SafeAreaProvider and outside FlashProvider', () => {
    const safeArea = source.indexOf('<SafeAreaProvider>');
    const boundary = source.indexOf('<ErrorBoundary>');
    const provider = source.indexOf('<FlashProvider>');

    expect(safeArea).toBeGreaterThan(-1);
    expect(boundary).toBeGreaterThan(safeArea);
    expect(provider).toBeGreaterThan(boundary);
  });
});
