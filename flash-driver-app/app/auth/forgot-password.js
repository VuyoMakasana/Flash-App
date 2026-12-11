// flash-driver-app/app/auth/forgot-password.js
// G-B (plan G2): "Forgot password?" for drivers. Same look as the customer
// app's ForgotPasswordScreen. The email's link opens a web page on the API
// host (backend src/routes/emailLinkPages.js, /driver/reset-password) where
// the new password is set; the driver then comes back and signs in.
//
// The server answers the same way whether or not the email has an account,
// and so does this screen: it never says whether an account exists.
import React, { useState } from 'react';
import {
  View, Text, TextInput, Pressable, StyleSheet,
  Alert, ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import api from '../../services/api';
import { alertActionFailed } from '../../services/networkError';

export default function DriverForgotPasswordScreen() {
  const router = useRouter();
  // Keeps the top of the form clear of the notch when it scrolls
  // (Larger Text / small iPhones).
  const insets = useSafeAreaInsets();
  const [email, setEmail]     = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent]       = useState(false);

  const backToSignIn = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/auth/login');
  };

  const handleSubmit = async () => {
    if (!email.trim()) {
      Alert.alert('Email Required', 'Please enter your email address.');
      return;
    }
    setLoading(true);
    try {
      await api.auth.forgotPassword(email.trim().toLowerCase());
      setSent(true);
    } catch (err) {
      alertActionFailed(err, "Couldn't send the email", 'Could not send reset email. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  if (sent) {
    return (
      <ScrollView contentContainerStyle={[styles.container, { paddingTop: insets.top + 24 }]}>
        <View style={styles.card}>
          <View style={styles.iconCircle}>
            <Ionicons name="mail-open-outline" size={36} color="#fff" />
          </View>
          <Text style={styles.title}>Check your inbox</Text>
          <Text style={styles.successText}>
            Check your email and tap the link to set a new password, then come back and sign in.
            {"\n\nThe link works for 1 hour. If you can't find the email, check your spam folder and that "}
            <Text style={styles.emailBold}>{email}</Text> is spelled right.
          </Text>
          <Pressable style={styles.button} onPress={backToSignIn}>
            <Text style={styles.buttonText}>Back to Sign In</Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      <ScrollView contentContainerStyle={[styles.container, { paddingTop: insets.top + 24 }]} keyboardShouldPersistTaps="handled">
        <View style={styles.card}>
          <View style={styles.iconCircle}>
            <Ionicons name="lock-open-outline" size={36} color="#fff" />
          </View>
          <Text style={styles.title}>Reset password</Text>
          <Text style={styles.subtitle}>
            {"Enter the email you use for Flash Driver and we'll send you a link to reset your password."}
          </Text>

          <View style={styles.inputGroup}>
            <Text style={styles.label}>Email address</Text>
            <View style={styles.inputRow}>
              <Ionicons name="mail-outline" size={18} color="#9ca3af" style={styles.icon} />
              <TextInput
                style={styles.input}
                placeholder="driver@email.com"
                placeholderTextColor="#9ca3af"
                value={email}
                onChangeText={setEmail}
                keyboardType="email-address"
                autoCapitalize="none"
                autoComplete="email"
                textContentType="emailAddress"
                returnKeyType="send"
                onSubmitEditing={handleSubmit}
              />
            </View>
          </View>

          <Pressable style={[styles.button, loading && styles.buttonDisabled]} onPress={handleSubmit} disabled={loading}>
            {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Send Reset Link</Text>}
          </Pressable>

          <Pressable style={styles.link} onPress={backToSignIn}>
            <Text style={styles.linkText}>← Back to Sign In</Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container:      { flexGrow: 1, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center', padding: 24 },
  card:           { backgroundColor: '#fff', borderRadius: 24, padding: 28, width: '100%', gap: 16, alignItems: 'center' },
  iconCircle:     { width: 72, height: 72, borderRadius: 24, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  title:          { fontSize: 22, fontWeight: '800', color: '#111827', textAlign: 'center' },
  subtitle:       { color: '#6b7280', textAlign: 'center', lineHeight: 20 },
  successText:    { color: '#6b7280', textAlign: 'center', lineHeight: 22 },
  emailBold:      { color: '#111827', fontWeight: '700' },
  inputGroup:     { width: '100%', gap: 6 },
  label:          { fontWeight: '600', color: '#374151', fontSize: 14 },
  inputRow:       { flexDirection: 'row', alignItems: 'center', backgroundColor: '#f9fafb', borderRadius: 14, borderWidth: 1, borderColor: '#e5e7eb', paddingHorizontal: 12 },
  icon:           { marginRight: 8 },
  input:          { flex: 1, paddingVertical: 14, fontSize: 16, color: '#111827' },
  button:         { backgroundColor: '#0a0a0a', borderRadius: 14, paddingVertical: 16, alignItems: 'center', width: '100%' },
  buttonDisabled: { opacity: 0.6 },
  buttonText:     { color: '#fff', fontSize: 16, fontWeight: '800' },
  link:           { alignItems: 'center', padding: 4 },
  linkText:       { color: '#6b7280', fontSize: 14 },
});
