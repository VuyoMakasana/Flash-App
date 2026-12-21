'use strict';
/**
 * tests/unit/feedText.test.js
 *
 * Feed phase 1 (PR 2): the text rules for comments and captions (decision 6:
 * blocked words, no links) and how a commenter is named (decision 2: first
 * name + last initial).
 */

const {
  COMMENT_MAX, CAPTION_MAX, hasBlockedWord, checkComment, checkCaption, commenterName,
} = require('../../src/utils/feedText');

describe('checkComment', () => {
  test('keeps a normal comment, trimmed', () => {
    expect(checkComment('  Love this jacket!  ')).toEqual({ text: 'Love this jacket!' });
  });

  test.each([[undefined], [null], [''], ['   ']])('an empty comment (%p) is refused', (value) => {
    expect(checkComment(value)).toMatchObject({ code: 'EMPTY' });
  });

  test.each([[42], [{}], [['hi']], [true]])('a comment that is not text (%p) is refused', (value) => {
    expect(checkComment(value)).toMatchObject({ code: 'NOT_TEXT' });
  });

  test('at most COMMENT_MAX characters', () => {
    expect(checkComment('a'.repeat(COMMENT_MAX))).toEqual({ text: 'a'.repeat(COMMENT_MAX) });
    expect(checkComment('a'.repeat(COMMENT_MAX + 1))).toMatchObject({ code: 'TOO_LONG' });
  });

  test.each([
    ['see https://spam.example'], ['http://x.co'], ['go to www.example.com'], ['HTTPS://LOUD.EXAMPLE'],
  ])('a link (%p) is refused', (value) => {
    expect(checkComment(value)).toMatchObject({ code: 'NO_LINKS' });
  });

  test('a blocked word is refused, whatever its case', () => {
    expect(checkComment('this is SHIT')).toMatchObject({ code: 'WORDS_NOT_ALLOWED' });
  });
});

describe('hasBlockedWord', () => {
  test.each([['sh1t'], ['$hit'], ['f.u.c.k? no: fuck'], ['b1tch'], ['you poes']])(
    'catches %p (look-alikes, punctuation)', (text) => {
      expect(hasBlockedWord(text)).toBe(true);
    },
  );

  test.each([
    ['Scunthorpe is a town'], ['class assignment'], ['shitake? no, shiitake mushrooms'],
    ['my ma naai my dress'], ['Dickens wrote books'], ['Size 34, R450'],
  ])('lets %p through (whole words only)', (text) => {
    expect(hasBlockedWord(text)).toBe(false);
  });
});

describe('checkCaption', () => {
  test('is optional: missing or blank is an empty caption', () => {
    expect(checkCaption(undefined)).toEqual({ text: '' });
    expect(checkCaption('   ')).toEqual({ text: '' });
  });

  test('follows the same rules as a comment', () => {
    expect(checkCaption('New in: summer dresses')).toEqual({ text: 'New in: summer dresses' });
    expect(checkCaption('a'.repeat(CAPTION_MAX + 1))).toMatchObject({ code: 'TOO_LONG' });
    expect(checkCaption('shop at www.other.example')).toMatchObject({ code: 'NO_LINKS' });
    expect(checkCaption('bullshit sale')).toMatchObject({ code: 'WORDS_NOT_ALLOWED' });
  });
});

describe('commenterName (decision 2)', () => {
  test.each([
    ['Thandi Mokoena', 'Thandi M.'],
    ['  thandi   van der merwe ', 'thandi M.'],
    ['Sipho', 'Sipho'],
    ['', 'Flash customer'],
    [null, 'Flash customer'],
    [undefined, 'Flash customer'],
  ])('%p is shown as %p', (name, shown) => {
    expect(commenterName(name)).toBe(shown);
  });

  test('never shows a full surname', () => {
    expect(commenterName('Lerato Khumalo')).not.toContain('Khumalo');
  });
});
