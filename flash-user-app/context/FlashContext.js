/**
 * flash-user-app/context/FlashContext.js
 *
 * HIGH-4 FIX: Auth tokens (FLASH_TOKEN, FLASH_REFRESH_TOKEN) are now stored
 *   in expo-secure-store (encrypted). Only non-sensitive data (user profile
 *   JSON, cart) remain in AsyncStorage.
 *
 * MEDIUM-9 NOTE: Full context split into AuthContext + CartContext is the
 *   recommended next step. For now, token/auth operations use SecureStore
 *   while keeping the existing API surface so no screens break.
 */

import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import api, { saveTokens, clearTokens } from '../services/api';
import analytics from '../services/analytics';
import { fetchProducts } from '../services/products';
import {
  registerForPush,
  registeredPushToken,
  forgetRegisteredPushToken,
} from '../services/notifications';
import {
  isStockError, issuesFromError, issuesAfterQuantityChange, issuesForCart, issueKey,
} from '../services/stockIssues';

const FlashContext = createContext(null);

// Non-sensitive storage keys (AsyncStorage)
const AS_KEYS = {
  user:       'FLASH_USER',
};
const cartKey = (userId) => (userId ? `FLASH_CART_${userId}` : 'FLASH_CART_ANON');

export const STATUS_STEPS = [
  'Driver Assigned',
  'On the Way to Store',
  'Picking up your Order',
  'On the Way to You',
  'Delivered Successfully',
];

export const FlashProvider = ({ children }) => {
  const [token, setToken]               = useState(null);
  const [user, setUser]                 = useState(null);
  const [cart, setCart]                 = useState([]);
  // Cap drop: cart lines the server last refused at checkout (sold out, not
  // enough left, no longer available), keyed by product + size.
  const [stockIssues, setStockIssues]   = useState({});
  const [orders, setOrders]             = useState([]);
  const [subscription, setSubscription] = useState('payg');
  const [hydrated, setHydrated]         = useState(false);
  const [profile, setProfileState]      = useState({ name: '', address: '', phone: '', email: '' });
  // Products come only from the backend: 'loading' until the first answer,
  // then 'loaded' (possibly an empty list) or 'error'. No demo products.
  const [products, setProducts]         = useState([]);
  const [productsStatus, setProductsStatus] = useState('loading');
  const productsRequestRef = useRef(0);

  // ── Hydrate from storage on mount ────────────────────────────────────────
  useEffect(() => {
    const hydrate = async () => {
      try {
        // Tokens come from SecureStore (encrypted)
        const [storedToken, storedUser] = await Promise.all([
          SecureStore.getItemAsync('FLASH_TOKEN'),
          AsyncStorage.getItem(AS_KEYS.user),
        ]);

        if (storedToken) setToken(storedToken);

        if (storedUser) {
          const u = JSON.parse(storedUser);
          setUser(u);
          setProfileState({
            name: u.name || '', address: u.address || '',
            phone: u.phone || '', email: u.email || '',
          });

          // Cart is non-sensitive — stays in AsyncStorage
          const storedCart = await AsyncStorage.getItem(cartKey(u.id)).catch(() => null);
          if (storedCart) setCart(JSON.parse(storedCart));
        }
      } catch (e) {
        console.warn('Hydration failed', e);
      } finally {
        setHydrated(true);
      }
    };
    hydrate();
  }, []);

  // Load real products from backend. `quiet` (pull to refresh) keeps the
  // current list on screen instead of going back to the loading state, and a
  // failed quiet refresh keeps the products already shown. Only the newest
  // request may update state, so a slow older answer can't overwrite it.
  const reloadProducts = useCallback(async ({ quiet = false } = {}) => {
    const requestId = ++productsRequestRef.current;
    if (!quiet) setProductsStatus('loading');
    try {
      const list = await fetchProducts();
      if (requestId !== productsRequestRef.current) return true;
      setProducts(list);
      setProductsStatus('loaded');
      return true;
    } catch (e) {
      if (requestId !== productsRequestRef.current) return false;
      console.warn('Failed to load products', e?.message);
      setProductsStatus(prev => (quiet && prev === 'loaded' ? 'loaded' : 'error'));
      return false;
    }
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    reloadProducts();
  }, [hydrated, reloadProducts]);

  // Persist cart (non-sensitive — AsyncStorage is fine)
  useEffect(() => {
    if (hydrated) AsyncStorage.setItem(cartKey(user?.id), JSON.stringify(cart));
  }, [cart, hydrated, user?.id]);

  const isAuthenticated = !!token && !!user;

  // ── Auth ──────────────────────────────────────────────────────────────────
  const _postLogin = useCallback(async (data) => {
    // Shared by all four auth paths (password + Apple/Google, new + existing
    // account) — the one place every successful login/signup passes through.
    analytics.identify(data.user?.id);
    // Tokens → SecureStore (encrypted)
    await saveTokens(data.token, data.refreshToken);
    // User profile snapshot → AsyncStorage (non-sensitive)
    await AsyncStorage.setItem(AS_KEYS.user, JSON.stringify(data.user));

    setToken(data.token);
    setUser(data.user);
    setProfileState({
      name: data.user.name || '', address: data.user.address || '',
      phone: data.user.phone || '', email: data.user.email || '',
    });

    const storedCart = await AsyncStorage.getItem(cartKey(data.user.id)).catch(() => null);
    if (storedCart) setCart(JSON.parse(storedCart));
  }, []);

  const login = useCallback(async (email, password) => {
    const data = await api.auth.login(email, password);
    await _postLogin(data);
    analytics.userLoggedIn('password');
    return data;
  }, [_postLogin]);

  const register = useCallback(async (name, email, password, phone, dateOfBirth) => {
    const data = await api.auth.register(name, email, password, phone, dateOfBirth);
    await _postLogin(data);
    analytics.userSignedUp('password');
    return data;
  }, [_postLogin]);

  const loginWithApple = useCallback(async (identityToken, fullName, email) => {
    const data = await api.auth.appleSignIn(identityToken, fullName, email);
    await _postLogin(data);
    if (data.isNewUser) analytics.userSignedUp('apple'); else analytics.userLoggedIn('apple');
    return data;
  }, [_postLogin]);

  const loginWithGoogle = useCallback(async (idToken) => {
    const data = await api.auth.googleSignIn(idToken);
    await _postLogin(data);
    if (data.isNewUser) analytics.userSignedUp('google'); else analytics.userLoggedIn('google');
    return data;
  }, [_postLogin]);

  const acceptTermsAndAuthenticate = useCallback(async () => {
    try { await api.auth.acceptTerms(); } catch (_e) {}
    const updatedUser = { ...user, terms_accepted: true };
    setUser(updatedUser);
    await AsyncStorage.setItem(AS_KEYS.user, JSON.stringify(updatedUser));
  }, [user]);

  const logout = useCallback(async () => {
    // api.auth.logout() revokes the refresh token server-side (POST
    // /auth/logout) before clearing local tokens — previously this only
    // cleared SecureStore locally, leaving the refresh_tokens row live
    // server-side until it expired naturally or the periodic purge job ran.
    // G-C (E6): it also sends this phone's push token, so the server stops
    // this phone getting the account's pushes (only if it still matches).
    const pushToken = await registeredPushToken();
    await api.auth.logout(pushToken);
    await forgetRegisteredPushToken();
    // Clear non-sensitive AsyncStorage data. The cart is intentionally left
    // in place — it's already namespaced per user id (cartKey(user.id)), so
    // there's no leak risk in keeping it, and deleting it here previously
    // meant a user with items in their cart who tapped Logout (a plain "Are
    // you sure?" alert with no mention of the cart) lost it permanently,
    // with nothing waiting for them on their next login.
    await AsyncStorage.multiRemove([AS_KEYS.user]).catch(() => {});
    await AsyncStorage.removeItem('FLASH_CHECKOUT_DRAFT').catch(() => {});

    setToken(null);
    setUser(null);
    setOrders([]);
    setCart([]);
  }, []);

  const handleSessionExpired = useCallback(async () => {
    await clearTokens();
    // The next sign-in registers this phone again.
    await forgetRegisteredPushToken();
    await AsyncStorage.removeItem(AS_KEYS.user).catch(() => {});
    setToken(null);
    setUser(null);
    setOrders([]);
    setCart([]);
  }, []);

  // ── Profile ───────────────────────────────────────────────────────────────
  const updateProfile = useCallback(async (data) => {
    const payload = {
      name:    data?.name    ?? profile.name,
      phone:   data?.phone   ?? profile.phone,
      address: data?.address ?? profile.address,
      email:   data?.email   ?? profile.email,
    };
    const result   = await api.user.updateProfile(payload);
    const nextUser = result.user;
    setUser(nextUser);
    setProfileState({
      name: nextUser.name || '', phone: nextUser.phone || '',
      address: nextUser.address || '', email: nextUser.email || '',
    });
    await AsyncStorage.setItem(AS_KEYS.user, JSON.stringify(nextUser));
    return nextUser;
  }, [profile]);

  // Refresh profile on token change
  useEffect(() => {
    if (!token || !hydrated) return;
    api.user.getProfile()
      .then(async (data) => {
        if (!data?.user) return;
        setUser(data.user);
        setProfileState({
          name: data.user.name || '', address: data.user.address || '',
          phone: data.user.phone || '', email: data.user.email || '',
        });
        await AsyncStorage.setItem(AS_KEYS.user, JSON.stringify(data.user));
      })
      .catch(() => {});
  }, [token, hydrated]);

  // ── Push registration (G-C G6) ───────────────────────────────────────────
  // On sign-in and cold start (may ask for permission) and on every return
  // to the app (never asks; picks up notifications switched on in
  // Settings). The token is sent only when it or the customer changed
  // (services/notifications.js).
  const userId = user?.id ?? null;
  const syncPush = useCallback((ask) => {
    if (!token || !userId) return;
    registerForPush({
      accountId: userId,
      ask,
      send: (pushToken) => api.user.registerPushToken(pushToken),
    });
  }, [token, userId]);

  useEffect(() => {
    if (hydrated) syncPush(true);
  }, [hydrated, syncPush]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') syncPush(false);
    });
    return () => sub.remove();
  }, [syncPush]);

  // ── Cart ──────────────────────────────────────────────────────────────────
  const addToCart = useCallback((product, size, quantity) => {
    // A coming-soon product can't be bought (the server refuses it too).
    if (!size || product?.comingSoon === true) return;
    setCart(prev => {
      const idx = prev.findIndex(i => i.productId === product.id && i.size === size);
      if (idx !== -1) {
        const next = [...prev];
        next[idx] = { ...next[idx], quantity: next[idx].quantity + quantity };
        return next;
      }
      return [...prev, {
        productId: product.id, name: product.name,
        price: product.price, image: product.image,
        size, quantity,
        storeId: product.storeId || null,
        storeName: product.storeName || null,
      }];
    });
  }, []);

  const updateCartQuantity = useCallback((productId, size, quantity) => {
    setStockIssues(prev => issuesAfterQuantityChange(prev, productId, size, Math.max(1, quantity)));
    setCart(prev =>
      prev.map(i => i.productId === productId && i.size === size
        ? { ...i, quantity: Math.max(1, quantity) }
        : i,
      ).filter(i => i.quantity > 0),
    );
  }, []);

  const removeCartItem = useCallback((productId, size) => {
    // The mark goes with the line, so re-adding it later starts clean.
    setStockIssues(prev => {
      const key = issueKey(productId, size);
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setCart(prev => prev.filter(i => !(i.productId === productId && i.size === size)));
  }, []);

  const clearCart = useCallback(() => {
    setStockIssues({});
    setCart([]);
  }, []);

  // ── Orders ────────────────────────────────────────────────────────────────
  // FI-278: no delivery fee or total is sent. The server works both out (the
  // fee from the dropoff point) and never read the client's values anyway.
  const placeOrder = useCallback(async ({
    deliveryMode, timeSlot, subtotal,
    pickupAddress, dropoffAddress,
    requestedDriverId, storeId,
    pickupLat, pickupLng, dropoffLat, dropoffLng,
  }) => {
    const orderData = {
      items:               cart,
      delivery_mode:       deliveryMode,
      time_slot:           timeSlot || 'ASAP',
      subtotal,
      pickup_address:      pickupAddress  || 'Store Address',
      dropoff_address:     dropoffAddress || profile.address || 'Customer Address',
      preferred_driver_id: requestedDriverId || null,
      store_id:            storeId || null,
      pickup_lat:          pickupLat  || null,
      pickup_lng:          pickupLng  || null,
      dropoff_lat:         dropoffLat || null,
      dropoff_lng:         dropoffLng || null,
    };

    let data;
    try {
      data = await api.orders.create(orderData);
    } catch (err) {
      // The server's answer always wins over the (up to a minute old) product
      // list: mark the refused lines, and refresh the list so Home shows the
      // same truth. The error is rethrown for the checkout screen.
      if (isStockError(err)) {
        setStockIssues(issuesFromError(err));
        reloadProducts({ quiet: true });
      }
      throw err;
    }
    setStockIssues({});
    setOrders(prev => [data.order, ...prev]);
    setCart([]);
    analytics.orderPlaced({
      orderId: data.order?.id,
      orderValue: Number(data.order?.total) || 0,
      itemCount: cart.reduce((sum, i) => sum + (i.quantity || 1), 0),
      storeId: storeId || null,
      deliveryType: timeSlot && timeSlot !== 'ASAP' ? 'scheduled' : 'immediate',
    });
    return data.order;
  }, [cart, profile.address, reloadProducts]);

  // A removed line (or an emptied cart) takes its mark with it.
  const cartIssues = useMemo(() => issuesForCart(stockIssues, cart), [stockIssues, cart]);

  const fetchOrders = useCallback(async () => {
    try {
      const data = await api.orders.getAll();
      setOrders(data.orders);
      return true;
    } catch (e) {
      console.warn('Failed to fetch orders', e);
      return false;
    }
  }, []);

  // PR G2 (#108): a return under the Terms, Part B. Sent as multipart so the
  // evidence photos (local image URIs from expo-image-picker) travel with it;
  // items go as a JSON string (the backend parses it). Returns the server's
  // return request (its refund_amount is the amount that counts).
  const requestReturn = useCallback(async (orderId, {
    returnType, resolution, items, reason, conditionsConfirmed, photos = [],
  }) => {
    const form = new FormData();
    form.append('return_type', returnType);
    if (resolution) form.append('resolution', resolution);
    form.append('items', JSON.stringify(items));
    if (reason) form.append('reason', reason);
    form.append('conditions_confirmed', conditionsConfirmed ? 'true' : 'false');
    photos.forEach((p, i) => {
      const isPng = (p.mimeType || '').toLowerCase() === 'image/png';
      const name = `return-${i + 1}.${isPng ? 'png' : 'jpg'}`;
      // On web the picker gives a real File; native uses the URI form.
      if (p.file) form.append('photos', p.file, name);
      else form.append('photos', { uri: p.uri, name, type: isPng ? 'image/png' : 'image/jpeg' });
    });
    const data = await api.orders.returnWithPhotos(orderId, form);
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, return_requested: true } : o));
    return data.returnRequest;
  }, []);

  // ── Context value ─────────────────────────────────────────────────────────
  const value = useMemo(() => ({
    loading: !hydrated,
    isAuthenticated,
    user,
    token,
    profile,
    updateProfile,
    setProfile: setProfileState,
    subscription,
    setSubscription,
    cart,
    addToCart,
    updateCartQuantity,
    removeCartItem,
    clearCart,
    cartIssues,
    placeOrder,
    fetchOrders,
    orders,
    requestReturn,
    products,
    productsStatus,
    reloadProducts,
    statusSteps: STATUS_STEPS,
    login,
    register,
    loginWithApple,
    loginWithGoogle,
    acceptTermsAndAuthenticate,
    logout,
    handleSessionExpired,
  }), [
    hydrated, isAuthenticated, user, token, profile, subscription,
    cart, addToCart, updateCartQuantity, removeCartItem, clearCart, cartIssues,
    placeOrder, fetchOrders, orders, requestReturn, products, productsStatus, reloadProducts,
    login, register, loginWithApple, loginWithGoogle,
    acceptTermsAndAuthenticate, logout, handleSessionExpired, updateProfile,
  ]);

  return <FlashContext.Provider value={value}>{children}</FlashContext.Provider>;
};

export const useFlash = () => {
  const ctx = useContext(FlashContext);
  if (!ctx) throw new Error('useFlash must be used within FlashProvider');
  return ctx;
};
