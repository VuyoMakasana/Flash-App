import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, FlatList, TouchableOpacity, ScrollView,
  Image, TextInput, Alert, ActivityIndicator, RefreshControl, useWindowDimensions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import api from '../services/api';
import { alertActionFailed } from '../services/networkError';
import { normaliseProduct } from '../services/products';
import {
  isFeedOff, appendPosts, postPhotos, postAuthor, COMMENT_MAX,
} from '../services/feed';
import { LoadErrorState, LoadErrorNotice } from '../components/LoadError';
import ProductGallery from '../components/ProductGallery';
import FeedReportSheet from '../components/FeedReportSheet';
import useRetryOnReturn from '../hooks/useRetryOnReturn';

// Feed phase 1: stores post; customers look, like, comment, report and block.
// Customers can't post (the server refuses it), so there is no composer.
//
// While the Feed is switched off the list answers feed_enabled: false and the
// screen says the Feed is coming soon. If it is switched off while the screen
// is open, the next action answers 503 FEATURE_OFF and the screen reloads into
// the same state.

const CARD_MARGIN = 12;

// On iOS a modal opened while an alert is still closing may never appear, so
// the report sheet opens once the alert has gone.
const AFTER_ALERT_MS = 350;
const afterAlert = (fn) => setTimeout(fn, AFTER_ALERT_MS);

export default function FeedScreen({ navigation }) {
  const { width: windowWidth } = useWindowDimensions();
  const photoSize = Math.max(0, windowWidth - CARD_MARGIN * 2);

  const [posts, setPosts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [feedOff, setFeedOff] = useState(false);
  // G1: a failed load never shows an alert. loadFailed: the first page (or a
  // refresh) failed; moreFailed: the next page failed. While moreFailed is
  // set, scrolling to the end never asks again by itself; only "Try again", a
  // pull to refresh or coming back to the screen does.
  const [loadFailed, setLoadFailed] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [commentInputs, setCommentInputs] = useState({});
  const [expandedComments, setExpandedComments] = useState({});
  const [comments, setComments] = useState({});
  const [commentsFailed, setCommentsFailed] = useState({});
  const [reportTarget, setReportTarget] = useState(null);

  // FI-227: every first-page load (first open, pull to refresh, Try again)
  // starts a new generation. A next-page answer from an older generation is
  // dropped, with its loading-state cleanup, so it can't be appended after a
  // refresh. No next page is asked for while a first page is on its way.
  const generation = useRef(0);
  const firstPageLoading = useRef(false);
  const likesInFlight = useRef(new Set());

  const loadPosts = useCallback(async (pageNum = 1, append = false) => {
    if (!append) {
      generation.current += 1;
      firstPageLoading.current = true;
    }
    const gen = generation.current;
    const current = () => gen === generation.current;
    try {
      const data = await api.feed.getPosts(pageNum);
      if (!current()) return;
      if (data?.feed_enabled === false) {
        setFeedOff(true);
        setPosts([]);
        setHasMore(false);
        setPage(1);
        setLoadFailed(false);
        setMoreFailed(false);
        return;
      }
      setFeedOff(false);
      const list = data?.posts || [];
      if (append) {
        setPosts((prev) => appendPosts(prev, list));
      } else {
        setPosts(list);
        setLoadFailed(false);
      }
      setMoreFailed(false);
      setHasMore(!!data?.hasMore);
      setPage(pageNum);
    } catch (e) {
      if (!current() || e.message === 'SESSION_EXPIRED') return;
      if (append) setMoreFailed(true);
      else setLoadFailed(true);
    } finally {
      if (current()) {
        if (!append) firstPageLoading.current = false;
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => { loadPosts(); }, [loadPosts]);

  const reload = useCallback(() => loadPosts(1, false), [loadPosts]);

  const onRefresh = () => { setRefreshing(true); reload(); };

  const loadMore = () => {
    if (!hasMore || loadingMore || moreFailed || loadFailed || feedOff || posts.length === 0) return;
    if (firstPageLoading.current) return;
    setLoadingMore(true);
    loadPosts(page + 1, true);
  };

  const retryMore = useCallback(() => {
    setMoreFailed(false);
    setLoadingMore(true);
    return loadPosts(page + 1, true);
  }, [loadPosts, page]);

  const [retrying, setRetrying] = useState(false);
  const retryFirstLoad = useCallback(async () => {
    setRetrying(true);
    await reload();
    setRetrying(false);
  }, [reload]);

  // Back on the screen or the app: one quiet retry of whatever failed.
  useRetryOnReturn(loadFailed ? reload : retryMore, loadFailed || moreFailed);

  // An action failed. Switched off meanwhile: reload into "coming soon".
  // Anything else: one calm alert with the server's own words.
  const actionFailed = (e, title) => {
    if (isFeedOff(e)) {
      reload();
      return;
    }
    alertActionFailed(e, title);
  };

  const updatePost = (postId, change) => {
    setPosts((prev) => prev.map((p) => (p.id === postId ? { ...p, ...change(p) } : p)));
  };

  // The server's answer is the truth (likes are counted there, race-safe); a
  // second tap while one is on its way is ignored.
  const handleLike = async (postId) => {
    if (likesInFlight.current.has(postId)) return;
    likesInFlight.current.add(postId);
    try {
      const data = await api.feed.likePost(postId);
      updatePost(postId, (p) => ({
        liked_by_me: data.liked,
        likes_count: Number.isInteger(data.likes_count) ? data.likes_count : p.likes_count,
      }));
    } catch (e) {
      actionFailed(e, "Couldn't like the post");
    } finally {
      likesInFlight.current.delete(postId);
    }
  };

  const loadComments = useCallback(async (postId) => {
    setCommentsFailed((prev) => ({ ...prev, [postId]: false }));
    try {
      const data = await api.feed.getComments(postId);
      setComments((prev) => ({ ...prev, [postId]: data.comments || [] }));
    } catch (e) {
      if (e.message === 'SESSION_EXPIRED') return;
      if (isFeedOff(e)) {
        reload();
        return;
      }
      setCommentsFailed((prev) => ({ ...prev, [postId]: true }));
    }
  }, [reload]);

  const toggleComments = (postId) => {
    const isExpanded = expandedComments[postId];
    setExpandedComments((prev) => ({ ...prev, [postId]: !isExpanded }));
    if (!isExpanded && !comments[postId]) loadComments(postId);
  };

  const handleComment = async (postId) => {
    const content = commentInputs[postId]?.trim();
    if (!content) return;
    try {
      const data = await api.feed.addComment(postId, content);
      setComments((prev) => ({ ...prev, [postId]: [...(prev[postId] || []), data.comment] }));
      setCommentInputs((prev) => ({ ...prev, [postId]: '' }));
      updatePost(postId, (p) => ({ comments_count: (p.comments_count || 0) + 1 }));
    } catch (e) {
      actionFailed(e, "Couldn't post your comment");
    }
  };

  const deleteComment = async (postId, comment) => {
    try {
      await api.feed.deleteComment(comment.id);
      setComments((prev) => ({ ...prev, [postId]: (prev[postId] || []).filter((c) => c.id !== comment.id) }));
      updatePost(postId, (p) => ({ comments_count: Math.max(0, (p.comments_count || 0) - 1) }));
    } catch (e) {
      actionFailed(e, "Couldn't delete your comment");
    }
  };

  // After a block, every open comment list is asked for again: the server
  // hides comments both ways between the two people.
  const blockAuthor = async (comment) => {
    try {
      const data = await api.feed.blockCommentAuthor(comment.id);
      const name = data?.name || comment.user_name;
      Object.keys(expandedComments).filter((id) => expandedComments[id]).forEach((id) => loadComments(id));
      setComments((prev) => Object.fromEntries(
        Object.entries(prev).filter(([id]) => expandedComments[id]),
      ));
      Alert.alert('Blocked', `You won't see each other's comments in the Feed. You can unblock ${name} in Profile, under Blocked accounts.`);
    } catch (e) {
      actionFailed(e, "Couldn't block");
    }
  };

  const confirmBlock = (comment) => {
    Alert.alert(
      `Block ${comment.user_name}?`,
      "You won't see each other's comments in the Feed. You can unblock them in Profile, under Blocked accounts.",
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Block', style: 'destructive', onPress: () => blockAuthor(comment) },
      ],
    );
  };

  // Android alerts hold at most three buttons: Report, Block and Cancel fit.
  const commentMenu = (postId, comment) => {
    if (comment.is_mine) {
      Alert.alert('Your comment', 'Delete it? Nobody will see it any more.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => deleteComment(postId, comment) },
      ]);
      return;
    }
    Alert.alert(`Comment by ${comment.user_name}`, undefined, [
      { text: 'Report comment', onPress: () => afterAlert(() => setReportTarget({ kind: 'comment', id: comment.id })) },
      { text: `Block ${comment.user_name}`, style: 'destructive', onPress: () => confirmBlock(comment) },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const postMenu = (post) => {
    Alert.alert(postAuthor(post), undefined, [
      { text: 'Report post', onPress: () => afterAlert(() => setReportTarget({ kind: 'post', id: post.id })) },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  // 'sent' or 'already': the sheet thanks the customer itself. null: it
  // failed and an alert said why (the sheet stays open to try again), or the
  // Feed was switched off (the sheet closes and the screen reloads).
  const sendReport = async (reason, details) => {
    const target = reportTarget;
    if (!target) return null;
    try {
      if (target.kind === 'comment') await api.feed.reportComment(target.id, reason, details);
      else await api.feed.reportPost(target.id, reason, details);
      return 'sent';
    } catch (e) {
      if (e.code === 'ALREADY_REPORTED') return 'already';
      if (isFeedOff(e)) setReportTarget(null);
      actionFailed(e, "Couldn't send the report");
      return null;
    }
  };

  // The product page in the Shop tab (it has the cart and checkout). A
  // coming-soon product opens as coming soon and can't be bought there.
  const openProduct = (product) => {
    navigation.navigate('Shop', {
      screen: 'Product',
      params: { product: normaliseProduct(product) },
      initial: false,
    });
  };

  const renderPost = ({ item: post }) => {
    const author = postAuthor(post);
    const photos = postPhotos(post);
    const logo = post.store?.logo_url;
    const products = Array.isArray(post.products) ? post.products : [];
    return (
      <View style={styles.postCard} testID={`feed-post-${post.id}`}>
        <View style={styles.postHeader}>
          {logo ? (
            <Image source={{ uri: logo }} style={styles.avatar} accessibilityIgnoresInvertColors />
          ) : (
            <View style={styles.avatar}>
              <Text style={styles.avatarText}>{author[0]?.toUpperCase() || '?'}</Text>
            </View>
          )}
          <View style={styles.authorInfo}>
            <Text style={styles.authorName} numberOfLines={1}>{author}</Text>
            <Text style={styles.postTime}>
              {new Date(post.created_at).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' })}
            </Text>
          </View>
          <TouchableOpacity
            style={styles.menuBtn}
            onPress={() => postMenu(post)}
            accessibilityRole="button"
            accessibilityLabel={`More options for ${author}'s post`}
            testID={`post-menu-${post.id}`}
          >
            <Ionicons name="ellipsis-horizontal" size={18} color="#6b7280" />
          </TouchableOpacity>
        </View>

        {photos.length > 0 && (
          <ProductGallery
            images={photos}
            width={photoSize}
            height={photoSize}
            resizeMode="cover"
            testIDPrefix={`feed-${post.id}`}
          />
        )}

        {post.caption ? <Text style={styles.caption}>{post.caption}</Text> : null}

        {products.length > 0 && (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.productsRow}>
            {products.map((p) => (
              <TouchableOpacity
                key={p.id}
                style={styles.productChip}
                onPress={() => openProduct(p)}
                accessibilityRole="button"
                accessibilityLabel={`${p.product_name}, R${parseFloat(p.price || 0).toFixed(2)}${p.coming_soon ? ', coming soon' : ''}`}
                testID={`feed-product-${p.id}`}
              >
                {p.image_url ? <Image source={{ uri: p.image_url }} style={styles.productThumb} /> : null}
                <View style={styles.productInfo}>
                  <Text style={styles.productName} numberOfLines={1}>{p.product_name}</Text>
                  {p.coming_soon
                    ? <Text style={styles.comingSoon}>Coming soon</Text>
                    : <Text style={styles.productPrice}>R{parseFloat(p.price || 0).toFixed(2)}</Text>}
                </View>
                <Ionicons name="chevron-forward" size={14} color="#9ca3af" />
              </TouchableOpacity>
            ))}
          </ScrollView>
        )}

        <View style={styles.actions}>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={() => handleLike(post.id)}
            accessibilityRole="button"
            accessibilityLabel={post.liked_by_me ? 'Unlike' : 'Like'}
            accessibilityState={{ selected: Boolean(post.liked_by_me) }}
            testID={`feed-like-${post.id}`}
          >
            <Ionicons
              name={post.liked_by_me ? 'heart' : 'heart-outline'}
              size={22}
              color={post.liked_by_me ? '#ef4444' : '#374151'}
            />
            <Text style={styles.actionCount}>{post.likes_count || 0}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={() => toggleComments(post.id)}
            accessibilityRole="button"
            accessibilityLabel={`Comments, ${post.comments_count || 0}`}
            testID={`feed-comments-${post.id}`}
          >
            <Ionicons name="chatbubble-outline" size={20} color="#374151" />
            <Text style={styles.actionCount}>{post.comments_count || 0}</Text>
          </TouchableOpacity>
        </View>

        {expandedComments[post.id] && (
          <View style={styles.commentsSection}>
            {commentsFailed[post.id] ? (
              <TouchableOpacity onPress={() => loadComments(post.id)} accessibilityRole="button" testID={`comments-retry-${post.id}`}>
                <Text style={styles.commentsFailed}>Couldn’t load the comments. Tap to try again.</Text>
              </TouchableOpacity>
            ) : null}
            {(comments[post.id] || []).map((c) => (
              <View key={c.id} style={styles.commentRow}>
                <View style={styles.commentBody}>
                  <Text style={styles.commentAuthor}>{c.is_mine ? 'You' : c.user_name}</Text>
                  <Text style={styles.commentText}>{c.content}</Text>
                </View>
                <TouchableOpacity
                  onPress={() => commentMenu(post.id, c)}
                  style={styles.commentMenuBtn}
                  accessibilityRole="button"
                  accessibilityLabel={c.is_mine ? 'Options for your comment' : `Options for ${c.user_name}'s comment`}
                  testID={`comment-menu-${c.id}`}
                >
                  <Ionicons name="ellipsis-horizontal" size={16} color="#9ca3af" />
                </TouchableOpacity>
              </View>
            ))}
            <View style={styles.commentInput}>
              <TextInput
                style={styles.commentField}
                placeholder="Add a comment..."
                placeholderTextColor="#9ca3af"
                value={commentInputs[post.id] || ''}
                onChangeText={(t) => setCommentInputs((prev) => ({ ...prev, [post.id]: t }))}
                onSubmitEditing={() => handleComment(post.id)}
                maxLength={COMMENT_MAX}
                testID={`comment-input-${post.id}`}
              />
              <TouchableOpacity onPress={() => handleComment(post.id)} accessibilityRole="button" accessibilityLabel="Send comment" testID={`comment-send-${post.id}`}>
                <Ionicons name="send" size={18} color="#0a0a0a" />
              </TouchableOpacity>
            </View>
          </View>
        )}
      </View>
    );
  };

  if (loading) return <View style={styles.loading}><ActivityIndicator size="large" color="#0a0a0a" /></View>;

  if (loadFailed && posts.length === 0 && !feedOff) {
    return (
      <View style={styles.container}>
        <LoadErrorState
          title="Couldn’t load the feed"
          onRetry={retryFirstLoad}
          retrying={retrying}
          testID="feed-error"
        />
      </View>
    );
  }

  let footer = null;
  if (loadingMore) {
    footer = <ActivityIndicator style={{ padding: 16 }} color="#0a0a0a" />;
  } else if (moreFailed) {
    footer = (
      <TouchableOpacity style={styles.moreFailed} onPress={retryMore} testID="feed-more-retry" accessibilityRole="button">
        <Text style={styles.moreFailedText}>Couldn’t load more posts. Tap to try again.</Text>
      </TouchableOpacity>
    );
  }

  const empty = feedOff ? (
    <View style={styles.empty} testID="feed-coming-soon">
      <Ionicons name="sparkles-outline" size={40} color="#d1d5db" />
      <Text style={styles.emptyTitle}>The Flash Feed is coming soon</Text>
      <Text style={styles.emptySubtitle}>Stores will share their new arrivals and looks here.</Text>
    </View>
  ) : (
    <View style={styles.empty} testID="feed-empty">
      <Ionicons name="images-outline" size={40} color="#d1d5db" />
      <Text style={styles.emptyTitle}>No posts yet</Text>
      <Text style={styles.emptySubtitle}>When stores share new arrivals, you’ll see them here.</Text>
    </View>
  );

  return (
    <View style={styles.container}>
      <FlatList
        data={posts}
        renderItem={renderPost}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        onEndReached={loadMore}
        onEndReachedThreshold={0.3}
        // G3: the comment box sits inside the list; keep it above the keyboard.
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={loadFailed ? <LoadErrorNotice onRetry={reload} testID="feed-notice" /> : null}
        ListEmptyComponent={empty}
        ListFooterComponent={footer}
      />
      <FeedReportSheet target={reportTarget} onSend={sendReport} onClose={() => setReportTarget(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f9fafb' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  listContent: { paddingTop: CARD_MARGIN },
  postCard: { backgroundColor: '#fff', marginHorizontal: CARD_MARGIN, marginBottom: 16, borderRadius: 20, overflow: 'hidden', shadowColor: '#000', shadowOpacity: 0.06, shadowRadius: 8, elevation: 3 },
  postHeader: { flexDirection: 'row', alignItems: 'center', padding: 14, gap: 10 },
  avatar: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  authorInfo: { flexShrink: 1, flexGrow: 1 },
  authorName: { color: '#111827', fontWeight: '700', fontSize: 14 },
  postTime: { color: '#9ca3af', fontSize: 11 },
  menuBtn: { marginLeft: 'auto', padding: 6 },
  caption: { color: '#374151', fontSize: 14, lineHeight: 20, padding: 14, paddingTop: 10, paddingBottom: 6 },
  productsRow: { paddingLeft: 14, paddingVertical: 6 },
  productChip: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#f3f4f6', borderRadius: 14, paddingLeft: 6, paddingRight: 10, paddingVertical: 6, marginRight: 8, maxWidth: 220 },
  productThumb: { width: 32, height: 32, borderRadius: 8, backgroundColor: '#e5e7eb' },
  productInfo: { flexShrink: 1 },
  productName: { color: '#111827', fontSize: 12, fontWeight: '600' },
  productPrice: { color: '#6b7280', fontSize: 11 },
  comingSoon: { color: '#6c3fc5', fontSize: 11, fontWeight: '700' },
  actions: { flexDirection: 'row', padding: 14, paddingTop: 8, gap: 20 },
  actionBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32 },
  actionCount: { color: '#374151', fontSize: 14, fontWeight: '600' },
  commentsSection: { padding: 14, paddingTop: 10, borderTopWidth: 1, borderTopColor: '#f3f4f6' },
  commentsFailed: { color: '#6b7280', fontSize: 13, fontWeight: '600', marginBottom: 8 },
  commentRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 8 },
  commentBody: { flex: 1 },
  commentMenuBtn: { padding: 4, marginLeft: 8 },
  commentAuthor: { color: '#111827', fontWeight: '700', fontSize: 12 },
  commentText: { color: '#374151', fontSize: 13, marginTop: 2 },
  commentInput: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#f3f4f6', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, marginTop: 8 },
  commentField: { flex: 1, fontSize: 14, color: '#111827' },
  empty: { alignItems: 'center', padding: 40, gap: 8 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: '#374151', textAlign: 'center' },
  emptySubtitle: { fontSize: 13, color: '#9ca3af', textAlign: 'center' },
  moreFailed: { padding: 20, alignItems: 'center' },
  moreFailedText: { color: '#6b7280', fontWeight: '600', textAlign: 'center' },
});
