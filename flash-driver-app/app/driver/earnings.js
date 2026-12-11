import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, FlatList, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import driverApi from '../../services/api';
import analytics from '../../services/analytics';
import Skeleton from '../../components/Skeleton';
import useRetryOnReturn from '../../hooks/useRetryOnReturn';
import useLargeText from '../../hooks/useLargeText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// Placeholder colour for this screen's slate cards (#1e293b).
const BONE = '#334155';

function SummaryCardSkeleton() {
  return (
    <View style={styles.summaryCard}>
      <Skeleton width={20} height={20} radius={10} color={BONE} />
      <Skeleton width={64} height={24} radius={6} color={BONE} style={{ marginTop: 4 }} />
      <Skeleton width={56} height={13} radius={6} color={BONE} />
    </View>
  );
}

function OrderItemSkeleton() {
  return (
    <View style={styles.orderItem}>
      <View style={{ gap: 6 }}>
        <Skeleton width={110} height={17} radius={6} color={BONE} />
        <Skeleton width={140} height={15} radius={6} color={BONE} />
      </View>
      <View style={styles.payoutBadge}>
        <Skeleton width={80} height={22} radius={6} color={BONE} />
        <Skeleton width={36} height={18} radius={8} color={BONE} />
      </View>
    </View>
  );
}

export default function DriverEarningsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  // G-A2: with very large text the payout goes under the order number.
  const largeText = useLargeText();

  useFocusEffect(useCallback(() => { analytics.screenViewed('Earnings'); }, []));

  const [data, setData] = useState({ orders: [], totalEarnings: '0.00' });
  const [loading, setLoading] = useState(true);
  // A failed load used to show R0.00 and "No deliveries yet" as if true.
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    loadEarnings();
  }, []);

  const loadEarnings = async () => {
    setLoading(true);
    try {
      const result = await driverApi.earnings.getSummary();
      setData({
        orders: Array.isArray(result?.orders) ? result.orders : [],
        totalEarnings: result?.totalEarnings ?? '0.00',
      });
      setLoadFailed(false);
    } catch (e) {
      console.warn('Earnings load failed', e?.message);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  };

  useRetryOnReturn(loadEarnings, loadFailed);

  const topBar = (
    <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
      <Pressable onPress={() => router.back()} style={styles.back}>
        <Ionicons name="arrow-back" size={20} color="#fff" />
      </Pressable>
      <Text style={styles.title}>Earnings</Text>
      {/* ADDED: Bank account shortcut — drivers need easy access to set up payouts */}
      <Pressable onPress={() => router.push('/driver/bank')} style={styles.back}>
        <Ionicons name="wallet-outline" size={20} color="#f59e0b" />
      </Pressable>
    </View>
  );

  if (loading) {
    return (
      <View style={styles.container} testID="earnings-loading">
        {topBar}
        <View style={styles.summaryRow}>
          <SummaryCardSkeleton />
          <SummaryCardSkeleton />
          <SummaryCardSkeleton />
        </View>
        <Text style={styles.sectionTitle}>Delivery History</Text>
        <View style={{ paddingHorizontal: 16, gap: 10 }}>
          <OrderItemSkeleton />
          <OrderItemSkeleton />
          <OrderItemSkeleton />
          <OrderItemSkeleton />
        </View>
      </View>
    );
  }

  if (loadFailed) {
    return (
      <View style={styles.container} testID="earnings-error">
        {topBar}
        <View style={styles.empty}>
          <Ionicons name="cloud-offline-outline" size={40} color="#374151" />
          <Text style={styles.emptyTitle}>Couldn’t load earnings</Text>
          <Text style={styles.emptyText}>Check your connection and try again.</Text>
          <Pressable style={styles.retryBtn} onPress={loadEarnings} accessibilityRole="button" testID="earnings-retry">
            <Text style={styles.retryText}>Try again</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {topBar}

      {/* Summary cards */}
      <View style={styles.summaryRow}>
        <View style={styles.summaryCard}>
          <Ionicons name="cash-outline" size={20} color="#4ade80" />
          <Text style={styles.summaryValue}>R{parseFloat(data.totalEarnings).toFixed(2)}</Text>
          <Text style={styles.summaryLabel}>Total Earned</Text>
        </View>
        <View style={styles.summaryCard}>
          <Ionicons name="checkmark-circle-outline" size={20} color="#60a5fa" />
          <Text style={styles.summaryValue}>{data.orders.length}</Text>
          <Text style={styles.summaryLabel}>Deliveries</Text>
        </View>
        <View style={styles.summaryCard}>
          <Ionicons name="trending-up-outline" size={20} color="#f59e0b" />
          <Text style={styles.summaryValue}>
            R{data.orders.length > 0 ? (parseFloat(data.totalEarnings) / data.orders.length).toFixed(0) : '0'}
          </Text>
          <Text style={styles.summaryLabel}>Avg. Payout</Text>
        </View>
      </View>

      <Text style={styles.sectionTitle}>Delivery History</Text>

      {data.orders.length === 0 ? (
        <View style={styles.empty}>
          <Ionicons name="cash-outline" size={40} color="#374151" />
          <Text style={styles.emptyTitle}>No deliveries yet</Text>
          <Text style={styles.emptyText}>Complete orders to see earnings here</Text>
        </View>
      ) : (
        <FlatList
          data={data.orders}
          keyExtractor={item => item.order_number}
          contentContainerStyle={{ paddingHorizontal: 16, gap: 10, paddingBottom: 32 }}
          renderItem={({ item }) => (
            <View style={[styles.orderItem, largeText && styles.orderItemStacked]} testID={`earnings-item-${item.order_number}`}>
              <View style={[styles.orderText, largeText && styles.orderTextStacked]}>
                <Text style={styles.orderNum}>#{item.order_number}</Text>
                <Text style={styles.orderMeta}>
                  {item.item_count} items
                  {item.created_at ? ` • ${new Date(item.created_at).toLocaleDateString('en-ZA')}` : ''}
                </Text>
              </View>
              <View style={[styles.payoutBadge, largeText && styles.payoutBadgeStacked]}>
                <Text style={styles.payoutAmount}>R{parseFloat(item.driver_payout).toFixed(2)}</Text>
                <View style={styles.paidPill}>
                  <Text style={styles.paidText}>Paid</Text>
                </View>
              </View>
            </View>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingTop: 56, paddingBottom: 16 },
  back: { padding: 4 },
  title: { color: '#fff', fontSize: 18, fontWeight: '800', flexShrink: 1, textAlign: 'center', marginHorizontal: 8 },
  summaryRow: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, marginBottom: 20 },
  summaryCard: { flex: 1, backgroundColor: '#1e293b', borderRadius: 16, padding: 14, alignItems: 'center', gap: 4 },
  summaryValue: { color: '#fff', fontSize: 20, fontWeight: '900', marginTop: 4 },
  summaryLabel: { color: '#64748b', fontSize: 11, fontWeight: '600' },
  sectionTitle: { color: '#94a3b8', fontWeight: '700', fontSize: 13, paddingHorizontal: 16, marginBottom: 10, textTransform: 'uppercase', letterSpacing: 0.5 },
  orderItem: { backgroundColor: '#1e293b', borderRadius: 14, padding: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: '#334155' },
  // G-A2: the order number takes the room left beside the payout and wraps;
  // the payout keeps its full size (it was pushed off the card before).
  orderText: { flex: 1, minWidth: 0, marginRight: 12 },
  orderItemStacked: { flexDirection: 'column', alignItems: 'flex-start', justifyContent: 'flex-start', gap: 8 },
  orderTextStacked: { flex: 0, marginRight: 0 },
  payoutBadgeStacked: { alignItems: 'flex-start' },
  orderNum: { color: '#f1f5f9', fontWeight: '800' },
  orderMeta: { color: '#64748b', marginTop: 2, fontSize: 13 },
  payoutBadge: { alignItems: 'flex-end', gap: 4, flexShrink: 0 },
  payoutAmount: { color: '#4ade80', fontWeight: '900', fontSize: 18 },
  paidPill: { backgroundColor: '#052e16', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  paidText: { color: '#4ade80', fontSize: 11, fontWeight: '700' },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8, padding: 32 },
  emptyTitle: { color: '#f1f5f9', fontSize: 18, fontWeight: '800' },
  emptyText: { color: '#64748b', textAlign: 'center' },
  retryBtn: { backgroundColor: '#f59e0b', borderRadius: 12, paddingHorizontal: 28, paddingVertical: 14, marginTop: 8 },
  retryText: { color: '#0a0a0a', fontWeight: '800', fontSize: 15 },
});
