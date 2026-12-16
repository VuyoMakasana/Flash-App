/**
 * flash-driver-app/app/driver/dashboard.js
 *
 * MEDIUM-1 FIX: Navigation buttons added to the active order card.
 *   Tapping "Navigate to Store" or "Navigate to Customer" opens Google Maps
 *   (or Apple Maps on iOS) with turn-by-turn directions using Linking.openURL.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
  Switch, Alert, RefreshControl, ActivityIndicator,
  Vibration, TextInput, Platform, Linking, Image,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import { useDriver } from '../../context/DriverContext';
import driverApi from '../../services/api';
import { openLiveSocket } from '../../services/liveSocket';
import { showingLive, LIVE } from '../../services/notifications';
import { freeMonthText } from '../../services/freeMonth';
import analytics from '../../services/analytics';
import Skeleton from '../../components/Skeleton';
import { LoadErrorNotice } from '../../components/LoadError';
import { alertActionFailed, isConnectionError, CONNECTION_MESSAGE } from '../../services/networkError';
import useRetryOnReturn from '../../hooks/useRetryOnReturn';
import useLargeText from '../../hooks/useLargeText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Location from 'expo-location';
// CRITICAL FIX: expo-image-picker's useCameraPermissions/useMediaLibraryPermissions
// hooks are built via expo-modules-core's createPermissionHook. A version
// mismatch between expo-image-picker and the SDK's expo-modules-core (found via
// real device crash: "_expo.createPermissionHook is not a function") throws the
// moment this module is evaluated. Guarding the require the same way login.js
// guards Google/Apple Sign-In means a resolution failure degrades the camera
// feature instead of crashing the whole dashboard on mount.
let ImagePicker = null;
try { ImagePicker = require('expo-image-picker'); } catch (_) {}

// FI-023: while the live connection is down, how often offers are re-checked.
const FALLBACK_POLL_MS = 45 * 1000;

const STATUS_COLORS = {
  waiting_for_driver:  '#f59e0b',
  driver_assigned:     '#3b82f6',
  driver_arrived_store:'#8b5cf6',
  picked_up:           '#ec4899',
  in_transit:          '#8b5cf6',
  delivered:           '#10b981',
};

const STATUS_LABELS = {
  waiting_for_driver:  'New Order',
  driver_assigned:     'Assigned',
  driver_arrived_store:'At Store',
  picked_up:           'Picked Up',
  in_transit:          'In Transit',
  delivered:           'Delivered',
};

const NEXT_STATUS = {
  driver_assigned:      'driver_arrived_store',
  driver_arrived_store: 'picked_up',
  picked_up:            'in_transit',
  in_transit:           'delivered',
  delivered:            'completed',
};

const NEXT_LABEL = {
  driver_assigned:      'Arrived At Store',
  driver_arrived_store: 'Picked Up Order',
  picked_up:            'Mark In Transit',
  in_transit:           'Mark Delivered',
  delivered:            'Complete',
};

// ── Navigation helpers (MEDIUM-1) ──────────────────────────────────────────
/**
 * Open Google Maps (Android) or Apple Maps (iOS) with turn-by-turn directions
 * to the given coordinates. Falls back to a web Google Maps URL if the
 * native apps are unavailable.
 *
 * NAVIGATION FIX: this used to take a free-text address string
 * (order.pickup_address / order.dropoff_address). order.pickup_address is
 * never actually populated by the backend (Order.create() only ever sets
 * pickup_lat/pickup_lng from the fixed FLASH_STORE_LOCATION, never a pickup
 * address string) — confirmed live: every real order's pickup_address is
 * null. Since the whole nav button was gated on `navAddress && (...)`, this
 * meant "Navigate to Store" never actually appeared for a real order. Using
 * lat/lng instead is also strictly more precise for the customer leg —
 * dropoff_lat/dropoff_lng is the exact pin the customer dropped, whereas
 * dropoff_address is free text that may not geocode to the same point.
 */
//
// G5: when an order has no coordinates for this leg (older orders, or a
// return whose pickup pin is missing), the address text is used instead,
// so the button is never missing when there is somewhere to go.
function openNavigation({ lat, lng, address }) {
  let destination;
  if (lat != null && lng != null) destination = `${lat},${lng}`;
  else if (address) destination = encodeURIComponent(address);
  else return;

  // Google Maps deep link works on Android and iOS (if Google Maps installed)
  const googleUrl = `https://www.google.com/maps/dir/?api=1&destination=${destination}&travelmode=driving`;
  // Apple Maps URL scheme (iOS only)
  const appleUrl  = `maps:0,0?daddr=${destination}`;

  if (Platform.OS === 'ios') {
    // Try Apple Maps first on iOS
    Linking.openURL(appleUrl).catch(() => Linking.openURL(googleUrl).catch(() => {
      Alert.alert('Maps unavailable', 'Could not open a maps app on this device.');
    }));
  } else {
    Linking.openURL(googleUrl).catch(() => {
      Alert.alert('Maps unavailable', 'Could not open Google Maps on this device.');
    });
  }
}

// Placeholders shown while the dashboard's first load runs, with the same
// card sizes as the real stat cards and available-order cards.
function StatCardSkeleton() {
  return (
    <View style={styles.statCard}>
      <Skeleton width={70} height={22} radius={6} />
      <Skeleton width={44} height={13} radius={6} style={{ marginTop: 6 }} />
    </View>
  );
}

function OrderCardSkeleton() {
  return (
    <View style={styles.orderCard}>
      <Skeleton width="40%" height={17} radius={6} />
      <Skeleton width="85%" height={16} radius={6} />
      <Skeleton width="75%" height={16} radius={6} />
      <Skeleton width="35%" height={18} radius={6} />
      <Skeleton width="100%" height={46} radius={12} />
    </View>
  );
}

export default function DriverDashboard() {
  // D2 FIX: activeOrder/setActiveOrder now come from DriverContext instead of
  // local state. The background location task reads the active order id from
  // AsyncStorage, which only the context's setActiveOrder() writes to — local
  // state here never persisted it, so live location pings never carried an
  // orderId and customers never saw driver movement during a delivery.
  const { driver, token, isOnline, setOnline, logout, activeOrder, setActiveOrder, notificationsOff } = useDriver();
  const freeMonthLine = freeMonthText(driver?.free_month);
  const router = useRouter();

  useFocusEffect(useCallback(() => { analytics.screenViewed('Dashboard'); }, []));

  const [availableOrders, setAvailableOrders] = useState([]);
  const [earnings, setEarnings]               = useState({
    total: '0.00',
    orders: [],
    wallet: { wallet_balance: '0.00', pending_balance: '0.00' },
  });
  const [trustRequests, setTrustRequests] = useState([]);
  const [loading, setLoading]             = useState(true);
  const [refreshing, setRefreshing]       = useState(false);
  const [togglingOnline, setTogglingOnline] = useState(false);
  const [otpLoading, setOtpLoading]       = useState(false);
  const [photoUploading, setPhotoUploading] = useState(false);
  const [proofPhotos, setProofPhotos]       = useState(null);
  const [otpRequested, setOtpRequested]   = useState(false);
  const [otpValue, setOtpValue]           = useState('');
  const [sosSending, setSosSending]       = useState(false);
  const [sosSent, setSosSent]             = useState(false);
  // G1: a failed load shows a small notice (everything already on screen
  // stays), never an alert, and is retried once on return to the screen/app.
  const [loadFailed, setLoadFailed]           = useState(false);
  const [availableFailed, setAvailableFailed] = useState(false);
  const socketRef = useRef(null);
  const [liveUp, setLiveUp] = useState(false);
  const isFocused = useIsFocused();
  // The socket handlers are set up once per sign-in; these refs give them
  // the current reload function and active order.
  const loadAllRef = useRef(null);
  const activeOrderIdRef = useRef(null);
  activeOrderIdRef.current = activeOrder?.id ?? null;
  const insets = useSafeAreaInsets();
  // G-A2: with very large text, rows that would squeeze wrap or stack.
  const largeText = useLargeText();
  // A reload's active-order answer is applied only while it is still valid
  // (CodeRabbit on #122): it is the newest reload (an older, slower retry
  // can't overwrite a newer answer), no order action (accept, status, photo,
  // cash) happened while it was in flight (it can't clear an order just
  // accepted), and the same driver is still signed in on this open screen
  // (an answer for one driver can never be written in after sign-out and
  // shown to the next driver on this phone).
  const orderActionGenRef = useRef(0);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const driverIdRef = useRef(driver?.id ?? null);
  driverIdRef.current = driver?.id ?? null;
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const setActiveOrderFromAction = async (order) => {
    orderActionGenRef.current += 1;
    await setActiveOrder(order);
  };

  const toNumber = (value, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  // isCurrent (optional, from loadAll): writes only while that reload is
  // still the newest. Other callers (socket, refresh icon, whose onPress
  // passes an event) always write.
  const fetchAvailableOrders = useCallback(async (isCurrent) => {
    const current = typeof isCurrent === 'function' ? isCurrent : () => true;
    try {
      const data = await driverApi.orders.getAvailable();
      if (!current()) return;
      setAvailableOrders((data.orders || []).slice(0, 50));
      setAvailableFailed(false);
    } catch (e) {
      if (!current()) return;
      if (e?.message !== 'SESSION_EXPIRED') setAvailableFailed(true);
    }
  }, []);

  // ── Socket ──────────────────────────────────────────────────────────────
  // G-C (G4): the live connection always uses the current token and comes
  // back after the server ends it (services/liveSocket.js). While it is
  // down, a fallback poller (FI-023) re-checks offers every 45 s and tries
  // to reconnect; when it comes back, one full reload catches up anything
  // missed (the active order included). One request per poll keeps it well
  // inside the API's per-IP limit.
  useEffect(() => {
    if (!token) return;
    const live = openLiveSocket();
    const { socket } = live;
    socketRef.current = socket;

    let poller = null;
    let hasConnected = false;
    const stopPolling = () => {
      if (poller) { clearInterval(poller); poller = null; }
    };
    const startPolling = () => {
      if (poller) return;
      poller = setInterval(() => {
        live.reconnectIfIdle();
        fetchAvailableOrders();
      }, FALLBACK_POLL_MS);
    };

    socket.on('connect', () => {
      stopPolling();
      setLiveUp(true);
      socket.emit('join_driver_pool');
      if (hasConnected) loadAllRef.current?.();
      hasConnected = true;
    });
    socket.on('disconnect', () => { setLiveUp(false); startPolling(); });
    socket.on('connect_error', () => { setLiveUp(false); startPolling(); });

    socket.on('join_driver_pool_denied', ({ reason }) => {
      // Title was hardcoded to "Account Pending" regardless of the actual
      // reason — a suspended or rejected driver denied pool access saw a
      // mismatched header talking about pending status.
      const title = /suspend/i.test(reason) ? 'Account Suspended' : 'Account Pending';
      Alert.alert(title, reason);
    });

    socket.on('new_order_available', (payload) => {
      Vibration.vibrate([0, 200, 100, 200]);
      // G-C: auto-match assigned this order to this driver: show it as the
      // active order straight away (before, only the offer list refreshed).
      if (payload?.assigned) loadAllRef.current?.();
      else fetchAvailableOrders();
    });

    socket.on('trust_request', (req) => {
      setTrustRequests(prev => [req, ...prev]);
      Vibration.vibrate([0, 100, 50, 100]);
    });

    // G-C finding #6e: the customer cancelled this driver's order.
    socket.on('order_cancelled', ({ orderId } = {}) => {
      if (!orderId || orderId !== activeOrderIdRef.current) return;
      Vibration.vibrate([0, 200, 100, 200]);
      Alert.alert('Order cancelled', "The customer cancelled this order. You don't need to collect it.");
      loadAllRef.current?.();
    });

    return () => {
      stopPolling();
      setLiveUp(false);
      live.close();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [token, fetchAvailableOrders]);

  // G6: while this screen is in front and its live connection is up, it
  // shows offers, assignments and cancellations itself (vibrates, refreshes,
  // alerts), so the same pushes don't also pop up as banners.
  useEffect(() => {
    if (!liveUp || !isFocused) return undefined;
    return showingLive(LIVE.dashboard);
  }, [liveUp, isFocused]);

  // ── Data loading ────────────────────────────────────────────────────────
  const loadAll = useCallback(async () => {
    loadSeqRef.current += 1;
    const started = {
      seq: loadSeqRef.current,
      actionGen: orderActionGenRef.current,
      driverId: driverIdRef.current,
    };
    const stillValid = () =>
      mountedRef.current
      && started.seq === loadSeqRef.current
      && started.actionGen === orderActionGenRef.current
      && started.driverId !== null
      && started.driverId === driverIdRef.current;
    try {
      // Step 1 (#102), founder decision 6: driver plans are free, so the
      // dashboard no longer loads or shows a plan.
      const [earningsRes, activeOrderRes, trustRequestsRes] = await Promise.allSettled([
        driverApi.earnings.getSummary(),
        driverApi.orders.getActive(),
        driverApi.trustedDrivers.getRequests(),
      ]);

      // A newer reload has started (or the screen closed): it owns the
      // screen's state, including the failure notice and its retry. Checked
      // again after every wait below.
      const owns = () => started.seq === loadSeqRef.current && mountedRef.current;
      if (!owns()) return;

      if (earningsRes.status === 'fulfilled') {
        setEarnings({
          total:  earningsRes.value.totalEarnings || '0.00',
          orders: earningsRes.value.orders        || [],
          wallet: earningsRes.value.wallet        || { wallet_balance: '0.00', pending_balance: '0.00' },
        });
      }

      // MEDIUM-fix: previously trustRequests only ever came from the live
      // 'trust_request' socket event — a request sent while this app wasn't
      // open and connected was silently missed forever, even after reopening.
      // Backfilling from the real pending-requests endpoint on every load
      // (mount + pull-to-refresh) closes that gap. Normalized to the same
      // { requestId, ... } shape the socket handler already produces, since
      // the Accept/Decline buttons read req.requestId.
      if (trustRequestsRes.status === 'fulfilled') {
        const pending = trustRequestsRes.value.requests || [];
        setTrustRequests(pending.map(r => ({
          requestId: r.id,
          userId:    r.user_id,
          message:   'A customer wants to add you as a trusted driver',
        })));
      }

      setLoadFailed([earningsRes, activeOrderRes, trustRequestsRes].some(
        r => r.status === 'rejected' && r.reason?.message !== 'SESSION_EXPIRED',
      ));

      if (activeOrderRes.status === 'fulfilled' && stillValid()) {
        await setActiveOrder(activeOrderRes.value.order || null);
      }

      if (!owns()) return;

      await fetchAvailableOrders(owns);
    } catch (e) {
      console.warn('Load failed:', e.message);
    } finally {
      setLoading(false);
    }
  }, [fetchAvailableOrders]);

  loadAllRef.current = loadAll;
  useEffect(() => { loadAll(); }, [loadAll]);
  useRetryOnReturn(loadAll, loadFailed || availableFailed);

  // Package protection — the driver's own reference/dispute protection for
  // the photos they've already submitted on this order. Signed URLs are
  // short-lived, so this always fetches fresh rather than caching.
  useEffect(() => {
    const id = activeOrder?.id;
    const hasPhotos = ['picked_up', 'in_transit', 'delivered', 'completed'].includes(activeOrder?.status);
    if (!id || !hasPhotos) { setProofPhotos(null); return; }
    driverApi.orders.getPhotos(id).then(setProofPhotos).catch(() => {});
  }, [activeOrder?.id, activeOrder?.status]);


  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await loadAll();
    setRefreshing(false);
  }, [loadAll]);

  // ── Online toggle ────────────────────────────────────────────────────────
  const handleToggleOnline = async (val) => {
    setTogglingOnline(true);
    try {
      await setOnline(val);
      if (socketRef.current) {
        socketRef.current.emit('driver_status', { online: val });
        if (val) socketRef.current.emit('join_driver_pool');
        else socketRef.current.emit('leave_driver_pool');
      }
    } catch (e) {
      alertActionFailed(e, "Couldn't change your status");
    } finally {
      setTogglingOnline(false);
    }
  };

  // ── Accept order ─────────────────────────────────────────────────────────
  const handleAcceptOrder = async (orderId) => {
    try {
      const data = await driverApi.orders.accept(orderId);
      analytics.orderAccepted(orderId);
      await setActiveOrderFromAction(data.order);
      setAvailableOrders(prev => prev.filter(o => o.id !== orderId));
      Alert.alert('Order Accepted!', `Collect from:\n${data.order.pickup_address}`);
    } catch (e) {
      // Another driver likely took this order first (backend returns a 409
      // for that race). The card previously stayed in the list with no
      // refresh, so a driver could tap Accept on an already-taken order
      // repeatedly and get the same accurate-but-unhelpful error each time.
      setAvailableOrders(prev => prev.filter(o => o.id !== orderId));
      alertActionFailed(e, "Couldn't accept the order");
      // No answer can still mean it was accepted: reload everything so an
      // order that is now this driver's shows up as the active order.
      if (isConnectionError(e)) loadAll();
      else fetchAvailableOrders();
    }
  };

  // ── Status update ─────────────────────────────────────────────────────────
  const handleStatusUpdate = async () => {
    if (!activeOrder) return;
    const nextStatus = NEXT_STATUS[activeOrder.status];
    if (!nextStatus) return;

    // Package protection: advancing past driver_arrived_store (pickup) or
    // in_transit (drop-off) requires a photo — handled by handleCapturePhoto,
    // which uploads the photo and transitions the status in one request.
    if (nextStatus === 'picked_up')  return handleCapturePhoto('pickup');
    if (nextStatus === 'delivered')  return handleCapturePhoto('dropoff');

    try {
      await driverApi.orders.updateStatus(activeOrder.id, nextStatus);
      if (nextStatus === 'completed') {
        analytics.orderCompletedByDriver(activeOrder.id);
        await setActiveOrderFromAction(null);
        setSosSent(false);
        await loadAll();
        Alert.alert('Delivery Complete!', 'Great work! Ready for the next one.');
      } else {
        await setActiveOrderFromAction({ ...activeOrder, status: nextStatus });
      }
    } catch (e) {
      alertActionFailed(e, "Couldn't update the order");
    }
  };

  // ── Package protection: pickup/drop-off proof photo ─────────────────────
  // One tap opens the live camera (never the photo library — an old photo
  // would defeat the whole point of proof-of-pickup/delivery), and on
  // capture immediately uploads it; the backend advances the order's status
  // in that same request, so there's no separate "confirm" step.
  const handleCapturePhoto = async (type) => {
    if (!activeOrder || photoUploading) return;

    if (!ImagePicker) {
      Alert.alert('Camera unavailable', 'The camera module failed to load on this device. Please restart the app and try again.');
      return;
    }

    const { status: permStatus } = await ImagePicker.requestCameraPermissionsAsync();
    if (permStatus !== 'granted') {
      Alert.alert('Camera access needed', 'Flash Driver needs camera access to take a pickup/drop-off proof photo.');
      return;
    }

    const result = await ImagePicker.launchCameraAsync({
      quality: 0.6,
      exif: false,
    });
    if (result.canceled || !result.assets?.length) return;

    const asset = result.assets[0];
    const formData = new FormData();
    formData.append('photo', {
      uri:  asset.uri,
      name: `${type}-${activeOrder.id}.jpg`,
      type: 'image/jpeg',
    });

    setPhotoUploading(true);
    try {
      const submit = type === 'pickup'
        ? driverApi.driver.submitPickupPhoto
        : driverApi.driver.submitDropoffPhoto;
      const data = await submit(activeOrder.id, formData);
      if (type === 'pickup') analytics.pickupConfirmed(activeOrder.id);
      else analytics.dropoffConfirmed(activeOrder.id);
      await setActiveOrderFromAction({ ...activeOrder, status: data.status });
    } catch (e) {
      alertActionFailed(e, 'Upload failed', 'Could not submit the photo. Please try again.');
    } finally {
      setPhotoUploading(false);
    }
  };

  // ── Message customer ────────────────────────────────────────────────────
  const handleMessage = () => {
    if (!activeOrder) return;
    router.push({ pathname: '/driver/chat', params: { orderId: activeOrder.id } });
  };

  // ── Call customer ────────────────────────────────────────────────────────
  // customer_phone is already returned by getActiveOrder — only ever exposed
  // here, tied to a real active order, not a general customer lookup.
  const handleCallCustomer = () => {
    if (!activeOrder?.customer_phone) return;
    Linking.openURL(`tel:${activeOrder.customer_phone}`).catch(() => {});
  };

  // ── SOS / safety button ───────────────────────────────────────────────────
  // One tap, fires immediately — a safety feature needs to work under
  // stress, not make someone confirm a dialog first. Location is
  // best-effort: a missing/denied permission must never block the alert
  // itself from going through.
  const handleSOS = async () => {
    if (!activeOrder || sosSending || sosSent) return;
    setSosSending(true);
    let lat, lng;
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status === 'granted') {
        const position = await Location.getCurrentPositionAsync({});
        lat = position.coords.latitude;
        lng = position.coords.longitude;
      }
    } catch (_) {
      // Proceed without location rather than block the alert.
    }

    try {
      await driverApi.sos.trigger(activeOrder.id, lat, lng);
      setSosSent(true);
      Alert.alert('Help is on the way', 'Flash support has been notified with your order and location.');
    } catch (e) {
      // Always shown (never suppressed): this is the SOS button.
      Alert.alert(
        'Could not reach support',
        'If you are in immediate danger, please call emergency services directly. '
          + (isConnectionError(e) ? CONNECTION_MESSAGE : (e.message || '')),
      );
    } finally {
      setSosSending(false);
    }
  };

  // ── Cash OTP ──────────────────────────────────────────────────────────────
  const handleRequestOtp = async () => {
    setOtpLoading(true);
    try {
      await driverApi.payments.sendCashOtp(activeOrder.id);
      setOtpRequested(true);
      Alert.alert('OTP Sent', 'The customer has been sent a confirmation code.');
    } catch (e) {
      alertActionFailed(e, "Couldn't send the code", 'Could not send OTP.');
    } finally {
      setOtpLoading(false);
    }
  };

  const handleConfirmCash = async () => {
    if (!otpValue.trim()) {
      Alert.alert('Enter OTP', 'Please enter the OTP provided by the customer.');
      return;
    }
    setOtpLoading(true);
    try {
      await driverApi.payments.confirmCash(activeOrder.id, otpValue.trim());
      await setActiveOrderFromAction(null);
      setOtpRequested(false);
      setOtpValue('');
      setSosSent(false);
      await loadAll();
      Alert.alert('Payment Confirmed!', 'Cash collected. Delivery complete.');
    } catch (e) {
      alertActionFailed(e, "Couldn't confirm", 'Could not confirm cash.');
    } finally {
      setOtpLoading(false);
    }
  };

  const handleLogout = () => {
    Alert.alert('Log Out', 'Are you sure?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log Out', style: 'destructive', onPress: logout },
    ]);
  };

  if (loading) {
    // Placeholders in the dashboard's own layout instead of a spinner. As
    // before, nothing is tappable until the first load settles (no toggle,
    // order or trust-request actions, logout or pull to refresh), so a late
    // startup response can't overwrite something the driver did meanwhile.
    return (
      <View style={styles.container} testID="dashboard-loading">
        <View style={[styles.header, { paddingTop: insets.top + 16 }]}>
          <View style={styles.headerText}>
            <Text style={styles.greeting}>Hey, {driver?.name?.split(' ')[0]}</Text>
            <Skeleton width={110} height={16} radius={6} style={{ marginTop: 2 }} />
          </View>
        </View>
        <View style={styles.card}>
          <View style={styles.row}>
            <View style={{ flex: 1, gap: 4 }}>
              <Skeleton width="55%" height={19} radius={6} />
              <Skeleton width="40%" height={15} radius={6} />
            </View>
            <Skeleton width={51} height={31} radius={16} />
          </View>
        </View>
        <View style={styles.statsRow}>
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </View>
        <View style={styles.statsRow}>
          <StatCardSkeleton />
          <StatCardSkeleton />
        </View>
        <View style={styles.section}>
          <Skeleton width={150} height={19} radius={6} style={{ marginBottom: 10 }} />
          <OrderCardSkeleton />
          <OrderCardSkeleton />
        </View>
      </View>
    );
  }

  const todayEarnings = earnings.orders
    .filter(o => new Date(o.created_at).toDateString() === new Date().toDateString())
    .reduce((sum, o) => sum + toNumber(o.driver_payout, 0), 0);

  // Where to navigate for the current leg: the pickup before collection,
  // the drop-off after. Coordinates first (see openNavigation's comment),
  // the address text when there are none (G5).
  const atPickupLeg = !!activeOrder && ['driver_assigned', 'driver_arrived_store', 'en_route'].includes(activeOrder.status);
  const navDestination = activeOrder
    ? atPickupLeg
      ? { lat: activeOrder.pickup_lat,  lng: activeOrder.pickup_lng,  address: activeOrder.pickup_address }
      : { lat: activeOrder.dropoff_lat, lng: activeOrder.dropoff_lng, address: activeOrder.dropoff_address }
    : null;
  const navAddress = navDestination
    && ((navDestination.lat != null && navDestination.lng != null) || navDestination.address)
    ? navDestination
    : null;

  // G5: a return goes the other way: collected from the customer, taken
  // back to the store. Before, a return said "Navigate to Store" on the
  // way to the customer.
  const pickupIsCustomer = !!activeOrder?.is_return_order;
  const navLabel = activeOrder
    ? (atPickupLeg !== pickupIsCustomer ? 'Navigate to Store' : 'Navigate to Customer')
    : '';

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#f59e0b" />}
      // G3: keeps the delivery-code field above the number pad.
      automaticallyAdjustKeyboardInsets
      keyboardShouldPersistTaps="handled"
    >
      {/* ── HEADER ── */}
      <View style={[styles.header, { paddingTop: insets.top + 16 }]}>
        <View style={styles.headerText}>
          <Text style={styles.greeting}>Hey, {driver?.name?.split(' ')[0]}</Text>
          <Text style={styles.subGreeting}>
            {isOnline ? 'You are online' : 'You are offline'}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {/* D5: the Notifications screen is hidden for launch. Nothing
              stores notifications for it to list; a real inbox needs a new
              table (recorded as an FI). */}
          <TouchableOpacity onPress={() => router.push('/driver/profile')} style={styles.iconBtn}>
            <Ionicons name="person-circle-outline" size={28} color="#fff" />
          </TouchableOpacity>
          <TouchableOpacity onPress={handleLogout} style={styles.iconBtn}>
            <Ionicons name="log-out-outline" size={26} color="#9ca3af" />
          </TouchableOpacity>
        </View>
      </View>

      {loadFailed || availableFailed ? (
        <LoadErrorNotice onRetry={onRefresh} testID="dashboard-notice" />
      ) : null}

      {/* E7: without notifications a driver misses offers while Flash is closed. */}
      {notificationsOff ? (
        <View style={styles.notifBanner} testID="notifications-off-banner" accessibilityRole="alert">
          <Ionicons name="notifications-off-outline" size={20} color="#f59e0b" />
          <Text style={styles.notifBannerText}>
            Notifications are off. You&apos;ll miss new orders when Flash is closed.
          </Text>
          <TouchableOpacity
            onPress={() => Linking.openSettings().catch(() => {})}
            style={styles.notifBannerBtn}
            accessibilityRole="button"
            testID="notifications-open-settings"
          >
            <Text style={styles.notifBannerBtnText}>Open Settings</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Free first month: how long it has left. Nothing to buy here (the
          plan screen stays hidden, founder decision 6). */}
      {freeMonthLine ? (
        <View style={styles.freeMonth} testID="free-month-line">
          <Ionicons name="gift-outline" size={18} color="#10b981" />
          <Text style={styles.freeMonthText}>{freeMonthLine}</Text>
        </View>
      ) : null}

      {/* ── ONLINE TOGGLE ── */}
      <View style={[styles.card, isOnline && styles.cardOnline]}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={styles.cardTitle}>{isOnline ? 'Online — Taking Orders' : 'Offline'}</Text>
            <Text style={styles.cardSub}>
              {isOnline ? 'Tap to go offline' : 'Tap to start earning'}
            </Text>
          </View>
          {togglingOnline
            ? <ActivityIndicator color="#f59e0b" />
            : <Switch
                value={isOnline}
                onValueChange={handleToggleOnline}
                trackColor={{ false: '#374151', true: '#f59e0b' }}
                thumbColor="#fff"
              />
          }
        </View>
      </View>

      {/* ── EARNINGS ── */}
      <View style={styles.statsRow}>
        <View style={styles.statCard}>
          <Text style={styles.statAmount}>R{todayEarnings.toFixed(2)}</Text>
          <Text style={styles.statLabel}>Today</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statAmount}>R{earnings.total}</Text>
          <Text style={styles.statLabel}>All Time</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statAmount}>{earnings.orders.length}</Text>
          <Text style={styles.statLabel}>Deliveries</Text>
        </View>
      </View>
      <View style={styles.statsRow}>
        <View style={styles.statCard}>
          <Text style={styles.statAmount}>R{toNumber(earnings.wallet?.pending_balance, 0).toFixed(2)}</Text>
          <Text style={styles.statLabel}>Pending</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={styles.statAmount}>R{toNumber(earnings.wallet?.wallet_balance, 0).toFixed(2)}</Text>
          <Text style={styles.statLabel}>Available</Text>
        </View>
      </View>

      {/* ── ACTIVE ORDER ── */}
      {activeOrder && (
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>Active Delivery</Text>
            {/* One tap, fires immediately — a safety feature needs to work
                under stress, not be feature-rich. */}
            <TouchableOpacity
              style={[styles.sosBtn, sosSent && styles.sosBtnSent]}
              onPress={handleSOS}
              disabled={sosSending || sosSent}
            >
              {sosSending ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <>
                  <Ionicons name={sosSent ? 'checkmark-circle' : 'alert-circle'} size={14} color="#fff" />
                  <Text style={styles.sosBtnText}>{sosSent ? 'Help Notified' : 'SOS'}</Text>
                </>
              )}
            </TouchableOpacity>
          </View>
          <View style={[styles.orderCard, styles.activeOrderCard]}>
            <View style={[styles.row, styles.rowWrap]}>
              <View style={[styles.statusBadge, { backgroundColor: STATUS_COLORS[activeOrder.status] || '#374151' }]}>
                <Text style={styles.statusText}>{STATUS_LABELS[activeOrder.status] || activeOrder.status}</Text>
              </View>
              {activeOrder.is_return_order && (
                <View style={styles.returnBadge}>
                  <Ionicons name="return-down-back-outline" size={12} color="#fff" />
                  <Text style={styles.returnBadgeText}>RETURN</Text>
                </View>
              )}
              {activeOrder.is_cash_delivery && (
                <View style={styles.cashBadge}>
                  <Ionicons name="cash-outline" size={12} color="#0a0a0a" />
                  <Text style={styles.cashBadgeText}>CASH</Text>
                </View>
              )}
            </View>

            <Text style={styles.orderNum}>{activeOrder.order_number}</Text>

            {/* Pickup address */}
            <View style={styles.addressRow}>
              <Ionicons
                name={activeOrder.is_return_order ? 'person-outline' : 'storefront-outline'}
                size={14}
                color="#9ca3af"
              />
              <Text style={styles.addressText} numberOfLines={2}>{activeOrder.pickup_address}</Text>
            </View>

            {/* Dropoff address. G5: in full once the driver has collected the
                order (the leg where they need it); two lines before that. */}
            <View style={styles.addressRow}>
              <Ionicons
                name={activeOrder.is_return_order ? 'storefront-outline' : 'location-outline'}
                size={14}
                color="#f59e0b"
              />
              <Text
                style={styles.addressText}
                numberOfLines={atPickupLeg ? 2 : undefined}
                testID="active-dropoff-address"
              >
                {activeOrder.dropoff_address}
              </Text>
            </View>

            <View style={[styles.row, largeText && styles.rowWrap]}>
              <Text style={[styles.payoutText, largeText && styles.fullLine]}>Earn: R{parseFloat(activeOrder.driver_payout || 0).toFixed(2)}</Text>
              {activeOrder.is_cash_delivery && (
                <Text style={styles.cashNote}>Collect cash from customer</Text>
              )}
            </View>

            {/* ── MEDIUM-1 FIX: Navigation button, plus message/call buttons
                alongside it — the driver previously had no in-app way to
                reach the customer at all. ── */}
            <View style={styles.actionRow}>
              {navAddress && (
                <TouchableOpacity
                  style={[styles.navBtn, styles.navBtnFlex]}
                  onPress={() => openNavigation(navAddress)}
                  accessibilityLabel={navLabel}
                >
                  <Ionicons name="navigate-outline" size={18} color="#0a0a0a" />
                  <Text style={styles.navBtnText}>{navLabel}</Text>
                </TouchableOpacity>
              )}
              {activeOrder.customer_phone && (
                <TouchableOpacity
                  style={styles.messageBtn}
                  onPress={handleCallCustomer}
                  accessibilityLabel="Call customer"
                >
                  <Ionicons name="call" size={20} color="#f59e0b" />
                </TouchableOpacity>
              )}
              <TouchableOpacity
                style={styles.messageBtn}
                onPress={handleMessage}
                accessibilityLabel="Message customer"
              >
                <Ionicons name="chatbubble-ellipses" size={20} color="#f59e0b" />
              </TouchableOpacity>
            </View>

            {(proofPhotos?.pickupPhotoUrl || proofPhotos?.dropoffPhotoUrl) && (
              <View style={styles.proofPhotosRow}>
                {proofPhotos.pickupPhotoUrl && (
                  <View style={styles.proofPhotoBox}>
                    <Image source={{ uri: proofPhotos.pickupPhotoUrl }} style={styles.proofPhotoImg} />
                    <Text style={styles.proofPhotoLabel}>Pickup proof</Text>
                  </View>
                )}
                {proofPhotos.dropoffPhotoUrl && (
                  <View style={styles.proofPhotoBox}>
                    <Image source={{ uri: proofPhotos.dropoffPhotoUrl }} style={styles.proofPhotoImg} />
                    <Text style={styles.proofPhotoLabel}>Drop-off proof</Text>
                  </View>
                )}
              </View>
            )}

            {/* Status advance button — hidden at 'delivered' for EVERY order
                now, not just cash. PACKAGE PROTECTION FIX: card orders used
                to have no equivalent to the cash OTP step at all — a driver
                could tap straight through to 'completed' with zero customer
                confirmation. The OTP block below now handles delivered ->
                completed for both payment methods. Also disabled while a
                pickup/drop-off photo is uploading (driver_arrived_store /
                in_transit steps route through handleCapturePhoto instead of
                calling this directly — see handleStatusUpdate). */}
            {NEXT_STATUS[activeOrder.status] && activeOrder.status !== 'delivered' && (
              <TouchableOpacity
                style={styles.actionBtn}
                onPress={handleStatusUpdate}
                disabled={photoUploading}
              >
                {photoUploading
                  ? <ActivityIndicator color="#0a0a0a" />
                  : <Text style={styles.actionBtnText}>{NEXT_LABEL[activeOrder.status]}</Text>
                }
              </TouchableOpacity>
            )}

            {/* Delivery confirmation OTP — shared by cash and card orders */}
            {activeOrder.status === 'delivered' && (
              <View style={styles.otpContainer}>
                <Text style={styles.otpTitle}>
                  {activeOrder.is_cash_delivery ? 'Collect Cash Payment' : 'Confirm Delivery'}
                </Text>
                <Text style={styles.otpSubtitle}>
                  {activeOrder.is_cash_delivery
                    ? 'Send the customer a one-time code, then enter it here to confirm you received cash.'
                    : 'Send the customer a one-time code, then enter it here once they confirm they received their order.'}
                </Text>

                {!otpRequested ? (
                  <TouchableOpacity
                    style={styles.otpBtn}
                    onPress={handleRequestOtp}
                    disabled={otpLoading}
                  >
                    {otpLoading
                      ? <ActivityIndicator color="#0a0a0a" />
                      : <Text style={styles.otpBtnText}>
                          {activeOrder.is_cash_delivery ? 'Send Cash OTP to Customer' : 'Send Delivery OTP to Customer'}
                        </Text>
                    }
                  </TouchableOpacity>
                ) : (
                  <>
                    <TextInput
                      style={styles.otpInput}
                      placeholder="Enter 6-digit OTP"
                      placeholderTextColor="#6b7280"
                      keyboardType="number-pad"
                      maxLength={6}
                      value={otpValue}
                      onChangeText={setOtpValue}
                    />
                    <View style={styles.otpBtnRow}>
                      <TouchableOpacity
                        style={[styles.otpBtn, { flex: 1 }]}
                        onPress={handleRequestOtp}
                        disabled={otpLoading}
                      >
                        <Text style={styles.otpBtnText}>Resend OTP</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.otpConfirmBtn, { flex: 2 }]}
                        onPress={handleConfirmCash}
                        disabled={otpLoading}
                      >
                        {otpLoading
                          ? <ActivityIndicator color="#fff" />
                          : <Text style={styles.otpConfirmBtnText}>
                              {activeOrder.is_cash_delivery ? 'Confirm Cash Received' : 'Confirm Delivery'}
                            </Text>
                        }
                      </TouchableOpacity>
                    </View>
                  </>
                )}
              </View>
            )}
          </View>
        </View>
      )}

      {/* ── TRUST REQUESTS ── */}
      {trustRequests.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Trust Requests</Text>
          {trustRequests.map((req, i) => (
            <View key={i} style={[styles.alertCard, { borderColor: '#10b981' }, largeText && styles.rowWrap]}>
              <Ionicons name="person-add-outline" size={16} color="#10b981" />
              <Text style={[styles.alertText, { color: '#10b981', flex: 1 }]}>
                A customer wants to add you as a trusted driver
              </Text>
              <View style={[styles.trustActions, largeText && styles.trustActionsLine]}>
                <TouchableOpacity
                  style={{ backgroundColor: '#10b981', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 }}
                  onPress={async () => {
                    try {
                      await driverApi.trustedDrivers.respond(req.requestId, 'accept');
                      setTrustRequests(prev => prev.filter((_, idx) => idx !== i));
                    } catch (_) {}
                  }}
                >
                  <Text style={{ color: '#fff', fontWeight: '700', fontSize: 12 }}>Accept</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{ backgroundColor: '#374151', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 }}
                  onPress={async () => {
                    try {
                      await driverApi.trustedDrivers.respond(req.requestId, 'decline');
                      setTrustRequests(prev => prev.filter((_, idx) => idx !== i));
                    } catch (_) {}
                  }}
                >
                  <Text style={{ color: '#fff', fontWeight: '700', fontSize: 12 }}>Decline</Text>
                </TouchableOpacity>
              </View>
            </View>
          ))}
        </View>
      )}

      {/* ── AVAILABLE ORDERS ── */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>
            Available Orders {availableOrders.length > 0 && `(${availableOrders.length})`}
          </Text>
          <TouchableOpacity onPress={fetchAvailableOrders}>
            <Ionicons name="refresh" size={18} color="#f59e0b" />
          </TouchableOpacity>
        </View>

        {!isOnline ? (
          <View style={styles.emptyCard}>
            <Ionicons name="power-outline" size={32} color="#374151" />
            <Text style={styles.emptyText}>Go online to see available orders</Text>
          </View>
        ) : availableOrders.length === 0 ? (
          <View style={styles.emptyCard}>
            <Ionicons name="bag-outline" size={32} color="#374151" />
            <Text style={styles.emptyText}>No orders right now</Text>
            <Text style={styles.emptySubText}>Pull down to refresh</Text>
          </View>
        ) : (
          availableOrders.map(order => (
            <View key={order.id} style={styles.orderCard}>
              <View style={[styles.row, largeText && styles.rowWrap]}>
                <Text style={[styles.orderNum, largeText && styles.fullLine]}>{order.order_number}</Text>
                {order.is_return_order && (
                  <View style={styles.returnBadge}>
                    <Ionicons name="return-down-back-outline" size={12} color="#fff" />
                    <Text style={styles.returnBadgeText}>RETURN</Text>
                  </View>
                )}
                {order.is_cash_delivery && (
                  <View style={styles.cashBadge}>
                    <Ionicons name="cash-outline" size={12} color="#0a0a0a" />
                    <Text style={styles.cashBadgeText}>CASH</Text>
                  </View>
                )}
              </View>
              <View style={styles.addressRow}>
                <Ionicons
                  name={order.is_return_order ? 'person-outline' : 'storefront-outline'}
                  size={14}
                  color="#9ca3af"
                />
                <Text style={styles.addressText} numberOfLines={1}>{order.pickup_address}</Text>
              </View>
              <View style={styles.addressRow}>
                <Ionicons name="location-outline" size={14} color="#f59e0b" />
                <Text style={styles.addressText} numberOfLines={1}>{order.dropoff_address}</Text>
              </View>
              <View style={[styles.row, largeText && styles.rowWrap]}>
                <Text style={[styles.payoutText, largeText && styles.fullLine]}>
                  Earn R{toNumber(order.driver_payout, 0).toFixed(2)}
                </Text>
                <Text style={styles.itemCount}>
                  {order.item_count} item{order.item_count !== '1' ? 's' : ''}
                </Text>
              </View>
              {activeOrder ? (
                <Text style={styles.busyText}>Finish current delivery first</Text>
              ) : (
                <TouchableOpacity
                  style={styles.acceptBtn}
                  onPress={() => handleAcceptOrder(order.id)}
                >
                  <Text style={styles.acceptBtnText}>Accept Delivery</Text>
                </TouchableOpacity>
              )}
            </View>
          ))
        )}
      </View>

      {/* ── QUICK ACTIONS ── */}
      <View style={styles.quickActions}>
        <TouchableOpacity style={styles.quickBtn} onPress={() => router.push('/driver/earnings')}>
          <Ionicons name="bar-chart-outline" size={22} color="#f59e0b" />
          <Text style={styles.quickBtnText}>Earnings</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.quickBtn} onPress={() => router.push('/driver/bank')}>
          <Ionicons name="wallet-outline" size={22} color="#f59e0b" />
          <Text style={styles.quickBtnText}>Bank</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.quickBtn} onPress={() => router.push('/driver/settings')}>
          <Ionicons name="settings-outline" size={22} color="#f59e0b" />
          <Text style={styles.quickBtnText}>Settings</Text>
        </TouchableOpacity>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container:          { flex: 1, backgroundColor: '#0a0a0a' },
  content:            { paddingBottom: 40 },
  header:             { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 20, paddingTop: 60 },
  headerText:         { flex: 1, minWidth: 0, marginRight: 12 },
  greeting:           { color: '#fff', fontSize: 22, fontWeight: '700' },
  subGreeting:        { color: '#9ca3af', fontSize: 13, marginTop: 2 },
  headerActions:      { flexDirection: 'row', gap: 8, flexShrink: 0 },
  iconBtn:            { padding: 6 },
  freeMonth:          { marginHorizontal: 16, marginBottom: 12, padding: 12, borderRadius: 12, backgroundColor: '#0f2a22', borderWidth: 1, borderColor: '#10b98155', flexDirection: 'row', alignItems: 'center', gap: 8 },
  freeMonthText:      { color: '#a7f3d0', fontSize: 14, flex: 1 },
  notifBanner:        { marginHorizontal: 16, marginBottom: 12, padding: 12, borderRadius: 12, backgroundColor: '#2a2110', borderWidth: 1, borderColor: '#f59e0b55', flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  notifBannerText:    { color: '#fde68a', fontSize: 14, flex: 1, minWidth: 180 },
  notifBannerBtn:     { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, backgroundColor: '#f59e0b' },
  notifBannerBtnText: { color: '#0a0a0a', fontWeight: '700', fontSize: 14 },
  card:               { margin: 16, marginTop: 0, backgroundColor: '#1a1a1a', borderRadius: 16, padding: 18 },
  cardOnline:         { borderColor: '#f59e0b', borderWidth: 1 },
  cardTitle:          { color: '#fff', fontSize: 16, fontWeight: '700' },
  cardSub:            { color: '#9ca3af', fontSize: 12, marginTop: 4 },
  row:                { flexDirection: 'row', alignItems: 'center', gap: 8 },
  // G-A2: badges wrap to a new line instead of running off the card; with
  // very large text the order number / payout takes a whole line.
  rowWrap:            { flexWrap: 'wrap' },
  fullLine:           { flexGrow: 0, flexBasis: '100%' },
  statsRow:           { flexDirection: 'row', marginHorizontal: 16, gap: 10, marginBottom: 16 },
  statCard:           { flex: 1, backgroundColor: '#1a1a1a', borderRadius: 14, padding: 14, alignItems: 'center' },
  statAmount:         { color: '#f59e0b', fontSize: 18, fontWeight: '800' },
  statLabel:          { color: '#9ca3af', fontSize: 11, marginTop: 4 },
  section:            { marginHorizontal: 16, marginBottom: 16 },
  sectionHeader:      { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  sectionTitle:       { color: '#fff', fontSize: 16, fontWeight: '700', flexShrink: 1, marginRight: 12 },
  sosBtn: { flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#dc2626', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 20 },
  sosBtnSent: { backgroundColor: '#16a34a' },
  sosBtnText: { color: '#fff', fontWeight: '800', fontSize: 12 },
  orderCard:          { backgroundColor: '#1a1a1a', borderRadius: 16, padding: 16, marginBottom: 12, gap: 10 },
  activeOrderCard:    { borderColor: '#3b82f6', borderWidth: 1 },
  orderNum:           { color: '#fff', fontWeight: '700', fontSize: 14, flex: 1 },
  addressRow:         { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  addressText:        { color: '#9ca3af', fontSize: 13, flex: 1 },
  payoutText:         { color: '#f59e0b', fontWeight: '700', fontSize: 15, flex: 1 },
  cashNote:           { color: '#6b7280', fontSize: 11, flexShrink: 1 },
  itemCount:          { color: '#6b7280', fontSize: 12 },
  statusBadge:        { borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 },
  statusText:         { color: '#fff', fontSize: 12, fontWeight: '600' },
  cashBadge:          { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#f59e0b', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  cashBadgeText:      { color: '#0a0a0a', fontSize: 11, fontWeight: '800' },
  returnBadge:        { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#3b82f6', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  returnBadgeText:    { color: '#fff', fontSize: 11, fontWeight: '800' },
  // MEDIUM-1 FIX: Navigation button
  actionRow:          { flexDirection: 'row', gap: 8, marginTop: 4 },
  navBtn:             { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: '#f59e0b', borderRadius: 12, padding: 14 },
  navBtnFlex:         { flex: 1 },
  navBtnText:         { color: '#0a0a0a', fontWeight: '800', fontSize: 15, flexShrink: 1, textAlign: 'center' },
  messageBtn:         { width: 48, alignItems: 'center', justifyContent: 'center', backgroundColor: '#1a1a1a', borderRadius: 12, borderWidth: 1, borderColor: '#f59e0b' },
  acceptBtn:          { backgroundColor: '#f59e0b', borderRadius: 12, padding: 14, alignItems: 'center' },
  acceptBtnText:      { color: '#0a0a0a', fontWeight: '800', fontSize: 15 },
  actionBtn:          { backgroundColor: '#3b82f6', borderRadius: 12, padding: 14, alignItems: 'center' },
  actionBtnText:      { color: '#fff', fontWeight: '800', fontSize: 15 },
  busyText:           { color: '#6b7280', fontSize: 12, textAlign: 'center', paddingVertical: 8 },
  alertCard:          { backgroundColor: '#1c1a0a', borderRadius: 12, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8, borderColor: '#f59e0b', borderWidth: 1 },
  alertText:          { flex: 1, color: '#fcd34d', fontSize: 13 },
  trustActions:       { flexDirection: 'row', gap: 8 },
  // Under the message, lined up with it (icon 16 + gap 10).
  trustActionsLine:   { flexBasis: '100%', paddingLeft: 26 },
  emptyCard:          { backgroundColor: '#1a1a1a', borderRadius: 16, padding: 32, alignItems: 'center', gap: 10 },
  emptyText:          { color: '#9ca3af', fontSize: 14, fontWeight: '500' },
  emptySubText:       { color: '#4b5563', fontSize: 12 },
  quickActions:       { flexDirection: 'row', marginHorizontal: 16, gap: 10 },
  quickBtn:           { flex: 1, backgroundColor: '#1a1a1a', borderRadius: 14, padding: 14, alignItems: 'center', gap: 6 },
  quickBtnText:       { color: '#9ca3af', fontSize: 11, fontWeight: '500' },
  proofPhotosRow:     { flexDirection: 'row', gap: 12, marginTop: 8 },
  proofPhotoBox:      { alignItems: 'center', gap: 4 },
  proofPhotoImg:      { width: 90, height: 90, borderRadius: 10, backgroundColor: '#1a1a1a' },
  proofPhotoLabel:    { color: '#9ca3af', fontSize: 10, fontWeight: '600' },
  otpContainer:       { marginTop: 8, backgroundColor: '#0d1e0d', borderRadius: 12, padding: 14, borderColor: '#10b981', borderWidth: 1, gap: 10 },
  otpTitle:           { color: '#10b981', fontWeight: '700', fontSize: 14 },
  otpSubtitle:        { color: '#6b7280', fontSize: 12 },
  otpInput:           { backgroundColor: '#1a1a1a', borderRadius: 10, borderColor: '#374151', borderWidth: 1, color: '#fff', fontSize: 20, letterSpacing: 6, padding: 14, textAlign: 'center' },
  otpBtnRow:          { flexDirection: 'row', gap: 8 },
  otpBtn:             { backgroundColor: '#f59e0b', borderRadius: 10, padding: 13, alignItems: 'center', justifyContent: 'center' },
  otpBtnText:         { color: '#0a0a0a', fontWeight: '700', fontSize: 14 },
  otpConfirmBtn:      { backgroundColor: '#10b981', borderRadius: 10, padding: 13, alignItems: 'center', justifyContent: 'center' },
  otpConfirmBtnText:  { color: '#fff', fontWeight: '700', fontSize: 14 },
});
