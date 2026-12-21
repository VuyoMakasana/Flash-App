'use strict';

// Feed phase 1, decision 6: words a Feed comment or a store post caption may
// not contain. A FIRST DRAFT for the founder to extend (including South African
// terms); changing it needs no migration, only a deploy.
//
// Matched as whole words, case-insensitive, after common look-alike swaps
// (0→o, 1→i, 3→e, 4→a, 5→s, 7→t, @→a, $→s): see utils/feedText.js. A word
// that is also an ordinary word in English or Afrikaans is left out on
// purpose (for example "naai" also means "sew"), because a whole-word match
// would block innocent comments.
module.exports = Object.freeze([
  // English profanity
  'fuck', 'fucking', 'fucker', 'fuckers', 'motherfucker', 'motherfucking',
  'shit', 'shitty', 'bullshit',
  'bitch', 'bitches', 'bastard', 'bastards',
  'cunt', 'cunts', 'dick', 'dickhead', 'pussy', 'twat', 'wanker',
  'whore', 'whores', 'slut', 'sluts',
  // Slurs
  'nigger', 'niggers', 'nigga', 'niggas',
  'faggot', 'faggots', 'fag', 'fags', 'retard', 'retards', 'retarded',
  // South African slurs and vulgar terms
  'kaffir', 'kaffirs', 'kaffer', 'kaffers', 'hotnot', 'hotnots',
  'coolie', 'coolies', 'moffie', 'moffies', 'poes',
]);
