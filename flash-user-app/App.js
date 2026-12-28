// flash-user-app/App.js
// FULL REPLACEMENT FILE — adds ForgotPassword and ResetPassword screens to AuthStack.
// Every other line is identical to the original.
import React from 'react';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createStackNavigator } from '@react-navigation/stack';
import { Ionicons } from '@expo/vector-icons';
import { StatusBar } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { FlashProvider, useFlash } from './context/FlashContext';
import api, { setSessionExpiredHandler, API_ADDRESS_PROBLEM } from './services/api';
import { installNotificationHandler, routeForNotification } from './services/notifications';
import useNotificationTaps from './hooks/useNotificationTaps';
import { reportApiAddressProblem } from './services/apiAddress';
// Imported for its module-scope init side effect (mirrors the Sentry.init()
// guard directly below) — analytics.js's own client-null guard means this
// is a safe no-op until EXPO_PUBLIC_POSTHOG_API_KEY has a real value.
import './services/analytics';
import { View, ActivityIndicator, AppState, StyleSheet } from 'react-native';
import RatingGateModal from './components/RatingGateModal';
import ErrorBoundary from './components/ErrorBoundary';

import * as Sentry from '@sentry/react-native';
// CRITICAL FIX: Sentry.init() ran unguarded at module top-level — before any
// component ever renders. Same risk class as the Google Sign-In crash found
// earlier this engagement (a native module not present under Expo Go's
// fixed module set throwing via TurboModuleRegistry): if Sentry's native
// binding isn't available in whatever runtime loads this bundle, this throws
// synchronously and takes the entire app down to a blank screen before
// anything renders, with no dev-mode red-screen to explain why (that
// overlay is a local-dev-server feature, not present when loading a
// published update). Guarded defensively; Sentry simply won't report
// errors in an environment where init fails, same tradeoff as everywhere
// else in this app that wraps a native module in try/catch.
if (process.env.EXPO_PUBLIC_SENTRY_DSN) {
  try {
    Sentry.init({
      dsn: process.env.EXPO_PUBLIC_SENTRY_DSN,
      environment: 'production',
      sendDefaultPii: false,
      // Defensive backstop — no known live leak today, but nothing previously
      // stopped a future captureException(err, { extra: { token } }) mistake
      // from actually reaching Sentry. Recursive, not just top-level of each
      // object — a single-level scrub misses a sensitive key nested one level
      // deeper (e.g. contexts.session.cookie), silently letting it through.
      beforeSend(event) {
        const SENSITIVE_KEY = /token|password|authorization|cookie|secret/i;
        const scrub = (obj, seen = new WeakSet()) => {
          if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
          seen.add(obj);
          for (const key of Object.keys(obj)) {
            if (SENSITIVE_KEY.test(key)) {
              delete obj[key];
            } else if (obj[key] && typeof obj[key] === 'object') {
              scrub(obj[key], seen);
            }
          }
        };
        scrub(event.extra);
        scrub(event.contexts);
        scrub(event.request);
        return event;
      },
    });
  } catch (_) {}
}

// C2 (FI-118, decision E3): a release bundle with no usable server address
// is running on the production address; say so in Sentry.
reportApiAddressProblem(API_ADDRESS_PROBLEM, Sentry);

import HomeScreen              from './screens/HomeScreen';
import ProfileScreen            from './screens/ProfileScreen';
import ProductScreen            from './screens/ProductScreen';
import StoreScreen              from './screens/StoreScreen';
import CartScreen               from './screens/CartScreen';
import CheckoutScreen           from './screens/CheckoutScreen';
import PaymentScreen            from './screens/PaymentScreen';
import OrdersScreen             from './screens/OrdersScreen';
import OrderStatusScreen        from './screens/OrderStatusScreen';
import ReturnRequestScreen      from './screens/ReturnRequestScreen';
import CancelOrderScreen        from './screens/CancelOrderScreen';
import TrackingScreen           from './screens/TrackingScreen';
import SplashScreen             from './screens/SplashScreen';
import LoginScreen              from './screens/LoginScreen';
import SignUpScreen             from './screens/SignUpScreen';
import TermsAndConditionsScreen from './screens/TermsAndConditionsScreen';
import SavedCardsScreen         from './screens/SavedCardsScreen';
import SizingScreen             from './screens/SizingScreen';
import FeedScreen               from './screens/FeedScreen';
import BlockedAccountsScreen    from './screens/BlockedAccountsScreen';
import ChatScreen               from './screens/ChatScreen';
import TrustedDriversScreen     from './screens/TrustedDriversScreen';
import PrivacyPolicyScreen      from './screens/PrivacyPolicyScreen';
import StoreCreditsScreen       from './screens/StoreCreditsScreen';
import PremiumScreen            from './screens/PremiumScreen';
// NEW: Password reset screens
import ForgotPasswordScreen     from './screens/ForgotPasswordScreen';
import ResetPasswordScreen      from './screens/ResetPasswordScreen';
// H8 FIX: these three screens existed but were never registered anywhere —
// Settings is the only screen with a "Delete Account" entry point.
import SettingsScreen           from './screens/SettingsScreen';
import AddressScreen            from './screens/AddressScreen';
import NotificationsScreen      from './screens/NotificationsScreen';

const Tab   = createBottomTabNavigator();
const Stack = createStackNavigator();

// G-C (G6): show pushes that arrive while Flash is open (unless the screen
// already shows that event live), and let a tapped notification navigate.
try { installNotificationHandler(); } catch (_) {}
const navigationRef = createNavigationContainerRef();

const headerStyles = {
  headerStyle:      { backgroundColor: '#0a0a0a' },
  headerTintColor:  '#fff',
  headerTitleStyle: { fontWeight: '700', letterSpacing: 0.5 },
};

function ShopStack() {
  return (
    <Stack.Navigator screenOptions={headerStyles}>
      <Stack.Screen name="Home"        component={HomeScreen}        options={{ title: 'FLASH' }} />
      <Stack.Screen name="Product"     component={ProductScreen}     options={{ title: 'Product' }} />
      {/* Stage 0 PR 12: one shop's page. Registered in ShopStack only --
          both ways in (a product card's pill, the product page's "Sold by")
          are inside this stack, so no cross-tab navigation is needed. */}
      <Stack.Screen name="Store"       component={StoreScreen}       options={{ title: 'Shop' }} />
      <Stack.Screen name="Cart"        component={CartScreen}        options={{ title: 'Cart' }} />
      <Stack.Screen name="Checkout"    component={CheckoutScreen}    options={{ title: 'Checkout' }} />
      <Stack.Screen name="Payment"     component={PaymentScreen}     options={{ title: 'Payment' }} />
      <Stack.Screen name="OrderStatus" component={OrderStatusScreen} options={{ title: 'Order Status' }} />
      <Stack.Screen name="ReturnRequest" component={ReturnRequestScreen} options={{ title: 'Request Return' }} />
      <Stack.Screen name="CancelOrder" component={CancelOrderScreen} options={{ title: 'Cancel Order' }} />
      <Stack.Screen name="Tracking"    component={TrackingScreen}    options={{ title: 'Track Order' }} />
      <Stack.Screen name="Chat"        component={ChatScreen}        options={{ title: 'Message Driver' }} />
      {/* PaymentScreen's "Manage" saved-cards link navigates here — SavedCards
          otherwise only exists in ProfileStack, a sibling tab it can't reach. */}
      <Stack.Screen name="SavedCards"  component={SavedCardsScreen}  options={{ title: 'Saved Cards' }} />
    </Stack.Navigator>
  );
}

function FeedStack() {
  return (
    <Stack.Navigator screenOptions={headerStyles}>
      <Stack.Screen name="Feed" component={FeedScreen} options={{ title: 'Flash Feed' }} />
    </Stack.Navigator>
  );
}

function OrdersStack() {
  return (
    <Stack.Navigator screenOptions={headerStyles}>
      <Stack.Screen name="Orders"      component={OrdersScreen}      options={{ title: 'Orders & Returns' }} />
      <Stack.Screen name="OrderStatus" component={OrderStatusScreen} options={{ title: 'Order Status' }} />
      <Stack.Screen name="ReturnRequest" component={ReturnRequestScreen} options={{ title: 'Request Return' }} />
      <Stack.Screen name="CancelOrder" component={CancelOrderScreen} options={{ title: 'Cancel Order' }} />
      <Stack.Screen name="Tracking"    component={TrackingScreen}    options={{ title: 'Track Order' }} />
      <Stack.Screen name="Chat"        component={ChatScreen}        options={{ title: 'Message Driver' }} />
    </Stack.Navigator>
  );
}

function ProfileStack() {
  return (
    <Stack.Navigator screenOptions={headerStyles}>
      <Stack.Screen name="Profile"        component={ProfileScreen}        options={{ title: 'Profile' }} />
      <Stack.Screen name="Orders"         component={OrdersScreen}         options={{ title: 'Orders' }} />
      {/* OrderStatus/Tracking/Chat are also registered in ShopStack and
          OrdersStack — OrdersScreen (reused here as Profile > Order History)
          navigates to all three, and React Navigation only resolves a route
          name against the current stack's own ancestor chain, not sibling
          tabs. Without these, tapping an order card or "Track Live" from
          Profile > Order History silently did nothing. */}
      <Stack.Screen name="OrderStatus"    component={OrderStatusScreen}    options={{ title: 'Order Status' }} />
      <Stack.Screen name="ReturnRequest"  component={ReturnRequestScreen}  options={{ title: 'Request Return' }} />
      <Stack.Screen name="CancelOrder"    component={CancelOrderScreen}    options={{ title: 'Cancel Order' }} />
      <Stack.Screen name="Tracking"       component={TrackingScreen}       options={{ title: 'Track Order' }} />
      <Stack.Screen name="Chat"           component={ChatScreen}           options={{ title: 'Message Driver' }} />
      <Stack.Screen name="SavedCards"     component={SavedCardsScreen}     options={{ title: 'Saved Cards' }} />
      <Stack.Screen name="Sizing"         component={SizingScreen}         options={{ title: 'Size Profile' }} />
      <Stack.Screen name="TrustedDrivers" component={TrustedDriversScreen} options={{ title: 'Trusted Drivers' }} />
      <Stack.Screen name="StoreCredits"   component={StoreCreditsScreen}   options={{ title: 'Store Credits', ...headerStyles }} />
      <Stack.Screen name="Premium"        component={PremiumScreen}        options={{ title: 'Flash Premium', ...headerStyles }} />
      <Stack.Screen name="PrivacyPolicy"  component={PrivacyPolicyScreen}  options={{ title: 'Privacy Policy', ...headerStyles }} />
      {/* Feed phase 1, decision 7: people blocked from a Feed comment, with Unblock. */}
      <Stack.Screen name="BlockedAccounts" component={BlockedAccountsScreen} options={{ title: 'Blocked accounts' }} />
      {/* H8 FIX: Settings (with the only Delete Account entry point),
          Address, and Notifications were all fully built but never
          registered anywhere in the app. Each renders its own header
          (headerShown: false), matching how AuthStack's screens work. */}
      <Stack.Screen name="Settings"       component={SettingsScreen}       options={{ headerShown: false }} />
      <Stack.Screen name="Address"        component={AddressScreen}        options={{ headerShown: false }} />
      <Stack.Screen name="Notifications"  component={NotificationsScreen}  options={{ headerShown: false }} />
    </Stack.Navigator>
  );
}

// AuthStack now includes ForgotPassword and ResetPassword screens.
// headerShown: false on the stack so each screen controls its own header appearance.
// H9 FIX: 'Terms' no longer lives here — it's rendered as its own top-level
// gate in AppNavigator below (see needsTerms), since navigating to it
// manually from SignUpScreen raced against isAuthenticated flipping true
// and swapping this whole stack out before the user had a real chance to
// see it.
function AuthStack() {
  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      {/* G7: the animated splash is no longer a route here. It runs once on
          every cold start for everyone (<StartupSplash> below), so a
          signed-out customer would otherwise see it twice. */}
      <Stack.Screen name="Login"    component={LoginScreen} />
      <Stack.Screen name="SignUp"   component={SignUpScreen} />
      {/* Password reset — accessible from Login screen */}
      <Stack.Screen name="ForgotPassword" component={ForgotPasswordScreen} />
      <Stack.Screen name="ResetPassword"  component={ResetPasswordScreen} />
    </Stack.Navigator>
  );
}

// H9 FIX: rendered instead of the authenticated tabs whenever a logged-in
// user hasn't accepted terms — the only route in this stack, with no way
// out except Accept (or Decline, which logs out via TermsAndConditionsScreen).
function TermsGateStack() {
  return (
    <Stack.Navigator screenOptions={{ headerShown: false }}>
      <Stack.Screen
        name="Terms"
        component={TermsAndConditionsScreen}
        options={{ headerShown: true, title: 'Terms & Conditions', ...headerStyles }}
      />
    </Stack.Navigator>
  );
}

function AppNavigator() {
  const { isAuthenticated, loading, handleSessionExpired, user } = useFlash();
  const needsTerms = isAuthenticated && !user?.terms_accepted;

  // G-C (G6): a tapped notification opens its screen in the Orders tab (with
  // the order list underneath) once the customer is signed in, past the
  // terms and the navigator is ready.
  const [navReady, setNavReady] = React.useState(false);
  useNotificationTaps({
    ready: navReady && !loading && isAuthenticated && !needsTerms,
    open: (data) => {
      const target = routeForNotification(data);
      if (!target || !navigationRef.isReady()) return;
      navigationRef.navigate('Orders', { screen: target.screen, params: target.params, initial: false });
    },
  });

  // Mandatory post-delivery rating (persistent, non-dismissible prompt —
  // not a hard navigation block: "Not now" always lets the rest of the app
  // stay reachable, it just checks again on every launch/foreground while
  // an unrated completed order exists).
  const [unratedOrder, setUnratedOrder] = React.useState(null);

  const checkUnratedOrder = React.useCallback(async () => {
    if (!isAuthenticated || needsTerms) return;
    try {
      const data = await api.orders.getAll();
      // FI-367. Two deliberate narrowings, both so the pop-up only ever opens
      // for an order the SERVER will actually accept a rating for:
      //
      //   status === 'completed' only, not 'delivered' too. Rating.submitRating
      //   refuses anything else ("You can only rate a delivery after it is
      //   completed"), so a delivered-but-not-yet-completed order used to raise
      //   a pop-up whose Submit could never succeed.
      //
      //   has_rating === false, not !has_rating. Until the backend fix this
      //   list did not select has_rating at all, so the field arrived
      //   undefined and "not undefined" was true for every completed order --
      //   the pop-up came back on every launch and every foreground, forever.
      //   Testing for an explicit false means an older server that still omits
      //   the field is read as "don't know", and we don't nag.
      const found = (data.orders || []).find(
        o => o.status === 'completed' && o.driver_id && o.has_rating === false,
      );
      setUnratedOrder(found || null);
    } catch (_e) {
      // Best-effort — never block the app on this check failing.
    }
  }, [isAuthenticated, needsTerms]);

  React.useEffect(() => { checkUnratedOrder(); }, [checkUnratedOrder]);

  React.useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') checkUnratedOrder();
    });
    return () => sub.remove();
  }, [checkUnratedOrder]);

  // H-8 FIX: setSessionExpiredHandler is invoked directly by api.js's
  // request() the instant it detects an expired/revoked token —
  // unconditionally, before it even throws. The ErrorUtils hook stays as a
  // defensive fallback for the rare call site with no local try/catch;
  // the direct callback is what actually fires for the dominant pattern in
  // this app (screens wrapping api calls in a local catch, which swallows
  // the thrown error before it would ever reach ErrorUtils).
  React.useEffect(() => {
    setSessionExpiredHandler(handleSessionExpired);
    // CRITICAL FIX: `import { ErrorUtils } from 'react-native'` never
    // actually works — ErrorUtils is a React Native global
    // (global.ErrorUtils), not a named export of the react-native
    // package, on any RN version. The old import silently resolved to
    // undefined, so this useEffect crashed the app on every real mount
    // with "Cannot read property 'getGlobalHandler' of undefined" —
    // found via real on-device testing, never caught by unit tests or
    // bundle export checks since neither actually executes a component
    // render pass. Guarded defensively even though global.ErrorUtils is
    // provably always set by React Native's own core (see
    // node_modules/react-native/Libraries/vendor/core/ErrorUtils.js —
    // `export default global.ErrorUtils`, established before any user
    // module loads).
    if (!global.ErrorUtils) return;
    const originalHandler = global.ErrorUtils.getGlobalHandler();
    global.ErrorUtils.setGlobalHandler((error, isFatal) => {
      if (error?.message === 'SESSION_EXPIRED') {
        handleSessionExpired();
        return;
      }
      originalHandler(error, isFatal);
    });
    return () => global.ErrorUtils.setGlobalHandler(originalHandler);
  }, [handleSessionExpired]);

  if (loading) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0a0a0a' }}>
        <ActivityIndicator color="#fff" size="large" />
      </View>
    );
  }

  return (
    <NavigationContainer ref={navigationRef} onReady={() => setNavReady(true)}>
      {needsTerms ? (
        <TermsGateStack />
      ) : isAuthenticated ? (
        <Tab.Navigator
          screenOptions={({ route }) => ({
            headerShown: false,
            tabBarIcon: ({ focused, color, size }) => {
              const icons = {
                Shop:    focused ? 'flash'   : 'flash-outline',
                Feed:    focused ? 'heart'   : 'heart-outline',
                Orders:  focused ? 'bag'     : 'bag-outline',
                Profile: focused ? 'person'  : 'person-outline',
              };
              return <Ionicons name={icons[route.name] || 'home-outline'} size={size} color={color} />;
            },
            tabBarActiveTintColor:   '#0a0a0a',
            tabBarInactiveTintColor: '#9ca3af',
            tabBarStyle: { paddingBottom: 6, paddingTop: 6, height: 64, backgroundColor: '#fff', borderTopColor: '#e5e7eb' },
            tabBarLabelStyle: { fontWeight: '600' },
          })}
        >
          <Tab.Screen name="Shop"    component={ShopStack} />
          <Tab.Screen name="Feed"    component={FeedStack} />
          <Tab.Screen name="Orders"  component={OrdersStack} />
          <Tab.Screen name="Profile" component={ProfileStack} />
        </Tab.Navigator>
      ) : (
        <AuthStack />
      )}
      <StatusBar style={isAuthenticated ? 'light' : 'dark'} />
      <RatingGateModal
        visible={!!unratedOrder && !needsTerms}
        order={unratedOrder}
        onDismiss={() => setUnratedOrder(null)}
        onRated={() => setUnratedOrder(null)}
      />
    </NavigationContainer>
  );
}

// G7: the animated FLASH splash on every cold start, for everyone. It sits
// above the app while FlashContext restores the session behind it, and
// cross-fades away once its intro has played AND the session is ready (or
// after 5 s at most, see SplashScreen.MAX_SPLASH_MS). Mounted once per app
// launch, never again until the next cold start.
export function StartupSplash() {
  const { loading } = useFlash();
  const [done, setDone] = React.useState(false);
  if (done) return null;
  return (
    <View style={StyleSheet.absoluteFill}>
      <SplashScreen ready={!loading} onFinish={() => setDone(true)} />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      {/* FI-318: a render error below this point shows the crash screen
          instead of unmounting the whole app to a blank screen. It wraps
          FlashProvider, so a crash in the context provider or the splash is
          caught too, not only one in a screen. It sits INSIDE
          SafeAreaProvider so that remounting on "Try again" does not tear
          down and rebuild the safe-area context; SafeAreaProvider itself
          holds no app logic, so a crash there is not a realistic case.
          See components/ErrorBoundary.js for what this does not catch. */}
      <ErrorBoundary>
        <FlashProvider>
          <SafeAreaView style={{ flex: 1, backgroundColor: '#fff' }} edges={['bottom']}>
            <AppNavigator />
          </SafeAreaView>
          <StartupSplash />
        </FlashProvider>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
