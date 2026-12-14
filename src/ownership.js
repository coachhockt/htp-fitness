// Shared "is this person allowed to see this client?" check.
//
// Several screens receive a clientId from navigation. Firestore's security
// rules are the real lock, but this adds a second lock inside the app so a
// screen never shows someone else's data even if it is opened by mistake.
import React from 'react';
import { View, Text } from 'react-native';
import { COLORS } from './theme';
import { isPermissionDenied } from './access';

// Returns true when `user` may view the client with id `clientId`.
//  - the admin (trainer account, role 'admin') may view anyone
//  - a person may always view their own data (clientId is their own uid)
//  - otherwise the client record must list this user as its trainer
// `clientData` is the data of the clients/{clientId} document, or null/undefined
// if there is no such document.
export function canViewClient(user, clientData, clientId) {
  if (!user || !user.uid) return false;
  if (user.role === 'admin') return true;
  if (clientId && user.uid === clientId) return true;
  return !!clientData && clientData.trainerId === user.uid;
}

// Reads clients/{id} but treats a "permission denied" answer as "no such
// document". (Firestore refuses to read a clients doc that does not exist
// for non-admin people, e.g. a client viewing their own profile.)
// Any other error (like being offline) is still thrown as before.
export async function readClientSnap(getDocPromise) {
  try {
    return await getDocPromise;
  } catch (e) {
    if (isPermissionDenied(e)) return { exists: () => false, data: () => null, id: null };
    throw e;
  }
}

// Friendly screen shown instead of any client data when access is refused.
export function NoAccessView() {
  return (
    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: COLORS.background, padding: 24 }}>
      <Text style={{ color: COLORS.textBright, fontSize: 18, marginBottom: 8 }}>No Access</Text>
      <Text style={{ color: COLORS.text, textAlign: 'center' }}>
        You do not have access to this client. Please contact HTPerformance if you think this is a mistake.
      </Text>
    </View>
  );
}
