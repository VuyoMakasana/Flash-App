/**
 * Email links PR: the reset email's link now opens a web page where the
 * password is set, so after "Send Reset Link" the app tells the customer to
 * use that link and come back to sign in. The paste-the-code screen is only a
 * fallback. Sign-in shows static "Forgot your email?" help and never looks up
 * or shows which email an account uses.
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
// The app's root has a SafeAreaProvider (App.js); these screens are rendered
// bare here, so use the library's own test mock (zero insets).
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);

jest.mock('../services/api', () => ({
  __esModule: true,
  default: {
    auth: { forgotPassword: jest.fn(), resendVerification: jest.fn() },
  },
}));

const mockLogin = jest.fn();
jest.mock('../context/FlashContext', () => ({
  useFlash: () => ({ login: mockLogin, loginWithApple: jest.fn(), loginWithGoogle: jest.fn() }),
}));

import api from '../services/api';
import ForgotPasswordScreen from '../screens/ForgotPasswordScreen';
import LoginScreen from '../screens/LoginScreen';

// The first render loads both screens' modules; that can take longer than
// jest's 5 s default on a cold cache.
jest.setTimeout(30000);

const navigation = { navigate: jest.fn(), goBack: jest.fn() };

beforeEach(() => jest.clearAllMocks());

describe('ForgotPassword: after sending', () => {
  async function sendFor(email) {
    api.auth.forgotPassword.mockResolvedValue({ success: true });
    render(<ForgotPasswordScreen navigation={navigation} />);
    fireEvent.changeText(screen.getByPlaceholderText('you@email.com'), email);
    fireEvent.press(screen.getByText('Send Reset Link'));
    await waitFor(() => expect(screen.getByText('Check your inbox')).toBeTruthy());
  }

  test('tells the customer to tap the link, set a password, then sign in', async () => {
    await sendFor('Someone@Example.com');
    expect(api.auth.forgotPassword).toHaveBeenCalledWith('someone@example.com');
    expect(screen.getByText(/Check your email and tap the link to set a new password, then come back and sign in\./)).toBeTruthy();
    expect(screen.queryByText(/I have the link/)).toBeNull();
  });

  test('the main button goes back to sign in; the code screen is a secondary fallback', async () => {
    await sendFor('someone@example.com');
    fireEvent.press(screen.getByText('Back to Sign In'));
    expect(navigation.navigate).toHaveBeenLastCalledWith('Login');
    fireEvent.press(screen.getByText('Have a reset code instead? Enter it here'));
    expect(navigation.navigate).toHaveBeenLastCalledWith('ResetPassword');
  });
});

describe('Login: forgot your email', () => {
  test('shows static help with Apple sign-in and the support address', () => {
    render(<LoginScreen navigation={navigation} />);
    expect(screen.getByText(/Forgot your email\?/)).toBeTruthy();
    expect(screen.getByText(/Try Sign in with Apple, or email support@flashdelivery\.co\.za/)).toBeTruthy();
    // Nothing is looked up to produce it.
    expect(api.auth.forgotPassword).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
  });
});
