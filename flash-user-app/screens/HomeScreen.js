import React, { useState, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, FlatList, Pressable,
  TextInput, ScrollView, StatusBar, RefreshControl, useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { useFlash } from '../context/FlashContext';
import analytics from '../services/analytics';
import Skeleton from '../components/Skeleton';
import HomeProductCard, { CARD_RADIUS, PHOTO_ASPECT } from '../components/HomeProductCard';
import { COMING_SOON_CHIP, comingSoonLast, matchesChip } from '../services/products';

const CATEGORIES = ['All', 'Men', 'Women', 'Sports', 'Casual'];

// Placeholder cards shown while products load: same shape and size as the
// real card (HomeProductCard), so nothing jumps when products arrive.
const SKELETON_ITEMS = ['s1', 's2', 's3', 's4', 's5', 's6'].map(id => ({ id }));

// The list's side padding (styles.grid) — the card fills the rest of the width.
const LIST_PADDING = 16;

// A card counts as visible (photos may slide) when 60% of it is on screen.
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 60 };

function SkeletonCard({ width }) {
  return (
    <View style={styles.skeletonCard} testID="product-skeleton">
      <Skeleton width="100%" height={Math.round(width * PHOTO_ASPECT)} radius={0} />
      <View style={styles.skeletonInfo}>
        <View style={styles.skeletonText}>
          <Skeleton width="70%" height={22} radius={6} />
          <Skeleton width="50%" height={13} radius={6} />
          <Skeleton width="30%" height={26} radius={6} style={{ marginTop: 4 }} />
        </View>
        <Skeleton width={48} height={48} radius={24} />
      </View>
    </View>
  );
}

export default function HomeScreen() {
  const navigation = useNavigation();
  const { products, productsStatus, reloadProducts, cart, user } = useFlash();
  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [activeCategory, setActiveCategory] = useState('All');
  // Store filter for future multi-shop support — the row below only renders once
  // `stores` (below) has more than one real entry. flash_inventory has no store_id
  // column today, so every product's storeId is null and this stays hidden until
  // the backend actually supports multiple stores.
  const [activeStore, setActiveStore] = useState('all');

  // Card photos only slide while Home is on screen and the card is visible.
  const [focused, setFocused] = useState(false);
  const [visibleIds, setVisibleIds] = useState(() => new Set());
  const { width: windowWidth } = useWindowDimensions();
  const cardWidth = Math.max(0, windowWidth - LIST_PADDING * 2);

  useFocusEffect(useCallback(() => {
    analytics.screenViewed('Home');
    setFocused(true);
    return () => setFocused(false);
  }, []));

  // FlatList needs these to stay the same object for the list's whole life.
  const viewabilityConfig = useRef(VIEWABILITY_CONFIG).current;
  const onViewableItemsChanged = useRef(({ viewableItems }) => {
    setVisibleIds(new Set(viewableItems.filter(v => v.isViewable).map(v => v.item?.id)));
  }).current;

  const openProduct = useCallback(
    (product) => navigation.navigate('Product', { product }),
    [navigation],
  );

  const cartCount = cart.reduce((sum, i) => sum + i.quantity, 0);

  // Build unique store list from products — 'all' is always first
  const stores = ['all', ...Array.from(new Set(products.map(p => p.storeId).filter(Boolean)))];

  // The "Coming soon" chip appears only while there is something coming soon.
  // If it was chosen and the last one became available, show everything.
  const hasComingSoon = products.some(p => p.comingSoon);
  const chips = hasComingSoon ? [...CATEGORIES, COMING_SOON_CHIP] : CATEGORIES;
  const chip = !hasComingSoon && activeCategory === COMING_SOON_CHIP ? 'All' : activeCategory;

  const filtered = comingSoonLast(products.filter(p => {
    const matchCat = matchesChip(p, chip);
    const matchSearch = p.name.toLowerCase().includes(search.toLowerCase());
    // Filter by selected store — 'all' shows every product
    const matchStore = activeStore === 'all' || p.storeId === activeStore;
    return matchCat && matchSearch && matchStore;
  }));

  // Skeleton/error only replace the grid when there is nothing real to show;
  // a pull to refresh keeps the current products on screen.
  const showSkeleton = productsStatus === 'loading' && products.length === 0;
  const showError = productsStatus === 'error' && products.length === 0;

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await reloadProducts({ quiet: true });
    setRefreshing(false);
  }, [reloadProducts]);

  const renderProduct = ({ item }) => (
    <HomeProductCard
      product={item}
      width={cardWidth}
      active={focused && visibleIds.has(item.id)}
      onOpen={openProduct}
    />
  );

  let emptyState;
  if (showError) {
    emptyState = (
      <View style={styles.empty} testID="products-error">
        <Ionicons name="cloud-offline-outline" size={40} color="#d1d5db" />
        <Text style={styles.emptyTitle}>Couldn’t load products</Text>
        <Text style={styles.emptyText}>Check your connection and try again.</Text>
        <Pressable
          style={styles.retryBtn}
          onPress={() => reloadProducts()}
          accessibilityRole="button"
          testID="products-retry"
        >
          <Text style={styles.retryText}>Try again</Text>
        </Pressable>
      </View>
    );
  } else if (products.length === 0) {
    emptyState = (
      <View style={styles.empty} testID="products-none">
        <Ionicons name="shirt-outline" size={40} color="#d1d5db" />
        <Text style={styles.emptyText}>No products in store right now. Check back soon.</Text>
      </View>
    );
  } else {
    emptyState = (
      <View style={styles.empty}>
        <Ionicons name="search-outline" size={40} color="#d1d5db" />
        <Text style={styles.emptyText}>No results found</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" />

      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text style={styles.greeting}>Hey {user?.name?.split(' ')[0] || 'there'}</Text>
          <Text style={styles.sub}>What are we wearing today?</Text>
        </View>
        <Pressable style={styles.cartBtn} onPress={() => navigation.navigate('Cart')}>
          <Ionicons name="bag-outline" size={22} color="#0a0a0a" />
          {cartCount > 0 && (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{cartCount}</Text>
            </View>
          )}
        </Pressable>
      </View>

      {/* Search */}
      <View style={styles.searchRow}>
        <Ionicons name="search-outline" size={18} color="#9ca3af" />
        <TextInput
          style={styles.searchInput}
          placeholder="Search drops..."
          placeholderTextColor="#9ca3af"
          value={search}
          onChangeText={setSearch}
        />
        {search.length > 0 && (
          <Pressable onPress={() => setSearch('')}>
            <Ionicons name="close-circle" size={18} color="#9ca3af" />
          </Pressable>
        )}
      </View>

      {/* Store filter — only shows when there are multiple shops */}
      {stores.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.cats} contentContainerStyle={styles.catsContent} testID="store-chips">
          {stores.map(store => (
            <Pressable
              key={store}
              style={[styles.cat, activeStore === store && styles.catActive]}
              onPress={() => setActiveStore(store)}
            >
              <Text style={[styles.catText, activeStore === store && styles.catTextActive]}>
                {store === 'all' ? 'All Shops' : store}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      )}

      {/* Categories */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.cats} contentContainerStyle={styles.catsContent} testID="category-chips">
        {chips.map(cat => (
          <Pressable
            key={cat}
            style={[styles.cat, chip === cat && styles.catActive]}
            onPress={() => setActiveCategory(cat)}
          >
            <Text style={[styles.catText, chip === cat && styles.catTextActive]}>{cat}</Text>
          </Pressable>
        ))}
      </ScrollView>

      {/* Products */}
      <FlatList
        style={styles.list}
        data={showSkeleton ? SKELETON_ITEMS : showError ? [] : filtered}
        keyExtractor={item => item.id}
        contentContainerStyle={styles.grid}
        showsVerticalScrollIndicator={false}
        scrollEnabled={!showSkeleton}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#0a0a0a" />}
        ListEmptyComponent={emptyState}
        renderItem={showSkeleton ? () => <SkeletonCard width={cardWidth} /> : renderProduct}
        viewabilityConfig={viewabilityConfig}
        onViewableItemsChanged={onViewableItemsChanged}
        testID="product-grid"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f7f7f7' },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8 },
  headerText: { flex: 1, minWidth: 0, marginRight: 12 },
  greeting: { fontSize: 22, fontWeight: '800', color: '#0a0a0a' },
  sub: { color: '#6b7280', marginTop: 2 },
  cartBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center', shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 8, elevation: 2 },
  badge: { position: 'absolute', top: -4, right: -4, backgroundColor: '#0a0a0a', borderRadius: 10, minWidth: 18, height: 18, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  badgeText: { color: '#fff', fontSize: 10, fontWeight: '800' },
  searchRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#fff', marginHorizontal: 16, marginVertical: 8, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 14, gap: 8, shadowColor: '#000', shadowOpacity: 0.04, shadowRadius: 6, elevation: 1 },
  searchInput: { flex: 1, color: '#111827', fontSize: 15 },
  // A ScrollView grows by default (flexGrow 1). With an empty product list
  // that let the chip rows take the free space and stretch the chips into
  // tall bars, pushing "No results found" down. Chip rows keep their own
  // height; the product list takes the rest.
  cats: { flexGrow: 0, flexShrink: 0, marginBottom: 8 },
  catsContent: { gap: 8, paddingHorizontal: 16, alignItems: 'center' },
  list: { flex: 1 },
  cat: { paddingHorizontal: 16, paddingVertical: 8, borderRadius: 20, backgroundColor: '#e5e7eb' },
  catActive: { backgroundColor: '#0a0a0a' },
  catText: { fontWeight: '700', color: '#374151' },
  catTextActive: { color: '#fff' },
  grid: { padding: LIST_PADDING, gap: 16, paddingBottom: 32 },
  skeletonCard: { backgroundColor: '#fff', borderRadius: CARD_RADIUS, overflow: 'hidden' },
  skeletonInfo: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: 18, paddingTop: 14, paddingBottom: 18, gap: 12 },
  skeletonText: { flex: 1, gap: 8 },
  empty: { alignItems: 'center', justifyContent: 'center', paddingVertical: 60, paddingHorizontal: 24, gap: 12 },
  emptyTitle: { color: '#111827', fontWeight: '800', fontSize: 16 },
  emptyText: { color: '#9ca3af', fontWeight: '600', textAlign: 'center' },
  retryBtn: { backgroundColor: '#0a0a0a', paddingHorizontal: 28, paddingVertical: 14, borderRadius: 14, marginTop: 4 },
  retryText: { color: '#fff', fontWeight: '800' },
});
