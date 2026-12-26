import React, { useState, useEffect } from 'react';
import {
  Modal, View, Text, Pressable, TextInput, StyleSheet, ActivityIndicator,
  KeyboardAvoidingView, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { REPORT_REASONS, REPORT_DETAILS_MAX } from '../services/feed';

/**
 * Feed phase 1 (Apple 1.2: a way to report): pick a reason, optionally say
 * more, send. A modal rather than an alert, because Android alerts hold at
 * most three buttons and there are five reasons.
 *
 * `target` is { kind: 'post' | 'comment' } or null (closed). `onSend(reason,
 * details)` returns a promise of 'sent', 'already' (reported before) or
 * null (it failed and the screen said why; the sheet stays open to retry).
 * While it runs the sheet can't be sent twice. The thanks is shown inside
 * the sheet, not as an alert: on iOS an alert raised while a modal closes
 * can be lost. A tap on the dark backdrop closes the sheet, like Cancel.
 */
export default function FeedReportSheet({ target, onSend, onClose }) {
  const [reason, setReason] = useState(null);
  const [details, setDetails] = useState('');
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(null);

  // A fresh sheet for every report.
  useEffect(() => {
    if (target) {
      setReason(null);
      setDetails('');
      setSending(false);
      setDone(null);
    }
  }, [target]);

  const send = async () => {
    if (!reason || sending) return;
    setSending(true);
    try {
      const result = await onSend(reason, details.trim());
      if (result === 'sent' || result === 'already') setDone(result);
    } finally {
      setSending(false);
    }
  };

  const what = target?.kind === 'comment' ? 'comment' : 'post';

  return (
    <Modal visible={Boolean(target)} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={styles.backdrop} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
          testID="report-backdrop"
        />
        {done ? (
          <View style={styles.sheet} testID="feed-report-done">
            <Ionicons name="checkmark-circle" size={36} color="#059669" />
            <Text style={styles.title} accessibilityRole="header">
              {done === 'already' ? 'Already reported' : 'Thanks for telling us'}
            </Text>
            <Text style={styles.subtitle}>
              {done === 'already' ? 'You’ve already reported this. Flash will review it.' : 'Flash will review it.'}
            </Text>
            <Pressable style={styles.done} onPress={onClose} accessibilityRole="button" testID="report-done">
              <Text style={styles.sendText}>Done</Text>
            </Pressable>
          </View>
        ) : (
        <View style={styles.sheet} testID="feed-report-sheet">
          <Text style={styles.title} accessibilityRole="header">Report this {what}</Text>
          <Text style={styles.subtitle}>Flash will review it. The {what === 'post' ? 'store' : 'person'} won’t see who reported it.</Text>
          {REPORT_REASONS.map((r) => {
            const selected = reason === r.value;
            return (
              <Pressable
                key={r.value}
                style={[styles.reason, selected && styles.reasonSelected]}
                onPress={() => setReason(r.value)}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                testID={`report-reason-${r.value}`}
              >
                <Ionicons name={selected ? 'radio-button-on' : 'radio-button-off'} size={20} color="#0a0a0a" />
                <Text style={styles.reasonText}>{r.label}</Text>
              </Pressable>
            );
          })}
          <TextInput
            style={styles.details}
            placeholder="Anything else we should know? (optional)"
            placeholderTextColor="#9ca3af"
            value={details}
            onChangeText={setDetails}
            maxLength={REPORT_DETAILS_MAX}
            multiline
            testID="report-details"
          />
          <View style={styles.buttons}>
            <Pressable style={styles.cancel} onPress={onClose} accessibilityRole="button" testID="report-cancel">
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable
              style={[styles.send, (!reason || sending) && styles.sendDisabled]}
              onPress={send}
              disabled={!reason || sending}
              accessibilityRole="button"
              accessibilityState={{ disabled: !reason || sending }}
              testID="report-send"
            >
              {sending ? <ActivityIndicator color="#fff" /> : <Text style={styles.sendText}>Send report</Text>}
            </Pressable>
          </View>
        </View>
        )}
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20, paddingBottom: 32, gap: 8 },
  title: { fontSize: 18, fontWeight: '800', color: '#0a0a0a' },
  subtitle: { fontSize: 13, color: '#6b7280', marginBottom: 6 },
  reason: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, borderColor: '#e5e7eb' },
  reasonSelected: { borderColor: '#0a0a0a', backgroundColor: '#f3f4f6' },
  reasonText: { fontSize: 15, color: '#111827' },
  // FI-368: maxHeight so a long report scrolls inside the box instead of
  // growing and pushing Send report down under the keyboard (the same
  // failure as FI-367's rating pop-up). This sheet already has a
  // KeyboardAvoidingView and a maxLength, so it was far less exposed.
  details: { minHeight: 70, maxHeight: 120, borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, padding: 12, fontSize: 14, color: '#111827', textAlignVertical: 'top', marginTop: 4 },
  buttons: { flexDirection: 'row', gap: 10, marginTop: 8 },
  cancel: { flex: 1, paddingVertical: 14, borderRadius: 12, alignItems: 'center', backgroundColor: '#f3f4f6' },
  cancelText: { fontWeight: '700', color: '#374151' },
  send: { flex: 2, paddingVertical: 14, borderRadius: 12, alignItems: 'center', backgroundColor: '#0a0a0a' },
  // Not `send`: its flex: 2 is for the button row. In the sheet's column it
  // sets a zero flex basis, so the button shrank to its padding and "Done"
  // had no height (seen on an iPhone, 2026-12-22).
  done: { paddingVertical: 14, borderRadius: 12, alignItems: 'center', backgroundColor: '#0a0a0a', marginTop: 8 },
  sendDisabled: { opacity: 0.4 },
  sendText: { fontWeight: '700', color: '#fff' },
});
