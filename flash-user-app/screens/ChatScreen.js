import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, StyleSheet, FlatList, TextInput,
  Pressable, KeyboardAvoidingView, Platform,
  ActivityIndicator, Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRoute, useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { openLiveSocket } from '../services/liveSocket';
import { showingLive, LIVE } from '../services/notifications';
import api from '../services/api';
import { useFlash } from '../context/FlashContext';
import { alertOnce, alertActionFailed, isConnectionError, CONNECTION_MESSAGE } from '../services/networkError';
import { LoadErrorNotice } from '../components/LoadError';
import useRetryOnReturn from '../hooks/useRetryOnReturn';

// The stack header's height on iOS: 44 pt plus the status bar / notch.
const IOS_STACK_HEADER = 44;

// FI-332: while the live connection is down, how often the history is
// re-read. The same 30 s as TrackingScreen's poller (FI-023), and the same
// single-`poller`-variable shape, so this screen cannot repeat FI-023's leak
// (one poller per failed connection attempt, never cleared).
const FALLBACK_POLL_MS = 30 * 1000;

// Keeps messages that arrived live (socket) while a history load was in
// flight, without duplicates, oldest first.
function mergeMessages(current, fromServer) {
  const byId = new Map();
  [...fromServer, ...current.filter(m => !m.pending)].forEach(m => { if (m && m.id) byId.set(m.id, m); });
  const merged = [...byId.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  return [...merged, ...current.filter(m => m.pending)];
}

export default function ChatScreen() {
  const route          = useRoute();
  const { orderId }    = route.params || {};
  const { user }       = useFlash();

  const [messages, setMessages]   = useState([]);
  const [input, setInput]         = useState('');
  const [loading, setLoading]     = useState(true);
  const [sending, setSending]     = useState(false);
  const [connected, setConnected] = useState(false);
  const [closed,    setClosed]    = useState(false);
  const [blocked,   setBlocked]   = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const listRef                   = useRef(null);
  const socketRef                 = useRef(null);
  const isFocused                 = useIsFocused();
  const insets                    = useSafeAreaInsets();

  // G1: a failed history load keeps the chat usable (live messages still
  // arrive) and shows a small notice with Try again, never an alert.
  const loadHistory = useCallback(async () => {
    if (!orderId) return;
    try {
      const data = await api.messages.getMessages(orderId);
      setMessages(prev => mergeMessages(prev, data.messages || []));
      setClosed(!!data.closed);
      setBlocked(!!data.blocked);
      setHistoryFailed(false);
    } catch (e) {
      if (e.message !== 'SESSION_EXPIRED') setHistoryFailed(true);
    }
  }, [orderId]);

  useRetryOnReturn(loadHistory, historyFailed);

  // G6: while this chat is in front and live, its messages appear here, so
  // the same message doesn't also pop up as a banner.
  useEffect(() => {
    if (!orderId || !connected || !isFocused) return undefined;
    return showingLive(LIVE.chat(orderId));
  }, [orderId, connected, isFocused]);

  // ── Load history + connect socket ─────────────────────────────────────────
  useEffect(() => {
    if (!orderId) return;
    let cancelled = false;
    let live = null;
    // FI-332: declared out here, not inside init(), so the cleanup below can
    // clear it however far init() got.
    let poller = null;
    const stopPolling = () => {
      if (poller) { clearInterval(poller); poller = null; }
    };

    const init = async () => {
      // 1. Load message history
      await loadHistory();
      if (cancelled) return; // the screen closed meanwhile: don't connect
      setLoading(false);

      // 2. Connect Socket.io for real-time messages. G-C (G4): the current
      // token on every (re)connect, and back after the server ends the
      // connection (services/liveSocket.js). On a reconnect the history is
      // read again (merged), so messages sent meanwhile appear.
      live = openLiveSocket();
      const { socket } = live;
      socketRef.current = socket;
      let hasConnected = false;

      // FI-332: with the socket down, this screen used to show nothing new
      // until socket.io reconnected — while the customer could still *send*
      // over HTTP, which made it look like the driver was ignoring them.
      // One poller while the connection is down, stopped on reconnect and
      // on unmount. `pollOnce` is just the existing history read, and
      // mergeMessages() already de-duplicates by id and keeps pending
      // sends, so a poll can neither duplicate a message nor drop an
      // optimistic one.
      const pollOnce = async () => {
        live.reconnectIfIdle();
        await loadHistory();
      };
      const startPolling = () => {
        if (poller || cancelled) return;
        poller = setInterval(pollOnce, FALLBACK_POLL_MS);
      };

      socket.on('connect', () => {
        stopPolling();
        setConnected(true);
        socket.emit('track_order', { orderId }); // join the order room
        if (hasConnected) loadHistory();
        hasConnected = true;
      });

      socket.on('disconnect', () => {
        setConnected(false);
        startPolling();
      });
      socket.on('connect_error', startPolling);

      // New message arrives from the driver
      socket.on('new_message', (data) => {
        if (data.orderId === orderId) {
          setMessages(prev => {
            // Deduplicate by id
            const exists = prev.some(m => m.id === data.message.id);
            return exists ? prev : [...prev, data.message];
          });
        }
      });
    };

    init();

    return () => {
      cancelled = true;
      stopPolling();
      if (live) {
        live.socket.emit('stop_tracking', { orderId });
        live.close();
      }
      socketRef.current = null;
    };
  }, [orderId, loadHistory]);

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

    // Optimistic local add
    const tempMsg = {
      id:          `temp_${Date.now()}`,
      sender_id:   user?.id,
      sender_role: 'user',
      content:     text,
      created_at:  new Date().toISOString(),
      pending:     true,
    };
    setMessages(prev => [...prev, tempMsg]);

    try {
      const data = await api.messages.sendMessage(orderId, text);
      // Replace temp with confirmed message
      setMessages(prev =>
        prev.map(m => m.id === tempMsg.id ? data.message : m)
      );
    } catch (e) {
      // Remove temp message on failure
      setMessages(prev => prev.filter(m => m.id !== tempMsg.id));
      if (e.message?.includes("can't message this")) {
        setBlocked(true);
      } else if (e.message?.includes('conversation has closed')) {
        setClosed(true);
        alertOnce('Conversation Closed', e.message);
      } else {
        if (e.message !== 'SESSION_EXPIRED') {
          alertOnce('Message not sent', isConnectionError(e) ? CONNECTION_MESSAGE : 'Please try again.');
        }
        setInput(text); // restore input
      }
    } finally {
      setSending(false);
    }
  }, [input, sending, orderId, user]);

  // §2.7 audit — report/block the driver for this order. Reporting never
  // suspends anyone automatically (an admin reviews it); blocking only
  // affects future pairing, not this order already in progress.
  const REPORT_REASONS = [
    'Inappropriate messages',
    'Threatening or abusive behavior',
    'Spam or unwanted contact',
    'Other',
  ];

  const submitReport = async (reason) => {
    try {
      await api.messages.reportUser(orderId, reason);
      Alert.alert('Report submitted', 'Thanks for letting us know — our team will review this.');
    } catch (e) {
      alertActionFailed(e, 'Could not submit report', 'Please try again.');
    }
  };

  const handleReport = () => {
    Alert.alert(
      'Report driver',
      'What happened?',
      [
        ...REPORT_REASONS.map((reason) => ({ text: reason, onPress: () => submitReport(reason) })),
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  const handleBlock = () => {
    Alert.alert(
      'Block this driver?',
      "Messaging and calling with this driver will stop immediately, and you won't be paired with them again on future orders. Your current delivery will still complete normally.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Block',
          style: 'destructive',
          onPress: async () => {
            try {
              await api.messages.blockUser(orderId);
              setBlocked(true);
              Alert.alert('Driver blocked', "Messaging with this driver has stopped, and you won't be matched with them again.");
            } catch (e) {
              alertActionFailed(e, 'Could not block driver', 'Please try again.');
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
        { text: 'Report driver', onPress: handleReport },
        { text: 'Block driver', style: 'destructive', onPress: handleBlock },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  const renderMessage = ({ item: msg }) => {
    const isMe = msg.sender_role === 'user';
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
              <Ionicons name="time-outline" size={11} color="rgba(255,255,255,0.6)" />
            )}
            {isMe && !msg.pending && (
              <Ionicons name="checkmark-done" size={11} color="rgba(255,255,255,0.8)" />
            )}
          </View>
        </View>
      </View>
    );
  };

  if (loading) {
    return <View style={s.center}><ActivityIndicator size="large" color="#0a0a0a" /></View>;
  }

  return (
    <KeyboardAvoidingView
      style={s.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + IOS_STACK_HEADER : 90}
    >
      {/* Header info */}
      <View style={s.header}>
        <View style={[s.dot, { backgroundColor: connected ? '#10b981' : '#9ca3af' }]} />
        <Text style={s.headerText}>
          {connected ? 'Connected — messages are live' : 'Connecting...'}
        </Text>
        <Pressable style={s.moreBtn} onPress={handleMoreOptions} hitSlop={10}>
          <Ionicons name="ellipsis-horizontal" size={18} color="#6b7280" />
        </Pressable>
      </View>

      {historyFailed ? (
        <LoadErrorNotice
          message="Couldn’t load earlier messages."
          onRetry={loadHistory}
          testID="chat-history-notice"
        />
      ) : null}

      {/* Messages list */}
      {messages.length === 0 ? (
        <View style={s.empty}>
          <Ionicons name="chatbubbles-outline" size={40} color="#d1d5db" />
          <Text style={s.emptyTitle}>No messages yet</Text>
          <Text style={s.emptyText}>Send a message to your driver</Text>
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
          <Ionicons name="ban-outline" size={16} color="#9ca3af" />
          <Text style={s.closedText}>You can't message this driver.</Text>
        </View>
      ) : closed ? (
        <View style={s.closedBar}>
          <Ionicons name="lock-closed-outline" size={16} color="#9ca3af" />
          <Text style={s.closedText}>This conversation has closed for this order.</Text>
        </View>
      ) : (
        <View style={s.inputBar}>
          <TextInput
            style={s.textInput}
            placeholder="Message your driver..."
            placeholderTextColor="#9ca3af"
            value={input}
            onChangeText={setInput}
            multiline
            maxLength={500}
            onSubmitEditing={handleSend}
            returnKeyType="send"
          />
          <Pressable
            style={[s.sendBtn, (!input.trim() || sending) && s.sendBtnDisabled]}
            onPress={handleSend}
            disabled={!input.trim() || sending}
          >
            {sending
              ? <ActivityIndicator size="small" color="#fff" />
              : <Ionicons name="send" size={18} color="#fff" />
            }
          </Pressable>
        </View>
      )}
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f7f7f7' },
  center:    { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header:    { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, paddingHorizontal: 16, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#f3f4f6' },
  dot:       { width: 8, height: 8, borderRadius: 4 },
  headerText:{ color: '#6b7280', fontSize: 12, fontWeight: '500', flex: 1 },
  moreBtn:   { padding: 4 },
  list:      { padding: 16, gap: 8, paddingBottom: 8 },
  msgRow:    { flexDirection: 'row' },
  msgRowMe:  { justifyContent: 'flex-end' },
  msgRowThem:{ justifyContent: 'flex-start' },
  bubble:    { maxWidth: '78%', borderRadius: 18, paddingHorizontal: 14, paddingVertical: 10, gap: 4 },
  bubbleMe:  { backgroundColor: '#0a0a0a', borderBottomRightRadius: 4 },
  bubbleThem:{ backgroundColor: '#fff', borderBottomLeftRadius: 4, shadowColor: '#000', shadowOpacity: 0.05, shadowRadius: 4, elevation: 1 },
  bubblePending: { opacity: 0.7 },
  msgText:   { fontSize: 15, lineHeight: 21 },
  msgTextMe: { color: '#fff' },
  msgTextThem:{ color: '#111827' },
  msgMeta:   { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-end' },
  msgTime:   { fontSize: 10 },
  msgTimeMe: { color: 'rgba(255,255,255,0.6)' },
  msgTimeThem:{ color: '#9ca3af' },
  empty:     { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10 },
  emptyTitle:{ fontSize: 16, fontWeight: '600', color: '#374151' },
  emptyText: { fontSize: 13, color: '#9ca3af' },
  inputBar:  { flexDirection: 'row', alignItems: 'flex-end', gap: 10, padding: 12, paddingHorizontal: 16, backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#f3f4f6' },
  closedBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 16, backgroundColor: '#f9fafb', borderTopWidth: 1, borderTopColor: '#f3f4f6' },
  closedText:{ fontSize: 13, color: '#9ca3af', fontWeight: '500', flexShrink: 1, textAlign: 'center' },
  textInput: { flex: 1, maxHeight: 100, borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 22, paddingHorizontal: 16, paddingVertical: 10, fontSize: 15, color: '#111827', backgroundColor: '#f9fafb' },
  sendBtn:   { width: 44, height: 44, borderRadius: 22, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center' },
  sendBtnDisabled: { backgroundColor: '#d1d5db' },
});
