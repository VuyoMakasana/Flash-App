import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useStoreAuth } from '../context/StoreAuthContext';
import { getLandingRoute } from '../utils/roleNav';
import { storeApi } from '../services/api';
import SupportLine from '../components/SupportLine';

export default function LoginPage() {
  const { login } = useStoreAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Set by services/api.js when the backend ended the session itself (today:
  // the store was suspended). Read once and cleared, so it explains THIS
  // redirect and doesn't reappear on a later visit to the login page.
  const [endedReason] = useState(() => {
    try {
      const reason = localStorage.getItem('flash_store_session_ended_reason');
      if (reason) localStorage.removeItem('flash_store_session_ended_reason');
      return reason;
    } catch (_) {
      return null;
    }
  });
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const user = await login(email, password);
      // Admin Platform Phase 3 — a temporary/seeded password must be
      // changed before landing anywhere else (ProtectedRoute enforces this
      // on every subsequent navigation too; this just avoids one extra
      // redirect bounce on the very first landing).
      if (user.forcePasswordReset) {
        navigate('/account');
        return;
      }
      // Real, role-driven landing page (Stage 6) — replaces the previous
      // hardcoded navigate('/orders'), which sent every role to a screen
      // some of them can't use at all.
      //
      // Partner stores Stage 0 PR 11: an OWNER whose shop is not live yet
      // lands on the checklist instead (founder's decision, 2026-12-29). The
      // state is the server's, never computed here. The read is wrapped
      // because it must not be able to cost anybody their login: any failure,
      // and they land where they always did.
      let shopStatus = null;
      if (user.role === 'owner') {
        try {
          shopStatus = await storeApi.getShopStatus();
        } catch (_err) {
          shopStatus = null;
        }
      }
      navigate(getLandingRoute(user.role, shopStatus));
    } catch (err) {
      // err.status is only ever set once a real HTTP response comes back
      // (see services/api.js) — a network-level failure (server down, a
      // misconfigured ALLOWED_ORIGINS blocking this origin via CORS) never
      // reaches that point at all, and must not be shown as "wrong
      // password": that's actively misleading for diagnosing a real
      // deployment mistake, not a credentials problem.
      if (err.status === 429) setError('Too many attempts — please wait before trying again.');
      else if (err.status === 401) setError('Invalid email or password.');
      // 403 with correct credentials is the real, specific Marketing-role
      // block (storeAuthController.login) — the backend's own message is
      // already precise; show it directly instead of a generic one.
      else if (err.status === 403) setError(err.message);
      else setError('Could not reach the server. Please check your connection and try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={handleSubmit}>
        <h1>Flash Store Portal</h1>
        {endedReason && <p className="form-error" role="alert">{endedReason}</p>}
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {error && <p className="form-error">{error}</p>}
        <button type="submit" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</button>
        <Link to="/forgot-password" style={{ fontSize: 13, textAlign: 'center' }}>Forgot password?</Link>
        {/* Phase 3 — the only discoverable entry point to self-service
            onboarding. Without this an owner has to be sent the /apply URL
            directly, which was the whole limitation onboarding set out to
            remove. */}
        <p style={{ fontSize: 13, textAlign: 'center', color: '#666', margin: '4px 0 0' }}>
          Want to sell on Flash? <Link to="/apply">Apply to open a store</Link>
        </p>
        <SupportLine />
      </form>
    </div>
  );
}
