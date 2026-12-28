/**
 * The product card on Home (`launch/home-card`, founder's card spec).
 *
 * Single column, full width, rounded white card. A large 4:3 white photo
 * area shows each photo WHOLE ("contain", never cropped), with the shop pill
 * and the "Sold out" label (#117) on top and page dots when there is more
 * than one photo. Below: name, "CATEGORY • SIZE", price, and a round black
 * bag button.
 *
 * THE PILL IS THE SHOP (Stage 0 PR 12, founder's decision 2026-12-28), and
 * tapping it opens that shop's page. When the product carries no shop -- an
 * older backend, or products cached before this update -- it falls back to
 * the brand and is not tappable, which is exactly how the card behaves today.
 * See services/productCard.js's cardPill.
 *
 * The card only OPENS the product screen: tapping the card, a photo or the
 * bag button all call `onOpen(product)`. Nothing here adds to the bag; the
 * customer chooses and buys on the product screen, as before.
 *
 * Photos slide by themselves (useAutoCarousel) only while `active` (Home is
 * focused and this card is visible); the customer can swipe them too, and a
 * swipe never opens the product. Only photos already shown, the current one
 * and the next one are loaded; a photo that fails shows a plain placeholder.
 */
import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, Image, FlatList, Pressable, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import useAutoCarousel from '../hooks/useAutoCarousel';
import { cardDetailLine, cardPhotos, cardPill, cardPrice } from '../services/productCard';

export const CARD_RADIUS = 20;
export const PHOTO_ASPECT = 3 / 4; // height / width (4:3)

function HomeProductCard({ product, width, active, onOpen, onOpenStore }) {
  const photos = cardPhotos(product);
  const pill = cardPill(product);
  const photoHeight = Math.round(width * PHOTO_ASPECT);
  const { index, onInteractionStart, onInteractionEnd, onSwipedTo } = useAutoCarousel({ images: photos, active });

  const [failed, setFailed] = useState({});
  const [seen, setSeen] = useState(() => new Set([0]));
  const listRef = useRef(null);
  const shownIndex = useRef(0);

  const open = useCallback(() => onOpen(product), [onOpen, product]);

  // Only a shop pill goes anywhere, and only when Home passed a handler --
  // so a screen that reuses this card without one simply gets a plain pill.
  const openStore = useCallback(() => {
    if (pill?.storeId && onOpenStore) onOpenStore(pill.storeId, pill.label);
  }, [pill, onOpenStore]);
  const pillTappable = Boolean(pill?.storeId && onOpenStore);

  // Remember every photo shown, so going back never reloads from scratch.
  useEffect(() => {
    setSeen((prev) => (prev.has(index) ? prev : new Set(prev).add(index)));
  }, [index]);

  // An automatic step scrolls the list; a customer's own swipe is already there.
  useEffect(() => {
    if (index === shownIndex.current || width <= 0) return;
    shownIndex.current = index;
    listRef.current?.scrollToOffset?.({ offset: index * width, animated: true });
  }, [index, width]);

  const onMomentumScrollEnd = useCallback((e) => {
    const x = e?.nativeEvent?.contentOffset?.x || 0;
    if (width <= 0) return;
    const i = Math.round(x / width);
    shownIndex.current = i;
    onSwipedTo(i);
  }, [width, onSwipedTo]);

  const next = photos.length > 1 ? (index + 1) % photos.length : index;

  const renderPhoto = useCallback(({ item, index: i }) => {
    const load = seen.has(i) || i === index || i === next;
    return (
      <View style={[styles.page, { width, height: photoHeight }]}>
        {failed[i] ? (
          <View style={styles.placeholder} testID={`home-card-photo-failed-${i}`}>
            <Ionicons name="image-outline" size={32} color="#d1d5db" />
          </View>
        ) : load ? (
          <Image
            source={{ uri: item }}
            style={{ width, height: photoHeight }}
            resizeMode="contain"
            onError={() => setFailed((prev) => ({ ...prev, [i]: true }))}
            testID={`home-card-photo-${i}`}
            accessibilityLabel={`${product.name}, photo ${i + 1} of ${photos.length}`}
          />
        ) : null}
      </View>
    );
  }, [seen, index, next, failed, width, photoHeight, product.name, photos.length]);

  return (
    <Pressable
      style={styles.card}
      onPress={open}
      testID={`home-card-${product.id}`}
    >
      <View style={[styles.photoArea, { height: photoHeight }]}>
        {photos.length > 0 ? (
          <FlatList
            ref={listRef}
            data={photos}
            keyExtractor={(uri, i) => `${i}-${uri}`}
            renderItem={renderPhoto}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            scrollEnabled={photos.length > 1}
            getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
            // A card has a handful of photos: every page is laid out, but only
            // pages already seen, the current one and the next load an image.
            initialNumToRender={photos.length}
            onTouchStart={onInteractionStart}
            onTouchEnd={onInteractionEnd}
            onTouchCancel={onInteractionEnd}
            onScrollBeginDrag={onInteractionStart}
            onScrollEndDrag={onInteractionEnd}
            onMomentumScrollEnd={onMomentumScrollEnd}
            testID={`home-card-photos-${product.id}`}
          />
        ) : (
          <View style={styles.placeholder} testID={`home-card-photo-failed-0`}>
            <Ionicons name="image-outline" size={32} color="#d1d5db" />
          </View>
        )}

        {pill ? (
          <Pressable
            style={styles.badgeTag}
            onPress={pillTappable ? openStore : undefined}
            disabled={!pillTappable}
            // A plain brand pill must not read as a button to a screen reader.
            accessibilityRole={pillTappable ? 'button' : undefined}
            accessibilityLabel={pillTappable ? `Visit ${pill.label}` : pill.label}
            hitSlop={8}
            testID={pillTappable ? `home-card-shop-${product.id}` : `home-card-brand-${product.id}`}
          >
            <Text style={styles.badgeTagText} numberOfLines={1}>{pill.label}</Text>
          </Pressable>
        ) : null}
        {/* Coming soon: visible, not buyable yet. It takes the sold-out slot
            (a coming-soon product is never sold out). */}
        {product.comingSoon ? (
          <View style={[styles.soldOutTag, styles.comingSoonTag]} testID={`coming-soon-${product.id}`}>
            <Text style={[styles.soldOutTagText, styles.comingSoonTagText]}>Coming soon</Text>
          </View>
        ) : null}
        {/* Sold out stays visible (the next drop restocks it), marked on the photo. */}
        {!product.comingSoon && product.soldOut ? (
          <View style={styles.soldOutTag} testID={`sold-out-${product.id}`}>
            <Text style={styles.soldOutTagText}>Sold out</Text>
          </View>
        ) : null}

        {photos.length > 1 ? (
          <View
            style={styles.dots}
            pointerEvents="none"
            testID={`home-card-dots-${product.id}`}
            accessibilityLabel={`Photo ${index + 1} of ${photos.length}`}
          >
            {photos.map((uri, i) => (
              <View key={`${i}-${uri}`} style={[styles.dot, i === index && styles.dotActive]} />
            ))}
          </View>
        ) : null}
      </View>

      <View style={styles.info}>
        <View style={styles.text}>
          <Text style={styles.name} numberOfLines={2}>{product.name}</Text>
          <Text style={styles.detail} numberOfLines={1}>{cardDetailLine(product)}</Text>
          <Text style={styles.price}>{cardPrice(product.price)}</Text>
        </View>
        <Pressable
          style={styles.bagBtn}
          onPress={open}
          accessibilityRole="button"
          accessibilityLabel={`View ${product.name}`}
          hitSlop={6}
          testID={`home-card-bag-${product.id}`}
        >
          <Ionicons name="bag-outline" size={22} color="#fff" />
        </Pressable>
      </View>
    </Pressable>
  );
}

export default memo(HomeProductCard);

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#fff', borderRadius: CARD_RADIUS, overflow: 'hidden',
    shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 2,
  },
  photoArea: { backgroundColor: '#fff' },
  page: { backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  placeholder: { flex: 1, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center', backgroundColor: '#f3f4f6' },
  // G-A2: each corner tag keeps to its own half, so with very large text
  // they wrap instead of overlapping.
  badgeTag: { position: 'absolute', top: 14, left: 14, maxWidth: '45%', backgroundColor: '#0a0a0a', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
  badgeTagText: { color: '#fff', fontSize: 11, fontWeight: '700', letterSpacing: 0.3 },
  soldOutTag: { position: 'absolute', top: 14, right: 14, maxWidth: '45%', backgroundColor: '#fff', borderWidth: 1, borderColor: '#0a0a0a', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
  soldOutTagText: { color: '#0a0a0a', fontSize: 11, fontWeight: '800', letterSpacing: 0.3 },
  comingSoonTag: { backgroundColor: '#0a0a0a' },
  comingSoonTagText: { color: '#fff' },
  dots: { position: 'absolute', bottom: 12, left: 0, right: 0, flexDirection: 'row', justifyContent: 'center', gap: 6 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#d1d5db' },
  dotActive: { width: 18, backgroundColor: '#0a0a0a' },
  info: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: 18, paddingTop: 14, paddingBottom: 18, gap: 12 },
  text: { flex: 1, gap: 4 },
  name: { fontSize: 20, fontWeight: '800', color: '#0a0a0a' },
  detail: { fontSize: 12, fontWeight: '600', color: '#9ca3af', letterSpacing: 1.2 },
  price: { fontSize: 24, fontWeight: '800', color: '#0a0a0a', marginTop: 4 },
  bagBtn: { width: 48, height: 48, borderRadius: 24, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center' },
});
