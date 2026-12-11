/**
 * flash-driver-app/components/LoadError.js
 *
 * G1 (launch readiness): what a screen shows when its data couldn't load,
 * in the driver app's dark style. Never an alert. Same two pieces as the
 * customer app's components/LoadError.js:
 *
 *  - <LoadErrorState title onRetry />: replaces the screen's content when
 *    there is nothing to show yet.
 *  - <LoadErrorNotice onRetry />: a small strip above content that is
 *    already on screen (the old content stays visible).
 */
import React from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import useLargeText from '../hooks/useLargeText';

export function LoadErrorState({
  title = 'Couldn’t load this',
  message = 'Check your connection and try again.',
  onRetry,
  retrying = false,
  testID = 'load-error',
}) {
  return (
    <View style={styles.state} testID={testID}>
      <Ionicons name="cloud-offline-outline" size={48} color="#4b5563" />
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.message}>{message}</Text>
      {onRetry ? (
        <Pressable
          style={[styles.retryBtn, retrying && styles.retrying]}
          onPress={onRetry}
          disabled={retrying}
          accessibilityRole="button"
          testID={`${testID}-retry`}
        >
          <Text style={styles.retryText}>{retrying ? 'Trying…' : 'Try again'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function LoadErrorNotice({
  message = 'Couldn’t refresh. Check your connection.',
  onRetry,
  testID = 'load-error-notice',
}) {
  // G-A2: with very large text "Try again" goes on its own line under the
  // message, so the message is not squeezed to a sliver.
  const largeText = useLargeText();
  return (
    <View style={[styles.notice, largeText && styles.noticeWrap]} testID={testID} accessibilityLiveRegion="polite">
      <Ionicons name="cloud-offline-outline" size={16} color="#fbbf24" />
      <Text style={styles.noticeText}>{message}</Text>
      {onRetry ? (
        <Pressable onPress={onRetry} accessibilityRole="button" hitSlop={8} testID={`${testID}-retry`} style={largeText ? styles.noticeRetryLine : null}>
          <Text style={styles.noticeRetry}>Try again</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  state: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 48, paddingHorizontal: 24, gap: 12 },
  title: { color: '#fff', fontWeight: '800', fontSize: 16, textAlign: 'center' },
  message: { color: '#9ca3af', fontWeight: '600', textAlign: 'center' },
  retryBtn: { backgroundColor: '#f59e0b', paddingHorizontal: 28, paddingVertical: 14, borderRadius: 14, marginTop: 4 },
  retrying: { opacity: 0.6 },
  retryText: { color: '#0a0a0a', fontWeight: '800' },
  notice: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#422006', paddingHorizontal: 14, paddingVertical: 10,
    borderRadius: 12,
  },
  noticeWrap: { flexWrap: 'wrap' },
  // Under the message, lined up with it (icon 16 + gap 8).
  noticeRetryLine: { flexBasis: '100%', paddingLeft: 24 },
  noticeText: { flex: 1, color: '#fde68a', fontWeight: '600', fontSize: 13 },
  noticeRetry: { color: '#fbbf24', fontWeight: '800', fontSize: 13, textDecorationLine: 'underline' },
});
