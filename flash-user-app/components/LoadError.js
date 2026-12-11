/**
 * flash-user-app/components/LoadError.js
 *
 * G1 (launch readiness): what a screen shows when its data couldn't load,
 * in the same calm style Shop and Orders already use. Never an alert.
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
  dark = false,
}) {
  return (
    <View style={styles.state} testID={testID}>
      <Ionicons name="cloud-offline-outline" size={48} color={dark ? '#4b5563' : '#d1d5db'} />
      <Text style={[styles.title, dark && styles.titleDark]}>{title}</Text>
      <Text style={styles.message}>{message}</Text>
      {onRetry ? (
        <Pressable
          style={[styles.retryBtn, dark && styles.retryBtnDark, retrying && styles.retrying]}
          onPress={onRetry}
          disabled={retrying}
          accessibilityRole="button"
          testID={`${testID}-retry`}
        >
          <Text style={[styles.retryText, dark && styles.retryTextDark]}>
            {retrying ? 'Trying…' : 'Try again'}
          </Text>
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
      <Ionicons name="cloud-offline-outline" size={16} color="#92400e" />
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
  title: { color: '#111827', fontWeight: '800', fontSize: 16, textAlign: 'center' },
  titleDark: { color: '#fff' },
  message: { color: '#9ca3af', fontWeight: '600', textAlign: 'center' },
  retryBtn: { backgroundColor: '#0a0a0a', paddingHorizontal: 28, paddingVertical: 14, borderRadius: 14, marginTop: 4 },
  retryBtnDark: { backgroundColor: '#f59e0b' },
  retrying: { opacity: 0.6 },
  retryText: { color: '#fff', fontWeight: '800' },
  retryTextDark: { color: '#0a0a0a' },
  notice: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#fef3c7', paddingHorizontal: 14, paddingVertical: 10,
  },
  noticeWrap: { flexWrap: 'wrap' },
  // Under the message, lined up with it (icon 16 + gap 8).
  noticeRetryLine: { flexBasis: '100%', paddingLeft: 24 },
  noticeText: { flex: 1, color: '#92400e', fontWeight: '600', fontSize: 13 },
  noticeRetry: { color: '#92400e', fontWeight: '800', fontSize: 13, textDecorationLine: 'underline' },
});
