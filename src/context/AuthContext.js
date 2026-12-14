import React, { createContext, useContext, useState, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { db, app, FIREBASE_API_KEY } from '../../firebase';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, collection, query, where, getDocs, onSnapshot } from 'firebase/firestore';
import { initializeAuth, getReactNativePersistence, signInWithEmailAndPassword, signOut, deleteUser } from 'firebase/auth';
import { withTimeout, isSaveTimeout, clearRetryQueue } from '../saveGuard';
import { signInWithApple, signInWithGoogle } from '../socialAuth';

const AuthContext = createContext(null);
const API_KEY = FIREBASE_API_KEY;
const ADMIN_EMAIL = process.env.EXPO_PUBLIC_ADMIN_EMAIL;
const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days

// The one Firebase sign-in session for the whole app (email, Apple and Google
// all sign in on this same object). Firebase now keeps its own login session on
// the phone, so the app no longer has to store anyone's password to keep them
// signed in.
let _auth = null;
export function getAuth() {
  if (!_auth) {
    _auth = initializeAuth(app, { persistence: getReactNativePersistence(AsyncStorage) });
  }
  return _auth;
}

// Runs a Firestore read/write with a 15 second limit and turns the technical
// failures into plain-English messages. (Offline, Firestore just waits forever
// without this, leaving the login button spinning.)
async function guard(promise) {
  try {
    return await withTimeout(promise);
  } catch (e) {
    if (isSaveTimeout(e)) {
      throw new Error("Couldn't reach the server. Check your connection and try again.");
    }
    if (e?.code === 'permission-denied') {
      throw new Error("Your account couldn't be set up. Please contact HTPerformance.");
    }
    throw e;
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [isInactive, setIsInactive] = useState(false);

  // Watch the logged-in user's own account doc so a mid-session deactivation
  // (admin moves them to the 'inactive' category) is detected in real time.
  // Mirrors the server-side isActive() rule so the client prediction matches.
  React.useEffect(() => {
    if (!user?.uid) {
      setIsInactive(false);
      return;
    }
    const unsub = onSnapshot(
      doc(db, 'users', user.uid),
      (snap) => {
        const d = snap.data() || {};
        setIsInactive(
          d.category === 'inactive' || d.category === 'pending' || d.status === 'closed'
        );
      },
      () => {} // ignore listener errors (e.g. transient permission blips)
    );
    return unsub;
  }, [user?.uid]);

  React.useEffect(() => {
    (async () => {
      try {
        const savedEmail = await SecureStore.getItemAsync('auth_email');
        const savedPassword = await SecureStore.getItemAsync('auth_password');
        const savedLoginAt = await SecureStore.getItemAsync('auth_loginAt');

        // 1) Preferred: Firebase's own saved session (used by Apple/Google
        //    users, and by email users once they have logged in on this version).
        const auth = getAuth();
        await auth.authStateReady();
        if (auth.currentUser) {
          const fresh = savedLoginAt && Date.now() - parseInt(savedLoginAt, 10) < SESSION_MAX_AGE;
          if (fresh) {
            try {
              await completeLogin(auth.currentUser);
              setLoading(false);
              return;
            } catch (e) {
              // Pending/inactive accounts: completeLogin already signed them out,
              // so they fall through to the login screen.
              // Offline (couldn't reach the server): the person was already approved
              // when they last logged in, so let them in with their saved details.
              // The live account watcher above still blocks them if they are
              // deactivated once the phone is back online.
              if (/reach the server/i.test(e?.message || '') && auth.currentUser) {
                try {
                  const cached = JSON.parse(await AsyncStorage.getItem('user') || 'null');
                  if (cached?.uid === auth.currentUser.uid) {
                    setUser(cached);
                    setLoading(false);
                    return;
                  }
                } catch (_) {}
              }
            }
          } else {
            // 30-day limit reached - make them sign in again.
            await clearCredentials();
            try { await signOut(auth); } catch (e) {}
          }
        }

        // 2) Older installs that still have an email + password saved: log in
        //    once with them (this also moves them to the safer session above).
        if (savedEmail && savedPassword && savedLoginAt) {
          const age = Date.now() - parseInt(savedLoginAt, 10);
          if (age < SESSION_MAX_AGE) {
            // Auto-login with stored credentials
            await login(savedEmail, savedPassword);
            setLoading(false);
            return;
          }
          // Session expired — clear credentials
          await clearCredentials();
        }
      } catch (e) {
        // Auto-login failed — fall through to login screen
        await clearCredentials();
      }
      setLoading(false);
    })();
  }, []);

  async function login(email, password) {
    // Authenticate first via REST API
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    const data = await res.json();

    if (data.error) {
      throw new Error(data.error.message.replace(/_/g, ' '));
    }

    // Sign into Firebase Auth SDK so Firestore rules can verify identity
    await signInWithEmailAndPassword(getAuth(), email, password);

    // Now that we're authenticated, load (or create) the account doc.
    const userDocRef = doc(db, 'users', data.localId);
    let userDocSnap = await guard(getDoc(userDocRef));
    if (!userDocSnap.exists()) {
      // First login for an auth account with no Firestore doc. Non-admins start
      // 'pending' and must be approved before they can use the app.
      const role = data.email === ADMIN_EMAIL ? 'admin' : 'user';
      await guard(setDoc(userDocRef, {
        email: data.email,
        role,
        status: 'active',
        category: role === 'admin' ? 'inPerson' : 'pending',
        isNew: true,
        createdAt: new Date().toISOString(),
      }));
      userDocSnap = await guard(getDoc(userDocRef));
    }

    const userData = userDocSnap.data() || {};

    // Gate access: pending awaits approval, inactive/closed is deactivated.
    if (userData.category === 'pending') {
      await signOut(getAuth());
      throw new Error("Your account is awaiting approval. HTPerformance will activate it shortly.");
    }
    if (userData.category === 'inactive' || userData.status === 'closed') {
      await signOut(getAuth());
      throw new Error('Your account is inactive. Contact HTPerformance.');
    }

    const u = {
      uid: data.localId,
      email: data.email,
      role: userData.role || 'user',
      profile: userData.profile || null,
    };
    setUser(u);
    await AsyncStorage.setItem('user', JSON.stringify(u));
    await saveCredentials(email);
  }

  // Shared "finish signing in" step. Given an already-signed-in Firebase user,
  // it loads their HTP account record, blocks pending/inactive accounts, and
  // sets the app's logged-in user. Used for Apple/Google sign-in and for
  // restoring a saved session when the app reopens.
  //   createIfMissing: true only for Apple/Google - a first-time social user gets
  //   a ready-to-use CLIENT account (no admin approval, never admin/trainer).
  // Everything is keyed on the Firebase uid (Apple may hide or change the email).
  async function completeLogin(fbUser, { createIfMissing = false, provider = null, displayName = null } = {}) {
    const userDocRef = doc(db, 'users', fbUser.uid);
    let snap = await guard(getDoc(userDocRef));

    if (!snap.exists()) {
      if (!createIfMissing) {
        try { await signOut(getAuth()); } catch (e) {}
        throw new Error('Account not found. Please sign in again.');
      }
      // Same fields as a client the trainer has approved (role 'user',
      // status 'active', category 'inPerson'). isNew: true so the trainer still
      // sees them as a new client in the admin list.
      const newDoc = {
        email: fbUser.email || '',
        role: 'user',
        status: 'active',
        category: 'inPerson',
        isNew: true,
        createdAt: new Date().toISOString(),
        authProvider: provider,
      };
      if (displayName) newDoc.displayName = displayName;
      await guard(setDoc(userDocRef, newDoc));
      snap = await guard(getDoc(userDocRef));
    }

    const userData = snap.data() || {};

    if (userData.category === 'pending') {
      await signOut(getAuth());
      throw new Error('Your account is awaiting approval. HTPerformance will activate it shortly.');
    }
    if (userData.category === 'inactive' || userData.status === 'closed') {
      await signOut(getAuth());
      throw new Error('Your account is inactive. Contact HTPerformance.');
    }

    const u = {
      uid: fbUser.uid,
      email: userData.email || fbUser.email || '',
      role: userData.role || 'user',
      profile: userData.profile || null,
      authProvider: userData.authProvider || null, // 'apple' / 'google' / null (email)
    };
    setUser(u);
    await AsyncStorage.setItem('user', JSON.stringify(u));
  }

  // Runs an Apple/Google sign-in and then finishes the login.
  // Returns { cancelled: true } if the person pressed Cancel (no error shown).
  async function socialLogin(signInFn) {
    const result = await signInFn(getAuth());
    if (!result) return { cancelled: true };
    try {
      await completeLogin(result.firebaseUser, {
        createIfMissing: true,
        provider: result.provider,
        displayName: result.displayName,
      });
    } catch (e) {
      // Don't leave a half-finished sign-in behind.
      try { await signOut(getAuth()); } catch (_) {}
      throw e;
    }
    // Only the sign-in date is saved (no password or token) - it drives the 30-day limit.
    await SecureStore.setItemAsync('auth_loginAt', Date.now().toString());
    return { cancelled: false };
  }

  const loginWithApple = () => socialLogin(signInWithApple);
  const loginWithGoogle = () => socialLogin(signInWithGoogle);

  async function register(email, password) {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    const data = await res.json();
    if (data.error) throw new Error(data.error.message.replace(/_/g, ' '));

    // Sign into Firebase Auth SDK so Firestore rules can verify identity
    await signInWithEmailAndPassword(getAuth(), email, password);

    const role = data.email === ADMIN_EMAIL ? 'admin' : 'user';
    // New non-admin accounts start 'pending' — no access until the trainer approves.
    const isPending = role !== 'admin';
    const userDoc = {
      email: data.email,
      role,
      status: 'active',
      category: isPending ? 'pending' : 'inPerson',
      isNew: true,
      createdAt: new Date().toISOString(),
    };
    try {
      await guard(setDoc(doc(db, 'users', data.localId), userDoc));
    } catch (e) {
      console.error('[Auth] Failed to write user doc:', e);
      throw e;
    }

    // Send welcome/verification email (fire-and-forget)
    try {
      await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestType: 'VERIFY_EMAIL', idToken: data.idToken }),
        }
      );
    } catch (e) {}

    if (isPending) {
      // Don't grant access or persist a session — bounce back to the login
      // screen. The caller surfaces the "awaiting approval" message.
      try { await signOut(getAuth()); } catch (e) {}
      return { pending: true };
    }

    const u = { uid: data.localId, email: data.email, role, profile: null };
    setUser(u);
    await AsyncStorage.setItem('user', JSON.stringify(u));
    await saveCredentials(email);
    return { pending: false };
  }

  // Remembers the email (to pre-fill the login box) and the login date (for the
  // 30-day limit). The PASSWORD is no longer stored - Firebase keeps its own
  // session. Any password saved by an older version is deleted here.
  async function saveCredentials(email) {
    await SecureStore.setItemAsync('auth_email', email);
    await SecureStore.setItemAsync('auth_loginAt', Date.now().toString());
    await SecureStore.deleteItemAsync('auth_password');
  }

  async function clearCredentials() {
    await SecureStore.deleteItemAsync('auth_email');
    await SecureStore.deleteItemAsync('auth_password');
    await SecureStore.deleteItemAsync('auth_loginAt');
    await AsyncStorage.removeItem('user');
  }

  async function saveProfile(profileData) {
    // Timed out rather than bare-awaited: offline, the write is queued and the
    // promise never settles, which would hang every caller with no feedback.
    // Throwing lets callers report the failure instead of appearing to succeed.
    await guard(updateDoc(doc(db, 'users', user.uid), { profile: profileData }));
    const updated = { ...user, profile: profileData };
    setUser(updated);
    await AsyncStorage.setItem('user', JSON.stringify(updated));
  }

  async function changePassword(currentPassword, newPassword) {
    // Re-authenticate first
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: user.email, password: currentPassword, returnSecureToken: true }),
      }
    );
    const data = await res.json();
    if (data.error) throw new Error('Incorrect current password');

    // Update password
    const updateRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: data.idToken, password: newPassword, returnSecureToken: true }),
      }
    );
    const updateData = await updateRes.json();
    if (updateData.error) throw new Error(updateData.error.message.replace(/_/g, ' '));

    // Refresh the saved login date (the new password itself is not stored)
    await saveCredentials(user.email);
  }

  // Permanently delete the signed-in account. App Store guideline 5.1.1(v)
  // requires this in-app for any app that offers account creation; deactivating
  // instead of deleting is explicitly not accepted.
  //
  // Runs entirely client-side — there is no Cloud Functions backend — so the
  // order is load-bearing. The delete rules on sessions and savedWorkouts call
  // isActive(), which reads users/{uid}; dropping the user doc first would
  // revoke the very permission needed to clear everything else. Owned documents
  // go first, then the schedule, then the user doc, and the auth account last,
  // since losing it ends Firestore access outright.
  async function deleteAccount(password) {
    const uid = user.uid;

    // Re-authenticate: proves ownership and yields a fresh idToken, which
    // Firebase requires for deletion. Same shape as changePassword.
    // Apple/Google users have no password: for them `password` is empty and the
    // account is removed through the Firebase session at the end instead.
    let data = null;
    if (password) {
      const res = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: user.email, password, returnSecureToken: true }),
        }
      );
      data = await res.json();
      if (data.error) throw new Error('Incorrect password');
    } else {
      const fbUser = getAuth().currentUser;
      if (!fbUser) {
        throw new Error('Please sign in again, then delete your account.');
      }
      // Firebase only lets an Apple/Google account be removed soon after signing
      // in. Check that BEFORE deleting any data, so we never delete the data and
      // then fail to delete the login.
      const lastSignIn = Date.parse(fbUser.metadata?.lastSignInTime || '');
      if (!lastSignIn || Date.now() - lastSignIn > 5 * 60 * 1000) {
        throw new Error('For security, please log out, sign in again with Apple or Google, and then delete your account right away. Nothing has been deleted.');
      }
    }

    // Both collections key the owner as clientId, which for an app user is
    // their own uid. A clients doc is the trainer's own record and carries an
    // auto-generated id, so none is owned by the user being deleted.
    for (const name of ['sessions', 'savedWorkouts']) {
      const snap = await getDocs(query(collection(db, name), where('clientId', '==', uid)));
      // writeBatch caps at 500 operations — chunk rather than assume a short
      // training history.
      for (let i = 0; i < snap.docs.length; i += 400) {
        const batch = writeBatch(db);
        snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
        await withTimeout(batch.commit());
      }
    }

    // schedules/{uid} may not exist; deleting a missing doc is a no-op.
    await withTimeout(deleteDoc(doc(db, 'schedules', uid)));
    await withTimeout(deleteDoc(doc(db, 'users', uid)));

    if (data) {
      const delRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken: data.idToken }),
        }
      );
      const delData = await delRes.json();
      if (delData.error) throw new Error(delData.error.message.replace(/_/g, ' '));
    } else {
      // Apple/Google account. Firebase only allows this shortly after signing in.
      try {
        await deleteUser(getAuth().currentUser);
      } catch (e) {
        if (e?.code === 'auth/requires-recent-login') {
          throw new Error('For security, please log out, sign in again with Apple/Google, and then delete your account.');
        }
        throw e;
      }
    }

    // Tear down the local session exactly as logout does.
    setUser(null);
    await clearCredentials();
    // Throw away any unsent saves so they can't land on a deleted account.
    try { await clearRetryQueue(); } catch (e) {}
    try { await signOut(getAuth()); } catch (e) {}
  }

  async function logout() {
    setUser(null);
    // Throw away any unsent saves so the next person to log in can't receive them.
    try { await clearRetryQueue(); } catch (e) {}
    await clearCredentials();
    try { await signOut(getAuth()); } catch (e) {}
  }

  return (
    <AuthContext.Provider value={{ user, loading, isInactive, login, register, loginWithApple, loginWithGoogle, logout, saveProfile, changePassword, deleteAccount }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);

export async function getSavedEmail() {
  try {
    return await SecureStore.getItemAsync('auth_email');
  } catch {
    return null;
  }
}
