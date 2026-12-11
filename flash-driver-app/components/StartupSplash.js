/**
 * flash-driver-app/components/StartupSplash.js
 *
 * G7 (launch readiness): the cold-start overlay. Covers the whole app with
 * <AnimatedSplash> until it has faded out (intro played AND `ready`, or its
 * hard maximum), then unmounts for the rest of the session.
 */
import React, { useState } from 'react';
import { View, StyleSheet } from 'react-native';
import AnimatedSplash from './AnimatedSplash';

export default function StartupSplash({ ready, onFirstLayout }) {
  const [done, setDone] = useState(false);
  if (done) return null;
  return (
    <View style={StyleSheet.absoluteFill}>
      <AnimatedSplash
        ready={ready}
        onFirstLayout={onFirstLayout}
        onFinish={() => setDone(true)}
      />
    </View>
  );
}
