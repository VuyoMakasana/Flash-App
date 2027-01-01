'use strict';

/**
 * adminLaunchAnnouncement.js -- FI-404, Stage 0 PR 14.
 *
 * The "partner shops are open" button on the Store Review page. That page's
 * handler (adminPanel.js, pages.storeReview) asks this first and falls through
 * to its own reads when the request is about something else.
 *
 * In its own module, like adminStoreGateActions.js, so it can be tested
 * without AdminJS.
 *
 *   GET  ?announcement=preview   what a send would do. Sends nothing.
 *   POST announcement=send       sends it.
 *
 * ONLY A POST CAN SEND. A GET is what a refresh, a prefetch or a pasted link
 * makes, and none of those may email every shop owner.
 */

const storeLaunchAnnouncement = require('./services/storeLaunchAnnouncement');

/** The page's answer, or null when the request is not about the announcement. */
async function handleAnnouncement(request, { currentAdmin } = {}) {
  if (request.method === 'post') {
    if ((request.payload || {}).announcement !== 'send' || !currentAdmin) return null;
    return { announcement: await storeLaunchAnnouncement.send({ adminId: currentAdmin.id }) };
  }
  if ((request.query || {}).announcement === 'preview') {
    return { announcement: await storeLaunchAnnouncement.preview() };
  }
  return null;
}

module.exports = { handleAnnouncement };
