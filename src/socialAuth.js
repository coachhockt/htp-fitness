// "Sign in with Apple" and "Continue with Google".
//
// This file only talks to Apple/Google and then to Firebase. It does NOT create
// the HTP account record or decide who may enter the app - AuthContext does that
// (so there is one place that controls access).
//
// Both functions take the Firebase `auth` object from AuthContext as an
// argument, so they sign in on the SAME Firebase session the rest of the app
// uses (and we avoid the two files importing each other).
//
// Both return:
//   null                      - the user pressed Cancel (not an error, stay quiet)
//   { firebaseUser, displayName, provider } - signed in
// and throw an Error with a plain-English message if something goes wrong.
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as AuthSession from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import {
  OAuthProvider,
  GoogleAuthProvider,
  signInWithCredential,
  fetchSignInMethodsForEmail,
} from 'firebase/auth';

// Apple's sign-in module is loaded "safely": if it is missing (for example in
// Expo Go) we get null instead of the app crashing at startup.
let AppleAuthentication = null;
try {
  AppleAuthentication = require('expo-apple-authentication');
} catch (e) {
  AppleAuthentication = null;
}

// True when running inside the Expo Go test app. Google sign-in can't work there
// because Google sends the user back to the app's own web address, which Expo Go
// cannot receive.
export const IS_EXPO_GO = Constants.appOwnership === 'expo';

// Lets the in-app browser hand control back to the app after Google's page.
WebBrowser.maybeCompleteAuthSession();

// Client IDs come from the .env file (never hard-coded here).
// EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID  - the "iOS" OAuth client from Google Cloud.
// EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID  - the "Web" OAuth client (the one Firebase
//   created). Not needed for the iPhone flow below, but read here so it is
//   ready if a web/Android version is added later.
const GOOGLE_IOS_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
export const GOOGLE_WEB_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;

// Google's sign-in web addresses.
const GOOGLE_DISCOVERY = {
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  revocationEndpoint: 'https://oauth2.googleapis.com/revoke',
};

// Turns Firebase's technical error codes into messages a client can act on.
// Returns an Error ready to be shown in an alert.
async function friendlyError(e, providerName, auth) {
  const code = e?.code || '';

  if (code === 'auth/account-exists-with-different-credential') {
    // The email already belongs to an account made another way. We cannot merge
    // the two automatically without the person proving who they are with the
    // original method, so tell them which one to use.
    const email = e?.customData?.email;
    let how = 'the way you first signed up';
    if (email) {
      try {
        const methods = await fetchSignInMethodsForEmail(auth, email);
        if (methods.includes('password')) how = 'your email and password';
        else if (methods.includes('google.com')) how = 'Continue with Google';
        else if (methods.includes('apple.com')) how = 'Sign in with Apple';
      } catch (_) {
        // Firebase may hide this list for privacy - the generic wording is fine.
      }
    }
    return new Error(
      `An account already exists for ${email || 'this email'}. Please sign in with ${how} instead.`
    );
  }
  if (code === 'auth/network-request-failed') {
    return new Error("Couldn't reach the server. Check your connection and try again.");
  }
  if (code === 'auth/operation-not-allowed') {
    return new Error(`${providerName} sign-in isn't switched on yet. Please contact HTPerformance.`);
  }
  if (code === 'auth/user-disabled') {
    return new Error('Your account is inactive. Contact HTPerformance.');
  }
  if (code === 'auth/credential-already-in-use') {
    return new Error(`This ${providerName} account is already linked to a different HTPerformance account.`);
  }
  return e instanceof Error ? e : new Error(`${providerName} sign-in failed. Please try again.`);
}

// A random one-time string used to stop sign-in replay attacks (Apple requires it).
async function makeNonce() {
  const bytes = await Crypto.getRandomBytesAsync(16);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- Apple
export async function signInWithApple(auth) {
  if (Platform.OS !== 'ios') throw new Error('Sign in with Apple is only available on iPhone.');
  if (!AppleAuthentication || !(await AppleAuthentication.isAvailableAsync())) {
    throw new Error('Sign in with Apple is not available on this device.');
  }

  // Apple gets the SHA256 "fingerprint" of the nonce; Firebase gets the original.
  const rawNonce = await makeNonce();
  const hashedNonce = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, rawNonce);

  let apple;
  try {
    apple = await AppleAuthentication.signInAsync({
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
      ],
      nonce: hashedNonce,
    });
  } catch (e) {
    if (e?.code === 'ERR_REQUEST_CANCELED') return null; // user pressed Cancel
    throw await friendlyError(e, 'Apple', auth);
  }

  if (!apple?.identityToken) throw new Error('Apple did not return a sign-in token. Please try again.');

  try {
    const credential = new OAuthProvider('apple.com').credential({
      idToken: apple.identityToken,
      rawNonce,
    });
    const result = await signInWithCredential(auth, credential);

    // Apple only sends the person's name the FIRST time they use the app,
    // so capture it now. (Email may be a private relay address or missing on
    // repeat sign-ins - that is why the app keys everything on the Firebase uid.)
    const n = apple.fullName;
    const displayName = [n?.givenName, n?.familyName].filter(Boolean).join(' ') || null;
    return { firebaseUser: result.user, displayName, provider: 'apple' };
  } catch (e) {
    throw await friendlyError(e, 'Apple', auth);
  }
}

// ---------------------------------------------------------------- Google
export async function signInWithGoogle(auth) {
  if (IS_EXPO_GO) {
    throw new Error('Google sign-in is not available in Expo Go. Please use email, or the full app build.');
  }
  if (!GOOGLE_IOS_CLIENT_ID) {
    throw new Error('Google sign-in is not set up yet. Please contact HTPerformance.');
  }

  // Google's iPhone redirect address is the iOS client ID written backwards,
  // e.g. "123-abc.apps.googleusercontent.com" -> "com.googleusercontent.apps.123-abc".
  // The same text must be registered as a URL scheme in app.json.
  const reversed = GOOGLE_IOS_CLIENT_ID.split('.').reverse().join('.');
  const redirectUri = `${reversed}:/oauthredirect`;

  try {
    const request = new AuthSession.AuthRequest({
      clientId: GOOGLE_IOS_CLIENT_ID,
      redirectUri,
      scopes: ['openid', 'profile', 'email'],
      responseType: AuthSession.ResponseType.Code,
      usePKCE: true,
    });

    const result = await request.promptAsync(GOOGLE_DISCOVERY);
    if (result.type === 'cancel' || result.type === 'dismiss') return null; // user backed out
    if (result.type !== 'success') {
      throw new Error('Google sign-in failed. Please try again.');
    }

    // Swap the one-time code for Google's ID token (proof of who signed in).
    const tokens = await AuthSession.exchangeCodeAsync(
      {
        clientId: GOOGLE_IOS_CLIENT_ID,
        code: result.params.code,
        redirectUri,
        extraParams: { code_verifier: request.codeVerifier || '' },
      },
      GOOGLE_DISCOVERY
    );
    if (!tokens?.idToken) throw new Error('Google did not return a sign-in token. Please try again.');

    const credential = GoogleAuthProvider.credential(tokens.idToken);
    const fb = await signInWithCredential(auth, credential);
    return { firebaseUser: fb.user, displayName: fb.user.displayName || null, provider: 'google' };
  } catch (e) {
    throw await friendlyError(e, 'Google', auth);
  }
}
