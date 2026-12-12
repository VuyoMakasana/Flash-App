/**
 * flash-driver-app/app/driver/chat.js
 *
 * Order chat, driver side. Mirrors flash-user-app/screens/ChatScreen.js
 * against the same backend (real `messages` table + Socket.IO room —
 * see backend/src/models/Message.js, backend/src/socket/socketServer.js).
 *
 * Joins via 'join_order_chat', not 'track_order' — 'track_order' is
 * hard-restricted to socket.userRole === 'user' server-side
 * (socketServer.js:162-171) and would silently no-op for a driver.
 */
import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, StyleSheet, FlatList, TextInput,
  TouchableOpacity, KeyboardAvoidingView, Platform,
  ActivityIndicator, Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import driverApi from '../../services/api';
import { openLiveSocket } from '../../services/liveSocket';
import { showingLive, LIVE } from '../../services/notifications';
import { useIsFocused } from '@react-navigation/native';
import { useDriver } from '../../context/DriverContext';
import { LoadErrorNotice } from '../../components/LoadError';
import { alertOnce, alertActionFailed, isConnectionError, CONNECTION_MESSAGE } from '../../services/networkError';
import useRetryOnReturn from '../../hooks/useRetryOnReturn';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

export default function DriverChat() {
  const router          = useRouter();
  const { orderId }     = useLocalSearchParams();
  const { driver, token } = useDriver();

  const [messages, setMessages]   = useState([]);
  const [input, setInput]         = useState('');
  const [loading, setLoading]     = useState(true);
  const [sending, setSending]     = useState(false);
  const [connected, setConnected] = useState(false);
  const [closed,    setClosed]    = useState(false);
  const [blocked,   setBlocked]   = useState(false);
  // G1: a failed history load shows a notice, not an alert.
  const [historyFailed, setHistoryFailed] = useState(false);
  const insets = useSafeAreaInsets();
  const listRef   = useRef(null);
  const socketRef = useRef(null);
  const isFocused = useIsFocused();

  // G6: while this chat is in front and live, its messages appear here, so
  // the same message doesn't also pop up as a banner.
  useEffect(() => {
    if (!orderId || !connected || !isFocused) return undefined;
    return showingLive(LIVE.chat(orderId));
  }, [orderId, connected, isFocused]);

  // ── Load history + connect socket ─────────────────────────────────────────
  useEffect(() => {
    if (!orderId || !token) return;

    let cancelled = false;
    let live = null;

    const init = async () => {
      try {
        const data = await driverApi.messages.getMessages(orderId);
        if (!cancelled) {
          setMessages(data.messages || []);
          setClosed(!!data.closed);
          setBlocked(!!data.blocked);
        }
      } catch (_e) {
        if (!cancelled) setHistoryFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }

      // The screen closed while the history was loading: don't connect.
      if (cancelled) return;

      // G-C (G4): current token on every (re)connect, and back after the
      // server ends the connection (services/liveSocket.js). On a reconnect
      // the history is fetched again, so messages sent meanwhile appear.
      live = openLiveSocket();
      const { socket } = live;
      socketRef.current = socket;
      let hasConnected = false;

      socket.on('connect', () => {
        setConnected(true);
        socket.emit('join_order_chat', { orderId });
        if (hasConnected) {
          driverApi.messages.getMessages(orderId).then((data) => {
            if (!cancelled) setMessages(data.messages || []);
          }).catch(() => {});
        }
        hasConnected = true;
      });

      socket.on('disconnect', () => setConnected(false));

      socket.on('new_message', (data) => {
        if (data.orderId === orderId) {
          setMessages(prev => {
            const exists = prev.some(m => m.id === data.message.id);
            return exists ? prev : [...prev, data.message];
          });
        }
      });
    };

    init();

    return () => {
      cancelled = true;
      if (live) {
        live.socket.emit('leave_order_chat', { orderId });
        live.close();
      }
      socketRef.current = null;
    };
  }, [orderId, token]);

  // ── Auto-scroll to latest ──────────────────────────────────────────────────
  useEffect(() => {
    if (messages.length && listRef.current) {
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 100);
    }
  }, [messages]);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || sending) return;

    setSending(true);
    setInput('');

    const tempMsg = {
      id:          `temp_${Date.now()}`,
      sender_id:   driver?.id,
      sender_role: 'driver',
      content:     text,
      created_at:  new Date().toISOString(),
      pending:     true,
    };
    setMessages(prev => [...prev, tempMsg]);

    try {
      const data = await driverApi.messages.sendMessage(orderId, text);
      setMessages(prev =>
        prev.map(m => m.id === tempMsg.id ? data.message : m)
      );
    } catch (e) {
      setMessages(prev => prev.filter(m => m.id !== tempMsg.id));
      if (e.message?.includes("can't message this")) {
        setBlocked(true);
      } else if (e.message?.includes('conversation has closed')) {
        setClosed(true);
        Alert.alert('Conversation Closed', e.message);
      } else {
        alertOnce('Message not sent', isConnectionError(e) ? CONNECTION_MESSAGE : 'Please try again.');
        setInput(text);
      }
    } finally {
      setSending(false);
    }
  }, [input, sending, orderId, driver]);

  // §2.7 audit — report/block the customer for this order. Reporting never
  // suspends anyone automatically (an admin reviews it); blocking only
  // affects future pairing, not this order already in progress.
  const REPORT_REASONS = [
    'Inappropriate messages',
    'Threatening or abusive behavior',
    'Spam or unwanted contact',
    'Other',
  ];

  // Loads the history again after a failed first load, keeping any message
  // that already arrived over the socket.
  const retryHistory = useCallback(async () => {
    if (!orderId) return;
    try {
      const data = await driverApi.messages.getMessages(orderId);
      const loaded = data.messages || [];
      const ids = new Set(loaded.map(m => m.id));
      setMessages(prev => [...loaded, ...prev.filter(m => !ids.has(m.id))]);
      setClosed(!!data.closed);
      setBlocked(!!data.blocked);
      setHistoryFailed(false);
    } catch (e) {
      if (e?.message !== 'SESSION_EXPIRED') setHistoryFailed(true);
    }
  }, [orderId]);

  useRetryOnReturn(retryHistory, historyFailed);

  const submitReport = async (reason) => {
    try {
      await driverApi.messages.reportUser(orderId, reason);
      Alert.alert('Report submitted', 'Thanks for letting us know — our team will review this.');
    } catch (e) {
      alertActionFailed(e, 'Could not submit report', 'Please try again.');
    }
  };

  const handleReport = () => {
    Alert.alert(
      'Report customer',
      'What happened?',
      [
        ...REPORT_REASONS.map((reason) => ({ text: reason, onPress: () => submitReport(reason) })),
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  const handleBlock = () => {
    Alert.alert(
      'Block this customer?',
      "Messaging and calling with this customer will stop immediately, and you won't be matched with them again on future orders. Your current delivery will still complete normally.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Block',
          style: 'destructive',
          onPress: async () => {
            try {
              await driverApi.messages.blockUser(orderId);
              setBlocked(true);
              Alert.alert('Customer blocked', "Messaging with this customer has stopped, and you won't be matched with them again.");
            } catch (e) {
              alertActionFailed(e, 'Could not block customer', 'Please try again.');
            }
          },
        },
      ],
    );
  };

  const handleMoreOptions = () => {
    Alert.alert(
      'More options',
      null,
      [
        { text: 'Report customer', onPress: handleReport },
        { text: 'Block customer', style: 'destructive', onPress: handleBlock },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  const renderMessage = ({ item: msg }) => {
    const isMe = msg.sender_role === 'driver';
    return (
      <View style={[s.msgRow, isMe ? s.msgRowMe : s.msgRowThem]}>
        <View style={[s.bubble, isMe ? s.bubbleMe : s.bubbleThem, msg.pending && s.bubblePending]}>
          <Text style={[s.msgText, isMe ? s.msgTextMe : s.msgTextThem]}>
            {msg.content}
          </Text>
          <View style={s.msgMeta}>
            <Text style={[s.msgTime, isMe ? s.msgTimeMe : s.msgTimeThem]}>
              {new Date(msg.created_at).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' })}
            </Text>
            {isMe && msg.pending && (
              <Ionicons name="time-outline" size={11} color="rgba(10,10,10,0.6)" />
            )}
            {isMe && !msg.pending && (
              <Ionicons name="checkmark-done" size={11} color="rgba(10,10,10,0.6)" />
            )}
          </View>
        </View>
      </View>
    );
  };

  return (
    <KeyboardAvoidingView
      style={s.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      // G3: the screen has no navigation header and starts at the top of the
      // window, so no offset (90 left a gap above the keyboard).
      keyboardVerticalOffset={0}
    >
      {/* Header */}
      <View style={[s.header, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
          <Ionicons name="chevron-back" size={24} color="#fff" />
        </TouchableOpacity>
        <View style={s.headerCenter}>
          <Text style={s.headerTitle}>Message Customer</Text>
          <View style={s.connectionRow}>
            <View style={[s.dot, { backgroundColor: connected ? '#10b981' : '#6b7280' }]} />
            <Text style={s.connectionText}>
              {connected ? 'Connected — messages are live' : 'Connecting...'}
            </Text>
          </View>
        </View>
        <TouchableOpacity onPress={handleMoreOptions} style={s.backBtn} hitSlop={10}>
          <Ionicons name="ellipsis-horizontal" size={20} color="#fff" />
        </TouchableOpacity>
      </View>

      {historyFailed ? (
        <LoadErrorNotice onRetry={retryHistory} testID="chat-history-notice" />
      ) : null}

      {loading ? (
        <View style={s.center}><ActivityIndicator size="large" color="#f59e0b" /></View>
      ) : messages.length === 0 ? (
        <View style={s.empty}>
          <Ionicons name="chatbubbles-outline" size={40} color="#374151" />
          <Text style={s.emptyTitle}>No messages yet</Text>
          <Text style={s.emptyText}>Send a message to your customer</Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={m => m.id}
          renderItem={renderMessage}
          contentContainerStyle={s.list}
          showsVerticalScrollIndicator={false}
        />
      )}

      {/* Input bar */}
      {blocked ? (
        <View style={s.closedBar}>
          <Ionicons name="ban-outline" size={16} color="#6b7280" />
          <Text style={s.closedText}>{"You can't message this customer."}</Text>
        </View>
      ) : closed ? (
        <View style={s.closedBar}>
          <Ionicons name="lock-closed-outline" size={16} color="#6b7280" />
          <Text style={s.closedText}>This conversation has closed for this order.</Text>
        </View>
      ) : (
        <View style={s.inputBar}>
          <TextInput
            style={s.textInput}
            placeholder="Message your customer..."
            placeholderTextColor="#6b7280"
            value={input}
            onChangeText={setInput}
            multiline
            maxLength={500}
            onSubmitEditing={handleSend}
            returnKeyType="send"
          />
          <TouchableOpacity
            style={[s.sendBtn, (!input.trim() || sending) && s.sendBtnDisabled]}
            onPress={handleSend}
            disabled={!input.trim() || sending}
          >
            {sending
              ? <ActivityIndicator size="small" color="#0a0a0a" />
              : <Ionicons name="send" size={18} color="#0a0a0a" />
            }
          </TouchableOpacity>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  container:  { flex: 1, backgroundColor: '#0a0a0a' },
  center:     { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 20, paddingTop: 60, borderBottomWidth: 1, borderBottomColor: '#1f2937' },
  backBtn:    { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  headerCenter: { alignItems: 'center', gap: 4, flex: 1, minWidth: 0, marginHorizontal: 8 },
  headerTitle: { color: '#fff', fontSize: 16, fontWeight: '700', textAlign: 'center' },
  connectionRow: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '100%' },
  dot:        { width: 7, height: 7, borderRadius: 3.5 },
  connectionText: { color: '#9ca3af', fontSize: 11, fontWeight: '500', flexShrink: 1, textAlign: 'center' },
  list:       { padding: 16, gap: 8, paddingBottom: 8 },
  msgRow:     { flexDirection: 'row' },
  msgRowMe:   { justifyContent: 'flex-end' },
  msgRowThem: { justifyContent: 'flex-start' },
  bubble:     { maxWidth: '78%', borderRadius: 18, paddingHorizontal: 14, paddingVertical: 10, gap: 4 },
  bubbleMe:   { backgroundColor: '#f59e0b', borderBottomRightRadius: 4 },
  bubbleThem: { backgroundColor: '#1a1a1a', borderBottomLeftRadius: 4, borderWidth: 1, borderColor: '#262626' },
  bubblePending: { opacity: 0.7 },
  msgText:    { fontSize: 15, lineHeight: 21 },
  msgTextMe:  { color: '#0a0a0a' },
  msgTextThem:{ color: '#f3f4f6' },
  msgMeta:    { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-end' },
  msgTime:    { fontSize: 10 },
  msgTimeMe:  { color: 'rgba(10,10,10,0.6)' },
  msgTimeThem:{ color: '#6b7280' },
  empty:      { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: '#e5e7eb' },
  emptyText:  { fontSize: 13, color: '#6b7280' },
  inputBar:   { flexDirection: 'row', alignItems: 'flex-end', gap: 10, padding: 12, paddingHorizontal: 16, backgroundColor: '#0a0a0a', borderTopWidth: 1, borderTopColor: '#1f2937' },
  closedBar:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 16, backgroundColor: '#0a0a0a', borderTopWidth: 1, borderTopColor: '#1f2937' },
  closedText: { fontSize: 13, color: '#6b7280', fontWeight: '500', flexShrink: 1, textAlign: 'center' },
  textInput:  { flex: 1, maxHeight: 100, borderWidth: 1, borderColor: '#374151', borderRadius: 22, paddingHorizontal: 16, paddingVertical: 10, fontSize: 15, color: '#fff', backgroundColor: '#1a1a1a' },
  sendBtn:    { width: 44, height: 44, borderRadius: 22, backgroundColor: '#f59e0b', alignItems: 'center', justifyContent: 'center' },
  sendBtnDisabled: { backgroundColor: '#374151' },
});
