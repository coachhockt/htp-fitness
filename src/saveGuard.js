// Central save-failure detection and messaging.
//
// Firestore's write promises (setDoc/updateDoc/addDoc/batch.commit) only settle
// once the *server* acknowledges the write. Offline — or on the spotty gym
// Wi-Fi this app actually runs on — the write is queued locally and the promise
// never resolves and never rejects. An `await` on it hangs forever, so a screen
// that only has a try/catch shows nothing at all: no success, no error, a
// "Saving..." button stuck on, and the edit is gone if the app is closed before
// the queue drains. That is what "the data just wasn't saved" looks like.
//
// Every write goes through `guardedSave` so a write that doesn't land is always
// reported instead of vanishing silently.
import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isPermissionDenied, showNoAccess } from './access';

// How long to wait for the server to acknowledge a write before we stop
// claiming success.
export const SAVE_TIMEOUT_MS = 15000;

const TIMEOUT_MARKER = 'save-timeout';

export function withTimeout(promise, ms = SAVE_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(TIMEOUT_MARKER)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// True when the write was never acknowledged (vs. actively rejected).
export function isSaveTimeout(err) {
  return err?.message === TIMEOUT_MARKER;
}

// ---------------------------------------------------------------------------
// Pending-write queue (retry when the internet comes back)
//
// enqueueRetry remembers the LATEST write function for each key, in memory
// only (a function can't be saved to disk). A tiny record of key + label is
// also stored in AsyncStorage so we know something was waiting. Nothing
// sensitive (no names, notes or workout contents) is ever written to disk here.
//
// ONLY queue writes that are safe to run twice: setDoc with a fixed doc id,
// updateDoc that sets a value, or deleteDoc. NEVER queue a plain addDoc,
// arrayUnion or increment - running those twice would create duplicates or
// double-count.
const PENDING_KEY = 'htp:pendingWrites';
const pending = new Map(); // key -> { key, label, run }
let retrying = false;

// Save just the key + label of what is waiting (no data) to the phone.
function persistPending() {
  const records = [...pending.values()].map(({ key, label }) => ({ key, label }));
  AsyncStorage.setItem(PENDING_KEY, JSON.stringify(records)).catch(() => {});
}

// Add (or replace) a waiting write. A newer write for the same key wins.
// onSuccess (optional) runs once after a retry finally succeeds (e.g. clear a draft).
export function enqueueRetry({ key, label, run, onSuccess }) {
  if (!key || typeof run !== 'function') return;
  pending.set(key, { key, label: label || 'change', run, onSuccess });
  persistPending();
}

// True when something is waiting to be retried.
export function hasPendingRetries() {
  return pending.size > 0;
}

// Empty the queue (memory + disk). Call on logout / account deletion.
export async function clearRetryQueue() {
  pending.clear();
  try { await AsyncStorage.removeItem(PENDING_KEY); } catch (e) { /* best effort */ }
}

// Forget a waiting write (e.g. it later saved fine).
export function dropRetry(key) {
  if (pending.delete(key)) persistPending();
}

// Re-run every waiting write. Called when the phone goes back online.
// Writes that succeed (or are now refused for permission reasons) are removed;
// anything else stays queued for the next reconnect.
export async function retryAll() {
  if (retrying || pending.size === 0) return;
  retrying = true;
  try {
    for (const item of [...pending.values()]) {
      try {
        await withTimeout(item.run());
        // Only remove it if nobody queued a newer version while we waited.
        if (pending.get(item.key) === item) {
          pending.delete(item.key);
          // Run the cleanup (e.g. clear draft) only if no newer version was queued.
          try { await item.onSuccess?.(); } catch (e) { /* best effort */ }
        }
      } catch (err) {
        if (isPermissionDenied(err) && pending.get(item.key) === item) pending.delete(item.key);
        // Any other failure: leave it queued and try again next time.
      }
    }
    persistPending();
  } finally {
    retrying = false;
  }
}

// ---------------------------------------------------------------------------
// Draft helpers: keep what the user typed on the phone until the save is
// confirmed. Keys look like htp:<screenName>Draft:<uid>:<id>.
export async function saveDraft(key, data) {
  try { await AsyncStorage.setItem(key, JSON.stringify(data)); } catch (e) { /* best effort */ }
}
export async function loadDraft(key) {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; } // unreadable draft: treat as none
}
export async function clearDraft(key) {
  try { await AsyncStorage.removeItem(key); } catch (e) { /* best effort */ }
}

// A timed-out write is still queued in the SDK and will upload on its own once
// the connection returns — so long as the app isn't force-closed first. Say
// that plainly rather than claiming a hard failure.
function pendingMessage(what, willRetry) {
  return `Saved on this device. Couldn't reach the server, so your ${what} hasn't uploaded yet.\n\n`
    + (willRetry
      ? "It will retry when the connection is back. Retries only happen while the app stays open, so keep it open until then."
      : 'Reconnect and reopen this screen to finish uploading it. Force-closing the app before then will lose it.');
}

function failedMessage(what, err) {
  return `Your ${what} was NOT saved.\n\n${err?.message || 'Unknown error'}`;
}

/**
 * Runs a Firestore write with a timeout and always tells the user what happened.
 *
 * @param write     () => Promise  the write to perform
 * @param what      noun for the message, e.g. 'session', 'client', 'edit'
 * @param onRetry   optional callback wired to a Retry button on hard failures
 * @returns 'saved'   – confirmed committed on the server
 *          'pending' – never acknowledged; queued on-device, user was warned
 *          'failed'  – rejected outright; user was shown the reason
 *          'denied'  – account deactivated; no-access prompt already shown
 */
export async function guardedSave(write, { what = 'change', onRetry, timeoutMs = SAVE_TIMEOUT_MS, retryKey, onRetrySuccess } = {}) {
  // retryKey (optional): pass ONLY for writes that are safe to run twice (see
  // the queue notes above). On timeout/failure the write is queued and re-run
  // automatically when the phone comes back online.
  try {
    await withTimeout(write(), timeoutMs);
    if (retryKey) dropRetry(retryKey);
    return 'saved';
  } catch (err) {
    if (isPermissionDenied(err)) {
      showNoAccess();
      return 'denied';
    }
    if (retryKey) enqueueRetry({ key: retryKey, label: what, run: write, onSuccess: onRetrySuccess });
    if (isSaveTimeout(err)) {
      Alert.alert('Saved on This Device', pendingMessage(what, !!retryKey));
      return 'pending';
    }
    Alert.alert(
      'Not Saved',
      failedMessage(what, err),
      onRetry
        ? [{ text: 'Cancel', style: 'cancel' }, { text: 'Retry', onPress: onRetry }]
        : [{ text: 'OK' }]
    );
    return 'failed';
  }
}
