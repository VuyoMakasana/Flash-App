/**
 * Email links PR: the reset email's link now opens a web page where the
 * password is set, so after "Send Reset Link" the app tells the customer to
 * use that link and come back to sign in. The paste-the-code screen is only a
 * fallback. Sign-in has a "Forgot your email?" link that opens a sheet of
 * static help (G-B); nothing is looked up and no email is ever shown.
 */
import React from 'react';
import { Linking, Alert } from 'react-native';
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
  test('a link opens a sheet of static help; nothing is looked up', () => {
    render(<LoginScreen navigation={navigation} />);
    expect(screen.queryByText(/Try the email address you used when you signed up/)).toBeNull();
    fireEvent.press(screen.getByText('Forgot your email?'));
    expect(screen.getByText(/Try the email address you used when you signed up\. If you signed up with Apple, use Sign in with Apple instead\./)).toBeTruthy();
    expect(screen.getByText(/Email our support team at support@flashdelivery\.co\.za\. To keep your account safe, they will confirm who you are before they help\./)).toBeTruthy();
    // Nothing is looked up to produce it.
    expect(api.auth.forgotPassword).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  test('Email support opens a mail to support; Close hides the sheet', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    render(<LoginScreen navigation={navigation} />);
    fireEvent.press(screen.getByText('Forgot your email?'));
    fireEvent.press(screen.getByText('Email support'));
    await waitFor(() => expect(open).toHaveBeenCalledWith('mailto:support@flashdelivery.co.za'));
    fireEvent.press(screen.getByText('Close'));
    expect(screen.queryByText(/Try the email address you used when you signed up/)).toBeNull();
  });

  test('with no mail app, the address is shown in an alert instead', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no mail app'));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    render(<LoginScreen navigation={navigation} />);
    fireEvent.press(screen.getByText('Forgot your email?'));
    fireEvent.press(screen.getByText('Email support'));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Email support', 'Write to support@flashdelivery.co.za from any email app.'));
  });
});
