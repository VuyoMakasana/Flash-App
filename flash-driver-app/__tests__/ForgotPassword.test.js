/**
 * G-B (plan G2): driver "Forgot password?" and "Forgot your email?".
 *  - Sign-in has a "Forgot password?" link to /auth/forgot-password.
 *  - The forgot screen sends the lower-cased email to the driver endpoint and
 *    then always shows the same "Check your inbox" answer (the server never
 *    says whether an account exists, and neither does the app).
 *  - A connection failure shows the calm connection message, not "sent".
 *  - "Forgot your email?" opens static help; nothing is looked up.
 */
import React from 'react';
import { Alert, Linking } from 'react-native';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));

jest.mock('../services/api', () => ({
  __esModule: true,
  default: { auth: { forgotPassword: jest.fn() } },
}));

const mockLogin = jest.fn();
jest.mock('../context/DriverContext', () => ({
  useDriver: () => ({ login: mockLogin, loginWithApple: jest.fn(), loginWithGoogle: jest.fn() }),
}));

import api from '../services/api';
import DriverForgotPasswordScreen from '../app/auth/forgot-password';
import DriverLoginScreen from '../app/auth/login';

jest.setTimeout(30000);

beforeEach(() => {
  jest.clearAllMocks();
  mockRouter.canGoBack.mockReturnValue(true);
});
afterEach(() => jest.restoreAllMocks());

describe('Sign in', () => {
  test('"Forgot password?" opens the forgot-password screen', () => {
    render(<DriverLoginScreen />);
    fireEvent.press(screen.getByText('Forgot password?'));
    expect(mockRouter.push).toHaveBeenCalledWith('/auth/forgot-password');
    expect(mockLogin).not.toHaveBeenCalled();
  });

  test('"Forgot your email?" opens static help; nothing is looked up', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    render(<DriverLoginScreen />);
    expect(screen.queryByText(/Try the email address you used when you signed up/)).toBeNull();
    fireEvent.press(screen.getByText('Forgot your email?'));
    expect(screen.getByText(/If you signed up with Apple, use Sign in with Apple instead\./)).toBeTruthy();
    expect(screen.getByText(/they will confirm who you are before they help\./)).toBeTruthy();
    fireEvent.press(screen.getByText('Email support'));
    await waitFor(() => expect(open).toHaveBeenCalledWith('mailto:support@flashdelivery.co.za'));
    fireEvent.press(screen.getByText('Close'));
    expect(screen.queryByText(/Try the email address you used when you signed up/)).toBeNull();
    expect(api.auth.forgotPassword).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
  });
});

describe('Forgot password screen', () => {
  test('sends the lower-cased email and shows "Check your inbox"', async () => {
    api.auth.forgotPassword.mockResolvedValue({ success: true });
    render(<DriverForgotPasswordScreen />);
    fireEvent.changeText(screen.getByPlaceholderText('driver@email.com'), '  Driver@Example.com ');
    fireEvent.press(screen.getByText('Send Reset Link'));
    await waitFor(() => expect(screen.getByText('Check your inbox')).toBeTruthy());
    expect(api.auth.forgotPassword).toHaveBeenCalledWith('driver@example.com');
    expect(screen.getByText(/tap the link to set a new password, then come back and sign in\./)).toBeTruthy();
    fireEvent.press(screen.getByText('Back to Sign In'));
    expect(mockRouter.back).toHaveBeenCalled();
  });

  test('an empty email asks for one and sends nothing', () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    render(<DriverForgotPasswordScreen />);
    fireEvent.press(screen.getByText('Send Reset Link'));
    expect(alert).toHaveBeenCalledWith('Email Required', 'Please enter your email address.');
    expect(api.auth.forgotPassword).not.toHaveBeenCalled();
  });

  test('no connection: the calm connection message, and no "Check your inbox"', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    api.auth.forgotPassword.mockRejectedValue(Object.assign(new Error('Network request failed'), { code: 'NETWORK' }));
    render(<DriverForgotPasswordScreen />);
    fireEvent.changeText(screen.getByPlaceholderText('driver@email.com'), 'driver@example.com');
    fireEvent.press(screen.getByText('Send Reset Link'));
    await waitFor(() => expect(alert).toHaveBeenCalled());
    expect(alert.mock.calls[0][1]).toBe("Couldn't connect. Check your connection and try again.");
    expect(screen.queryByText('Check your inbox')).toBeNull();
  });

  test('"Back to Sign In" goes to the login screen when there is nothing to go back to', () => {
    mockRouter.canGoBack.mockReturnValue(false);
    render(<DriverForgotPasswordScreen />);
    fireEvent.press(screen.getByText('← Back to Sign In'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/auth/login');
  });
});
