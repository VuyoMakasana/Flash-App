/**
 * Feed phase 1: the small rules FeedScreen relies on, kept out of the screen
 * so they can be tested on their own.
 */

// The reasons the server accepts (feedController REPORT_REASONS), in the order
// they are offered, with the words customers see. Approved by the founder.
export const REPORT_REASONS = [
  { value: 'spam', label: 'Spam' },
  { value: 'offensive', label: 'Offensive' },
  { value: 'harassment', label: 'Harassment' },
  { value: 'scam', label: 'Scam' },
  { value: 'other', label: 'Other' },
];

export const REPORT_DETAILS_MAX = 1000;
export const COMMENT_MAX = 500;

// The Feed was switched off while the screen was open: every Feed action then
// answers 503 FEATURE_OFF, and the list answers feed_enabled: false.
export function isFeedOff(e) {
  return Boolean(e) && e.status === 503 && e.code === 'FEATURE_OFF';
}

// FI-227: a next page appended after the list moved on can repeat posts (new
// posts shift the pages). A post already shown is never added twice.
export function appendPosts(current, next) {
  const seen = new Set(current.map((p) => p.id));
  return [...current, ...(next || []).filter((p) => p && !seen.has(p.id) && seen.add(p.id))];
}

// A post's photos in order, the cover first. Older answers only had image_url.
export function postPhotos(post) {
  if (Array.isArray(post?.photos) && post.photos.length > 0) return post.photos;
  return post?.image_url ? [post.image_url] : [];
}

// Who posted it: the store (user_name is the store's name for every app).
export function postAuthor(post) {
  return post?.store?.name || post?.user_name || 'Flash store';
}
