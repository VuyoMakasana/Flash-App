/**
 * flash-user-app/components/RatingGateModal.js
 *
 * Mandatory post-delivery rating — persistent, non-dismissible prompt
 * (founder's explicit choice, not a hard navigation block): reappears
 * every time the app opens/foregrounds while an unrated completed order
 * exists, but "Not now" always lets the rest of the app (SOS, support,
 * everything) stay reachable underneath it — it just comes back next time.
 *
 * Chains into a separate, genuinely optional "rate Flash itself" step
 * after the driver rating is submitted, shown once ever (tracked in
 * AsyncStorage, not gated the same way).
 *
 * The pop-up stays on screen through that second step: onRated is called
 * only when the whole flow is finished (App.js hides the pop-up on it). A
 * ref blocks a second tap while a rating is being sent (a double tap used to
 * post the app rating twice), and the steps start again from the driver
 * rating whenever the pop-up is hidden.
 *
 * FI-367, found on a founder video (2026-12-26): on a real phone the keyboard
 * covered Submit Rating and Not now with no way back, and the card jumped as
 * the comment box grew. The card is vertically centred, so the keyboard sits
 * right over its lower half. Fixed with the pattern AddressScreen's own modal
 * already uses -- KeyboardAvoidingView INSIDE the Modal (a Modal renders in its
 * own native hierarchy, so an ancestor one outside it does nothing) plus a
 * ScrollView with keyboardShouldPersistTaps="handled", a bounded input, and a
 * backdrop that dismisses the keyboard. The backdrop deliberately does NOT
 * close the pop-up: "Not now" is still the only way out, which is the
 * founder's original design.
 *
 * A submit that fails now says so. It used to be swallowed, so a customer
 * whose order was already rated saw a pop-up that simply would not close.
 * ALREADY_RATED (409) is treated as success, because it means the rating this
 * pop-up exists to collect is already recorded.
 */
import React, { useState, useRef, useEffect } from 'react';
import {
  View, Text, StyleSheet, Modal, Pressable, TextInput, ActivityIndicator,
  KeyboardAvoidingView, ScrollView, Keyboard, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';

const APP_RATING_SEEN_KEY = 'FLASH_APP_RATING_PROMPTED';
// The server truncates at 1000 (Rating.submitRating) rather than refusing,
// so this cap is the app being tidy, never the thing that makes a submit work.
const COMMENT_MAX = 500;

function Stars({ value, onChange, size = 36 }) {
  return (
    <View style={s.starRow}>
      {[1, 2, 3, 4, 5].map(n => (
        <Pressable key={n} onPress={() => onChange(n)} hitSlop={8} testID={`rating-star-${n}`}>
          <Ionicons name={n <= value ? 'star' : 'star-outline'} size={size} color="#f59e0b" />
        </Pressable>
      ))}
    </View>
  );
}

export default function RatingGateModal({ visible, order, onDismiss, onRated }) {
  const [step, setStep] = useState('driver'); // 'driver' | 'app'
  const [driverRating, setDriverRating] = useState(0);
  const [appRating, setAppRating]       = useState(0);
  const [comment, setComment]           = useState('');
  const [submitting, setSubmitting]     = useState(false);
  const [error, setError]               = useState(null);
  // State updates land after the next render; a ref stops a second tap now.
  const busy = useRef(false);

  const reset = () => {
    setStep('driver');
    setDriverRating(0);
    setAppRating(0);
    setComment('');
    setError(null);
  };

  // Hidden by App.js (Not now, finished, or no unrated order any more): the
  // next pop-up starts at the driver rating.
  useEffect(() => {
    if (!visible) reset();
  }, [visible]);

  const handleNotNow = () => {
    reset();
    onDismiss();
  };

  // Shared by a successful submit and by ALREADY_RATED: both mean the driver
  // rating is recorded, so both go to the optional "rate Flash" step (or finish).
  const continueAfterDriverRating = async () => {
    const alreadyAskedAppRating = await AsyncStorage.getItem(APP_RATING_SEEN_KEY).catch(() => null);
    if (alreadyAskedAppRating) {
      reset();
      onRated(order.id);
    } else {
      // Stay open for the "rate Flash" step; onRated comes when it's done.
      setStep('app');
    }
  };

  const handleSubmitDriver = async () => {
    if (!driverRating || busy.current) return;
    busy.current = true;
    setSubmitting(true);
    setError(null);
    Keyboard.dismiss();
    try {
      await api.orders.rateDriver(order.id, driverRating, comment.trim() || undefined);
      await continueAfterDriverRating();
    } catch (e) {
      // FI-367: the order is already rated -- which is exactly what this
      // pop-up wanted. Carry on as if the submit had worked, so it closes
      // instead of trapping the customer on an order they rated weeks ago.
      if (e && e.code === 'ALREADY_RATED') {
        await continueAfterDriverRating();
      } else {
        // FI-367: say something. This used to be swallowed, leaving a pop-up
        // that would not close and no hint why. api.js's serverError puts the
        // server's sentence on .message, so a real reason shows when there is
        // one. The stars and the comment are kept so Submit can be tapped again.
        setError((e && e.message) || "Couldn't send your rating. Please try again.");
      }
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  const finishAppRating = async (skip) => {
    if (busy.current) return;
    busy.current = true;
    setSubmitting(true);
    try {
      if (!skip && appRating) {
        try {
          await api.user.rateApp(appRating);
        } catch (_e) {}
      }
      await AsyncStorage.setItem(APP_RATING_SEEN_KEY, 'true').catch(() => {});
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
    reset();
    onRated(order.id);
  };

  if (!visible || !order) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={handleNotNow}>
      <KeyboardAvoidingView
        style={s.dim}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          style={s.flex}
          contentContainerStyle={s.backdrop}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Tapping the dimmed area puts the keyboard away. It does NOT close
              the pop-up -- "Not now" is still the only way out.

              It has to live INSIDE the ScrollView, ahead of the card: a
              sibling behind a full-size ScrollView is never hit-tested, so a
              backdrop placed there would look right and do nothing. Here it
              covers the scroll content and the card, rendered after it, stays
              on top and stays tappable. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={Keyboard.dismiss}
            accessibilityRole="button"
            accessibilityLabel="Dismiss keyboard"
            testID="rating-backdrop"
          />
        <View style={s.card}>
          {step === 'driver' ? (
            <>
              <Text style={s.title}>How was your delivery?</Text>
              <Text style={s.sub}>Order {order.order_number || `#${order.id?.slice(0, 8)}`}</Text>
              <Stars value={driverRating} onChange={setDriverRating} />
              <TextInput
                style={s.comment}
                placeholder="Anything you want to add? (optional)"
                placeholderTextColor="#6b7280"
                value={comment}
                onChangeText={setComment}
                multiline
                maxLength={COMMENT_MAX}
                returnKeyType="done"
                // Verified in the installed react-native 0.81.5
                // (TextInput.d.ts): submitBehavior SUPERSEDES the deprecated
                // blurOnSubmit, and for a multiline input an unset value
                // defaults to 'newline' -- which is why Return used to grow
                // the box instead of closing the keyboard. 'blurAndSubmit'
                // blurs on Return; no onSubmitEditing is wired, so Return
                // closes the keyboard and keeps the comment rather than
                // submitting the rating behind the customer's back.
                submitBehavior="blurAndSubmit"
                testID="rating-comment"
              />
              {error ? (
                <Text style={s.error} testID="rating-error">{error}</Text>
              ) : null}
              <Pressable
                style={[s.submitBtn, !driverRating && s.submitBtnDisabled]}
                onPress={handleSubmitDriver}
                disabled={!driverRating || submitting}
              >
                {submitting
                  ? <ActivityIndicator color="#0a0a0a" />
                  : <Text style={s.submitBtnText}>Submit Rating</Text>
                }
              </Pressable>
              <Pressable onPress={handleNotNow} hitSlop={8}>
                <Text style={s.notNow}>Not now</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Text style={s.title}>One more thing</Text>
              <Text style={s.sub}>How's Flash working for you so far?</Text>
              <Stars value={appRating} onChange={setAppRating} />
              <Pressable
                style={[s.submitBtn, !appRating && s.submitBtnDisabled]}
                onPress={() => finishAppRating(false)}
                disabled={!appRating || submitting}
              >
                {submitting
                  ? <ActivityIndicator color="#0a0a0a" />
                  : <Text style={s.submitBtnText}>Submit</Text>
                }
              </Pressable>
              <Pressable onPress={() => finishAppRating(true)} hitSlop={8} disabled={submitting}>
                <Text style={s.notNow}>Skip</Text>
              </Pressable>
            </>
          )}
        </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const s = StyleSheet.create({
  // The dim goes on ONE layer only (founder review of #174). Both the
  // KeyboardAvoidingView and the ScrollView used to carry it, and two
  // translucent layers compose: 1 - 0.4 x 0.4 = 0.84, so the backdrop
  // rendered ~84% dark instead of the 60% intended.
  dim:        { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)' },
  flex:       { flex: 1 },
  // flexGrow (not flex) so the card still centres on a tall screen but the
  // ScrollView can scroll it when the keyboard leaves less room than it needs.
  backdrop:   { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  card:       { width: '100%', backgroundColor: '#fff', borderRadius: 20, padding: 24, gap: 14, alignItems: 'center' },
  title:      { fontSize: 18, fontWeight: '800', color: '#111827', textAlign: 'center' },
  sub:        { fontSize: 13, color: '#6b7280', textAlign: 'center', marginTop: -8 },
  starRow:    { flexDirection: 'row', gap: 8, marginVertical: 4 },
  // maxHeight: the box scrolls inside itself instead of growing without limit
  // and pushing Submit Rating and Not now off under the keyboard (FI-367).
  comment:    { width: '100%', minHeight: 60, maxHeight: 120, borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, padding: 12, fontSize: 14, color: '#111827', textAlignVertical: 'top' },
  error:      { width: '100%', color: '#b91c1c', fontSize: 13, fontWeight: '600', textAlign: 'center' },
  submitBtn:  { width: '100%', backgroundColor: '#f59e0b', borderRadius: 14, paddingVertical: 14, alignItems: 'center', marginTop: 4 },
  submitBtnDisabled: { opacity: 0.5 },
  submitBtnText: { color: '#0a0a0a', fontWeight: '800', fontSize: 15 },
  notNow:     { color: '#9ca3af', fontSize: 13, fontWeight: '500', marginTop: 2 },
});
