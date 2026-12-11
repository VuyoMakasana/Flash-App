/**
 * "Forgot your email?" help (G-B, plan G2).
 *
 * A link on the sign-in screen that opens a small sheet with static help:
 * try the email you signed up with, or Sign in with Apple; otherwise write to
 * support, who confirm who you are before helping.
 *
 * Privacy: this never looks anything up and never shows which email an
 * account uses. It makes no request at all.
 *
 * The same component exists in flash-driver-app/components/ForgotEmailHelp.js
 * (the two apps share no code); keep the wording of both in step.
 */
import React, { useState } from 'react';
import {
  View, Text, Pressable, Modal, ScrollView, StyleSheet, Linking, Alert,
} from 'react-native';

export const SUPPORT_EMAIL = 'support@flashdelivery.co.za';

export default function ForgotEmailHelp() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);

  const emailSupport = async () => {
    try {
      await Linking.openURL(`mailto:${SUPPORT_EMAIL}`);
    } catch (_) {
      // No mail app set up on the phone: show the address instead.
      Alert.alert('Email support', `Write to ${SUPPORT_EMAIL} from any email app.`);
    }
  };

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        hitSlop={8}
        accessibilityRole="button"
        style={styles.trigger}
      >
        <Text style={styles.triggerText}>Forgot your email?</Text>
      </Pressable>

      <Modal visible={open} transparent animationType="slide" onRequestClose={close}>
        <View style={styles.backdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={close}
            accessibilityRole="button"
            accessibilityLabel="Close help"
          />
          <View style={styles.sheet} accessibilityViewIsModal>
            <ScrollView contentContainerStyle={styles.content} bounces={false}>
              <Text style={styles.title} accessibilityRole="header">Forgot your email?</Text>
              <Text style={styles.body}>
                Try the email address you used when you signed up. If you signed up with Apple, use Sign in with Apple instead.
              </Text>
              <Text style={styles.body}>
                Still stuck? Email our support team at {SUPPORT_EMAIL}. To keep your account safe, they will confirm who you are before they help.
              </Text>
              <Pressable style={styles.primaryBtn} onPress={emailSupport} accessibilityRole="button">
                <Text style={styles.primaryBtnText}>Email support</Text>
              </Pressable>
              <Pressable style={styles.secondaryBtn} onPress={close} accessibilityRole="button">
                <Text style={styles.secondaryBtnText}>Close</Text>
              </Pressable>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  trigger:          { alignSelf: 'center', paddingVertical: 4 },
  triggerText:      { color: '#0a0a0a', fontSize: 14, fontWeight: '700', textAlign: 'center' },
  backdrop:         { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet:            { backgroundColor: '#fff', borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: '85%' },
  content:          { padding: 24, paddingBottom: 40, gap: 14 },
  title:            { fontSize: 20, fontWeight: '800', color: '#111827' },
  body:             { fontSize: 15, color: '#374151', lineHeight: 22 },
  primaryBtn:       { backgroundColor: '#0a0a0a', borderRadius: 14, paddingVertical: 16, alignItems: 'center', marginTop: 6 },
  primaryBtnText:   { color: '#fff', fontSize: 16, fontWeight: '800' },
  secondaryBtn:     { borderWidth: 1.5, borderColor: '#0a0a0a', borderRadius: 14, paddingVertical: 14, alignItems: 'center' },
  secondaryBtnText: { color: '#0a0a0a', fontSize: 15, fontWeight: '800' },
});
