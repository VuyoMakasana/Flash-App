import React, { useState, useCallback } from 'react';
import { View, Image, FlatList, StyleSheet, useWindowDimensions } from 'react-native';
import Skeleton from './Skeleton';

export const GALLERY_HEIGHT = 380;

/**
 * Cap drop: the product's photos, swiped one page at a time, with page dots.
 * Plain FlatList paging (no library). Photos are shown whole ("contain") on
 * white, so a product shot is never cropped. Each photo has its own loading
 * placeholder until it has loaded (or failed).
 *
 * Feed phase 1: the Feed reuses it for a post's photos, inside a card, so the
 * size, the fit and the test ids can be given. The defaults are the product
 * page's (full width, GALLERY_HEIGHT, "contain", "product-…" ids).
 */
export default function ProductGallery({
  images, width: givenWidth, height = GALLERY_HEIGHT, resizeMode = 'contain', testIDPrefix = 'product',
}) {
  const { width: windowWidth } = useWindowDimensions();
  const width = givenWidth || windowWidth;
  const [index, setIndex] = useState(0);
  const [loaded, setLoaded] = useState({});

  const onMomentumScrollEnd = useCallback((e) => {
    const x = e?.nativeEvent?.contentOffset?.x || 0;
    if (width > 0) setIndex(Math.round(x / width));
  }, [width]);

  const renderItem = useCallback(({ item, index: i }) => (
    <View style={{ width, height }}>
      <Image
        source={{ uri: item }}
        style={[styles.img, { width, height }]}
        resizeMode={resizeMode}
        onLoadEnd={() => setLoaded((prev) => ({ ...prev, [i]: true }))}
        testID={i === 0 ? `${testIDPrefix}-image` : `${testIDPrefix}-image-${i}`}
        accessibilityLabel={`Photo ${i + 1} of ${images.length}`}
      />
      {!loaded[i] && (
        <Skeleton
          width="100%"
          height={height}
          radius={0}
          style={styles.skeleton}
          testID={i === 0 ? `${testIDPrefix}-image-skeleton` : `${testIDPrefix}-image-skeleton-${i}`}
        />
      )}
    </View>
  ), [width, height, resizeMode, testIDPrefix, loaded, images.length]);

  return (
    <View style={styles.wrap}>
      <FlatList
        data={images}
        keyExtractor={(uri, i) => `${i}-${uri}`}
        renderItem={renderItem}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onMomentumScrollEnd}
        getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
        scrollEnabled={images.length > 1}
        testID={`${testIDPrefix}-gallery`}
      />
      {images.length > 1 && (
        <View style={styles.dots} testID={`${testIDPrefix}-gallery-dots`} accessibilityLabel={`Photo ${index + 1} of ${images.length}`}>
          {images.map((uri, i) => (
            <View
              key={`${i}-${uri}`}
              style={[styles.dot, i === index && styles.dotActive]}
              testID={i === index ? 'gallery-dot-active' : 'gallery-dot'}
            />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { backgroundColor: '#fff' },
  img: { backgroundColor: '#fff' },
  skeleton: { position: 'absolute', top: 0, left: 0 },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 6, paddingVertical: 10, backgroundColor: '#fff' },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#d1d5db' },
  dotActive: { width: 18, backgroundColor: '#0a0a0a' },
});
