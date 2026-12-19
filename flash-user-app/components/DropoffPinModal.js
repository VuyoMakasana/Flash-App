/**
 * components/DropoffPinModal.js
 *
 * FI-278: the customer confirms the exact delivery point before an order is
 * placed (founder decisions D and E, 2026-12-18). A fixed pin sits in the
 * middle of the map; the customer moves the map until the pin is on their
 * door and taps "Deliver here". The confirmed point is what the server checks,
 * prices and sends the driver to.
 *
 * Same map setup as TrackingScreen: Apple Maps on iPhone, Google on Android
 * (react-native-maps is in the 1.1.0 native build).
 */
import React, { useState } from 'react';
import { Modal, View, Text, Pressable, StyleSheet, Platform } from 'react-native';
import MapView, { PROVIDER_GOOGLE } from 'react-native-maps';
import { Ionicons } from '@expo/vector-icons';

// About 400 m across: street level, so a house can be picked.
const DELTA = 0.004;

export const PIN_TEXT = {
  title: 'Check your delivery spot',
  fromAddress: 'We found this on the map. Move the map so the pin is exactly on your door.',
  fromLocation: 'This is where you are now. Move the map so the pin is exactly on your door.',
  confirm: 'Deliver here',
  cancel: 'Cancel',
};

export default function DropoffPinModal({ visible, initialPoint, ...rest }) {
  if (!visible || !initialPoint) return null;
  // Each request mounts a fresh sheet, so its pin starts from that request's
  // point. (Resetting state in an effect could land after the customer's first
  // map move and undo it.)
  return (
    <PinSheet
      key={`${initialPoint.latitude},${initialPoint.longitude}`}
      initialPoint={initialPoint}
      {...rest}
    />
  );
}

function PinSheet({ initialPoint, addressText, source, onConfirm, onCancel }) {
  const [center, setCenter] = useState(initialPoint);

  return (
    <Modal visible animationType="slide" onRequestClose={onCancel}>
      <View style={styles.container}>
        <View style={styles.header}>
          <Text style={styles.title} accessibilityRole="header">{PIN_TEXT.title}</Text>
          {!!addressText && <Text style={styles.address} numberOfLines={2}>{addressText}</Text>}
          <Text style={styles.help}>
            {source === 'location' ? PIN_TEXT.fromLocation : PIN_TEXT.fromAddress}
          </Text>
        </View>

        <View style={styles.mapWrap}>
          <MapView
            testID="dropoff-map"
            style={StyleSheet.absoluteFill}
            provider={Platform.OS === 'android' ? PROVIDER_GOOGLE : undefined}
            initialRegion={{
              latitude: initialPoint.latitude,
              longitude: initialPoint.longitude,
              latitudeDelta: DELTA,
              longitudeDelta: DELTA,
            }}
            onRegionChangeComplete={(region) => {
              if (region && Number.isFinite(region.latitude) && Number.isFinite(region.longitude)) {
                setCenter({ latitude: region.latitude, longitude: region.longitude });
              }
            }}
          />
          {/* The pin is drawn over the map's centre; the map moves under it. */}
          <View pointerEvents="none" style={styles.pinWrap}>
            <Ionicons name="location" size={44} color="#111827" />
          </View>
        </View>

        <View style={styles.footer}>
          <Pressable
            style={styles.confirm}
            accessibilityRole="button"
            onPress={() => onConfirm(center || initialPoint)}
          >
            <Text style={styles.confirmText}>{PIN_TEXT.confirm}</Text>
          </Pressable>
          <Pressable style={styles.cancel} accessibilityRole="button" onPress={onCancel}>
            <Text style={styles.cancelText}>{PIN_TEXT.cancel}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  header: { paddingTop: 60, paddingHorizontal: 20, paddingBottom: 12 },
  title: { fontSize: 20, fontWeight: '800', color: '#111827' },
  address: { marginTop: 6, fontSize: 15, fontWeight: '600', color: '#111827' },
  help: { marginTop: 6, fontSize: 14, color: '#4b5563' },
  mapWrap: { flex: 1 },
  // Ionicons' location glyph has its point at the bottom centre, so it is
  // lifted by half its height to sit on the map's centre.
  pinWrap: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    alignItems: 'center', justifyContent: 'center', paddingBottom: 44,
  },
  footer: { padding: 20, paddingBottom: 36, gap: 10 },
  confirm: { backgroundColor: '#0a0a0a', borderRadius: 14, paddingVertical: 16, alignItems: 'center' },
  confirmText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  cancel: { paddingVertical: 12, alignItems: 'center' },
  cancelText: { color: '#111827', fontSize: 15, fontWeight: '600' },
});
