'use strict';

// Feed phase 1: the text rules for Feed comments and store post captions, and
// how a commenter's name is shown.

const BLOCKED_WORDS = new Set(require('../config/feedBlockedWords'));

const COMMENT_MAX = 500;
const CAPTION_MAX = 500;
const LOOK_ALIKES = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };
// http://, https:// or www. anywhere: Feed text carries no links (spam).
const LINK = /\bhttps?:\/\/|\bwww\./i;

function words(text) {
  const swapped = String(text).toLowerCase().replace(/[013457@$]/g, (c) => LOOK_ALIKES[c]);
  return swapped.split(/[^a-z]+/).filter(Boolean);
}

function hasBlockedWord(text) {
  return words(text).some((w) => BLOCKED_WORDS.has(w));
}

// Checks one piece of Feed text. Returns { text } (trimmed) or { error, code }.
// `required`: an empty comment is refused; an empty caption is allowed.
function checkFeedText(value, { max, required, label }) {
  if (value === undefined || value === null) {
    return required ? { error: `${label} cannot be empty.`, code: 'EMPTY' } : { text: '' };
  }
  if (typeof value !== 'string') return { error: `${label} must be text.`, code: 'NOT_TEXT' };
  const text = value.trim();
  if (!text) return required ? { error: `${label} cannot be empty.`, code: 'EMPTY' } : { text: '' };
  if (text.length > max) return { error: `${label} can be at most ${max} characters.`, code: 'TOO_LONG' };
  if (LINK.test(text)) return { error: 'Links aren’t allowed in the Feed.', code: 'NO_LINKS' };
  if (hasBlockedWord(text)) return { error: 'Please keep it friendly. Some words aren’t allowed in the Feed.', code: 'WORDS_NOT_ALLOWED' };
  return { text };
}

const checkComment = (value) => checkFeedText(value, { max: COMMENT_MAX, required: true, label: 'A comment' });
const checkCaption = (value) => checkFeedText(value, { max: CAPTION_MAX, required: false, label: 'A caption' });

// Decision 2: a commenter is shown as first name + last initial ("Thandi M."),
// never the full name. One word stays as it is; no name at all reads
// "Flash customer".
function commenterName(fullName) {
  const parts = String(fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Flash customer';
  const first = parts[0].slice(0, 40);
  if (parts.length === 1) return first;
  return `${first} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

module.exports = {
  COMMENT_MAX,
  CAPTION_MAX,
  hasBlockedWord,
  checkComment,
  checkCaption,
  commenterName,
};
