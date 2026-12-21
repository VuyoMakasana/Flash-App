'use strict';

// Feed phase 1: route guard for the customer Feed's actions (comments, likes,
// reports, blocks). Unlike requireFeature('feed'), it lets the preview list
// through while the switch is off (services/feedAccess.js). The refusal is
// the same as every kill switch: 503 FEATURE_OFF, which today's apps already
// show calmly. Runs after authenticate (it needs req.userId).

const { FEED, canUseFeed } = require('../services/feedAccess');
const { refuseFeature } = require('./requireFeature');

function requireFeedAccess(options) {
  const guard = async (req, res, next) => {
    if (await canUseFeed(req.userId, options)) return next();
    return refuseFeature(res, FEED);
  };
  guard.featureKey = FEED; // lets tests find which routes carry which switch
  return guard;
}

module.exports = { requireFeedAccess };
