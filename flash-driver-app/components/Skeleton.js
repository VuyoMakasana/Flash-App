/**
 * Driver app copy of flash-user-app/components/Skeleton.js, with a dark
 * default colour. A grey placeholder block shown where content is still
 * loading, sized like the content it stands in for so nothing jumps when the
 * data arrives.
 *
 * It pulses gently (opacity, React Native Animated, native driver). When the
 * phone has "Reduce Motion" on, or before that setting is known, it stays
 * a static grey block. Screen readers skip it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated } from 'react-native';

const PULSE_MS = 800;

// null = not known yet; treated like "reduce motion on" (no animation).
function useReduceMotion() {
  const [reduceMotion, setReduceMotion] = useState(null);

  useEffect(() => {
    let active = true;
    // A change event is newer than the first query's answer, so once one has
    // arrived the query's (possibly late) answer is ignored.
    let changed = false;
    AccessibilityInfo.isReduceMotionEnabled()
      .then(value => { if (active && !changed) setReduceMotion(!!value); })
      .catch(() => { if (active && !changed) setReduceMotion(true); });
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      changed = true;
      if (active) setReduceMotion(!!value);
    });
    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);

  return reduceMotion;
}

export default function Skeleton({ width, height, radius = 8, color = '#2a2a2a', style, testID }) {
  const reduceMotion = useReduceMotion();
  const opacity = useRef(new Animated.Value(1)).current;
  const animate = reduceMotion === false;

  useEffect(() => {
    if (!animate) {
      opacity.setValue(1);
      return undefined;
    }
    const pulse = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.45, duration: PULSE_MS, useNativeDriver: true }),
      Animated.timing(opacity, { toValue: 1, duration: PULSE_MS, useNativeDriver: true }),
    ]));
    pulse.start();
    return () => pulse.stop();
  }, [animate, opacity]);

  return (
    <Animated.View
      testID={testID}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={[{ width, height, borderRadius: radius, backgroundColor: color }, style, { opacity }]}
    />
  );
}
