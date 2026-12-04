// flash-driver-app/index.js
//
// ⚠️ TEMPORARY — remove in the real-fix PR, and set package.json "main" back
// to "expo-router/entry".
//
// The startup error catcher must be the first module the app runs, before
// expo-router loads app/_layout.js and its imports. Imports are evaluated in
// the order written, so it goes first.
import './diagnostics/startupErrorAlert';
import 'expo-router/entry';
