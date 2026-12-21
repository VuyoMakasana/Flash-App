import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, StyleSheet, FlatList, Pressable, Alert, ActivityIndicator, RefreshControl,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { alertActionFailed } from '../services/networkError';
import { LoadErrorState, LoadErrorNotice } from '../components/LoadError';
import useRetryOnReturn from '../hooks/useRetryOnReturn';

// Feed phase 1, decision 7: the people this customer blocked from a Feed
// comment, with Unblock. Works whether or not the Feed is switched on, so a
// customer can always see and undo their blocks. Names are "First L." only.
export default function BlockedAccountsScreen() {
  const [blocks, setBlocks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [unblockingId, setUnblockingId] = useState(null);

  // G1: a failed load shows an in-screen state, never an alert.
  const load = useCallback(async () => {
    try {
      const data = await api.feed.listBlocks();
      setBlocks(data?.blocks || []);
      setLoadFailed(false);
    } catch (e) {
      if (e.message === 'SESSION_EXPIRED') return;
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useRetryOnReturn(load, loadFailed);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const unblock = async (block) => {
    setUnblockingId(block.id);
    try {
      await api.feed.unblock(block.id);
      setBlocks((prev) => prev.filter((b) => b.id !== block.id));
    } catch (e) {
      // Already unblocked (another phone): the list shows the truth.
      if (e.status === 404) load();
      else alertActionFailed(e, "Couldn't unblock");
    } finally {
      setUnblockingId(null);
    }
  };

  const confirmUnblock = (block) => {
    Alert.alert(
      `Unblock ${block.name}?`,
      "You'll see each other's comments in the Feed again.",
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Unblock', onPress: () => unblock(block) },
      ],
    );
  };

  if (loading) return <View style={styles.loading}><ActivityIndicator size="large" color="#0a0a0a" /></View>;

  if (loadFailed && blocks.length === 0) {
    return (
      <View style={styles.container}>
        <LoadErrorState title="Couldn’t load blocked accounts" onRetry={load} testID="blocks-error" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <FlatList
        data={blocks}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        contentContainerStyle={styles.list}
        ListHeaderComponent={loadFailed ? <LoadErrorNotice onRetry={load} testID="blocks-notice" /> : (
          <Text style={styles.intro}>
            You and the people you block don’t see each other’s comments in the Flash Feed.
          </Text>
        )}
        renderItem={({ item }) => (
          <View style={styles.row} testID={`block-${item.id}`}>
            <View style={styles.avatar}><Ionicons name="person-outline" size={18} color="#6b7280" /></View>
            <View style={styles.info}>
              <Text style={styles.name}>{item.name}</Text>
              <Text style={styles.since}>
                Blocked {new Date(item.created_at).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })}
              </Text>
            </View>
            {unblockingId === item.id ? (
              <ActivityIndicator color="#0a0a0a" />
            ) : (
              <Pressable
                style={styles.unblockBtn}
                onPress={() => confirmUnblock(item)}
                accessibilityRole="button"
                accessibilityLabel={`Unblock ${item.name}`}
                testID={`unblock-${item.id}`}
              >
                <Text style={styles.unblockText}>Unblock</Text>
              </Pressable>
            )}
          </View>
        )}
        ListEmptyComponent={
          <View style={styles.empty} testID="blocks-empty">
            <Ionicons name="shield-checkmark-outline" size={40} color="#d1d5db" />
            <Text style={styles.emptyTitle}>You haven’t blocked anyone</Text>
            <Text style={styles.emptySubtitle}>You can block someone from their comment in the Feed.</Text>
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  list: { padding: 16, gap: 10 },
  intro: { color: '#6b7280', fontSize: 13, marginBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: '#fff', borderRadius: 14, padding: 14 },
  avatar: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#f3f4f6', alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1 },
  name: { fontSize: 15, fontWeight: '700', color: '#111827' },
  since: { fontSize: 12, color: '#9ca3af', marginTop: 2 },
  unblockBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderColor: '#d1d5db' },
  unblockText: { fontWeight: '700', color: '#111827' },
  empty: { alignItems: 'center', padding: 40, gap: 8 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: '#374151' },
  emptySubtitle: { fontSize: 13, color: '#9ca3af', textAlign: 'center' },
});
