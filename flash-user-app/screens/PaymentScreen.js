import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, Pressable, ScrollView,
  ActivityIndicator, Alert, Platform, Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useRoute, useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import analytics from '../services/analytics';
import usePaymentConfirmation from '../hooks/usePaymentConfirmation';

// FI-096 (#100): card only. The live Paystack key is now in Render, so Card
// is shown again (it was hidden while card payments couldn't work).
// Cash is HIDDEN, deliberately: today "Pay on Delivery" collects the whole
// order total in cash, items included, and nothing reconciles the item money
// a driver collects (FI-092). Founder decision 3 is "items always by card;
// only the delivery fee may be cash". Cash comes back only with that
// fee-only flow. The cash_orders kill switch refuses it server-side too.
const ALL_PAYMENT_METHODS = [
  { id: 'card',     label: 'Card / EFT / Capitec Pay', icon: 'card-outline',     description: 'Visa, Mastercard, Instant EFT, Capitec Pay', supported: true },
  // Payflex (BNPL) removed — integration not yet complete. Re-add when live.
  { id: 'cash',     label: 'Pay on Delivery',           icon: 'cash-outline',     description: 'Pay the driver face-to-face',                supported: true },
];
const PAYMENT_METHODS = ALL_PAYMENT_METHODS.filter(m => m.id === 'card');

// FI-219 (founder decision 2026-12-08): saved cards are switched OFF for
// TestFlight. The "Save this card for next time" tickbox is not shown and
// initialize is called with { orderId } only, so no card is ever saved (the
// backend saves one only when metadata.saveCard === true) and the saved-card
// charge path can't run. Before switching this back on, implement FI-219
// option (a) (see docs/FOUND_ISSUES.md).
export const SAVE_CARD_ENABLED = false;
// Read at render time so tests can cover both settings. The app never
// changes it.
export const paymentScreenFlags = { saveCardEnabled: SAVE_CARD_ENABLED };

// FI-278: shown while the server's total is loading or couldn't be loaded.
export const TOTAL_TEXT = {
  loading: 'Getting your total…',
  failed: "We couldn't load your total. Check your connection and try again.",
  retry: 'Try again',
  payWaiting: 'Waiting for your total',
};

export default function PaymentScreen() {
  const navigation = useNavigation();
  const route      = useRoute();
  // FI-278: any `total` in the route params is ignored. Only the server's
  // figures for this order are ever shown (see confirmedOrder below).
  const { orderId, requestedDriverId } = route.params || {};

  const [selected, setSelected] = useState('card');
  const [loading,  setLoading]  = useState(false);
  const [savedCards, setSavedCards] = useState([]);
  const [selectedCardId, setSelectedCardId] = useState(null);
  const [useNewCard, setUseNewCard] = useState(false);
  // The Paystack page for this order, kept so "Reopen payment page" works:
  // within 2 minutes the backend answers a second initialize with the same
  // reference but no URL (it won't start a second charge).
  const [paymentUrl, setPaymentUrl] = useState(null);
  const confirmation = usePaymentConfirmation(orderId);
  // E2: Pay stays disabled in 'timeout' too (the payment may still arrive;
  // "Check again" is the action there). It is enabled again after 'failed'.
  const waitingForPayment = ['waiting', 'checking', 'timeout'].includes(confirmation.state);
  // E7: "Save this card for next time", off by default, new card only.
  const [saveCard, setSaveCard] = useState(false);
  const payingWithNewCard = selected === 'card' && (useNewCard || savedCards.length === 0);
  const showSaveCard = paymentScreenFlags.saveCardEnabled && payingWithNewCard;

  useFocusEffect(useCallback(() => { analytics.screenViewed('Payment'); }, []));
  // What Paystack charges is order.total from the server. The order is
  // fetched here so the amount shown is the amount charged.
  // FI-278: checkout no longer shows an estimate and there is no fallback to
  // one here. Until the server's order has loaded, no amount is shown and Pay
  // (and cash Confirm) stay disabled; if it can't be loaded, the customer gets
  // "Try again". The server worked the fee out from the delivery point the
  // customer confirmed at checkout.
  const [confirmedOrder, setConfirmedOrder] = useState(null);
  const [orderLoadFailed, setOrderLoadFailed] = useState(false);
  const total = confirmedOrder ? parseFloat(confirmedOrder.total) : null;
  const premiumDiscount = confirmedOrder ? parseFloat(confirmedOrder.premium_discount_applied || 0) : 0;

  const loadOrder = useCallback(async () => {
    if (!orderId) return;
    setOrderLoadFailed(false);
    try {
      const data = await api.orders.getOrder(orderId);
      // An order without a real total is treated as not loaded, so no
      // "RNaN" amount and no Pay.
      if (data?.order && Number.isFinite(parseFloat(data.order.total))) setConfirmedOrder(data.order);
      else setOrderLoadFailed(true);
    } catch (_) {
      setOrderLoadFailed(true);
    }
  }, [orderId]);

  useEffect(() => {
    const loadCards = async () => {
      try {
        const data = await api.payments.getSavedCards();
        const cards = data.cards || [];
        setSavedCards(cards);
        const defaultCard = cards.find(c => c.is_default) || cards[0];
        if (defaultCard) setSelectedCardId(defaultCard.id);
      } catch (_) {
        // Saved cards are optional. Keep regular card checkout available.
      }
    };

    loadCards();
    loadOrder();
  }, [orderId, loadOrder]);

  const goToOrderStatus = async (oid) => {
    try {
      const data = await api.orders.getOrder(oid);
      navigation.replace('OrderStatus', { order: data.order });
    } catch (_) {
      navigation.replace('OrderStatus', { orderId: oid });
    }
  };

  const assignPreferredDriverIfNeeded = async (oid) => {
    if (!requestedDriverId) return;
    try {
      await api.orders.selectDriver(oid, requestedDriverId);
    } catch (err) {
      Alert.alert(
        'Driver selection update',
        err.message || 'Your payment succeeded, but selected driver could not be assigned. We\'ll auto-match you with the next available driver.'
      );
    }
  };

  const openPaymentPage = async (url) => {
    const supported = await Linking.canOpenURL(url);
    if (!supported) {
      Alert.alert('Error', 'Could not open the secure payment page. Please try again.');
      return;
    }
    confirmation.startAfterBrowser();
    await Linking.openURL(url);
  };

  // "Still confirming" → "Reopen payment page": ask the backend first, so a
  // page is never reopened for an order that was paid or cancelled in the
  // meantime (CodeRabbit on #120).
  const reopenAfterTimeout = async () => {
    try {
      const status = await api.payments.getStatus(orderId);
      if (status?.payment_status === 'paid') { confirmation.markPaid(); return; }
      if (status?.status === 'cancelled') {
        Alert.alert('Order cancelled', 'This order was cancelled. Please place a new order.');
        return;
      }
    } catch (err) {
      if (err?.message === 'SESSION_EXPIRED') return;
      Alert.alert("Couldn't check your order", 'Check your connection and try again.');
      return;
    }
    await openPaymentPage(paymentUrl);
  };

  // Paid: assign the chosen driver (if any) once, then show the order.
  const handledPaidRef = useRef(false);
  useEffect(() => {
    if (confirmation.state !== 'paid' || handledPaidRef.current) return;
    handledPaidRef.current = true;
    (async () => {
      await assignPreferredDriverIfNeeded(orderId);
      await goToOrderStatus(orderId);
    })();
  }, [confirmation.state]);

  const handlePayment = async () => {
    if (!orderId) {
      Alert.alert('Error', 'No order found. Please try again.');
      return;
    }
    setLoading(true);
    try {

      // ── Cash on delivery ───────────────────────────────────────────────────
      if (selected === 'cash') {
        await api.payments.cashOnDelivery(orderId);
        await assignPreferredDriverIfNeeded(orderId);
        await goToOrderStatus(orderId);
        return;
      }

      // ── Payflex removed — handler kept but unreachable until re-enabled ──────
      // if (selected === 'payflex') { ... }

      if (selected === 'card' && selectedCardId && !useNewCard) {
        // A saved card is charged by the backend; Paystack confirms it via
        // the webhook. Wait here for that confirmation (no browser involved).
        let charged;
        try {
          charged = await api.payments.chargeSavedCard(orderId, selectedCardId);
        } catch (chargeErr) {
          // A charge for this order is already waiting for Paystack (e.g. an
          // earlier attempt whose answer never reached the phone): wait for
          // it here instead of showing "Payment Failed".
          if (chargeErr?.awaitingWebhook) { confirmation.startNow(); return; }
          // No answer came back: the card may or may not have been charged.
          // Don't claim it failed. Pressing Pay again is safe: the server
          // then answers "already paid", "pending" (handled above) or, if
          // the first request never arrived, charges once.
          if (chargeErr?.code === 'TIMEOUT' || chargeErr?.code === 'NETWORK') {
            Alert.alert(
              "We couldn't confirm your payment",
              "Your connection dropped before we heard back. Press Pay again to check. You won't be charged twice.",
            );
            return;
          }
          throw chargeErr;
        }
        if (charged?.alreadyPaid) { confirmation.markPaid(); return; }
        confirmation.startNow();
        return;
      }

      // ── Card via Paystack ──────────────────────────────────────────────────
      // Paystack's secure page opens in the browser (no card details ever
      // enter the app). Opening it doesn't mean the customer has paid, so
      // the app waits for them to come back and then asks the backend
      // (usePaymentConfirmation), instead of checking straight away.
      // FI-219: with saved cards off, the body stays { orderId }.
      const data = showSaveCard
        ? await api.payments.initialize(orderId, { saveCard })
        : await api.payments.initialize(orderId);

      // E2: the order is already paid (e.g. a retry after the payment went
      // through): show the order, never "Payment Failed".
      if (data.alreadyPaid) {
        confirmation.markPaid();
        return;
      }

      if (data.authorizationUrl) {
        setPaymentUrl(data.authorizationUrl);
        await openPaymentPage(data.authorizationUrl);
        return;
      }

      if (data.awaitingWebhook) {
        // A payment for this order was already started a moment ago.
        if (paymentUrl) {
          await openPaymentPage(paymentUrl);
        } else {
          confirmation.startNow();
        }
        return;
      }

      Alert.alert('Payment', 'Could not start the payment. Please try again.');

    } catch (err) {
      // Handle session expiry gracefully — don't show error, just redirect to login
      if (err.message === 'SESSION_EXPIRED') return;
      Alert.alert('Payment Failed', err.message || 'Could not process payment. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ScrollView style={s.container} contentContainerStyle={s.content}>

      <View style={s.amountCard}>
        <Text style={s.amountLabel}>Order Total</Text>
        {confirmedOrder ? (
          <Text style={s.amount}>R{total.toFixed(2)}</Text>
        ) : orderLoadFailed ? (
          <View style={s.totalProblem}>
            <Text style={s.totalProblemText}>{TOTAL_TEXT.failed}</Text>
            <Pressable style={s.retryBtn} accessibilityRole="button" onPress={loadOrder}>
              <Text style={s.retryBtnText}>{TOTAL_TEXT.retry}</Text>
            </Pressable>
          </View>
        ) : (
          <View style={s.totalProblem}>
            <ActivityIndicator color="#fff" />
            <Text style={s.totalProblemText}>{TOTAL_TEXT.loading}</Text>
          </View>
        )}
        <Text style={s.orderId}>Order #{orderId?.slice(-8)?.toUpperCase()}</Text>

        {/* Itemized breakdown — sourced from the server-confirmed order once
            loaded, not the checkout screen's earlier estimate, so nothing
            shown here can differ from what actually gets charged. */}
        {confirmedOrder && (
          <View style={s.breakdown}>
            <View style={s.breakdownRow}>
              <Text style={s.breakdownLabel}>Subtotal</Text>
              <Text style={s.breakdownValue}>R{parseFloat(confirmedOrder.subtotal || 0).toFixed(2)}</Text>
            </View>
            <View style={s.breakdownRow}>
              <Text style={s.breakdownLabel}>Delivery fee</Text>
              <Text style={s.breakdownValue}>R{parseFloat(confirmedOrder.delivery_fee || 0).toFixed(2)}</Text>
            </View>
            {/* FI-278: Premium's 25% off the delivery fee, so the lines add
                up to the total the server charges. */}
            {premiumDiscount > 0 && (
              <View style={s.breakdownRow}>
                <Text style={s.breakdownLabel}>Premium discount</Text>
                <Text style={s.breakdownValue}>-R{premiumDiscount.toFixed(2)}</Text>
              </View>
            )}
            <View style={[s.breakdownRow, s.breakdownTotalRow]}>
              <Text style={s.breakdownTotalLabel}>Total</Text>
              <Text style={s.breakdownTotalValue}>R{parseFloat(confirmedOrder.total || 0).toFixed(2)}</Text>
            </View>
          </View>
        )}
      </View>

      <Text style={s.sectionTitle}>Select Payment Method</Text>

      {PAYMENT_METHODS.map(method => {
        const active = selected === method.id;
        return (
          <Pressable
            key={method.id}
            style={[s.methodCard, active && s.methodActive]}
            onPress={() => { setSelected(method.id); analytics.paymentMethodSelected(method.id); }}
          >
            <View style={[s.methodIcon, active && s.methodIconActive]}>
              <Ionicons name={method.icon} size={22} color={active ? '#fff' : '#374151'} />
            </View>
            <View style={{ flex: 1 }}>
              <View style={s.methodRow}>
                <Text style={[s.methodLabel, active && s.methodLabelActive]}>{method.label}</Text>
                {method.badge && <View style={s.badge}><Text style={s.badgeText}>{method.badge}</Text></View>}
              </View>
              <Text style={[s.methodDesc, active && s.methodDescActive]}>{method.description}</Text>
            </View>
            <Ionicons name={active ? 'checkmark-circle' : 'ellipse-outline'} size={22} color={active ? '#fff' : '#d1d5db'} />
          </Pressable>
        );
      })}

      {selected === 'card' && savedCards.length > 0 && (
        <View style={s.savedCardsBox}>
          <View style={s.savedCardsHeader}>
            <Text style={s.savedCardsTitle}>Saved Cards</Text>
            <Pressable onPress={() => navigation.navigate('SavedCards')}>
              <Text style={s.manageText}>Manage</Text>
            </Pressable>
          </View>
          <Pressable
            style={[s.savedCardRow, useNewCard && s.savedCardRowActive]}
            onPress={() => setUseNewCard(true)}
          >
            <View style={{ flex: 1 }}>
              <Text style={[s.savedCardLabel, useNewCard && s.savedCardLabelActive]}>
                Pay With New Card
              </Text>
              <Text style={[s.savedCardMeta, useNewCard && s.savedCardMetaActive]}>
                Opens secure Paystack checkout
              </Text>
            </View>
            <Ionicons
              name={useNewCard ? 'checkmark-circle' : 'ellipse-outline'}
              size={20}
              color={useNewCard ? '#fff' : '#9ca3af'}
            />
          </Pressable>
          {savedCards.map(card => {
            const active = selectedCardId === card.id && !useNewCard;
            return (
              <Pressable
                key={card.id}
                style={[s.savedCardRow, active && s.savedCardRowActive]}
                onPress={() => {
                  setUseNewCard(false);
                  setSelectedCardId(card.id);
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[s.savedCardLabel, active && s.savedCardLabelActive]}>
                    {String(card.brand || 'Card').toUpperCase()} •••• {card.last4}
                  </Text>
                  <Text style={[s.savedCardMeta, active && s.savedCardMetaActive]}>
                    Expires {card.exp_month}/{card.exp_year}{card.is_default ? '  •  Default' : ''}
                  </Text>
                </View>
                <Ionicons
                  name={active ? 'checkmark-circle' : 'ellipse-outline'}
                  size={20}
                  color={active ? '#fff' : '#9ca3af'}
                />
              </Pressable>
            );
          })}
        </View>
      )}

      {showSaveCard && (
        <Pressable
          style={s.saveCardRow}
          onPress={() => setSaveCard(v => !v)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: saveCard }}
          accessibilityLabel="Save this card for next time"
          testID="save-card-checkbox"
        >
          <Ionicons name={saveCard ? 'checkbox' : 'square-outline'} size={22} color={saveCard ? '#0a0a0a' : '#9ca3af'} />
          <Text style={s.saveCardText}>Save this card for next time</Text>
        </Pressable>
      )}

      {confirmation.state !== 'idle' && confirmation.state !== 'paid' && (
        <View style={s.statusBox}>
          {confirmation.state === 'waiting' && (
            <>
              <Text style={s.statusTitle}>Finish paying on the Paystack page</Text>
              <Text style={s.statusText}>
                When you've paid, come back to Flash. We'll confirm your payment here automatically.
              </Text>
              {paymentUrl && (
                <Pressable style={s.statusBtn} onPress={() => openPaymentPage(paymentUrl)}>
                  <Text style={s.statusBtnText}>Reopen payment page</Text>
                </Pressable>
              )}
              <Pressable style={s.statusLink} onPress={confirmation.checkNow}>
                <Text style={s.statusLinkText}>I've paid. Check now</Text>
              </Pressable>
            </>
          )}
          {confirmation.state === 'checking' && (
            <View style={s.statusRow}>
              <ActivityIndicator color="#111827" />
              <Text style={s.statusText}>Confirming your payment…</Text>
            </View>
          )}
          {confirmation.state === 'timeout' && (
            <>
              <Text style={s.statusTitle}>Still confirming your payment</Text>
              <Text style={s.statusText}>
                We haven't heard from Paystack yet. If you paid, it will show on your order shortly. You won't be charged twice.
              </Text>
              {/* Pay is disabled here (the payment may still arrive). A customer
                  who closed the Paystack page without paying can go back to
                  that SAME page; no new payment is started. */}
              {paymentUrl && (
                <Pressable style={s.statusBtn} onPress={reopenAfterTimeout}>
                  <Text style={s.statusBtnText}>Reopen payment page</Text>
                </Pressable>
              )}
              <Pressable style={s.statusBtn} onPress={confirmation.checkNow}>
                <Text style={s.statusBtnText}>Check again</Text>
              </Pressable>
              <Pressable style={s.statusLink} onPress={() => goToOrderStatus(orderId)}>
                <Text style={s.statusLinkText}>View my order</Text>
              </Pressable>
            </>
          )}
          {confirmation.state === 'failed' && (
            <>
              <Text style={s.statusTitle}>Payment not completed</Text>
              <Text style={s.statusText}>{confirmation.detail}</Text>
              <Pressable style={s.statusBtn} onPress={() => { setPaymentUrl(null); confirmation.reset(); }}>
                <Text style={s.statusBtnText}>Try again</Text>
              </Pressable>
            </>
          )}
        </View>
      )}

      <View style={s.secureRow}>
        <Ionicons name="shield-checkmark-outline" size={16} color="#16a34a" />
        <Text style={s.secureText}>
          Payments secured by Paystack. No card details are stored in the app.
        </Text>
      </View>

      <Pressable
        style={[s.payBtn, (loading || waitingForPayment || !confirmedOrder) && s.payBtnDisabled]}
        onPress={handlePayment}
        disabled={loading || waitingForPayment || !confirmedOrder}
      >
        {loading
          ? <ActivityIndicator color="#fff" />
          : <>
              <Text style={s.payBtnText}>
                {selected === 'cash'
                  ? 'Confirm Order (Pay on Delivery)'
                  : confirmedOrder ? `Pay R${total.toFixed(2)}` : TOTAL_TEXT.payWaiting}
              </Text>
              <Ionicons name="flash" size={18} color="#fff" />
            </>
        }
      </Pressable>
    </ScrollView>
  );
}

const s = StyleSheet.create({
  container:        { flex: 1, backgroundColor: '#f7f7f7' },
  content:          { padding: 16, gap: 14, paddingBottom: 40 },
  amountCard:       { backgroundColor: '#0a0a0a', borderRadius: 20, padding: 24, alignItems: 'center', gap: 4 },
  amountLabel:      { color: '#9ca3af', fontWeight: '600' },
  amount:           { color: '#fff', fontSize: 36, fontWeight: '900' },
  orderId:          { color: '#6b7280', fontSize: 12, marginTop: 4 },
  totalProblem:     { alignItems: 'center', gap: 10, paddingVertical: 8 },
  totalProblemText: { color: '#d1d5db', fontSize: 14, fontWeight: '600', textAlign: 'center' },
  retryBtn:         { backgroundColor: '#fff', borderRadius: 12, paddingVertical: 10, paddingHorizontal: 20 },
  retryBtnText:     { color: '#0a0a0a', fontWeight: '800' },
  breakdown:        { width: '100%', marginTop: 16, paddingTop: 16, borderTopWidth: 1, borderTopColor: '#27272a', gap: 8 },
  breakdownRow:     { flexDirection: 'row', justifyContent: 'space-between' },
  breakdownLabel:   { color: '#9ca3af', fontSize: 13, flexShrink: 1, marginRight: 12 },
  breakdownValue:   { color: '#d1d5db', fontSize: 13, fontWeight: '600', flexShrink: 0 },
  breakdownTotalRow:{ marginTop: 4, paddingTop: 8, borderTopWidth: 1, borderTopColor: '#27272a' },
  breakdownTotalLabel: { color: '#fff', fontSize: 14, fontWeight: '800', flexShrink: 1, marginRight: 12 },
  breakdownTotalValue: { color: '#fff', fontSize: 14, fontWeight: '800', flexShrink: 0 },
  sectionTitle:     { fontSize: 18, fontWeight: '800', color: '#111827', marginTop: 4 },
  methodCard:       { backgroundColor: '#fff', borderRadius: 16, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1.5, borderColor: '#e5e7eb', shadowColor: '#000', shadowOpacity: 0.04, shadowRadius: 8, elevation: 2 },
  methodActive:     { backgroundColor: '#0a0a0a', borderColor: '#0a0a0a' },
  methodIcon:       { width: 44, height: 44, borderRadius: 12, backgroundColor: '#f3f4f6', alignItems: 'center', justifyContent: 'center' },
  methodIconActive: { backgroundColor: '#111827' },
  methodRow:        { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  methodLabel:      { fontWeight: '700', color: '#111827', fontSize: 15, flexShrink: 1 },
  methodLabelActive:{ color: '#fff' },
  methodDesc:       { color: '#6b7280', fontSize: 12, marginTop: 2 },
  methodDescActive: { color: '#9ca3af' },
  savedCardsBox:    { backgroundColor: '#fff', borderRadius: 16, padding: 14, gap: 10, borderWidth: 1, borderColor: '#e5e7eb' },
  savedCardsHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  savedCardsTitle:  { color: '#111827', fontWeight: '800', flexShrink: 1, marginRight: 12 },
  manageText:       { color: '#2563eb', fontWeight: '700' },
  savedCardRow:     { backgroundColor: '#f9fafb', borderRadius: 12, padding: 12, borderWidth: 1, borderColor: '#e5e7eb', flexDirection: 'row', alignItems: 'center', gap: 8 },
  savedCardRowActive:{ backgroundColor: '#0a0a0a', borderColor: '#0a0a0a' },
  savedCardLabel:   { color: '#111827', fontWeight: '700' },
  savedCardLabelActive:{ color: '#fff' },
  savedCardMeta:    { color: '#6b7280', fontSize: 12, marginTop: 2 },
  savedCardMetaActive:{ color: '#d1d5db' },
  badge:            { backgroundColor: '#111827', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  badgeText:        { color: '#fff', fontSize: 10, fontWeight: '700' },
  saveCardRow:      { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 4, paddingVertical: 6 },
  saveCardText:     { color: '#111827', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  secureRow:        { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },
  secureText:       { color: '#6b7280', fontSize: 12, flex: 1 },
  payBtn:           { backgroundColor: '#0a0a0a', borderRadius: 16, paddingVertical: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 4 },
  payBtnDisabled:   { opacity: 0.6 },
  payBtnText:       { color: '#fff', fontWeight: '800', fontSize: 16, flexShrink: 1, textAlign: 'center' },
  statusBox:        { backgroundColor: '#fff', borderRadius: 16, padding: 16, gap: 10, borderWidth: 1, borderColor: '#e5e7eb' },
  statusRow:        { flexDirection: 'row', alignItems: 'center', gap: 10 },
  statusTitle:      { color: '#111827', fontWeight: '800', fontSize: 15 },
  statusText:       { color: '#374151', fontSize: 13, lineHeight: 19, flexShrink: 1 },
  statusBtn:        { backgroundColor: '#0a0a0a', borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  statusBtnText:    { color: '#fff', fontWeight: '800' },
  statusLink:       { alignItems: 'center', paddingVertical: 4 },
  statusLinkText:   { color: '#2563eb', fontWeight: '700' },
});