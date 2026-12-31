import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { StoreAuthProvider, useStoreAuth } from './context/StoreAuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import LoginPage from './pages/LoginPage';
import ForgotPasswordPage from './pages/ForgotPasswordPage';
import ResetPasswordPage from './pages/ResetPasswordPage';
import SignupPage from './pages/SignupPage';
import SetPasswordPage from './pages/SetPasswordPage';
import OrdersPage from './pages/OrdersPage';
import OrderDetailPage from './pages/OrderDetailPage';
import InventoryPage from './pages/InventoryPage';
import FeedPage from './pages/FeedPage';
import AnalyticsPage from './pages/AnalyticsPage';
import ShopPage from './pages/ShopPage';
import PayoutPage from './pages/PayoutPage';
import AgreementPage from './pages/AgreementPage';
import SetupPage from './pages/SetupPage';
import SettingsPage from './pages/SettingsPage';
import AccountPage from './pages/AccountPage';
import NotAvailablePage from './pages/NotAvailablePage';
import { getDefaultRouteForRole } from './utils/roleNav';

// A role-aware fallback — replaces the previous hardcoded redirect to
// /orders, which sent Inventory Staff/Finance to a screen they can't use
// at all. Not logged in falls through to /login via ProtectedRoute on
// whatever route this lands on.
function DefaultRedirect() {
  const { storeUser } = useStoreAuth();
  return <Navigate to={storeUser ? getDefaultRouteForRole(storeUser.role) : '/login'} replace />;
}

export default function App() {
  return (
    <StoreAuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          {/* Phase 3 store onboarding. Both are public by design: an
              applicant has no Flash account yet, and a newly-approved owner
              cannot sign in until they have set a password here. Neither
              grants anything on its own — /apply creates an inactive store
              awaiting admin approval, and /set-password only spends a token
              that approval itself minted. */}
          <Route path="/apply" element={<SignupPage />} />
          <Route path="/set-password" element={<SetPasswordPage />} />
          <Route
            path="/orders"
            element={
              <ProtectedRoute>
                <OrdersPage />
              </ProtectedRoute>
            }
          />
          {/* Partner stores Stage 0 PR 13 -- one order, with the money on it.
              Same role gate as the Orders list (the whole store-orders router
              shares one requireStoreRole), and the money block inside the
              response is narrower still: owner and store manager only. */}
          <Route
            path="/orders/:orderId"
            element={
              <ProtectedRoute>
                <OrderDetailPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/inventory"
            element={
              <ProtectedRoute>
                <InventoryPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/feed"
            element={
              <ProtectedRoute>
                <FeedPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/analytics"
            element={
              <ProtectedRoute>
                <AnalyticsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/shop"
            element={
              <ProtectedRoute>
                <ShopPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/payout"
            element={
              <ProtectedRoute>
                <PayoutPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/agreement"
            element={
              <ProtectedRoute>
                <AgreementPage />
              </ProtectedRoute>
            }
          />
          {/* Partner stores Stage 0 PR 11 -- the five steps to going live.
              Owner-only at the API (GET /api/store-agreement/status refuses
              every other role with 403), and NOT behind the partner_stores
              switch: four of the five steps are real work whether or not the
              switch is on, and the fifth is Flash's. */}
          <Route
            path="/setup"
            element={
              <ProtectedRoute>
                <SetupPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings"
            element={
              <ProtectedRoute>
                <SettingsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/account"
            element={
              <ProtectedRoute>
                <AccountPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/not-available"
            element={
              <ProtectedRoute>
                <NotAvailablePage />
              </ProtectedRoute>
            }
          />
          <Route path="/" element={<DefaultRedirect />} />
          <Route path="*" element={<DefaultRedirect />} />
        </Routes>
      </BrowserRouter>
    </StoreAuthProvider>
  );
}
