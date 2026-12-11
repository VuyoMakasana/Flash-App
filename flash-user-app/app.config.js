// flash-user-app/app.config.js
//
// D9 FIX: replaces the static app.json, which had the Google Maps API key
// hardcoded in plain text (and already rotated once in git history — the
// old key remains permanently recoverable there regardless of this fix).
// A static app.json cannot read environment variables at all, so there was
// no way to keep the key out of source control without this conversion.
//
// GOOGLE_MAPS_API_KEY must be provided at build time — for EAS builds, via
// `eas secret:create --name GOOGLE_MAPS_API_KEY --value <key> --type string`
// (do this after rotating the key in Google Cloud Console and restricting
// it to this app's bundle ID / package name / SHA-1 fingerprint). For a
// local `expo prebuild`, set it in your shell environment first.

// C2 (FI-118): a release export, update or build stops here with a clear
// message unless EXPO_PUBLIC_API_BASE_URL is the production server address.
// `eas update` runs `expo export`, which sets NODE_ENV=production before it
// reads this file; `expo start` (development) and jest (test) are not
// checked. See services/apiAddress.js. runtimeVersion is unaffected.
const { assertPublishableApiAddress } = require('./services/apiAddress');

module.exports = () => {
  assertPublishableApiAddress(process.env);
  return {
  expo: {
    name: 'Flash',
    slug: 'flash-user-app',
    owner: 'vuyomakasana',
    version: '1.1.0',
    // Required for EAS Update — added by `eas update:configure`'s own
    // recommendation (it couldn't auto-write these into this dynamic
    // app.config.js). runtimeVersion "appVersion" ties update compatibility
    // to the `version` field above.
    runtimeVersion: {
      policy: 'appVersion',
    },
    updates: {
      url: 'https://u.expo.dev/5caa686a-c2d2-491c-bc29-c2b23a12f6ce',
    },
    orientation: 'portrait',
    icon: './assets/icon.png',
    userInterfaceStyle: 'light',
    ios: {
      supportsTablet: false,
      bundleIdentifier: 'co.za.flash.userapp',
      // PR E (#104): the founder's 1024x1024 App Store icon (opaque RGB, no
      // alpha). iOS only; Android keeps ./assets/icon.png.
      icon: './assets/icon-ios-1024.png',
      // PR E (#104): Apple's required-reason APIs, copied from the libraries'
      // own PrivacyInfo.xcprivacy files in node_modules (scanned 2026-11-27,
      // expo 54.0.37, react-native 0.81.5). Re-scan when dependencies change.
      privacyManifests: {
        NSPrivacyAccessedAPITypes: [
          {
            // react-native, async-storage, expo-application, react-native-maps (C617.1);
            // expo-file-system (0A2A.1, 3B52.1)
            NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryFileTimestamp',
            NSPrivacyAccessedAPITypeReasons: ['C617.1', '0A2A.1', '3B52.1'],
          },
          {
            // react-native, expo-constants, expo-localization, expo-notifications,
            // expo-system-ui (CA92.1); Google Maps SDK in react-native-maps (1C8F.1)
            NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryUserDefaults',
            NSPrivacyAccessedAPITypeReasons: ['CA92.1', '1C8F.1'],
          },
          {
            // react-native (boost), expo-device, react-native-maps
            NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategorySystemBootTime',
            NSPrivacyAccessedAPITypeReasons: ['35F9.1'],
          },
          {
            // expo-file-system (E174.1, 85F4.1), react-native-maps (85F4.1)
            NSPrivacyAccessedAPIType: 'NSPrivacyAccessedAPICategoryDiskSpace',
            NSPrivacyAccessedAPITypeReasons: ['E174.1', '85F4.1'],
          },
        ],
      },

      usesAppleSignIn: true,
      config: {
        googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY,
      },
      infoPlist: {
        // PR G2 (#108): the only camera / photo use is return evidence
        // (Terms, Part B). Kept identical to the expo-image-picker plugin below.
        NSCameraUsageDescription: 'Flash uses your camera to photograph an item you\'re returning.',
        NSPhotoLibraryUsageDescription: 'Flash uses your photos so you can choose a photo of an item you\'re returning.',
        // PR E (#104): while-using only. The user app never asks for
        // background ("Always") location; the expo-location plugin below
        // is told to leave those keys out.
        NSLocationWhenInUseUsageDescription: 'Flash uses your location to check your delivery address is in our area and to show nearby stores.',
        ITSAppUsesNonExemptEncryption: false,
      },
    },
    android: {
      package: 'co.za.flash.userapp',
      adaptiveIcon: {
        foregroundImage: './assets/icon.png',
        backgroundColor: '#0a0a0a',
      },
      permissions: [
        'ACCESS_FINE_LOCATION',
        'ACCESS_COARSE_LOCATION',
        'RECEIVE_BOOT_COMPLETED',
        'VIBRATE',
        // PR G2 (#108): photographing an item being returned.
        'CAMERA',
      ],
      config: {
        googleMaps: {
          apiKey: process.env.GOOGLE_MAPS_API_KEY,
        },
      },
    },
    plugins: [
      [
        'expo-location',
        {
          // false removes the key (the plugin otherwise adds all three with
          // a generic default text, whatever infoPlist above says).
          locationAlwaysAndWhenInUsePermission: false,
          locationAlwaysPermission: false,
          locationWhenInUsePermission: 'Flash uses your location to check your delivery address is in our area and to show nearby stores.',
        },
      ],
      [
        // PR G2 (#108): photos of an item being returned (Terms, Part B).
        // Photos only, so no microphone permission (false removes it on iOS
        // and blocks RECORD_AUDIO on Android). It ships no privacy manifest
        // of its own (checked in node_modules, 17.0.11).
        'expo-image-picker',
        {
          cameraPermission: 'Flash uses your camera to photograph an item you\'re returning.',
          photosPermission: 'Flash uses your photos so you can choose a photo of an item you\'re returning.',
          microphonePermission: false,
        },
      ],
      'expo-notifications',
      'expo-apple-authentication',
      'expo-secure-store',
      // Required by @sentry/react-native on the SDK-54-downgraded
      // dependency set — the Expo CLI couldn't auto-add this to a
      // dynamic app.config.js (expo install --fix only writes into
      // static app.json).
      '@sentry/react-native',
      '@react-native-google-signin/google-signin',
      [
        'expo-build-properties',
        {
          android: {
            // Bumped from 35 -> 36: the EAS Android build failed at
            // :app:checkDebugAarMetadata because androidx.browser:1.9.0 and
            // androidx.core:1.17.0/core-ktx:1.17.0 (transitive deps pulled
            // in after upgrading expo-build-properties to the SDK 56
            // recommended patch version) require compileSdk >= 36.
            compileSdkVersion: 36,
            targetSdkVersion: 36,
          },
          ios: {
            // FI-137: the driver app's first iOS EAS build failed in "Install
            // pods", and this app has the same dependency:
            // @react-native-google-signin/google-signin pulls GoogleSignIn
            // ~> 9.0 -> AppCheckCore (Swift), which can't be linked as a
            // static library because GoogleUtilities and RecaptchaInterop
            // don't define modules. Modular headers for just those two pods
            // fix it. Not useFrameworks: react-native-maps' Google provider
            // and other pods aren't safe with it.
            extraPods: [
              { name: 'GoogleUtilities', modular_headers: true },
              { name: 'RecaptchaInterop', modular_headers: true },
            ],
          },
        },
      ],
      'expo-font',
      // Required by posthog-react-native's Expo peer-dependency set (device
      // locale is included in PostHog's default app-properties payload) —
      // the installer couldn't auto-write this into a dynamic app.config.js
      // either, same limitation as the @sentry/react-native entry above.
      'expo-localization',
    ],
    extra: {
      eas: {
        projectId: '5caa686a-c2d2-491c-bc29-c2b23a12f6ce',
      },
    },
  },
  };
};
