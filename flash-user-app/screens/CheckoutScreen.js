import React, { useMemo, useState, useEffect, useCallback } from 'react';
import {
  View, Text, StyleSheet, Pressable, FlatList,
  Image, ScrollView, Alert, ActivityIndicator, TextInput,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { useFlash } from '../context/FlashContext';
import api from '../services/api';
import { alertActionFailed } from '../services/networkError';
import analytics from '../services/analytics';
import { isStockError, issuesFromError, issueSummary } from '../services/stockIssues';
import { dropoffPlan, findAddressPoint, matchSavedAddress } from '../services/dropoffPoint';
import DropoffPinModal from '../components/DropoffPinModal';

// FI-278: what the customer is told instead of an estimated fee. The server
// works out the fee from the confirmed delivery point when the order is
// created, and the next screen shows that figure before anything is paid.
export const FEE_TEXT = {
  delivery: 'Worked out from your confirmed address',
  total: 'Shown before you pay',
};

export const NOT_FOUND_TEXT = {
  title: "We couldn't find this address on the map",
  message: 'Check the address, or use your current location as the delivery point. You will confirm the exact spot on a map.',
  edit: 'Edit address',
  useLocation: 'Use my current location',
};

const TIME_SLOTS = ['ASAP', '10:00 - 12:00', '12:00 - 14:00', '17:00 - 19:00'];

// CHECKOUT PERSISTENCE: Key for saving checkout draft to AsyncStorage
// WHY: Users who kill the app mid-checkout lose their address and driver selection
// This restores their progress when they return
const CHECKOUT_DRAFT_KEY = 'FLASH_CHECKOUT_DRAFT';

export default function CheckoutScreen() {
  const navigation = useNavigation();
  const { cart, placeOrder, profile, updateProfile } = useFlash();

  const [deliveryMode, setDeliveryMode]     = useState('fleet');
  const [slot, setSlot]                     = useState('ASAP');
  const [loading, setLoading]               = useState(false);
  const [loadingDrivers, setLoadingDrivers] = useState(false);
  const [realDrivers, setRealDrivers]       = useState([]);
  const [selectedDriverId, setSelectedDriverId] = useState(null);
  const [name, setName] = useState(profile.name || '');

  useFocusEffect(useCallback(() => { analytics.screenViewed('Checkout'); }, []));
  const [phone, setPhone] = useState(profile.phone || '');
  const [email, setEmail] = useState(profile.email || '');
  const [address, setAddress] = useState(profile.address || '');
  const [savedAddresses, setSavedAddresses] = useState([]);
  const [selectedAddressId, setSelectedAddressId] = useState(null);

  // FI-278: one open "confirm the pin" request at a time; resolve() gets the
  // confirmed point, or null when the customer cancels.
  const [pinRequest, setPinRequest] = useState(null);

  // FI-278: no delivery fee is estimated here any more. The old R90 default
  // (and a pick-a-driver "quote" the server never charged) could differ from
  // what the server works out from the confirmed point, which is the only
  // figure shown before payment (PaymentScreen) and the only one charged.
  const subtotal    = useMemo(() => cart.reduce((s, i) => s + i.price * i.quantity, 0), [cart]);

  // FI-278: a restored draft whose text is exactly one saved address uses that
  // address (and its coordinates) again, instead of a fresh map lookup.
  useEffect(() => {
    if (selectedAddressId) return;
    const match = matchSavedAddress(address, savedAddresses);
    if (match) setSelectedAddressId(match.id);
  }, [address, savedAddresses, selectedAddressId]);

  const askToConfirmPin = (initialPoint, addressText, source) => new Promise((resolve) => {
    setPinRequest({ initialPoint, addressText, source, resolve });
  });

  const askWhenNotFound = () => new Promise((resolve) => {
    Alert.alert(NOT_FOUND_TEXT.title, NOT_FOUND_TEXT.message, [
      { text: NOT_FOUND_TEXT.edit, style: 'cancel', onPress: () => resolve('edit') },
      { text: NOT_FOUND_TEXT.useLocation, onPress: () => resolve('location') },
    ], { cancelable: true, onDismiss: () => resolve('edit') });
  });

  // The customer's current position, only after they chose it. Null when
  // permission is refused (they are told why) or the phone can't get a fix.
  const currentLocationPoint = async () => {
    const { status: existingStatus } = await Location.getForegroundPermissionsAsync();
    let permStatus = existingStatus;
    if (permStatus !== 'granted') {
      const req = await Location.requestForegroundPermissionsAsync();
      permStatus = req.status;
    }
    if (permStatus !== 'granted') {
      Alert.alert('Location needed', 'Allow location access to use where you are now, or edit the address instead.');
      return null;
    }
    try {
      const position = await Location.getCurrentPositionAsync({});
      return { latitude: position.coords.latitude, longitude: position.coords.longitude };
    } catch (_) {
      Alert.alert('Location unavailable', "We couldn't get your current location. Please edit the address and try again.");
      return null;
    }
  };

  /**
   * FI-278: the delivery point for this order, or null when the customer
   * stopped (edited, cancelled, refused location). Never the phone's GPS
   * unless the customer chose it, and never without confirming the pin,
   * except a saved address with coordinates.
   */
  const resolveDropoffPoint = async () => {
    const selectedAddress = savedAddresses.find(a => a.id === selectedAddressId) || null;
    const plan = dropoffPlan({ selectedAddress, typedText: address });
    if (plan.kind === 'saved') return plan.point;

    const found = await findAddressPoint(plan.text, Location.geocodeAsync);
    if (found.status === 'found') {
      return askToConfirmPin(found.point, plan.text, 'address');
    }
    const choice = await askWhenNotFound();
    if (choice !== 'location') return null;
    const here = await currentLocationPoint();
    if (!here) return null;
    return askToConfirmPin(here, plan.text, 'location');
  };

  // Restore checkout draft on mount — recover state if app was killed mid-checkout
  useEffect(() => {
    const restoreDraft = async () => {
      try {
        const draft = await AsyncStorage.getItem(CHECKOUT_DRAFT_KEY);
        if (draft) {
          const parsed = JSON.parse(draft);
          if (parsed.name) setName(parsed.name);
          if (parsed.phone) setPhone(parsed.phone);
          if (parsed.email) setEmail(parsed.email);
          if (parsed.address) setAddress(parsed.address);
          if (parsed.slot) setSlot(parsed.slot);
          if (parsed.deliveryMode) setDeliveryMode(parsed.deliveryMode);
        }
      } catch (_) {}
    };
    restoreDraft();
  }, []);

  // Save checkout draft whenever form fields change
  // WHY: Persists state so user can recover if they kill the app
  useEffect(() => {
    const saveDraft = async () => {
      try {
        await AsyncStorage.setItem(CHECKOUT_DRAFT_KEY, JSON.stringify({
          name, phone, email, address, slot, deliveryMode,
        }));
      } catch (_) {}
    };
    saveDraft();
  }, [name, phone, email, address, slot, deliveryMode]);

  // ── Fetch saved addresses so the delivery-address field can be picked
  // instead of retyped every time (Home/Work/Other, per AddressScreen.js).
  // The typed/selected text is the label sent to the driver; the actual
  // dropoff_lat/dropoff_lng resolution (the selected address's own
  // coordinates, otherwise a map lookup the customer confirms on a pin,
  // FI-278) happens in resolveDropoffPoint above.
  useEffect(() => {
    const loadSavedAddresses = async () => {
      try {
        const data = await api.user.getAddresses();
        const list = data.addresses || [];
        setSavedAddresses(list);
        const def = list.find(a => a.is_default);
        if (def && !address) {
          setAddress(def.full_address || def.street);
          setSelectedAddressId(def.id);
        }
      } catch (e) {
        // silently fall back — manual address entry still works fine
      }
    };
    loadSavedAddresses();
  }, []);

  const selectSavedAddress = (addr) => {
    setSelectedAddressId(addr.id);
    setAddress(addr.full_address || addr.street);
  };

  // ── Fetch real nearby drivers when user picks "pick a driver" ─────────────
  const fetchDrivers = useCallback(async () => {
    setLoadingDrivers(true);
    try {
      const data = await api.drivers.getNearby();
      setRealDrivers(data.drivers || []);
      if (data.drivers?.length) setSelectedDriverId(data.drivers[0].id);
    } catch (e) {
      // silently fall back — fleet mode still works fine
    } finally {
      setLoadingDrivers(false);
    }
  }, []);

  useEffect(() => {
    if (deliveryMode === 'pick') fetchDrivers();
  }, [deliveryMode, fetchDrivers]);

  const handleProceedToPayment = async () => {
    if (!cart.length) return;
    if (!name.trim() || !phone.trim() || !email.trim() || !address.trim()) {
      Alert.alert('Missing info', 'Please fill in name, phone, email and delivery address before continuing.');
      return;
    }
    if (deliveryMode === 'pick' && !selectedDriverId) {
      Alert.alert('Choose driver', 'Please select a driver or switch to Any Available Driver.');
      return;
    }

    // Real-time checkout-time driver-availability check — previously
    // nothing warned a customer that zero drivers were online before they
    // paid; the order would still go through and only get auto-refunded up
    // to 30 minutes later by the backend's no-driver timeout cron. This
    // warns but doesn't block — a brief lull shouldn't cost a sale outright,
    // it should just be a fully informed choice. A failed check (network
    // error) fails open rather than blocking checkout over an unrelated
    // connectivity issue.
    if (deliveryMode !== 'pick') {
      try {
        const { anyOnline } = await api.drivers.getAvailability();
        if (!anyOnline) {
          const proceedAnyway = await new Promise((resolve) => {
            Alert.alert(
              'No drivers online right now',
              "There aren't any drivers online at the moment. Your order may take longer than usual to be picked up. You can still place it — a driver will be assigned as soon as one comes online.",
              [
                { text: 'Wait and check later', style: 'cancel', onPress: () => resolve(false) },
                { text: 'Continue Anyway', onPress: () => resolve(true) },
              ],
            );
          });
          if (!proceedAnyway) return;
        }
      } catch (_e) {
        // fail open — don't block checkout over the availability check itself failing
      }
    }

    setLoading(true);
    try {
      // FI-278: the server checks the service area, works out the fee and
      // routes the driver from this point, so it must be the customer's real
      // delivery point: a saved address's coordinates, or a point the
      // customer confirmed on the map. Never the phone's GPS by itself.
      const point = await resolveDropoffPoint();
      if (!point) return; // the customer chose to edit, cancelled, or refused location
      const dropoffLat = point.latitude;
      const dropoffLng = point.longitude;

      await updateProfile({
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim().toLowerCase(),
        address: address.trim(),
      });

      const order = await placeOrder({
        deliveryMode,
        timeSlot:       slot,
        subtotal,
        dropoffAddress: address.trim(),
        dropoffLat,
        dropoffLng,
        requestedDriverId: deliveryMode === 'pick' ? selectedDriverId : null,
      });
      // Clear checkout draft after successful order — no longer needed
      await AsyncStorage.removeItem(CHECKOUT_DRAFT_KEY).catch(() => {});
      // FI-278: no total is passed on. PaymentScreen shows only the server's
      // figures for this order.
      navigation.navigate('Payment', {
        orderId: order.id,
        requestedDriverId: deliveryMode === 'pick' ? selectedDriverId : null,
      });
    } catch (err) {
      // Handle session expiry gracefully — don't show error, just redirect to login
      if (err.message === 'SESSION_EXPIRED') return;
      // Cap drop: stock changed since the product list was loaded. Name each
      // refused item and send the customer to the cart, where those lines are
      // marked with Remove / Change quantity. Never a generic error.
      if (isStockError(err)) {
        const summary = issueSummary(cart, issuesFromError(err)) || err.message;
        Alert.alert(
          'Some items changed',
          `${summary}\n\nRemove them or lower the quantity in your cart, then try again.`,
          [{ text: 'Review cart', onPress: () => navigation.navigate('Cart') }],
        );
        return;
      }
      alertActionFailed(err, 'Order Failed', 'Could not place order. Check your connection.');
    } finally {
      setLoading(false);
    }
  };

  if (!cart.length) {
    return (
      <View style={styles.empty}>
        <Ionicons name="bag-outline" size={48} color="#9ca3af" />
        <Text style={styles.emptyTitle}>Cart is empty</Text>
        <Text style={styles.emptyText}>Add items before checking out.</Text>
        <Pressable style={styles.cta} onPress={() => navigation.navigate('Home')}>
          <Text style={styles.ctaText}>Browse drops</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      // G3: keeps the address and note fields above the keyboard.
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
    >

      {/* ── Delivery Mode Toggle ──────────────────────────────────────────── */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Verification Details</Text>
        <TextInput
          style={styles.input}
          placeholder="Full name"
          value={name}
          onChangeText={setName}
          autoCapitalize="words"
        />
        <TextInput
          style={styles.input}
          placeholder="Phone"
          value={phone}
          onChangeText={setPhone}
          keyboardType="phone-pad"
        />
        <TextInput
          style={styles.input}
          placeholder="Email"
          value={email}
          onChangeText={setEmail}
          keyboardType="email-address"
          autoCapitalize="none"
        />
        {savedAddresses.length > 0 && (
          <View style={styles.savedAddressRow}>
            {savedAddresses.map(addr => (
              <Pressable
                key={addr.id}
                style={[
                  styles.savedAddressChip,
                  selectedAddressId === addr.id && styles.savedAddressChipActive,
                ]}
                onPress={() => selectSavedAddress(addr)}
              >
                <Ionicons
                  name={addr.label === 'Home' ? 'home-outline' : addr.label === 'Work' ? 'briefcase-outline' : 'location-outline'}
                  size={14}
                  color={selectedAddressId === addr.id ? '#fff' : '#111827'}
                />
                <Text style={[
                  styles.savedAddressChipText,
                  selectedAddressId === addr.id && styles.savedAddressChipTextActive,
                ]}>
                  {addr.label}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        <TextInput
          style={[styles.input, styles.inputMultiline]}
          placeholder="Delivery address"
          value={address}
          onChangeText={(text) => { setAddress(text); setSelectedAddressId(null); }}
          multiline
        />
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Delivery</Text>
        <View style={styles.toggleRow}>
          {['fleet', 'pick'].map(mode => (
            <Pressable
              key={mode}
              style={[styles.toggle, deliveryMode === mode && styles.toggleActive]}
              onPress={() => setDeliveryMode(mode)}
            >
              <Text style={[styles.toggleText, deliveryMode === mode && styles.toggleTextActive]}>
                {mode === 'fleet' ? 'Any Available Driver' : 'Pick a Driver'}
              </Text>
            </Pressable>
          ))}
        </View>

        {/* ── Auto-match mode (internal delivery_mode value stays 'fleet' —
             not renamed here; see backend/src/services/autoMatchService.js) ── */}
        {deliveryMode === 'fleet' && (
          <View style={styles.fleetCard}>
            <View style={styles.fleetText}>
              <Text style={styles.fleetTitle}>Any Available Driver</Text>
              <Text style={styles.fleetCopy}>Auto-assigns the nearest available driver.</Text>
            </View>
            <View style={styles.badge}>
              <Ionicons name="flash" size={14} color="#fff" />
              <Text style={styles.badgeText}>ASAP</Text>
            </View>
          </View>
        )}

        {/* ── Pick mode: real driver cards ─────────────────────────────── */}
        {deliveryMode === 'pick' && (
          loadingDrivers ? (
            <View style={styles.driverLoading}>
              <ActivityIndicator color="#0a0a0a" />
              <Text style={styles.driverLoadingText}>Finding nearby drivers...</Text>
            </View>
          ) : realDrivers.length === 0 ? (
            <View style={styles.noDrivers}>
              <Ionicons name="alert-circle-outline" size={24} color="#9ca3af" />
              <Text style={styles.noDriversText}>No drivers available right now. Try Any Available Driver.</Text>
            </View>
          ) : (
            <FlatList
              data={realDrivers}
              horizontal
              showsHorizontalScrollIndicator={false}
              keyExtractor={d => d.id}
              contentContainerStyle={{ gap: 12 }}
              renderItem={({ item: d }) => {
                const active = selectedDriverId === d.id;
                return (
                  <Pressable
                    style={[
                      styles.driverCard,
                      active && styles.driverActive,
                      d.is_busy && styles.driverBusy,
                    ]}
                    onPress={() => {
                      if (d.is_busy) {
                        Alert.alert(
                          'Driver Busy',
                          `${d.name} is currently completing another delivery.\n\nWould you like to wait or pick another driver?`,
                          [
                            { text: 'Wait', onPress: () => setSelectedDriverId(d.id) },
                            { text: 'Pick Another', style: 'cancel' },
                          ]
                        );
                        return;
                      }
                      setSelectedDriverId(d.id);
                    }}
                  >
                    {/* Profile photo or avatar */}
                    {d.profile_photo_url ? (
                      <Image source={{ uri: d.profile_photo_url }} style={styles.driverImg} />
                    ) : (
                      <View style={[styles.driverImg, styles.driverImgPlaceholder]}>
                        <Ionicons name="person" size={22} color="#9ca3af" />
                      </View>
                    )}

                    <View style={styles.driverNameRow}>
                      <Text style={[styles.driverName, active && styles.driverNameActive]} numberOfLines={1}>
                        {d.name}
                      </Text>
                      {/* Every driver in this list is already approved (see
                          Driver.getNearby's WHERE status = 'approved') */}
                      <Ionicons name="checkmark-circle" size={12} color={active ? '#a7f3d0' : '#10b981'} />
                    </View>
                    <Text style={[styles.driverMeta, active && styles.driverMetaActive]}>
                      {d.vehicle_type}{d.vehicle_plate ? ` (${d.vehicle_plate})` : ''}  •  {d.distance_km ? `${d.distance_km} km` : 'nearby'}
                    </Text>

                    {/* Rating + deliveries */}
                    <View style={styles.driverStats}>
                      <Ionicons name="star" size={11} color={active ? '#fbbf24' : '#f59e0b'} />
                      <Text style={[styles.driverStatText, active && { color: '#fef3c7' }]}>
                        {parseFloat(d.rating || 5).toFixed(1)}
                      </Text>
                      <Text style={[styles.driverStatSep, active && { color: '#6b7280' }]}>·</Text>
                      <Text style={[styles.driverStatText, active && { color: '#fef3c7' }]}>
                        {d.total_deliveries} trips
                      </Text>
                    </View>

                    {/* FI-278: no per-driver fee. estimated_fee (35 + 2 per km)
                        was never what the server charges; the real fee comes
                        from the confirmed delivery point (FI-284). */}

                    {/* Busy overlay */}
                    {d.is_busy && (
                      <View style={styles.busyBadge}>
                        <Text style={styles.busyBadgeText}>Busy</Text>
                      </View>
                    )}

                    {active && !d.is_busy && (
                      <Ionicons name="checkmark-circle" size={18} color="#fff" style={styles.checkIcon} />
                    )}
                  </Pressable>
                );
              }}
            />
          )
        )}
      </View>

      {/* ── Time Slot ────────────────────────────────────────────────────── */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Delivery Time</Text>
        <View style={styles.slotRow}>
          {TIME_SLOTS.map(time => (
            <Pressable
              key={time}
              style={[styles.slot, slot === time && styles.slotActive]}
              onPress={() => setSlot(time)}
            >
              <Text style={[styles.slotText, slot === time && styles.slotTextActive]}>{time}</Text>
            </Pressable>
          ))}
        </View>
      </View>

      {/* ── Order Summary ────────────────────────────────────────────────── */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Order Summary</Text>
        {cart.map(item => (
          <View key={`${item.productId}-${item.size}`} style={styles.orderRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.orderName} numberOfLines={1}>{item.name}</Text>
              <Text style={styles.orderMeta}>Size {item.size}  ×  {item.quantity}</Text>
            </View>
            <Text style={styles.orderPrice}>R{item.price * item.quantity}</Text>
          </View>
        ))}

        <View style={styles.divider} />
        <View style={styles.summaryRow}>
          <Text style={styles.summaryLabel}>Subtotal</Text>
          <Text style={styles.summaryValue}>R{subtotal}</Text>
        </View>
        <View style={styles.summaryRow}>
          <Text style={styles.summaryLabel}>Delivery</Text>
          <Text style={[styles.summaryValue, styles.summaryNote]}>{FEE_TEXT.delivery}</Text>
        </View>
        <View style={[styles.summaryRow, { marginTop: 4 }]}>
          <Text style={[styles.summaryLabel, styles.totalLabel]}>Total</Text>
          <Text style={[styles.summaryValue, styles.summaryNote]}>{FEE_TEXT.total}</Text>
        </View>

        <Pressable
          style={[styles.cta, loading && { opacity: 0.6 }]}
          onPress={handleProceedToPayment}
          disabled={loading}
        >
          {loading ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <>
              <Text style={styles.ctaText}>Proceed to Payment</Text>
              <Ionicons name="arrow-forward" size={18} color="#fff" />
            </>
          )}
        </Pressable>
      </View>

      {/* FI-278: the customer confirms the exact delivery point. */}
      <DropoffPinModal
        visible={!!pinRequest}
        initialPoint={pinRequest?.initialPoint}
        addressText={pinRequest?.addressText}
        source={pinRequest?.source}
        onConfirm={(point) => { const r = pinRequest; setPinRequest(null); r?.resolve(point); }}
        onCancel={() => { const r = pinRequest; setPinRequest(null); r?.resolve(null); }}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container:        { flex: 1, backgroundColor: '#f7f7f7' },
  content:          { padding: 16, gap: 16, paddingBottom: 40 },
  card:             { backgroundColor: '#fff', borderRadius: 16, padding: 16, gap: 12, shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 12, elevation: 3 },
  input:            { backgroundColor: '#f9fafb', borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, color: '#111827' },
  inputMultiline:   { minHeight: 72, textAlignVertical: 'top' },
  sectionTitle:     { fontWeight: '800', color: '#111827', fontSize: 18 },
  savedAddressRow:  { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  savedAddressChip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 20, backgroundColor: '#f3f4f6', borderWidth: 1, borderColor: '#e5e7eb' },
  savedAddressChipActive: { backgroundColor: '#0a0a0a', borderColor: '#0a0a0a' },
  savedAddressChipText: { fontSize: 13, fontWeight: '600', color: '#111827' },
  savedAddressChipTextActive: { color: '#fff' },
  toggleRow:        { flexDirection: 'row', gap: 10 },
  toggle:           { flex: 1, paddingVertical: 10, borderRadius: 12, backgroundColor: '#f3f4f6', alignItems: 'center' },
  toggleActive:     { backgroundColor: '#0a0a0a' },
  toggleText:       { fontWeight: '700', color: '#111827' },
  toggleTextActive: { color: '#fff' },
  fleetCard:        { backgroundColor: '#0a0a0a', padding: 16, borderRadius: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  fleetText:        { flex: 1, minWidth: 0, marginRight: 12 },
  fleetTitle:       { color: '#fff', fontWeight: '800', fontSize: 16 },
  fleetCopy:        { color: '#d1d5db', marginTop: 4, fontSize: 12 },
  badge:            { backgroundColor: '#111827', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 12, flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderColor: '#374151', flexShrink: 0 },
  badgeText:        { color: '#fff', fontWeight: '700' },
  driverLoading:    { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 16 },
  driverLoadingText:{ color: '#9ca3af', fontWeight: '600', flexShrink: 1 },
  noDrivers:        { alignItems: 'center', gap: 8, paddingVertical: 20 },
  noDriversText:    { color: '#9ca3af', textAlign: 'center' },
  driverCard:       { width: 150, backgroundColor: '#f9fafb', borderRadius: 16, padding: 12, borderWidth: 1.5, borderColor: '#e5e7eb', gap: 4, position: 'relative' },
  driverActive:     { backgroundColor: '#0a0a0a', borderColor: '#0a0a0a' },
  driverBusy:       { opacity: 0.7 },
  driverImg:        { width: 48, height: 48, borderRadius: 12, backgroundColor: '#e5e7eb', marginBottom: 4 },
  driverImgPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  driverNameRow:    { flexDirection: 'row', alignItems: 'center', gap: 4 },
  driverName:       { fontWeight: '800', color: '#111827', fontSize: 13, flexShrink: 1 },
  driverNameActive: { color: '#fff' },
  driverMeta:       { color: '#6b7280', fontSize: 11 },
  driverMetaActive: { color: '#d1d5db' },
  driverStats:      { flexDirection: 'row', alignItems: 'center', gap: 3, marginTop: 2 },
  driverStatText:   { color: '#374151', fontSize: 11, fontWeight: '600' },
  driverStatSep:    { color: '#d1d5db', fontSize: 11 },
  busyBadge:        { position: 'absolute', top: 8, right: 8, backgroundColor: '#ef4444', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
  busyBadgeText:    { color: '#fff', fontSize: 10, fontWeight: '700' },
  checkIcon:        { position: 'absolute', top: 8, right: 8 },
  slotRow:          { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  slot:             { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, backgroundColor: '#e5e7eb' },
  slotActive:       { backgroundColor: '#0a0a0a' },
  slotText:         { color: '#111827', fontWeight: '700' },
  slotTextActive:   { color: '#fff' },
  orderRow:         { flexDirection: 'row', alignItems: 'center', gap: 8 },
  orderName:        { fontWeight: '700', color: '#111827' },
  orderMeta:        { color: '#6b7280', fontSize: 12, marginTop: 2 },
  orderPrice:       { fontWeight: '800', color: '#111827' },
  divider:          { height: 1, backgroundColor: '#e5e7eb', marginVertical: 8 },
  summaryRow:       { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  summaryLabel:     { color: '#6b7280', fontWeight: '600', flexShrink: 1, marginRight: 12 },
  summaryValue:     { color: '#111827', fontWeight: '700', flexShrink: 0 },
  totalLabel:       { fontSize: 16, color: '#111827', fontWeight: '800' },
  summaryNote:      { color: '#6b7280', fontWeight: '500', flexShrink: 1, textAlign: 'right', marginLeft: 12 },
  cta:              { backgroundColor: '#0a0a0a', paddingVertical: 16, borderRadius: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 4 },
  ctaText:          { color: '#fff', fontWeight: '800', fontSize: 16 },
  empty:            { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, backgroundColor: '#f7f7f7', padding: 24 },
  emptyTitle:       { fontSize: 20, fontWeight: '800', color: '#0a0a0a' },
  emptyText:        { color: '#6b7280' },
});