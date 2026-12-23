// flash-user-app/components/ErrorBoundary.js
//
// FI-318: the customer app had no error boundary anywhere. React's default
// for an uncaught render error is to unmount the whole tree, which in a
// published build is a blank screen or a closed app -- with no red-screen
// overlay to explain it, because that overlay is a local dev-server feature
// (see the Sentry.init() guard in App.js for the same reasoning).
//
// What this catches: render and lifecycle errors anywhere below it. What it
// does NOT catch, by React's design: errors in event handlers, async errors
// (a rejected promise, a setTimeout callback), errors thrown by this file
// itself, and native crashes. Uncaught async errors still reach the
// global.ErrorUtils handler installed in App.js.
//
// The fallback is deliberately self-contained: plain react-native primitives
// and system fonts only. No context, no navigation, no images, no custom
// fonts, no API call -- nothing that could throw while we are already
// handling a crash. In particular it does NOT use SafeAreaView: the content
// is centred, so it is nowhere near the notch, and that keeps this file free
// of any dependency beyond react-native itself.
//
// Sentry is the one import beyond react-native. It is already loaded at
// App.js module scope, the call sits inside the same EXPO_PUBLIC_SENTRY_DSN
// guard used there and in the driver app, and it is wrapped in try/catch, so
// a reporting failure cannot replace the crash screen with another crash.
import React from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import * as Sentry from '@sentry/react-native';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { crashed: false };
    this.retry = this.retry.bind(this);
  }

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  componentDidCatch(error, info) {
    // Reported here rather than in render: render can run more than once for
    // the same crash, which would report the same error repeatedly. (The
    // driver app's expo-router boundary reports from its render body; this is
    // the same intent done in the lifecycle hook React provides for it.)
    //
    // The error and the component stack only. No user, order, address, cart
    // or token data is attached, and nothing in the app calls Sentry.setUser,
    // so a report carries no identity. App.js's own beforeSend scrub stays a
    // second line of defence, not the first.
    if (process.env.EXPO_PUBLIC_SENTRY_DSN) {
      try {
        Sentry.captureException(error, {
          contexts: { react: { componentStack: info?.componentStack } },
        });
      } catch (_) {}
    }
  }

  retry() {
    // Clears the boundary so the children mount again. If the crash is
    // deterministic the screen simply comes back; that is not a loop, because
    // it takes a tap each time. React has already unmounted the old subtree,
    // running every effect cleanup in it (sockets, pollers, AppState and
    // notification listeners), so a retry starts from a clean tree rather
    // than adding a second connection or a duplicate listener.
    this.setState({ crashed: false });
  }

  render() {
    if (!this.state.crashed) return this.props.children;

    return (
      <View style={styles.screen} testID="crash-screen">
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.body}>Sorry about that. Your orders and payments are safe.</Text>

        <Pressable
          onPress={this.retry}
          accessibilityRole="button"
          accessibilityLabel="Try again"
          style={styles.button}
          testID="crash-retry"
        >
          <Text style={styles.buttonText}>Try again</Text>
        </Pressable>

        <Text style={styles.hint}>If this keeps happening, close Flash and open it again.</Text>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  // Centred, with generous padding, so the button never lands under a notch
  // or a home indicator without needing safe-area insets here.
  screen: {
    flex: 1,
    backgroundColor: '#0a0a0a',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 48,
  },
  title: { color: '#fff', fontSize: 20, fontWeight: '800', textAlign: 'center' },
  body: { color: '#d1d5db', fontSize: 15, textAlign: 'center', marginTop: 12, lineHeight: 22 },
  // minHeight 48 and the horizontal padding keep the tap target above the
  // 44 pt minimum on every screen size.
  button: {
    backgroundColor: '#f59e0b',
    borderRadius: 14,
    minHeight: 48,
    minWidth: 160,
    paddingHorizontal: 24,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 28,
  },
  buttonText: { color: '#0a0a0a', fontSize: 16, fontWeight: '800' },
  hint: { color: '#9ca3af', fontSize: 13, textAlign: 'center', marginTop: 20, lineHeight: 19 },
});
