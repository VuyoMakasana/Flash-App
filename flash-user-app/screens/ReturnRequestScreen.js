import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  View, Text, ScrollView, Pressable, TextInput, StyleSheet, Image,
  Alert, ActivityIndicator, KeyboardAvoidingView, Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { useNavigation, useRoute } from '@react-navigation/native';
import { useFlash } from '../context/FlashContext';
import api from '../services/api';
import { alertActionFailed, friendlyMessage } from '../services/networkError';
import {
  RETURN_TYPE_LABELS, RESOLUTION_LABELS, selectedSubtotal, quoteReturn,
} from '../services/returnQuote';

// PR G2 (#108): a return under the Terms, Part B.
//   1. why (change of mind within 7 days; faulty up to 6 months; wrong /
//      damaged ideally within 48 hours, later reports flagged, never refused);
//   2. which items (B3: underwear, lingerie and earrings can't be returned for
//      a change of mind);
//   3. what the customer wants (refund, replacement or repair);
//   4. photos (required for wrong / damaged / faulty);
//   5. for a change of mind, the B2 conditions;
//   6. the collection fee and the expected refund, shown before confirming.
// Everything comes from GET /returns/:orderId/options; the server checks it
// all again and its refund amount is the one that counts.

const TYPE_HINTS = {
  change_of_mind: 'Within 7 days of delivery. A collection fee applies; the delivery fee isn’t refunded.',
  wrong_item: 'Not what you ordered. Photos needed. No fee. Best reported within 48 hours of delivery.',
  damaged: 'Damaged when it arrived. Photos needed. No fee. Best reported within 48 hours of delivery.',
  faulty: 'A fault that appeared within 6 months. Photos needed. No fee.',
};

const formatDate = (d) => {
  if (!d) return '';
  try {
    return new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch (_) {
    return '';
  }
};
const rand = (n) => `R${(Number(n) || 0).toFixed(2)}`;

export default function ReturnRequestScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const { order } = route.params || {};
  const { requestReturn } = useFlash();

  const [options, setOptions] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [type, setType] = useState(null);
  const [resolution, setResolution] = useState(null);
  const [selected, setSelected] = useState({}); // order_item_id -> quantity
  const [photos, setPhotos] = useState([]); // [{ uri, mimeType, file (web only) }]
  const [conditionsConfirmed, setConditionsConfirmed] = useState(false);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    if (!order?.id) return;
    setLoadError(null);
    try {
      setOptions(await api.returns.getOptions(order.id));
    } catch (e) {
      if (e.message === 'SESSION_EXPIRED') return;
      setLoadError(friendlyMessage(e, 'Could not load the return options.'));
    }
  }, [order?.id]);
  useEffect(() => { load(); }, [load]);

  const typeInfo = type && options ? options.types[type] : null;
  const items = options?.items || [];
  const isChangeOfMind = type === 'change_of_mind';
  const maxPhotos = options?.maxPhotos || 5;

  const chooseType = (t) => {
    setType(t);
    const choices = options.types[t].resolutions;
    setResolution(choices.length === 1 ? choices[0] : null);
    if (t === 'change_of_mind') {
      // Items excluded for a change of mind (B3) can't stay selected.
      setSelected((prev) => {
        const next = { ...prev };
        for (const it of items) if (it.changeOfMindExcluded) delete next[it.order_item_id];
        return next;
      });
    }
  };

  const toggleItem = (item) => {
    setSelected((prev) => {
      const next = { ...prev };
      if (next[item.order_item_id]) delete next[item.order_item_id];
      else next[item.order_item_id] = 1;
      return next;
    });
  };
  const changeQty = (item, delta) => {
    setSelected((prev) => {
      const current = prev[item.order_item_id] || 0;
      return { ...prev, [item.order_item_id]: Math.min(item.quantity, Math.max(1, current + delta)) };
    });
  };

  const addPhotos = async (source) => {
    const remaining = maxPhotos - photos.length;
    if (remaining <= 0) return;
    try {
      let result;
      // quality < 1 makes the picker re-encode, so photos arrive as JPG (or
      // PNG); on iOS "compatible" also turns HEIC library photos into JPEG.
      // The server only accepts real JPG / PNG bytes.
      const common = { mediaTypes: ['images'], quality: 0.6, exif: false };
      if (source === 'camera') {
        const { status } = await ImagePicker.requestCameraPermissionsAsync();
        if (status !== 'granted') {
          Alert.alert('Camera access needed', 'Allow camera access in Settings to photograph the item, or choose a photo instead.');
          return;
        }
        result = await ImagePicker.launchCameraAsync(common);
      } else {
        result = await ImagePicker.launchImageLibraryAsync({
          ...common,
          allowsMultipleSelection: remaining > 1,
          selectionLimit: remaining,
          preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
        });
      }
      if (result.canceled || !result.assets?.length) return;
      const picked = result.assets.slice(0, remaining).map((a) => ({ uri: a.uri, mimeType: a.mimeType, file: a.file }));
      setPhotos((prev) => [...prev, ...picked].slice(0, maxPhotos));
    } catch (e) {
      alertActionFailed(e, 'Could not add the photo', 'Please try again.');
    }
  };
  const removePhoto = (uri) => setPhotos((prev) => prev.filter((p) => p.uri !== uri));

  const { selectedCount, itemsSubtotal } = useMemo(() => ({
    selectedCount: Object.values(selected).reduce((s, q) => s + (Number(q) || 0), 0),
    itemsSubtotal: selectedSubtotal(items, selected),
  }), [selected, items]);

  const quote = useMemo(() => (typeInfo ? quoteReturn({
    type, resolution, itemsSubtotal,
    deliveryFee: options.deliveryFee,
    collectionFee: typeInfo.collectionFee,
  }) : null), [typeInfo, type, resolution, itemsSubtotal, options]);

  // What's still missing, in the order the screen asks for it.
  const missing = (() => {
    if (!typeInfo) return 'Choose why you’re returning the item.';
    if (!typeInfo.allowed) return typeInfo.reason || 'This reason isn’t available for this order.';
    if (selectedCount === 0) return 'Select at least one item.';
    if (!resolution) return 'Choose what you’d like.';
    if (typeInfo.photosRequired && photos.length === 0) return 'Add at least one clear photo of the item.';
    if (isChangeOfMind && !conditionsConfirmed) return 'Confirm the condition of the items.';
    if (isChangeOfMind && itemsSubtotal <= quote.collectionFee) {
      return `The items must total more than the ${rand(quote.collectionFee)} collection fee.`;
    }
    return null;
  })();
  const canSubmit = !missing && !submitting;

  const submit = async () => {
    setSubmitting(true);
    try {
      const ret = await requestReturn(order.id, {
        returnType: type,
        resolution,
        items: Object.entries(selected)
          .filter(([, q]) => q > 0)
          .map(([order_item_id, quantity_returned]) => ({ order_item_id, quantity_returned })),
        reason: reason.trim() || null,
        conditionsConfirmed: isChangeOfMind ? conditionsConfirmed : false,
        photos: typeInfo.photosRequired ? photos : [],
      });
      const amount = Number(ret?.refund_amount);
      const outcome = resolution === 'refund'
        ? `If it’s approved after inspection, ${rand(amount)} will be refunded to your card.`
        : `If it’s approved after inspection, we’ll arrange your ${RESOLUTION_LABELS[resolution].toLowerCase()}.`;
      const late = ret?.reportedLate
        ? '\n\nWe ask for wrong or damaged items to be reported within 48 hours of delivery. We’ll still review it.'
        : '';
      Alert.alert(
        'Return requested',
        `We’ll arrange collection, then inspect the item. ${outcome}${late}`,
        [{ text: 'OK', onPress: () => navigation.goBack() }],
      );
    } catch (e) {
      if (e.message === 'SESSION_EXPIRED') return;
      alertActionFailed(e, 'Could not request the return', 'Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  // B5 step 3: the customer sees the fee and the amount, and confirms.
  const confirm = () => {
    const lines = [`Items: ${rand(itemsSubtotal)}`];
    if (isChangeOfMind) {
      lines.push(`Collection fee: −${rand(quote.collectionFee)}`, 'Delivery fee: not refunded');
    } else if (resolution === 'refund') {
      lines.push(`Delivery fee: +${rand(options.deliveryFee)}`, 'No collection fee');
    }
    lines.push(resolution === 'refund'
      ? `Refund after inspection: ${rand(quote.refund)}`
      : `${RESOLUTION_LABELS[resolution]} after inspection, no charge`);
    Alert.alert('Confirm your return', lines.join('\n'), [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Confirm return', onPress: submit },
    ]);
  };

  if (!order) {
    return (
      <View style={styles.center}>
        <Ionicons name="alert-circle-outline" size={48} color="#d1d5db" />
        <Text style={styles.muted}>Order not found</Text>
      </View>
    );
  }
  if (loadError) {
    return (
      <View style={styles.center}>
        <Ionicons name="cloud-offline-outline" size={48} color="#d1d5db" />
        <Text style={styles.muted}>{loadError}</Text>
        <Pressable style={styles.retryBtn} onPress={load}><Text style={styles.retryText}>Try again</Text></Pressable>
      </View>
    );
  }
  if (!options) {
    return <View style={styles.center}><ActivityIndicator size="large" color="#0a0a0a" /></View>;
  }
  if (!options.available || options.alreadyRequested) {
    return (
      <View style={styles.center}>
        <Ionicons name="information-circle-outline" size={48} color="#d1d5db" />
        <Text style={styles.muted}>
          {options.alreadyRequested
            ? 'A return has already been requested for this order. For anything else, email support@flashdelivery.co.za.'
            : 'Returns are being updated. Please try again in a few minutes.'}
        </Text>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.container}>
        <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled">
          <Text style={styles.section}>Why are you returning it?</Text>
          {Object.keys(RETURN_TYPE_LABELS).map((t) => {
            const info = options.types[t];
            if (!info) return null;
            const active = type === t;
            return (
              <Pressable
                key={t}
                style={[styles.card, active && styles.cardActive, !info.allowed && styles.cardDisabled]}
                onPress={() => info.allowed && chooseType(t)}
                disabled={!info.allowed}
                accessibilityRole="radio"
                accessibilityState={{ selected: active, disabled: !info.allowed }}
              >
                <Ionicons name={active ? 'radio-button-on' : 'radio-button-off'} size={22} color={info.allowed ? '#0a0a0a' : '#d1d5db'} />
                <View style={styles.info}>
                  <Text style={[styles.name, !info.allowed && styles.disabledText]}>{RETURN_TYPE_LABELS[t]}</Text>
                  <Text style={styles.meta}>
                    {info.allowed ? `${TYPE_HINTS[t]}${info.deadline ? ` Until ${formatDate(info.deadline)}.` : ''}` : info.reason}
                  </Text>
                  {info.allowed && t === 'change_of_mind' && (
                    <Text style={styles.fee}>Collection fee {rand(info.collectionFee)}</Text>
                  )}
                  {info.allowed && info.reportedLate && (
                    <Text style={styles.note}>It’s more than 48 hours since delivery; we’ll still review it.</Text>
                  )}
                </View>
              </Pressable>
            );
          })}

          {typeInfo && (
            <>
              <Text style={styles.section}>Which items?</Text>
              {items.map((item) => {
                const qty = selected[item.order_item_id] || 0;
                const excluded = isChangeOfMind && item.changeOfMindExcluded;
                return (
                  <View key={item.order_item_id} style={[styles.card, excluded && styles.cardDisabled]}>
                    <Pressable
                      style={styles.checkbox}
                      onPress={() => !excluded && toggleItem(item)}
                      disabled={excluded}
                      hitSlop={8}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: qty > 0, disabled: excluded }}
                    >
                      <Ionicons name={qty > 0 ? 'checkbox' : 'square-outline'} size={24} color={excluded ? '#d1d5db' : qty > 0 ? '#0a0a0a' : '#9ca3af'} />
                    </Pressable>
                    <View style={styles.info}>
                      <Text style={[styles.name, excluded && styles.disabledText]} numberOfLines={2}>{item.product_name}</Text>
                      <Text style={styles.meta}>Size {item.size || '-'} · Bought {item.quantity} · {rand(item.unit_price)} each</Text>
                      {excluded && (
                        <Text style={styles.note}>For hygiene reasons this can’t be returned for a change of mind. If it’s wrong, damaged or faulty, choose that reason.</Text>
                      )}
                      {!excluded && isChangeOfMind && item.conditionNote && (
                        <Text style={styles.note}>{item.conditionNote}</Text>
                      )}
                    </View>
                    {qty > 0 && item.quantity > 1 && (
                      <View style={styles.qtyRow}>
                        <Pressable style={styles.qBtn} onPress={() => changeQty(item, -1)} accessibilityLabel="One fewer">
                          <Ionicons name="remove" size={16} color="#111827" />
                        </Pressable>
                        <Text style={styles.qty}>{qty}</Text>
                        <Pressable style={styles.qBtn} onPress={() => changeQty(item, 1)} accessibilityLabel="One more">
                          <Ionicons name="add" size={16} color="#111827" />
                        </Pressable>
                      </View>
                    )}
                  </View>
                );
              })}

              {typeInfo.resolutions.length > 1 && (
                <>
                  <Text style={styles.section}>What would you like?</Text>
                  <View style={styles.chips}>
                    {typeInfo.resolutions.map((r) => (
                      <Pressable
                        key={r}
                        style={[styles.chip, resolution === r && styles.chipActive]}
                        onPress={() => setResolution(r)}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: resolution === r }}
                      >
                        <Text style={[styles.chipText, resolution === r && styles.chipTextActive]}>{RESOLUTION_LABELS[r]}</Text>
                      </Pressable>
                    ))}
                  </View>
                </>
              )}

              {typeInfo.photosRequired && (
                <>
                  <Text style={styles.section}>Photos ({photos.length}/{maxPhotos})</Text>
                  <Text style={styles.meta}>Clear photos of the item and the problem (and the label, for a wrong item).</Text>
                  <View style={styles.photoRow}>
                    {photos.map((p) => (
                      <View key={p.uri} style={styles.photoWrap}>
                        <Image source={{ uri: p.uri }} style={styles.photo} />
                        <Pressable style={styles.photoRemove} onPress={() => removePhoto(p.uri)} hitSlop={8} accessibilityLabel="Remove photo">
                          <Ionicons name="close-circle" size={22} color="#ef4444" />
                        </Pressable>
                      </View>
                    ))}
                  </View>
                  {photos.length < maxPhotos && (
                    <View style={styles.chips}>
                      <Pressable style={styles.chip} onPress={() => addPhotos('camera')}>
                        <Ionicons name="camera-outline" size={16} color="#111827" />
                        <Text style={styles.chipText}>Take photo</Text>
                      </Pressable>
                      <Pressable style={styles.chip} onPress={() => addPhotos('library')}>
                        <Ionicons name="images-outline" size={16} color="#111827" />
                        <Text style={styles.chipText}>Choose photo</Text>
                      </Pressable>
                    </View>
                  )}
                </>
              )}

              {isChangeOfMind && (
                <Pressable
                  style={styles.confirmRow}
                  onPress={() => setConditionsConfirmed((v) => !v)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: conditionsConfirmed }}
                >
                  <Ionicons name={conditionsConfirmed ? 'checkbox' : 'square-outline'} size={22} color="#0a0a0a" />
                  <Text style={styles.confirmText}>
                    The items are unworn and unwashed, with their tags attached and in their original packaging.
                  </Text>
                </Pressable>
              )}

              <View style={styles.reasonCard}>
                <Text style={styles.name}>Anything we should know? (optional)</Text>
                <TextInput
                  style={styles.reasonInput}
                  placeholder="Tell us what happened…"
                  placeholderTextColor="#9ca3af"
                  value={reason}
                  onChangeText={setReason}
                  maxLength={1000}
                  multiline
                />
              </View>
            </>
          )}
        </ScrollView>

        <View style={styles.footer}>
          {quote && selectedCount > 0 && (
            <>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Items ({selectedCount})</Text>
                <Text style={styles.summaryValue}>{rand(itemsSubtotal)}</Text>
              </View>
              {isChangeOfMind && (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>Collection fee</Text>
                  <Text style={styles.summaryValue}>−{rand(quote.collectionFee)}</Text>
                </View>
              )}
              {quote.deliveryFeeRefunded && (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabel}>Delivery fee refunded</Text>
                  <Text style={styles.summaryValue}>+{rand(options.deliveryFee)}</Text>
                </View>
              )}
              {resolution && (
                <View style={styles.summaryRow}>
                  <Text style={styles.summaryLabelBold}>
                    {resolution === 'refund' ? 'Refund after inspection' : `${RESOLUTION_LABELS[resolution]} after inspection`}
                  </Text>
                  <Text style={styles.refundValue}>{resolution === 'refund' ? rand(quote.refund) : 'No charge'}</Text>
                </View>
              )}
            </>
          )}
          {missing && <Text style={styles.hint}>{missing}</Text>}
          <Pressable style={[styles.submitBtn, !canSubmit && styles.submitBtnDisabled]} onPress={confirm} disabled={!canSubmit}>
            {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.submitText}>Review and confirm</Text>}
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f7f7f7' },
  list: { padding: 16, gap: 12, paddingBottom: 24 },
  section: { color: '#111827', fontWeight: '800', fontSize: 15, marginTop: 8 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1.5, borderColor: 'transparent', shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 8, elevation: 2 },
  cardActive: { borderColor: '#0a0a0a' },
  cardDisabled: { opacity: 0.6 },
  checkbox: { padding: 2 },
  info: { flex: 1, gap: 4 },
  name: { fontWeight: '700', color: '#111827', fontSize: 14 },
  disabledText: { color: '#9ca3af' },
  meta: { color: '#6b7280', fontSize: 12 },
  fee: { color: '#111827', fontSize: 12, fontWeight: '700' },
  note: { color: '#b45309', fontSize: 12, fontWeight: '600' },
  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  qBtn: { width: 30, height: 30, borderRadius: 8, backgroundColor: '#f3f4f6', alignItems: 'center', justifyContent: 'center' },
  qty: { fontWeight: '800', fontSize: 16, color: '#0a0a0a', minWidth: 20, textAlign: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 12, backgroundColor: '#fff', borderWidth: 1.5, borderColor: '#e5e7eb' },
  chipActive: { borderColor: '#0a0a0a', backgroundColor: '#0a0a0a' },
  chipText: { fontWeight: '700', color: '#111827', flexShrink: 1 },
  chipTextActive: { color: '#fff' },
  photoRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  photoWrap: { position: 'relative' },
  photo: { width: 76, height: 76, borderRadius: 10, backgroundColor: '#e5e7eb' },
  photoRemove: { position: 'absolute', top: -8, right: -8, backgroundColor: '#fff', borderRadius: 11 },
  confirmRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', backgroundColor: '#fff', borderRadius: 16, padding: 14 },
  confirmText: { flex: 1, color: '#111827', fontSize: 13, fontWeight: '600' },
  reasonCard: { backgroundColor: '#fff', borderRadius: 16, padding: 16, gap: 8, marginTop: 4 },
  reasonInput: { minHeight: 70, borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 12, padding: 12, fontSize: 14, color: '#111827', textAlignVertical: 'top' },
  footer: { backgroundColor: '#fff', padding: 20, gap: 8, borderTopWidth: 1, borderTopColor: '#f3f4f6' },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  summaryLabel: { color: '#6b7280', fontWeight: '600', flexShrink: 1, marginRight: 12 },
  summaryLabelBold: { color: '#111827', fontWeight: '700', flexShrink: 1, marginRight: 12 },
  summaryValue: { fontWeight: '700', color: '#374151', flexShrink: 0 },
  refundValue: { fontWeight: '800', fontSize: 20, color: '#0a0a0a', flexShrink: 0 },
  hint: { color: '#6b7280', fontSize: 12, fontWeight: '600' },
  submitBtn: { backgroundColor: '#0a0a0a', paddingVertical: 16, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  submitBtnDisabled: { backgroundColor: '#d1d5db' },
  submitText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
  muted: { color: '#6b7280', textAlign: 'center' },
  retryBtn: { backgroundColor: '#0a0a0a', paddingHorizontal: 20, paddingVertical: 12, borderRadius: 12 },
  retryText: { color: '#fff', fontWeight: '700' },
});
