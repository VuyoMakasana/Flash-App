// flash-driver-app/diagnostics/startupErrorAlert.js
//
// ⚠️ TEMPORARY DIAGNOSTIC — remove in the real-fix PR, together with the
// root index.js and package.json "main" change that load it.
//
// Why: TestFlight build 4 (1.0.0, commit 2028cba) crashes ~0.5 s after launch.
// The crash log shows expo-updates ErrorRecovery.crash() ->
// StartupProcedure.throwException: a fatal JS error during startup. Neither
// Apple's report nor the device .ips carries the error message, and the root
// layout's ErrorBoundary never shows, so the error is outside React rendering.
//
// What: replaces the global JS error handler so any error is shown in an
// Alert (message, the first stack lines, isFatal). For fatal errors the
// original handler is NOT called: that is the call that ends in RCTFatal and
// the native crash, so skipping it keeps the app open long enough to read
// the message. If no alert could be shown, fatal errors still go to the
// original handler (crash as before). Non-fatal errors always go to it.
//
// It must run before anything else in the app: index.js imports it first,
// then 'expo-router/entry'. Metro loads the entry module's imports in order,
// and its top-level require (metro-runtime guardedLoadModule) sends any error
// thrown while loading a later module to ErrorUtils.reportFatalError, which
// calls the handler installed here. Handlers installed later (Sentry,
// expo-router's splash screen, app/_layout.js) wrap this one and still call it.
//
// Everything is in try/catch: the catcher itself must never crash the app.

const MAX_ALERTS = 5; // avoid an endless stack of alerts if errors repeat
const STACK_LINES = 10;

let alertsShown = 0;

function describe(error, isFatal) {
  let message = 'Unknown error';
  let stack = '';
  try {
    if (error && typeof error === 'object') {
      message = String(error.message || error.name || error);
      stack = typeof error.stack === 'string'
        ? error.stack.split('\n').slice(0, STACK_LINES).join('\n')
        : '';
    } else if (error !== undefined && error !== null) {
      message = String(error);
    }
  } catch (_) {}
  return `${message}\n\n${stack}\n\nisFatal: ${isFatal ? 'true' : 'false'}`;
}

// Returns true only if an alert was actually requested without throwing.
function showAlert(error, isFatal) {
  try {
    if (alertsShown >= MAX_ALERTS) return false;
    // Required lazily, at error time, so this module adds nothing to startup
    // and loads no other module before expo-router's own entry.
    const { Alert } = require('react-native');
    Alert.alert('Startup error', describe(error, isFatal));
    alertsShown += 1;
    return true;
  } catch (_) {
    return false;
  }
}

try {
  const errorUtils = global.ErrorUtils;
  if (errorUtils && typeof errorUtils.setGlobalHandler === 'function') {
    const originalHandler = typeof errorUtils.getGlobalHandler === 'function'
      ? errorUtils.getGlobalHandler()
      : null;

    errorUtils.setGlobalHandler((error, isFatal) => {
      let shown = false;
      try {
        shown = showAlert(error, isFatal);
      } catch (_) {}
      // Keep the app open only when the message is on screen. If no alert
      // could be shown (Alert threw, or the MAX_ALERTS budget is spent),
      // fall through to the original handler, so a fatal error is never
      // silently swallowed.
      if (isFatal && shown) return;
      try {
        if (originalHandler) originalHandler(error, isFatal);
      } catch (_) {}
    });
  }
} catch (_) {}
