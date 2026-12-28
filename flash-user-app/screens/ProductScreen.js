import React, { useState, useCallback } from 'react';
import { View, Text, Pressable, StyleSheet, ScrollView, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation, useRoute, useFocusEffect } from '@react-navigation/native';
import { useFlash } from '../context/FlashContext';
import analytics from '../services/analytics';
import ProductGallery from '../components/ProductGallery';
import { isOneSizeLabel, sizeStock } from '../services/products';
import useLargeText from '../hooks/useLargeText';

export const SOLD_OUT_TEXT = 'Sold out — wait for the next drop';
export const COMING_SOON_TEXT = "Coming soon — can't be bought yet";

export default function ProductScreen() {
  const navigation = useNavigation();
  const route = useRoute();
  const { product } = route.params;
  const { addToCart, cart } = useFlash();
  const sizes = product.sizes || [];
  // Exactly one size: it is chosen for the customer, and no size buttons are
  // shown. A one-size label ("One Size") reads "One size · Adjustable".
  const singleSize = sizes.length === 1 ? sizes[0] : null;
  const [selectedSize, setSelectedSize] = useState(singleSize);
  const [quantity, setQuantity] = useState(1);
  const largeText = useLargeText();
  const images = product.images?.length ? product.images : [product.image];

  // Coming soon: shown in full (photos, description, sizes) but nothing can
  // be chosen or added; the server refuses it anyway.
  const comingSoon = product.comingSoon === true;

  // Stock as the product list last said (up to a minute old); checkout's
  // answer from the server always wins.
  const selected = selectedSize && !comingSoon ? sizeStock(product, selectedSize) : null;
  const soldOut = !comingSoon && (product.soldOut === true || (selected ? !selected.inStock : false));
  const left = !soldOut && selected ? selected.left : null;
  const atMax = left != null && quantity >= left;

  const chooseSize = (size) => {
    setSelectedSize(size);
    const { left: sizeLeft } = sizeStock(product, size);
    if (sizeLeft != null) setQuantity((q) => Math.min(q, sizeLeft));
  };

  useFocusEffect(useCallback(() => { analytics.screenViewed('Product'); }, []));

  const cartCount = cart.reduce((s, i) => s + i.quantity, 0);

  const handleAddToCart = () => {
    if (soldOut || comingSoon) return;
    if (!selectedSize) {
      Alert.alert('Select a size', 'Please choose a size before adding to cart.');
      return;
    }
    addToCart(product, selectedSize, quantity);
    Alert.alert('Added to cart', `${product.name} (${selectedSize}) x${quantity} added.`, [
      { text: 'Keep browsing', style: 'cancel' },
      { text: 'View Cart', onPress: () => navigation.navigate('Cart') },
    ]);
  };

  return (
    <View style={styles.container}>
      <ScrollView showsVerticalScrollIndicator={false}>
        <ProductGallery images={images} />

        {/* Back + Cart */}
        <View style={styles.topRow}>
          <Pressable style={styles.iconBtn} onPress={() => navigation.goBack()}>
            <Ionicons name="arrow-back" size={20} color="#0a0a0a" />
          </Pressable>
          <Pressable style={styles.iconBtn} onPress={() => navigation.navigate('Cart')}>
            <Ionicons name="bag-outline" size={20} color="#0a0a0a" />
            {cartCount > 0 && (
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{cartCount}</Text>
              </View>
            )}
          </Pressable>
        </View>

        <View style={styles.content}>
          {/* Stage 0 PR 12: the brand keeps the pill HERE -- it moved off the
              card, where the shop's name took its place, and was not
              deleted (founder's decision, 2026-12-28). */}
          {product.badge && <View style={styles.tag}><Text style={styles.tagText}>{product.badge}</Text></View>}
          <Text style={styles.name}>{product.name}</Text>
          <Text style={styles.category}>{product.category}</Text>

          {/* Who the customer is buying from. Absent on products from an
              older backend, or cached before this update, and the page then
              reads exactly as it does today. */}
          {product.store?.id ? (
            <Pressable
              style={styles.soldBy}
              onPress={() => navigation.navigate('Store', { storeId: product.store.id, storeName: product.store.name })}
              accessibilityRole="button"
              accessibilityLabel={`Sold by ${product.store.name}. Visit this shop.`}
              hitSlop={6}
              testID="product-sold-by"
            >
              <Text style={styles.soldByLabel}>Sold by</Text>
              <Text style={styles.soldByName} numberOfLines={1}>{product.store.name}</Text>
              <Ionicons name="chevron-forward" size={14} color="#6b7280" />
            </Pressable>
          ) : null}
          <Text style={styles.price}>R{product.price}</Text>
          <Text style={styles.desc}>{product.description}</Text>

          {/* Sizes */}
          {singleSize ? (
            <Text style={styles.oneSize} testID="single-size">
              {isOneSizeLabel(singleSize) ? 'One size · Adjustable' : `Size ${singleSize}`}
            </Text>
          ) : comingSoon ? (
            // The sizes it will come in, for information only.
            <>
              <Text style={styles.label}>Sizes</Text>
              <View style={styles.sizes} testID="coming-soon-sizes">
                {sizes.map(size => (
                  <View key={size} style={styles.sizeBtn}>
                    <Text style={styles.sizeText}>{size}</Text>
                  </View>
                ))}
              </View>
            </>
          ) : (
            <>
              <Text style={styles.label}>Select Size</Text>
              <View style={styles.sizes}>
                {sizes.map(size => {
                  const out = !sizeStock(product, size).inStock;
                  return (
                    <Pressable
                      key={size}
                      style={[styles.sizeBtn, selectedSize === size && styles.sizeBtnActive, out && styles.sizeBtnOut]}
                      onPress={() => chooseSize(size)}
                      disabled={out}
                      accessibilityState={{ disabled: out, selected: selectedSize === size }}
                      accessibilityLabel={out ? `${size}, sold out` : size}
                    >
                      <Text style={[styles.sizeText, selectedSize === size && styles.sizeTextActive, out && styles.sizeTextOut]}>{size}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          )}

          {left != null && <Text style={styles.left} testID="stock-left">Only {left} left</Text>}

          {/* Quantity */}
          {!soldOut && !comingSoon && (
            <>
              <Text style={styles.label}>Quantity</Text>
              <View style={styles.qtyRow}>
                <Pressable style={styles.qtyBtn} onPress={() => setQuantity(q => Math.max(1, q - 1))}>
                  <Ionicons name="remove" size={20} color="#111827" />
                </Pressable>
                <Text style={styles.qty}>{quantity}</Text>
                <Pressable
                  style={[styles.qtyBtn, atMax && styles.qtyBtnDisabled]}
                  onPress={() => setQuantity(q => q + 1)}
                  disabled={atMax}
                  accessibilityState={{ disabled: atMax }}
                  testID="qty-plus"
                >
                  <Ionicons name="add" size={20} color="#111827" />
                </Pressable>
              </View>
            </>
          )}
        </View>
      </ScrollView>

      <View style={[styles.footer, largeText && styles.footerStacked]}>
        <View>
          <Text style={styles.totalLabel}>{comingSoon ? 'Price' : 'Total'}</Text>
          <Text style={styles.total}>R{product.price * quantity}</Text>
        </View>
        {comingSoon ? (
          <Pressable
            style={[styles.addBtn, styles.soldOutBtn, largeText && styles.soldOutBtnStacked]}
            disabled
            accessibilityRole="button"
            accessibilityState={{ disabled: true }}
            testID="coming-soon-button"
          >
            <Text style={[styles.addText, styles.soldOutText]}>{COMING_SOON_TEXT}</Text>
          </Pressable>
        ) : soldOut ? (
          <Pressable
            style={[styles.addBtn, styles.soldOutBtn, largeText && styles.soldOutBtnStacked]}
            disabled
            accessibilityRole="button"
            accessibilityState={{ disabled: true }}
            testID="sold-out-button"
          >
            <Text style={[styles.addText, styles.soldOutText]}>{SOLD_OUT_TEXT}</Text>
          </Pressable>
        ) : (
          <Pressable style={styles.addBtn} onPress={handleAddToCart} accessibilityRole="button">
            <Ionicons name="bag-add-outline" size={20} color="#fff" />
            <Text style={styles.addText}>Add to Cart</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  topRow: { position: 'absolute', top: 50, left: 0, right: 0, flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 16 },
  iconBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center', shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 8, elevation: 3 },
  badge: { position: 'absolute', top: -4, right: -4, backgroundColor: '#0a0a0a', borderRadius: 10, minWidth: 16, height: 16, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#fff', fontSize: 9, fontWeight: '800' },
  content: { padding: 20, gap: 10 },
  tag: { alignSelf: 'flex-start', backgroundColor: '#0a0a0a', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
  tagText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  soldBy: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 2 },
  soldByLabel: { fontSize: 13, color: '#9ca3af', fontWeight: '600' },
  soldByName: { fontSize: 13, color: '#0a0a0a', fontWeight: '800', flexShrink: 1 },
  name: { fontSize: 24, fontWeight: '900', color: '#0a0a0a' },
  category: { color: '#9ca3af', fontWeight: '600' },
  price: { fontSize: 22, fontWeight: '900', color: '#0a0a0a' },
  desc: { color: '#4b5563', lineHeight: 22 },
  label: { fontWeight: '800', color: '#111827', fontSize: 16, marginTop: 8 },
  sizes: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  sizeBtn: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12, backgroundColor: '#f3f4f6', borderWidth: 1, borderColor: '#e5e7eb' },
  sizeBtnActive: { backgroundColor: '#0a0a0a', borderColor: '#0a0a0a' },
  sizeText: { fontWeight: '700', color: '#374151' },
  sizeTextActive: { color: '#fff' },
  sizeBtnOut: { opacity: 0.4 },
  sizeTextOut: { textDecorationLine: 'line-through' },
  oneSize: { fontWeight: '700', color: '#111827', fontSize: 15, marginTop: 8 },
  left: { color: '#0a0a0a', fontWeight: '800', fontSize: 14 },
  qtyBtnDisabled: { opacity: 0.4 },
  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: 20 },
  qtyBtn: { width: 40, height: 40, borderRadius: 12, backgroundColor: '#f3f4f6', alignItems: 'center', justifyContent: 'center' },
  qty: { fontSize: 20, fontWeight: '800', color: '#0a0a0a', minWidth: 30, textAlign: 'center' },
  footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 20, borderTopWidth: 1, borderTopColor: '#f3f4f6' },
  // G-A2: with very large text the button goes under the total, full width.
  footerStacked: { flexDirection: 'column', alignItems: 'stretch', justifyContent: 'flex-start', gap: 12 },
  totalLabel: { color: '#9ca3af', fontWeight: '600' },
  total: { fontSize: 22, fontWeight: '900', color: '#0a0a0a' },
  addBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: '#0a0a0a', paddingHorizontal: 28, paddingVertical: 16, borderRadius: 14 },
  addText: { color: '#fff', fontWeight: '800', fontSize: 16, flexShrink: 1, textAlign: 'center' },
  soldOutBtn: { flex: 1, marginLeft: 16, justifyContent: 'center', backgroundColor: '#e5e7eb', paddingHorizontal: 16 },
  soldOutBtnStacked: { flex: 0, marginLeft: 0 },
  soldOutText: { color: '#374151', fontSize: 14, textAlign: 'center' },
});
