import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  View, Text, StyleSheet, Pressable, ActivityIndicator,
  Platform, Linking, Animated, Image, Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useRoute, useFocusEffect, useIsFocused } from '@react-navigation/native';
import * as Location from 'expo-location';
import api from '../services/api';
import { openLiveSocket } from '../services/liveSocket';
import { showingLive, LIVE } from '../services/notifications';
import analytics from '../services/analytics';
import { isConnectionError, CONNECTION_MESSAGE } from '../services/networkError';
import Skeleton from '../components/Skeleton';
import MapView, { Marker, PROVIDER_GOOGLE } from 'react-native-maps';

// FIX 4: Align tracking labels with backend state machine values
// NOTE: these two maps also define `statuses` (Object.keys(STATUS_LABELS)),
// the ordered sequence rendered as progress steps below — 'cancelled' is
// deliberately NOT in here, since it's a terminal alternate state, not a
// step in the linear happy path. It's handled as a special case in the
// status-pill fallback and the steps-list render instead (see orderStatus
// === 'cancelled' below), so a cancellation racing in via socket update
// while this screen is open shows a clear cancelled state rather than the
// raw backend enum string or a corrupted step sequence.
const STATUS_LABELS = {
  paid:                 'Finding your driver...',
  driver_assigned:      'Driver assigned',
  driver_arrived_store: 'Driver is at the store',
  picked_up:            'Order picked up',
  in_transit:           'On the way to you',
  delivered:            'Delivered!',
  completed:            'Delivered!',
};

const STATUS_COLORS = {
  paid:                 '#f59e0b',
  driver_assigned:      '#3b82f6',
  driver_arrived_store: '#8b5cf6',
  picked_up:            '#f97316',
  in_transit:           '#8b5cf6',
  delivered:            '#10b981',
  completed:            '#16a34a',
};

// Critical-flow/edge-case audit §2.2 — a driver's location ping used to
// only ever move the map marker; the real timestamp the backend already
// sends (both here, via the socket event, and from the initial REST
// hydration via driver_location_updated_at) was discarded. If a driver's
// phone died mid-delivery, this screen kept showing their last real
// position looking exactly as "live" as a fresh one, with zero indication
// anything was wrong. These statuses are the ones where a driver location
// genuinely exists and matters — not 'paid' (no driver yet) or the
// completed/cancelled terminal states.
const ACTIVE_DELIVERY_STATUSES = ['driver_assigned', 'driver_arrived_store', 'picked_up', 'in_transit'];
const CONNECTION_LOST_THRESHOLD_MINUTES = 5;
// FI-359: the statuses in which an admin really is alerted about a silent
// driver. The backend's `flag-driver-connection-lost` cron
// (`server.js:684-695`) selects `o.status IN ('picked_up', 'in_transit')`
// only, after `DRIVER_SILENT_MINUTES = 25` of silence
// (`services/driverAvailability.js:20`), and runs every 10 minutes — so the
// alert lands 25-35 minutes in, and in `driver_assigned` /
// `driver_arrived_store` it never lands at all. The banner below used to
// tell the customer "Flash support has been notified" after 5 minutes in
// every one of these four statuses, which was untrue in all of them.
const ADMIN_ALERTED_STATUSES = ['picked_up', 'in_transit'];
// FI-023: while the live connection is down, how often the order is re-read.
const FALLBACK_POLL_MS = 30 * 1000;

export default function TrackingScreen() {
  const route = useRoute();
  const navigation = useNavigation();
  const { orderId, isCashDelivery } = route.params || {};

  const [orderStatus, setOrderStatus]       = useState('paid');
  const [driver, setDriver]                 = useState(null);
  const [driverLocation, setDriverLocation] = useState(null);
  const [loading, setLoading]               = useState(true);
  // True until the first order fetch answers: the driver card area shows a
  // placeholder of the card instead of "Finding a driver nearby...".
  const [orderLoading, setOrderLoading]     = useState(!!orderId);
  const [socketConnected, setSocketConnected] = useState(false);
  // Critical-flow/edge-case audit §2.2 — real freshness tracking for the
  // driver's location, not just the marker position.
  const [lastLocationUpdate, setLastLocationUpdate] = useState(null);
  const [nowTick, setNowTick] = useState(Date.now());
  // §2.3 audit — a persistent, continuously-updated ETA, distinct from the
  // one-time milestone toasts below (which only fire at four fixed
  // thresholds and then disappear). Comes from the same driver_location
  // event as the map marker position, so it updates on every ping.
  const [eta, setEta] = useState(null);
  // Arrival notification banner
  const [arrivalBanner, setArrivalBanner]   = useState(null);
  const [shownMilestones, setShownMilestones] = useState(new Set());
  // Cash reminder banner
  const [cashReminder, setCashReminder]     = useState(false);
  const [sosSending, setSosSending]         = useState(false);
  const [sosSent, setSosSent]               = useState(false);
  const bannerOpacity = useRef(new Animated.Value(0)).current;

  const socketRef = useRef(null);
  const isFocused = useIsFocused();

  // G6: while this screen is in front and live, order updates appear here,
  // so the same update doesn't also pop up as a banner.
  useEffect(() => {
    if (!orderId || !socketConnected || !isFocused) return undefined;
    return showingLive(LIVE.tracking(orderId));
  }, [orderId, socketConnected, isFocused]);
  const mapRef    = useRef(null);
  // Guards analytics.orderCompleted() to fire at most once per screen
  // session — a plain ref rather than inside a setState updater, since
  // updater functions must stay pure (React may invoke them more than once
  // in development) and firing an analytics event is a real side effect.
  const completedTrackedRef = useRef(false);

  useFocusEffect(useCallback(() => { analytics.screenViewed('Tracking'); }, []));

  // ── Show arrival banner with auto-dismiss ──────────────────────────────────
  const showBanner = useCallback((msg) => {
    setArrivalBanner(msg);
    bannerOpacity.setValue(0);
    Animated.sequence([
      Animated.timing(bannerOpacity, { toValue: 1, duration: 300, useNativeDriver: true }),
      Animated.delay(4000),
      Animated.timing(bannerOpacity, { toValue: 0, duration: 400, useNativeDriver: true }),
    ]).start(() => setArrivalBanner(null));
  }, [bannerOpacity]);

  // ── Dial button — opens phone dialler ──────────────────────────────────────
  // Calls the actual assigned driver's real number (already returned by the
  // backend as driver.phone, required at driver registration). Falls back to
  // the support line only in the unlikely case it's ever missing — matches
  // the earlier fix's intent (reaching nothing was worse than reaching support).
  const handleCall = () => {
    const number = driver?.phone || '+27730849837';
    Linking.openURL(`tel:${number}`).catch(() => {});
  };

  // ── Message button ────────────────────────────────────────────────────────
  const handleMessage = () => {
    navigation.navigate('Chat', { orderId });
  };

  // ── SOS / safety button ───────────────────────────────────────────────────
  // One tap, fires immediately — a safety feature needs to work under
  // stress, not make someone confirm a dialog first. Location is
  // best-effort: a missing/denied permission must never block the alert
  // itself from going through, since getting help matters more than having
  // an exact coordinate attached.
  const handleSOS = async () => {
    if (sosSending || sosSent) return;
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
      await api.sos.trigger(orderId, lat, lng);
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

  useEffect(() => {
    if (!orderId) return;
    let closed = false;

    // The order as the server has it: status, driver and driver position.
    // Used on opening and by the fallback poller below.
    const applyOrder = (order) => {
      setOrderStatus(order.status || 'paid');
      if (order.driver_name) {
        setDriver({
          name: order.driver_name,
          vehicle: order.driver_vehicle,
          plate: order.driver_plate,
          phone: order.driver_phone,
          rating: order.driver_rating,
          photo: order.driver_photo,
          total_deliveries: order.driver_total_deliveries || 0,
          verified: order.driver_verification_status === 'approved',
        });
      }
      if (order.driver_lat && order.driver_lng) {
        setDriverLocation({ lat: order.driver_lat, lng: order.driver_lng });
      }
      if (order.driver_location_updated_at) {
        setLastLocationUpdate(new Date(order.driver_location_updated_at));
      }
    };

    const hydrateOrder = async () => {
      try {
        const data = await api.orders.getOrder(orderId);
        if (!data?.order || closed) return;
        applyOrder(data.order);
      } catch (_) {
        // Socket fallback will still keep tracking live updates.
      } finally {
        setOrderLoading(false);
      }
    };

    hydrateOrder();

    // G-C (G4): the live connection always uses the current token and comes
    // back after the server ends it (services/liveSocket.js).
    const live = openLiveSocket();
    const { socket } = live;
    socketRef.current = socket;

    // FI-023: ONE fallback poller while the connection is down, stopped when
    // it comes back and when the screen closes. Before, every failed
    // connection attempt started another 10 s poller that was never
    // stopped (they piled up, outlived the screen and used up the API's
    // per-IP limit), and the poll never moved the driver on the map. Every
    // 30 s, one request: the order, its status and the driver's position.
    let poller = null;
    let hasConnected = false;
    const pollOnce = async () => {
      live.reconnectIfIdle();
      try {
        const data = await api.orders.getOrder(orderId);
        const order = data?.order;
        if (!order || closed) return;
        if (order.status === 'completed' && !completedTrackedRef.current) {
          completedTrackedRef.current = true;
          analytics.orderCompleted({ orderId, orderValue: order.total });
        }
        applyOrder(order);
      } catch (_) {}
    };
    const startPolling = () => {
      setLoading(false);
      if (poller || closed) return;
      poller = setInterval(pollOnce, FALLBACK_POLL_MS);
    };
    const stopPolling = () => {
      if (poller) { clearInterval(poller); poller = null; }
    };

    socket.on('connect', () => {
      stopPolling();
      setSocketConnected(true);
      socket.emit('track_order', { orderId });
      setLoading(false);
      // Back after a gap: catch up on anything missed meanwhile.
      if (hasConnected) pollOnce();
      hasConnected = true;
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
      startPolling();
    });
    socket.on('connect_error', startPolling);

    // Live driver location → update map marker
    socket.on('driver_location', (data) => {
      if (data.driverId) {
        setDriverLocation({ lat: data.lat, lng: data.lng });
        if (data.timestamp) setLastLocationUpdate(new Date(data.timestamp));
        setEta(data.eta || null);
        if (mapRef.current) {
          mapRef.current.animateToRegion({
            latitude:      parseFloat(data.lat),
            longitude:     parseFloat(data.lng),
            latitudeDelta:  0.012,
            longitudeDelta: 0.012,
          }, 600);
        }
      }
    });

    // Order status changed
    socket.on('order_update', (data) => {
      if (data.orderId !== orderId) return;
      if (data.status === 'completed' && !completedTrackedRef.current) {
        completedTrackedRef.current = true;
        // order_value/time_to_deliver_minutes not available here — this
        // event only carries { orderId, status }, and fetching the full
        // order purely for analytics is out of scope for this pass (see
        // analytics.js's orderCompleted comment).
        analytics.orderCompleted({ orderId });
      }
      setOrderStatus(data.status);
    });

    // ── Arrival milestones from backend (Part 2) ─────────────────────────
    socket.on('arrival_update', (data) => {
      if (data.orderId !== orderId) return;
      // Deduplicate milestones within the session.
      setShownMilestones(prev => {
        if (prev.has(data.milestone)) return prev;
        const next = new Set(prev);
        next.add(data.milestone);
        showBanner(data.message);
        return next;
      });
    });

    // ── Cash reminder (Part 2) ────────────────────────────────────────────
    socket.on('cash_reminder', (data) => {
      if (data.orderId === orderId) setCashReminder(true);
    });

    return () => {
      closed = true;
      stopPolling();
      socket.emit('stop_tracking', { orderId });
      live.close();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [orderId, showBanner]);

  // Re-render every 15s purely so "last updated Xm ago" and the
  // connection-lost state stay current even when no new location event
  // arrives — the whole point of this check is detecting the *absence* of
  // events, which nothing else here would ever trigger a re-render for.
  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);

  const isCancelled = orderStatus === 'cancelled';
  const statusColor = isCancelled ? '#ef4444' : (STATUS_COLORS[orderStatus] || '#6b7280');
  const statusLabel = isCancelled ? 'Order cancelled' : (STATUS_LABELS[orderStatus] || orderStatus);
  const isCompleted = orderStatus === 'completed' || orderStatus === 'delivered';
  const statuses    = Object.keys(STATUS_LABELS);

  // Critical-flow/edge-case audit §2.2 — derived from lastLocationUpdate +
  // nowTick (not just "did an event ever arrive"), so this correctly
  // reflects the passage of time even with zero new events.
  const minutesSinceLocationUpdate = lastLocationUpdate
    ? Math.floor((nowTick - lastLocationUpdate.getTime()) / 60000)
    : null;
  const isActiveDeliveryStage = ACTIVE_DELIVERY_STATUSES.includes(orderStatus);
  const driverConnectionLost = isActiveDeliveryStage
    && minutesSinceLocationUpdate !== null
    && minutesSinceLocationUpdate >= CONNECTION_LOST_THRESHOLD_MINUTES;
  // FI-359: whether an admin alert for this silence will actually happen.
  const adminWillBeAlerted = ADMIN_ALERTED_STATUSES.includes(orderStatus);

  const defaultRegion = {
    latitude:      -33.9249,  // Port Elizabeth default
    longitude:      25.5858,
    latitudeDelta:  0.05,
    longitudeDelta: 0.05,
  };

  return (
    <View style={styles.container}>

      {/* ── MAP ─────────────────────────────────────────────────────────────── */}
      <View style={styles.mapContainer}>
        {Platform.OS !== 'web' ? (
          <MapView
            ref={mapRef}
            style={StyleSheet.absoluteFillObject}
            // PR E (#104): Google Maps on Android, Apple Maps on iOS. On iOS,
            // PROVIDER_GOOGLE only works if the Google Maps SDK was built in
            // (GOOGLE_MAPS_API_KEY set in EAS at build time); Apple Maps
            // needs no key, so the iOS tracking map can't break on it.
            provider={Platform.OS === 'android' ? PROVIDER_GOOGLE : undefined}
            initialRegion={defaultRegion}
            showsUserLocation
            showsMyLocationButton={false}
          >
            {driverLocation && (
              <Marker
                coordinate={{
                  latitude:  parseFloat(driverLocation.lat),
                  longitude: parseFloat(driverLocation.lng),
                }}
                title="Your Flash Driver"
                description={driver?.name || 'Driver'}
              >
                <View style={styles.driverMarker}>
                  <Ionicons name="bicycle" size={18} color="#fff" />
                </View>
              </Marker>
            )}
          </MapView>
        ) : (
          <View style={styles.mapPlaceholder}>
            <Ionicons name="map-outline" size={48} color="#6b7280" />
            <Text style={styles.mapPlaceholderText}>Map view on mobile</Text>
          </View>
        )}

        {/* Live indicator — critical-flow/edge-case audit §2.2: a stale
             driver location is a more important signal than "my own socket
             happens to be connected," so it takes priority over the plain
             Live/Connecting states rather than sitting silently underneath
             a badge that still says everything's fine. */}
        <View style={[
          styles.liveBadge,
          { backgroundColor: driverConnectionLost ? '#dc2626' : (socketConnected ? '#16a34a' : '#f59e0b') },
        ]}>
          <View style={styles.liveDot} />
          <Text style={styles.liveText}>
            {driverConnectionLost ? 'Connection lost' : (socketConnected ? 'Live' : 'Connecting...')}
          </Text>
        </View>

        {/* ── SOS button — one tap, fires immediately, always visible during
             an active delivery. Kept simple on purpose: a safety feature
             needs to work reliably under stress, not be feature-rich. ── */}
        {!isCancelled && (
          <Pressable
            style={[styles.sosBtn, sosSent && styles.sosBtnSent]}
            onPress={handleSOS}
            disabled={sosSending || sosSent}
          >
            {sosSending ? (
              <ActivityIndicator color="#fff" size="small" />
            ) : (
              <>
                <Ionicons name={sosSent ? 'checkmark-circle' : 'alert-circle'} size={16} color="#fff" />
                <Text style={styles.sosBtnText}>{sosSent ? 'Help Notified' : 'SOS'}</Text>
              </>
            )}
          </Pressable>
        )}

        {/* ── Arrival banner (Part 2) ────────────────────────────────────── */}
        {arrivalBanner && (
          <Animated.View style={[styles.arrivalBanner, { opacity: bannerOpacity }]}>
            <Ionicons name="location" size={16} color="#fff" />
            <Text style={styles.arrivalText}>{arrivalBanner}</Text>
          </Animated.View>
        )}
      </View>

      {/* ── PANEL ─────────────────────────────────────────────────────────── */}
      <View style={styles.panel}>

        {/* ── Cash reminder banner (Part 2) ─────────────────────────────── */}
        {!isCancelled && (isCashDelivery || cashReminder) && (
          <View style={styles.cashBanner}>
            <Ionicons name="cash-outline" size={18} color="#0a0a0a" />
            <Text style={styles.cashBannerText}>
              Please make sure that you have enough cash
            </Text>
          </View>
        )}

        {/* Status pill */}
        <View style={[styles.statusPill, { backgroundColor: statusColor }]}>
          <Ionicons name="flash" size={14} color="#fff" />
          <Text style={styles.statusPillText}>{statusLabel}</Text>
        </View>

        {/* Driver card with photo, name, rating + call/message buttons —
            customers previously only saw a moving map marker plus a generic
            person-icon placeholder; the backend already returned a photo
            URL (driver_photo) that nothing here ever read. */}
        {driver ? (
          <View style={styles.driverCard}>
            {driver.photo ? (
              <Image source={{ uri: driver.photo }} style={styles.driverAvatarImg} />
            ) : (
              <View style={styles.driverAvatar}>
                <Ionicons name="person" size={24} color="#fff" />
              </View>
            )}
            <View style={{ flex: 1 }}>
              <View style={styles.driverNameRow}>
                <Text style={styles.driverName}>{driver.name}</Text>
                {driver.verified && (
                  <View style={styles.verifiedBadge}>
                    <Ionicons name="checkmark-circle" size={13} color="#10b981" />
                    <Text style={styles.verifiedBadgeText}>Verified</Text>
                  </View>
                )}
              </View>
              {/* §2.3 audit — a persistent ETA the customer can check any
                  time, not just the one-off milestone toasts (which fire
                  once at four fixed thresholds and then vanish). Hidden
                  once the driver's connection looks lost — a stale ping's
                  distance/ETA would otherwise be shown as if it were
                  current, which is worse than showing nothing. */}
              {eta && !driverConnectionLost && (
                <View style={styles.etaRow}>
                  <Ionicons name="time-outline" size={13} color="#0a0a0a" />
                  <Text style={styles.etaText}>
                    {eta.estimatedMins <= 1 ? 'Arriving now' : `${eta.estimatedMins} min away`}
                    {'  •  '}{eta.distanceKm < 1 ? `${Math.round(eta.distanceKm * 1000)}m` : `${eta.distanceKm}km`}
                  </Text>
                </View>
              )}
              <View style={styles.driverMetaRow}>
                <Text style={styles.driverMeta}>
                  {driver.vehicle}{driver.plate ? ` (${driver.plate})` : ''}  •  {parseFloat(driver.rating || 5).toFixed(1)}
                </Text>
                <Ionicons name="star" size={12} color="#f59e0b" style={{ marginHorizontal: 2 }} />
                <Text style={styles.driverMeta}>  •  {driver.total_deliveries || 0} trips</Text>
              </View>
              {/* Critical-flow/edge-case audit §2.2 — real freshness, not
                  just a moving dot. Shown whenever there's a real reading,
                  not only once it's stale, so "0m ago" is itself a visible,
                  reassuring signal during normal operation. */}
              {isActiveDeliveryStage && minutesSinceLocationUpdate !== null && (
                <Text style={[styles.locationFreshness, driverConnectionLost && styles.locationFreshnessStale]}>
                  {minutesSinceLocationUpdate < 1 ? 'Location updated moments ago' : `Location last updated ${minutesSinceLocationUpdate}m ago`}
                </Text>
              )}
            </View>
            {/* ── Part 2: Call button (masked dialler) ─────────────────── */}
            <Pressable style={styles.iconActionBtn} onPress={handleCall}>
              <Ionicons name="call" size={18} color="#0a0a0a" />
            </Pressable>
            {/* ── Part 2: Message button ────────────────────────────────── */}
            <Pressable style={[styles.iconActionBtn, { backgroundColor: '#0a0a0a' }]} onPress={handleMessage}>
              <Ionicons name="chatbubble-ellipses" size={16} color="#fff" />
            </Pressable>
          </View>
        ) : orderLoading ? (
          <View style={styles.driverCard} testID="driver-card-skeleton">
            <Skeleton width={46} height={46} radius={14} />
            <View style={{ flex: 1, gap: 6 }}>
              <Skeleton width="55%" height={16} radius={6} />
              <Skeleton width="75%" height={13} radius={6} />
            </View>
            <Skeleton width={40} height={40} radius={12} />
            <Skeleton width={40} height={40} radius={12} />
          </View>
        ) : loading ? (
          <View style={styles.waitingCard}>
            <ActivityIndicator color="#0a0a0a" size="small" />
            <Text style={styles.waitingText}>Finding a driver nearby...</Text>
          </View>
        ) : null}

        {/* Critical-flow/edge-case audit §2.2 — an unmissable state, not a
            silent stale pin, for exactly the scenario this section asked
            about: the driver's phone dies or loses connectivity mid-
            delivery. Deliberately doesn't say anything alarmist about the
            order itself — the item is still with the driver.

            FI-359: this used to end "Flash support has been notified", which
            was not true. The customer sees this banner after 5 minutes; the
            admin is only alerted after 25 minutes of silence, by a cron that
            runs every 10 minutes, and only while the order is picked_up or
            in_transit. So the promise is now made only where it is kept —
            see ADMIN_ALERTED_STATUSES above. */}
        {driverConnectionLost && (
          <View style={styles.connectionLostBanner}>
            <Ionicons name="cloud-offline-outline" size={18} color="#991b1b" />
            <Text style={styles.connectionLostText}>
              We haven't heard from your driver's app in {minutesSinceLocationUpdate} minutes. The map position below may be out of date{adminWillBeAlerted ? ' — if it doesn\u2019t come back soon, Flash support is alerted automatically.' : '.'}
            </Text>
          </View>
        )}

        {/* Progress steps — hidden for cancelled orders, where a linear
            "which step are we on" sequence doesn't apply; the status pill
            above already reads "Order cancelled" in that case. */}
        {!isCancelled && (
          <View style={styles.steps}>
            {statuses.map((key, idx) => {
              const currentIdx = statuses.indexOf(orderStatus);
              const done = idx <= currentIdx;
              return (
                <View key={key} style={styles.stepRow}>
                  <View style={[styles.stepDot, done && { backgroundColor: statusColor }]} />
                  <Text style={[styles.stepLabel, done && styles.stepLabelDone]}>
                    {STATUS_LABELS[key]}
                  </Text>
                  {done && <Ionicons name="checkmark-circle" size={16} color={statusColor} />}
                </View>
              );
            })}
          </View>
        )}

        {isCompleted && (
          <View style={styles.completedBanner}>
            <Ionicons name="checkmark-circle" size={20} color="#16a34a" />
            <Text style={styles.completedText}>Your order has been delivered! Enjoy.</Text>
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container:          { flex: 1, backgroundColor: '#f7f7f7' },
  mapContainer:       { flex: 1, backgroundColor: '#e5e7eb' },
  mapPlaceholder:     { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
  mapPlaceholderText: { color: '#9ca3af', fontWeight: '600' },
  driverMarker: {
    backgroundColor: '#0a0a0a', borderRadius: 20, padding: 8,
    borderWidth: 2, borderColor: '#fff',
  },
  liveBadge: {
    position: 'absolute', top: 12, right: 12, maxWidth: '45%',
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 20,
  },
  liveDot:  { width: 6, height: 6, borderRadius: 3, backgroundColor: '#fff' },
  liveText: { color: '#fff', fontWeight: '700', fontSize: 12, flexShrink: 1 },
  sosBtn: {
    position: 'absolute', top: 12, left: 12, maxWidth: '45%',
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: 20,
    backgroundColor: '#dc2626',
  },
  sosBtnSent: { backgroundColor: '#16a34a' },
  sosBtnText: { color: '#fff', fontWeight: '800', fontSize: 12, flexShrink: 1 },
  arrivalBanner: {
    position: 'absolute', bottom: 16, left: 16, right: 16,
    backgroundColor: '#1a1a1a', borderRadius: 14,
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingHorizontal: 16, paddingVertical: 12,
    shadowColor: '#000', shadowOpacity: 0.3, shadowRadius: 12, elevation: 8,
  },
  arrivalText: { color: '#fff', fontWeight: '700', fontSize: 14, flex: 1 },
  panel: {
    backgroundColor: '#fff', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    padding: 20, gap: 14,
    shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 20, elevation: 10,
  },
  cashBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#fef9c3', borderRadius: 12,
    paddingHorizontal: 14, paddingVertical: 10,
    borderWidth: 1, borderColor: '#fde047',
  },
  cashBannerText: { color: '#0a0a0a', fontWeight: '600', fontSize: 13, flex: 1 },
  statusPill: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    alignSelf: 'flex-start', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20,
  },
  statusPillText: { color: '#fff', fontWeight: '800', flexShrink: 1 },
  driverCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: '#f9fafb', borderRadius: 16, padding: 14,
  },
  driverAvatar: {
    width: 46, height: 46, borderRadius: 14,
    backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center',
  },
  driverAvatarImg: {
    width: 46, height: 46, borderRadius: 14, backgroundColor: '#e5e7eb',
  },
  driverNameRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  driverName:    { fontWeight: '800', color: '#111827', flexShrink: 1 },
  driverMeta:    { color: '#6b7280', fontSize: 12, marginTop: 2 },
  driverMetaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', marginTop: 2 },
  etaRow:        { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 3 },
  etaText:       { color: '#0a0a0a', fontSize: 13, fontWeight: '700', flexShrink: 1 },
  locationFreshness:      { color: '#9ca3af', fontSize: 11, marginTop: 3 },
  locationFreshnessStale: { color: '#dc2626', fontWeight: '700' },
  connectionLostBanner: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 10,
    backgroundColor: '#fef2f2', borderRadius: 12,
    paddingHorizontal: 14, paddingVertical: 10,
    borderWidth: 1, borderColor: '#fecaca',
  },
  connectionLostText: { color: '#991b1b', fontWeight: '600', fontSize: 12.5, flex: 1, lineHeight: 17 },
  verifiedBadge: { flexDirection: 'row', alignItems: 'center', gap: 2, backgroundColor: '#ecfdf5', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 8 },
  verifiedBadgeText: { color: '#10b981', fontSize: 10, fontWeight: '700' },
  iconActionBtn: {
    width: 40, height: 40, borderRadius: 12,
    backgroundColor: '#f3f4f6', alignItems: 'center', justifyContent: 'center',
  },
  waitingCard: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#f9fafb', borderRadius: 16, padding: 14,
  },
  waitingText:    { color: '#6b7280', fontWeight: '600', flexShrink: 1 },
  steps:          { gap: 10 },
  stepRow:        { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepDot:        { width: 10, height: 10, borderRadius: 5, backgroundColor: '#e5e7eb' },
  stepLabel:      { flex: 1, color: '#9ca3af', fontWeight: '600' },
  stepLabelDone:  { color: '#111827' },
  completedBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#dcfce7', borderRadius: 14, padding: 14,
  },
  completedText: { color: '#15803d', fontWeight: '700', flex: 1 },
});
