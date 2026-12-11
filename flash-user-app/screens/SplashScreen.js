/**
 * flash-user-app/screens/SplashScreen.js
 *
 * MEDIUM-4 FIX: Premium animated splash screen.
 *   - Black background (#0a0a0a)
 *   - "FLASH" wordmark fades in and scales up
 *   - Amber underline bar slides in
 *   - Tagline fades in below
 *   - Pulses once, then fades out — calls onFinish prop
 *   - Uses only React Native's built-in Animated API (no third-party deps)
 *
 * G7 (launch readiness): shown on EVERY cold start, for everyone, as an
 * overlay above the app while the session restores behind it (App.js
 * <StartupSplash>). It used to be only the first screen of the signed-out
 * stack, so signed-in customers never saw it.
 *   - It fades away only when BOTH its intro animation has finished AND
 *     `ready` is true (the session has been restored), cross-fading into
 *     whatever is underneath (Home, the Terms gate or Login).
 *   - Hard maximum MAX_SPLASH_MS from mount: nobody can be stuck on the logo.
 *   - Reduce Motion: no scaling, sliding or pulsing; the finished logo is
 *     shown still for a moment, then a short fade.
 *   - onFinish is called exactly once, after the fade.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  View, StyleSheet, Animated, StatusBar, AccessibilityInfo,
} from 'react-native';

export const MAX_SPLASH_MS = 5000;
// Reduce Motion: how long the still logo stays before it can fade.
const STILL_HOLD_MS = 800;
// How long to wait for the Reduce Motion answer before animating anyway.
const REDUCE_MOTION_WAIT_MS = 150;

export default function SplashScreen({ ready = true, onFinish }) {
  // Animation values
  const logoOpacity      = useRef(new Animated.Value(0)).current;
  const logoScale        = useRef(new Animated.Value(0.8)).current;
  const barWidth         = useRef(new Animated.Value(0)).current;
  const taglineOpacity   = useRef(new Animated.Value(0)).current;
  const containerOpacity = useRef(new Animated.Value(1)).current;

  const [introDone, setIntroDone] = useState(false);
  const [timedOut, setTimedOut]   = useState(false);
  const reduceMotionRef = useRef(false);
  const exitingRef      = useRef(false);
  const finishedRef     = useRef(false);
  const onFinishRef     = useRef(onFinish);
  onFinishRef.current = onFinish;

  // 1. Decide the mode (Reduce Motion or not), then run the intro.
  useEffect(() => {
    let alive = true;
    let decided = false;
    let intro = null;
    let holdTimer = null;

    const start = (reduceMotion) => {
      if (decided || !alive) return;
      decided = true;
      reduceMotionRef.current = reduceMotion;
      if (reduceMotion) {
        // The finished frame, still.
        logoOpacity.setValue(1);
        logoScale.setValue(1);
        barWidth.setValue(1);
        taglineOpacity.setValue(1);
        holdTimer = setTimeout(() => { if (alive) setIntroDone(true); }, STILL_HOLD_MS);
        return;
      }
      intro = Animated.sequence([
        // 1. Logo fades in + scales up
        Animated.parallel([
          Animated.timing(logoOpacity, { toValue: 1, duration: 500, useNativeDriver: true }),
          Animated.spring(logoScale, { toValue: 1, tension: 120, friction: 8, useNativeDriver: true }),
        ]),
        // 2. Amber underline bar slides in from left
        Animated.timing(barWidth, { toValue: 1, duration: 400, useNativeDriver: false }),
        // 3. Tagline fades in
        Animated.timing(taglineOpacity, { toValue: 1, duration: 350, useNativeDriver: true }),
        // 4. Hold
        Animated.delay(600),
        // 5. Pulse — scale up slightly
        Animated.spring(logoScale, { toValue: 1.05, tension: 180, friction: 6, useNativeDriver: true }),
        // 6. Pulse — scale back
        Animated.spring(logoScale, { toValue: 1, tension: 180, friction: 6, useNativeDriver: true }),
        // 7. Hold
        Animated.delay(300),
      ]);
      intro.start(() => { if (alive) setIntroDone(true); });
    };

    const waitTimer = setTimeout(() => start(false), REDUCE_MOTION_WAIT_MS);
    Promise.resolve()
      .then(() => AccessibilityInfo.isReduceMotionEnabled())
      .then((value) => start(!!value))
      .catch(() => start(false));

    return () => {
      alive = false;
      clearTimeout(waitTimer);
      if (holdTimer) clearTimeout(holdTimer);
      if (intro) intro.stop();
    };
  }, []);

  // 2. The hard maximum.
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), MAX_SPLASH_MS);
    return () => clearTimeout(timer);
  }, []);

  // 3. Fade away once (intro done AND ready) or the maximum is reached.
  useEffect(() => {
    if (exitingRef.current) return;
    if (!(timedOut || (introDone && ready))) return;
    exitingRef.current = true;
    Animated.timing(containerOpacity, {
      toValue: 0,
      duration: reduceMotionRef.current ? 200 : 400,
      useNativeDriver: true,
    }).start(() => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      if (onFinishRef.current) onFinishRef.current();
    });
  }, [introDone, ready, timedOut, containerOpacity]);

  const animatedBarWidth = barWidth.interpolate({
    inputRange:  [0, 1],
    outputRange: ['0%', '100%'],
  });

  return (
    <Animated.View
      style={[styles.container, { opacity: containerOpacity }]}
      testID="startup-splash"
      accessible
      accessibilityLabel="Flash. Fashion. Fast."
    >
      <StatusBar barStyle="light-content" backgroundColor="#0a0a0a" />

      <View style={styles.logoWrap}>
        {/* Wordmark */}
        <Animated.Text
          allowFontScaling={false}
          style={[
            styles.wordmark,
            { opacity: logoOpacity, transform: [{ scale: logoScale }] },
          ]}
        >
          FLASH
        </Animated.Text>

        {/* Amber underline bar */}
        <Animated.View style={[styles.bar, { width: animatedBarWidth }]} />

        {/* Tagline */}
        <Animated.Text allowFontScaling={false} style={[styles.tagline, { opacity: taglineOpacity }]}>
          Fashion. Fast.
        </Animated.Text>
      </View>

    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0a0a0a',
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoWrap: {
    alignItems: 'center',
    gap: 12,
  },
  wordmark: {
    fontSize: 64,
    fontWeight: '900',
    color: '#ffffff',
    letterSpacing: 10,
    includeFontPadding: false,
  },
  bar: {
    height: 4,
    backgroundColor: '#f59e0b',
    borderRadius: 2,
    alignSelf: 'stretch',
  },
  tagline: {
    fontSize: 16,
    color: '#9ca3af',
    letterSpacing: 4,
    fontWeight: '400',
    marginTop: 4,
  },
});
