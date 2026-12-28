/**
 * The shop page (partner stores, Stage 0 PR 12).
 *
 * One shop: its cover, logo, name, description, and everything it has on sale.
 * Reached by tapping the shop's name on a product card, or "Sold by" on the
 * product page.
 *
 * TWO READS, BOTH ALREADY LIVE, BOTH FILTERED THE SAME WAY.
 *   GET /api/stores/:id       -- the shop itself. 404s for a shop a customer
 *                                may not see.
 *   GET /api/inventory?storeId -- its products, through exactly the catalog's
 *                                own endpoint and visibility rule, so this
 *                                page can never show a product Home hides.
 *
 * A 404 and a lost connection are told apart on purpose. A shop that is not
 * available is a calm, final message with nothing to retry; a connection
 * problem is the same "Try again" every other screen shows, because retrying
 * is the right thing to do.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  View, Text, Image, StyleSheet, ScrollView, Pressable, RefreshControl,
  ActivityIndicator, useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useRoute, useFocusEffect } from '@react-navigation/native';
import api from '../services/api';
import analytics from '../services/analytics';
import HomeProductCard from '../components/HomeProductCard';
import Skeleton from '../components/Skeleton';
import { LoadErrorState } from '../components/LoadError';
import { comingSoonLast, fetchStoreProducts } from '../services/products';

// Founder-approved wording. A shop is "not available" rather than "closed" or
// "deleted": a suspended shop, one that has lost a gate and one that never
// existed all look the same from here, and the customer is told the one thing
// that is true and useful for all three.
export const UNAVAILABLE_TITLE = 'This shop isn\u2019t available right now';
export const UNAVAILABLE_MESSAGE = 'Have a look at everything else on Flash instead.';
export const EMPTY_TITLE = 'Nothing on sale here yet';
export const EMPTY_MESSAGE = 'Check back soon \u2014 this shop is still setting up.';

const LIST_PADDING = 16;
const COVER_ASPECT = 9 / 16; // height / width

export default function StoreScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const { storeId, storeName } = route.params || {};
  const { width: windowWidth } = useWindowDimensions();
  const cardWidth = Math.max(0, windowWidth - LIST_PADDING * 2);
  const coverHeight = Math.round(windowWidth * COVER_ASPECT);

  const [store, setStore] = useState(null);
  const [products, setProducts] = useState([]);
  const [status, setStatus] = useState('loading'); // loading | ready | gone | error
  const [refreshing, setRefreshing] = useState(false);
  const [coverFailed, setCoverFailed] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);

  const load = useCallback(async () => {
    if (!storeId) {
      setStatus('gone');
      return;
    }
    try {
      // Both together: a shop with no products is still a shop, and a
      // products failure must not leave a half-drawn page.
      const [storeData, productList] = await Promise.all([
        api.stores.getById(storeId),
        fetchStoreProducts(storeId),
      ]);
      if (!storeData?.store?.id) {
        setStatus('gone');
        return;
      }
      setStore(storeData.store);
      setProducts(comingSoonLast(productList));
      setStatus('ready');
    } catch (err) {
      // 404 is the server saying "not for you, or not there" -- the only
      // answer a retry cannot change. Everything else is worth retrying.
      setStatus(err?.status === 404 ? 'gone' : 'error');
    }
  }, [storeId]);

  useEffect(() => { load(); }, [load]);

  useFocusEffect(useCallback(() => { analytics.screenViewed('Store'); }, []));

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const openProduct = useCallback(
    (product) => navigation.navigate('Product', { product }),
    [navigation],
  );

  // The shop's name while it loads, so the header is never blank or wrong:
  // whoever opened this page already knew the name.
  const title = store?.name || storeName || 'Shop';

  useEffect(() => {
    navigation.setOptions?.({ title: status === 'gone' ? 'Shop' : title });
  }, [navigation, title, status]);

  if (status === 'gone') {
    return (
      <View style={styles.centred} testID="store-unavailable">
        <Ionicons name="storefront-outline" size={48} color="#d1d5db" />
        <Text style={styles.goneTitle}>{UNAVAILABLE_TITLE}</Text>
        <Text style={styles.goneMessage}>{UNAVAILABLE_MESSAGE}</Text>
        <Pressable
          style={styles.goneBtn}
          onPress={() => navigation.goBack()}
          accessibilityRole="button"
          testID="store-unavailable-back"
        >
          <Text style={styles.goneBtnText}>Back to shopping</Text>
        </Pressable>
      </View>
    );
  }

  if (status === 'error') {
    return (
      <View style={styles.centred}>
        <LoadErrorState
          title={'Couldn\u2019t load this shop'}
          onRetry={() => { setStatus('loading'); load(); }}
          testID="store-load-error"
        />
      </View>
    );
  }

  if (status === 'loading') {
    return (
      <View style={styles.container} testID="store-loading">
        <Skeleton style={{ width: '100%', height: coverHeight }} />
        <View style={styles.identity}>
          <Skeleton style={styles.logoSkeleton} />
          <Skeleton style={{ width: 160, height: 22, borderRadius: 6 }} />
        </View>
        <ActivityIndicator style={styles.spinner} color="#0a0a0a" />
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#0a0a0a" />}
      testID="store-page"
    >
      {/* The cover. A shop with no banner, or one whose banner will not load,
          gets the same flat charcoal block rather than an empty gap. */}
      {store?.banner_url && !coverFailed ? (
        <Image
          source={{ uri: store.banner_url }}
          style={{ width: '100%', height: coverHeight }}
          resizeMode="cover"
          onError={() => setCoverFailed(true)}
          testID="store-cover"
        />
      ) : (
        <View style={[styles.coverFallback, { height: coverHeight }]} testID="store-cover-fallback" />
      )}

      <View style={styles.identity}>
        {store?.logo_url && !logoFailed ? (
          <Image
            source={{ uri: store.logo_url }}
            style={styles.logo}
            resizeMode="cover"
            onError={() => setLogoFailed(true)}
            testID="store-logo"
          />
        ) : (
          <View style={[styles.logo, styles.logoFallback]} testID="store-logo-fallback">
            <Text style={styles.logoInitial}>{(title[0] || '?').toUpperCase()}</Text>
          </View>
        )}
        <View style={styles.identityText}>
          <Text style={styles.name} testID="store-name">{title}</Text>
          <Text style={styles.count}>
            {products.length === 1 ? '1 item' : `${products.length} items`}
          </Text>
        </View>
      </View>

      {store?.description ? (
        <Text style={styles.description} testID="store-description">{store.description}</Text>
      ) : null}

      {products.length === 0 ? (
        <View style={styles.empty} testID="store-empty">
          <Ionicons name="pricetags-outline" size={40} color="#d1d5db" />
          <Text style={styles.emptyTitle}>{EMPTY_TITLE}</Text>
          <Text style={styles.emptyMessage}>{EMPTY_MESSAGE}</Text>
        </View>
      ) : (
        <View style={styles.grid}>
          {products.map((product) => (
            <HomeProductCard
              key={product.id}
              product={product}
              width={cardWidth}
              // Photos do not slide by themselves here: this page is a list of
              // one shop's goods, and a page of moving cards reads as noise.
              active={false}
              onOpen={openProduct}
              // No onOpenStore: the customer is already in this shop, so the
              // pill stays a plain label rather than a link to where they are.
            />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f8f8f8' },
  content: { paddingBottom: 32 },
  centred: { flex: 1, backgroundColor: '#f8f8f8', alignItems: 'center', justifyContent: 'center', padding: 32, gap: 12 },
  spinner: { marginTop: 32 },

  coverFallback: { width: '100%', backgroundColor: '#0a0a0a' },

  identity: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: LIST_PADDING, marginTop: -28 },
  logo: { width: 72, height: 72, borderRadius: 20, borderWidth: 3, borderColor: '#f8f8f8', backgroundColor: '#fff' },
  logoSkeleton: { width: 72, height: 72, borderRadius: 20 },
  logoFallback: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#111827' },
  logoInitial: { color: '#fff', fontSize: 28, fontWeight: '800' },
  identityText: { flex: 1, paddingTop: 24, gap: 2 },
  name: { fontSize: 24, fontWeight: '800', color: '#0a0a0a' },
  count: { fontSize: 13, fontWeight: '600', color: '#9ca3af', letterSpacing: 0.6 },

  description: { paddingHorizontal: LIST_PADDING, marginTop: 14, fontSize: 15, lineHeight: 22, color: '#4b5563' },

  grid: { paddingHorizontal: LIST_PADDING, paddingTop: 20, gap: 16 },

  empty: { alignItems: 'center', paddingHorizontal: 40, paddingTop: 48, gap: 10 },
  emptyTitle: { fontSize: 18, fontWeight: '800', color: '#0a0a0a', textAlign: 'center' },
  emptyMessage: { fontSize: 14, color: '#6b7280', textAlign: 'center', lineHeight: 20 },

  goneTitle: { fontSize: 20, fontWeight: '800', color: '#0a0a0a', textAlign: 'center' },
  goneMessage: { fontSize: 14, color: '#6b7280', textAlign: 'center', lineHeight: 20 },
  goneBtn: { marginTop: 8, backgroundColor: '#0a0a0a', paddingHorizontal: 22, paddingVertical: 13, borderRadius: 999 },
  goneBtnText: { color: '#fff', fontWeight: '700', letterSpacing: 0.3 },
});
