import React from 'react';
import { Alert } from 'react-native';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react-native';

import Login from '../../src/screens/Login';
import SignUp from '../../src/screens/SignUp';
import { createAuthSession } from '../../src/platform/security/authSession';
import { PENDING_TITLE, describeAuthError } from '../../src/platform/security/authInput';
import {
  AuthenticatedUserContext,
  AuthenticatedUserProvider,
} from '../../src/contexts/AuthenticatedUserContext';

/* eslint-disable global-require */
jest.mock('expo-secure-store', () => require('./auth-gateway').createMemorySecureStore());

const SecureStore = require('expo-secure-store');
const { createFakeGateway } = require('./auth-gateway');

// The first render in a worker loads react-native and takes several seconds.
jest.setTimeout(60000);

const EMAIL = 'ann@example.com';
const PASSWORD = 'correct horse battery';

let gateway;
let l2;

const makeSession = () =>
  createAuthSession({
    baseUrl: 'https://gateway.test:8443/v1',
    fetchImpl: gateway.fetch,
    l2,
    socketUrl: 'https://gateway.test:8443',
  });

const navigation = { navigate: jest.fn() };

const typeInto = (placeholder, text) =>
  fireEvent.changeText(screen.getByPlaceholderText(placeholder), text);

const pressLast = (label) =>
  act(async () => {
    fireEvent.press(screen.getAllByText(label).pop());
  });

beforeEach(() => {
  gateway = createFakeGateway();
  l2 = { clear: jest.fn(), set: jest.fn() };
  SecureStore.data.clear();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Login screen', () => {
  const renderLogin = (session) =>
    render(
      <AuthenticatedUserProvider session={session}>
        <Login navigation={navigation} />
      </AuthenticatedUserProvider>
    );

  it('shows "Thiết bị mới cần được duyệt" when the gateway answers 202 pending', async () => {
    const firstPhone = makeSession();

    await firstPhone.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    await firstPhone.logout();
    SecureStore.data.clear();

    renderLogin(makeSession());

    expect(screen.queryByText(PENDING_TITLE)).toBeNull();

    typeInto('Enter email', EMAIL);
    typeInto('Enter password', PASSWORD);
    await pressLast('Log In');

    await waitFor(() => expect(screen.getByText(PENDING_TITLE)).toBeTruthy());
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(l2.set).toHaveBeenCalledTimes(1);
  });

  it('shows one generic message for a wrong password and for an unknown email', async () => {
    const firstPhone = makeSession();

    await firstPhone.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    await firstPhone.logout();

    renderLogin(makeSession());

    typeInto('Enter email', EMAIL);
    typeInto('Enter password', 'a wrong password here');
    await pressLast('Log In');
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledTimes(1));

    typeInto('Enter email', 'nobody@example.com');
    await pressLast('Log In');
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledTimes(2));

    expect(Alert.alert.mock.calls[0]).toEqual(['Login failed', 'Incorrect email or password.']);
    expect(Alert.alert.mock.calls[1]).toEqual(Alert.alert.mock.calls[0]);
  });

  it('does not call the gateway for an empty form', async () => {
    renderLogin(makeSession());

    await pressLast('Log In');

    expect(Alert.alert).toHaveBeenCalledWith(
      'Missing details',
      'Please enter both your email and password.'
    );
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('SignUp screen', () => {
  const renderSignUp = (session) =>
    render(
      <AuthenticatedUserProvider session={session}>
        <SignUp navigation={navigation} />
      </AuthenticatedUserProvider>
    );

  const fillForm = (password) => {
    typeInto('Enter name', 'Ann');
    typeInto('Enter email', EMAIL);
    typeInto('Enter password (12-128 characters)', password);
  };

  it('rejects passwords shorter than 12 characters without calling the gateway', async () => {
    renderSignUp(makeSession());

    fillForm('short-pass1');
    await pressLast('Sign Up');

    expect(Alert.alert).toHaveBeenCalledWith(
      'Signup failed',
      'Password must be 12 to 128 characters.'
    );
    expect(gateway.callsTo('POST', '/auth/register')).toHaveLength(0);
  });

  it('rejects passwords longer than 128 characters', async () => {
    renderSignUp(makeSession());

    fillForm('x'.repeat(129));
    await pressLast('Sign Up');

    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(gateway.callsTo('POST', '/auth/register')).toHaveLength(0);
  });

  it('registers a valid form and signs in', async () => {
    const session = makeSession();

    renderSignUp(session);
    fillForm(PASSWORD);
    await pressLast('Sign Up');

    await waitFor(() => expect(session.getSnapshot().status).toBe('authenticated'));
    expect(gateway.callsTo('POST', '/auth/register')).toHaveLength(1);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('does not reveal whether the email is already registered', async () => {
    const firstPhone = makeSession();

    await firstPhone.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    SecureStore.data.clear();

    renderSignUp(makeSession());
    fillForm(PASSWORD);
    await pressLast('Sign Up');

    await waitFor(() => expect(Alert.alert).toHaveBeenCalledTimes(1));

    const [title, message] = Alert.alert.mock.calls[0];

    expect(title).toBe('Signup failed');
    expect(message).toBe('Could not create the account. Check your details and try again.');
    expect(message).not.toMatch(/exist|taken|already|registered/i);
  });
});

describe('AuthenticatedUserProvider', () => {
  it('keeps user undefined while restoring, then null; exposes the signed-in user and logout', async () => {
    let context;
    const Probe = () => {
      context = React.useContext(AuthenticatedUserContext);

      return null;
    };
    const session = makeSession();
    const seen = [];

    session.subscribe((snapshot) => seen.push(snapshot.status));
    render(
      <AuthenticatedUserProvider session={session}>
        <Probe />
      </AuthenticatedUserProvider>
    );

    expect(context.user).toBeUndefined();
    await waitFor(() => expect(context.user).toBeNull());
    expect(context.status).toBe('signedOut');

    await act(async () => {
      await context.register({ displayName: 'Ann', email: EMAIL, password: PASSWORD });
    });

    expect(context.user).toEqual({ displayName: 'Ann', email: EMAIL, uid: expect.any(String) });

    await act(async () => {
      await context.logout();
    });

    expect(context.user).toBeNull();
    expect(l2.clear).toHaveBeenCalledTimes(1);
  });
});

describe('describeAuthError', () => {
  it('maps rate limiting, network and server failures without leaking server text', () => {
    expect(describeAuthError({ retryAfterSeconds: 12, status: 429 })).toBe(
      'Too many attempts. Try again in 12 seconds.'
    );
    expect(describeAuthError({ code: 'NETWORK_ERROR' })).toMatch(/Cannot reach the server/);
    expect(describeAuthError({ status: 503 })).toMatch(/temporarily unavailable/);
    expect(describeAuthError({ message: 'email not found', status: 401 })).toBe(
      'Incorrect email or password.'
    );
    expect(describeAuthError(new Error('boom'))).toBe('Something went wrong. Please try again.');
  });
});
