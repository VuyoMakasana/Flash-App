'use strict';

// The one support address (Stage 0 PR 14). It was written out separately in
// routes/emailLinkPages.js, controllers/authController.js and
// controllers/messageController.js, and every store email said only "contact
// Flash support" with no address at all.
//
// Its own file rather than an export of services/emailService.js, because
// most tests replace that whole module with a mock: a constant living there
// would read as `undefined` in every message built under one, and "Contact
// undefined" is exactly the kind of thing that then ships.
//
// There is no support phone number. Do not add one here until Flash has one.
const SUPPORT_EMAIL = 'support@flashdelivery.co.za';

module.exports = { SUPPORT_EMAIL };
