// All backend calls centralized here — matching the existing mobile apps'
// own services/api.js convention (CLAUDE.md), so changing the API base URL
// or adding an endpoint wrapper never means touching a page component.
const BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';

function getToken() {
  return localStorage.getItem('flash_store_token');
}

// Broadcast when the backend tells us this session is finished for a reason
// the user can't fix by retrying — today that means the store was suspended.
// StoreAuthContext listens and clears its React state, which drops
// ProtectedRoute back to /login with an explanation.
//
// Done as an event rather than a redirect here on purpose: services/api.js
// has no router access, and giving it any would make every page's data layer
// able to navigate. The server remains the real boundary either way — this
// exists so the portal doesn't sit in a half-logged-in state showing an error
// on every panel while localStorage still claims the user is signed in.
export const SESSION_ENDED_EVENT = 'flash-store-session-ended';

function endSession(reason) {
  try {
    localStorage.removeItem('flash_store_token');
    localStorage.removeItem('flash_store_user');
    if (reason) localStorage.setItem('flash_store_session_ended_reason', reason);
  } catch (_) {
    // Private mode / blocked storage — the event below still fires, so the
    // in-memory session is cleared regardless.
  }
  window.dispatchEvent(new CustomEvent(SESSION_ENDED_EVENT, { detail: { reason } }));
}

async function request(path, options = {}) {
  const token = getToken();
  // A FormData body (real image uploads) must never get a manual
  // Content-Type — fetch sets its own multipart boundary automatically,
  // and overriding it here would break the browser's own boundary parsing.
  const isFormData = options.body instanceof FormData;
  const headers = { ...(isFormData ? {} : { 'Content-Type': 'application/json' }), ...options.headers };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(body.error || 'Request failed');
    error.status = res.status;
    error.code = body.code;
    // A suspended store is terminal for this session: the backend now
    // re-checks the store's live status on every request, so every subsequent
    // call would fail the same way. Tear the session down immediately rather
    // than letting the user click around a portal where nothing works.
    // Deliberately NOT triggered on a bare 401 — that is an expired or
    // invalid token, which the existing per-page handling already covers.
    if (res.status === 403 && body.code === 'STORE_SUSPENDED') {
      endSession(body.error || 'This store is not currently active.');
    }
    // Store onboarding — express-validator replies with
    // { errors: [{ path, msg, ... }] } rather than a single { error }, and
    // this layer previously dropped that array entirely, leaving pages no
    // way to put a message next to the field that caused it. Normalized to
    // { fieldName: message } here (first message per field wins, matching
    // how the backend orders its own validation chain) so pages never have
    // to know express-validator's wire shape. Additive: `message` and
    // `status` behave exactly as before for every existing caller.
    if (Array.isArray(body.errors)) {
      error.fieldErrors = body.errors.reduce((acc, item) => {
        const field = item?.path || item?.param;
        if (field && !acc[field]) acc[field] = item.msg || 'Invalid value';
        return acc;
      }, {});
    }
    throw error;
  }
  return body;
}

export const storeApi = {
  login: (email, password) =>
    request('/api/store-auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request('/api/store-auth/logout', { method: 'POST' }),
  deleteAccount: () => request('/api/store-auth/account', { method: 'DELETE' }),
  getOrders: (status) => request(`/api/store-orders${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  getOrder: (orderId) => request(`/api/store-orders/${orderId}`),
  acceptOrder: (orderId) => request(`/api/store-orders/${orderId}/accept`, { method: 'POST' }),
  rejectOrder: (orderId) => request(`/api/store-orders/${orderId}/reject`, { method: 'POST' }),
  markReady: (orderId) => request(`/api/store-orders/${orderId}/mark-ready`, { method: 'POST' }),
  getProducts: () => request('/api/store-inventory'),
  getProduct: (productId) => request(`/api/store-inventory/${productId}`),
  // formData is a real FormData instance built by the caller (AddProductForm)
  // — always used now, even without an image, so the backend's multer
  // middleware sees one consistent content-type for this route.
  addProduct: (formData) => request('/api/store-inventory', { method: 'POST', body: formData }),
  // expectedStockBySize is the stock map this page last loaded. The backend
  // refuses (409 STOCK_CHANGED) when the real stock no longer matches it, so a
  // sale that happened while the owner was typing is never overwritten.
  updateStock: (productId, stockBySize, expectedStockBySize) =>
    request(`/api/store-inventory/${productId}/stock`, {
      method: 'PATCH',
      body: JSON.stringify({
        stock_by_size: stockBySize,
        ...(expectedStockBySize ? { expected_stock_by_size: expectedStockBySize } : {}),
      }),
    }),
  updateProductImage: (productId, formData) =>
    request(`/api/store-inventory/${productId}/image`, { method: 'PATCH', body: formData }),
  // Up to 5 photos per product; the first is the cover. addPhoto appends one
  // (same type/size checks as the cover upload); updatePhotos sends the full
  // new order, and leaving a photo out removes it. expectedImageUrls is the
  // list the page loaded: the backend answers 409 if it changed meanwhile.
  addPhoto: (productId, formData) =>
    request(`/api/store-inventory/${productId}/photos`, { method: 'POST', body: formData }),
  updatePhotos: (productId, imageUrls, expectedImageUrls) =>
    request(`/api/store-inventory/${productId}/photos`, {
      method: 'PATCH',
      body: JSON.stringify({
        image_urls: imageUrls,
        ...(expectedImageUrls ? { expected_image_urls: expectedImageUrls } : {}),
      }),
    }),
  // JSON, not FormData: the image is its own endpoint, so nothing here is a
  // file. `fields` carries only the keys the owner actually changed — the
  // backend treats an absent key as "leave it alone", so sending the whole
  // product would blank anything the form does not render.
  updateProduct: (productId, fields) =>
    request(`/api/store-inventory/${productId}`, { method: 'PATCH', body: JSON.stringify(fields) }),
  // Coming soon (customers see it, can't buy it) or available. The backend
  // refuses switching ON with 409 PRODUCT_IN_CHECKOUT (in a customer's unpaid
  // order) or COMING_SOON_LIMIT (100 per store); messages are ready to show.
  setComingSoon: (productId, comingSoon) =>
    request(`/api/store-inventory/${productId}/coming-soon`, {
      method: 'PATCH',
      body: JSON.stringify({ coming_soon: comingSoon }),
    }),
  deactivateProduct: (productId) => request(`/api/store-inventory/${productId}/deactivate`, { method: 'PATCH' }),
  reactivateProduct: (productId) => request(`/api/store-inventory/${productId}/reactivate`, { method: 'PATCH' }),
  // Feed phase 1: the store's own Feed posts (owner and store_manager only;
  // other roles get 403). The list also says whether customers can see the
  // Feed yet (feed_live). A post is created with its first photo (FormData:
  // image, caption, product_ids as a JSON list); more photos are added one at
  // a time. updateFeedPost sends only the keys that changed. updateFeedPhotos
  // sends the full new order (leaving one out removes it) plus the order this
  // page loaded, so a change made in another tab is refused (409), not lost.
  getFeedPosts: (page = 1) => request(`/api/store-feed?page=${encodeURIComponent(page)}`),
  createFeedPost: (formData) => request('/api/store-feed', { method: 'POST', body: formData }),
  updateFeedPost: (postId, fields) =>
    request(`/api/store-feed/${postId}`, { method: 'PATCH', body: JSON.stringify(fields) }),
  addFeedPhoto: (postId, formData) =>
    request(`/api/store-feed/${postId}/photos`, { method: 'POST', body: formData }),
  updateFeedPhotos: (postId, imageUrls, expectedImageUrls) =>
    request(`/api/store-feed/${postId}/photos`, {
      method: 'PATCH',
      body: JSON.stringify({ image_urls: imageUrls, expected_image_urls: expectedImageUrls }),
    }),
  deleteFeedPost: (postId) => request(`/api/store-feed/${postId}`, { method: 'DELETE' }),
  // Partner stores Stage 0 PR 5 (FI-321): the shop's own profile. Owner-only
  // (the backend answers 403 for every other role). `name` is deliberately
  // not writable anywhere here -- it is the public brand and appears on every
  // product. setLocation sends both coordinates together and the browser's
  // own accuracy in metres; the backend refuses a fix rounder than 100 m, a
  // point outside Nelson Mandela Bay, and Flash's own shop (403
  // STORE_PIN_LOCKED). The logo and cover go one at a time through the same
  // FormData path as product photos.
  getShopProfile: () => request('/api/store-profile'),
  updateShopProfile: (fields) =>
    request('/api/store-profile', { method: 'PATCH', body: JSON.stringify(fields) }),
  setShopLocation: ({ lat, lng, accuracy_m }) =>
    request('/api/store-profile/location', {
      method: 'PUT',
      body: JSON.stringify({ lat, lng, ...(accuracy_m === undefined ? {} : { accuracy_m }) }),
    }),
  updateShopLogo: (formData) =>
    request('/api/store-profile/logo', { method: 'PATCH', body: formData }),
  updateShopCover: (formData) =>
    request('/api/store-profile/cover', { method: 'PATCH', body: formData }),
  // Partner stores Stage 0 PR 6 -- "Get paid". The store's own Paystack
  // subaccount, so its share of every order settles straight into its own
  // bank account; Flash never holds it. Owner-only, and the whole router is
  // behind the partner_stores switch, so every call here answers 503
  // FEATURE_OFF until the founder switches partner stores on.
  //
  // setPayout sends the account number and the owner's password. NEITHER is
  // ever stored, logged or returned: the backend keeps only the last four
  // digits. The reply carries bank name, last4 and the holder's name -- never
  // the subaccount code.
  getPayout: () => request('/api/store-payout'),
  getPayoutBanks: () => request('/api/store-payout/banks'),
  setPayout: ({ account_number, bank_code, account_name, password }) =>
    request('/api/store-payout', {
      method: 'POST',
      body: JSON.stringify({ account_number, bank_code, account_name, password }),
    }),
  // Partner stores Stage 0 PR 8: the agreement, and the five-gate checklist
  // the portal shows as "why isn't my shop live yet" (rendered in PR 11).
  // The version is never sent from here -- the backend accepts only the
  // version it served, so a client cannot accept one it was not shown.
  getAgreement: () => request('/api/store-agreement'),
  getShopStatus: () => request('/api/store-agreement/status'),
  acceptAgreement: () => request('/api/store-agreement/accept', {
    method: 'POST',
    body: JSON.stringify({ accepted: true }),
  }),
  // Public kill-switch status, used to decide which feature-gated screens to
  // offer at all (utils/roleNav.js). No auth needed; cached 15 s by the
  // backend.
  getFeatures: () => request('/api/status/features'),
  getStaff: () => request('/api/store-staff'),
  createStaff: (data) => request('/api/store-staff', { method: 'POST', body: JSON.stringify(data) }),
  deactivateStaff: (staffId) => request(`/api/store-staff/${staffId}/deactivate`, { method: 'PATCH' }),
  reactivateStaff: (staffId) => request(`/api/store-staff/${staffId}/reactivate`, { method: 'PATCH' }),
  getAnalytics: (days) => request(`/api/store-analytics${days ? `?days=${encodeURIComponent(days)}` : ''}`),
  // Admin Platform Phase 3 — own independent forgot/change-password flow,
  // matching the /api/store-auth/* contract exactly (storeAuthRoutes.js).
  changePassword: (currentPassword, newPassword) =>
    request('/api/store-auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  forgotPassword: (email) =>
    request('/api/store-auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (token, newPassword) =>
    request('/api/store-auth/reset-password', { method: 'POST', body: JSON.stringify({ token, newPassword }) }),
  // Phase 3 — public store-onboarding application (no auth; the applicant has
  // no Flash account yet by definition). Field names are the snake_case ones
  // storeOnboardingRoutes.js validates, deliberately passed straight through
  // rather than camelCased here, so a validation error's `path` matches the
  // form field it belongs to without a translation layer in between.
  applyForStore: ({ store_name, owner_name, owner_email, owner_phone, address }) =>
    request('/api/store-onboarding/apply', {
      method: 'POST',
      body: JSON.stringify({ store_name, owner_name, owner_email, owner_phone, address }),
    }),
};

export { getToken };
