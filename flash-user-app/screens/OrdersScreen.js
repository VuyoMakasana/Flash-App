import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, FlatList, Pressable, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { useFlash } from '../context/FlashContext';
import analytics from '../services/analytics';
import Skeleton from '../components/Skeleton';
import useLargeText from '../hooks/useLargeText';
import { orderStatusLabel } from '../services/orderStatusLabel';

const STATUS_COLOR = {
  created: '#f59e0b',
  payment_pending: '#f59e0b',
  paid: '#3b82f6',
  driver_assigned: '#8b5cf6',
  // FIX 4: Uses active transit state from backend
  in_transit: '#8b5cf6',
  picked_up: '#0ea5e9',
  delivered: '#10b981',
  completed: '#10b981',
  cancelled: '#ef4444',
};

// Placeholder cards with the same shape as an order card (number + date,
// status pill, divider, item count + total).
function OrderCardSkeleton() {
  return (
    <View style={styles.card} testID="order-skeleton">
      <View style={styles.row}>
        <View style={{ gap: 4 }}>
          <Skeleton width={140} height={18} radius={6} />
          <Skeleton width={80} height={14} radius={6} />
        </View>
        <Skeleton width={84} height={22} radius={20} />
      </View>
      <View style={styles.divider} />
      <View style={styles.row}>
        <Skeleton width={70} height={18} radius={6} />
        <Skeleton width={90} height={22} radius={6} />
      </View>
    </View>
  );
}

export default function OrdersScreen() {
  const navigation = useNavigation();
  const { orders, fetchOrders } = useFlash();
  // FlashContext's `loading` flag only covers initial app hydration (reading
  // stored tokens on launch) — by the time this screen mounts, that's
  // already false, so using it here let the empty state flash briefly
  // before fetchOrders()'s response actually arrived. This tracks the
  // fetch itself instead.
  const [ordersLoading, setOrdersLoading] = useState(true);
  // fetchOrders() resolves false when the request failed. Without this a
  // failed load looked exactly like "No orders yet".
  const [loadFailed, setLoadFailed] = useState(false);
  // G-A2: with very large text the badge and the total go under the order
  // number instead of beside it, so they are never pushed off the card.
  const largeText = useLargeText();

  useFocusEffect(useCallback(() => { analytics.screenViewed('Orders'); }, []));

  const loadOrders = useCallback(async () => {
    setOrdersLoading(true);
    const ok = await fetchOrders();
    setLoadFailed(ok === false);
    setOrdersLoading(false);
  }, [fetchOrders]);

  useEffect(() => {
    loadOrders();
  }, []);

  if (ordersLoading) {
    return (
      <View style={styles.list} testID="orders-loading">
        <OrderCardSkeleton />
        <OrderCardSkeleton />
        <OrderCardSkeleton />
      </View>
    );
  }

  if (loadFailed && !orders.length) {
    return (
      <View style={styles.empty} testID="orders-error">
        <Ionicons name="cloud-offline-outline" size={56} color="#d1d5db" />
        <Text style={styles.emptyTitle}>Couldn’t load your orders</Text>
        <Text style={styles.emptySub}>Check your connection and try again.</Text>
        <Pressable style={styles.shopBtn} onPress={loadOrders} accessibilityRole="button" testID="orders-retry">
          <Text style={styles.shopText}>Try again</Text>
        </Pressable>
      </View>
    );
  }

  if (!orders.length) {
    return (
      <View style={styles.empty}>
        <Ionicons name="receipt-outline" size={56} color="#d1d5db" />
        <Text style={styles.emptyTitle}>No orders yet</Text>
        <Text style={styles.emptySub}>Your order history will appear here.</Text>
        <Pressable style={styles.shopBtn} onPress={() => navigation.navigate('Shop')}>
          <Text style={styles.shopText}>Start Shopping</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <FlatList
      data={orders}
      keyExtractor={o => String(o.id)}
      contentContainerStyle={styles.list}
      renderItem={({ item }) => {
        const color = STATUS_COLOR[item.status] || '#6b7280';
        return (
          <Pressable style={styles.card} onPress={() => navigation.navigate('OrderStatus', { order: item })}>
            <View style={[styles.row, largeText && styles.rowStacked]} testID={`order-card-header-${item.id}`}>
              <View style={[styles.headerText, largeText && styles.headerTextStacked]}>
                <Text style={styles.orderNum}>Order #{item.order_number || item.id?.slice(0, 8)}</Text>
                <Text style={styles.date}>{item.created_at ? new Date(item.created_at).toLocaleDateString() : 'Recent'}</Text>
              </View>
              <View style={[styles.statusBadge, { backgroundColor: color + '20' }]} testID={`order-status-${item.id}`}>
                <Text style={[styles.statusText, { color }]}>{orderStatusLabel(item.status)}</Text>
              </View>
            </View>
            <View style={styles.divider} />
            <View style={[styles.row, largeText && styles.rowStacked]} testID={`order-card-total-${item.id}`}>
              <Text style={styles.items}>{item.items?.length || 0} item(s)</Text>
              <Text style={styles.total}>R{item.total}</Text>
            </View>
            {['driver_assigned', 'driver_arrived_store', 'in_transit', 'picked_up'].includes(item.status) && (
              <Pressable style={styles.trackBtn} onPress={() => navigation.navigate('Tracking', { orderId: item.id })}>
                <Ionicons name="location" size={14} color="#fff" />
                <Text style={styles.trackText}>Track Live</Text>
              </Pressable>
            )}
          </Pressable>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  list: { padding: 16, gap: 12, paddingBottom: 32 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 16, gap: 12, shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 8, elevation: 2 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  // G-A2: the order number takes the room left beside the badge and wraps;
  // the badge and the total keep their full size.
  headerText: { flex: 1, minWidth: 0, marginRight: 12 },
  rowStacked: { flexDirection: 'column', alignItems: 'flex-start', justifyContent: 'flex-start', gap: 8 },
  headerTextStacked: { flex: 0, marginRight: 0 },
  orderNum: { fontWeight: '800', color: '#111827', fontSize: 15 },
  date: { color: '#9ca3af', fontSize: 12, marginTop: 2 },
  statusBadge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 20, flexShrink: 0, alignSelf: 'flex-start' },
  statusText: { fontSize: 11, fontWeight: '700' },
  divider: { height: 1, backgroundColor: '#f3f4f6' },
  items: { color: '#6b7280', fontWeight: '600', flexShrink: 1, marginRight: 12 },
  total: { fontWeight: '900', fontSize: 17, color: '#0a0a0a', flexShrink: 0 },
  trackBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#0a0a0a', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 10, alignSelf: 'flex-start' },
  trackText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24 },
  emptyTitle: { fontSize: 20, fontWeight: '800', color: '#0a0a0a' },
  emptySub: { color: '#9ca3af' },
  shopBtn: { backgroundColor: '#0a0a0a', paddingHorizontal: 28, paddingVertical: 14, borderRadius: 14 },
  shopText: { color: '#fff', fontWeight: '800' },
});
