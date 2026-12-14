import React, { useState, useEffect, useRef } from 'react';
import { View, Text, StyleSheet, AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { COLORS, FONTS, TYPE, RADIUS } from '../theme';
import { retryAll, hasPendingRetries } from '../saveGuard';

export default function OfflineBanner() {
  const [isOffline, setIsOffline] = useState(false);
  const isOfflineRef = useRef(false);
  const insets = useSafeAreaInsets();

  useEffect(() => {
    let wasOffline = false;
    const unsub = NetInfo.addEventListener(state => {
      const offline = state.isConnected === false;
      setIsOffline(offline);
      isOfflineRef.current = offline;
      // Just came back online: re-run any saves that were waiting.
      if (wasOffline && !offline) retryAll().catch(() => {});
      wasOffline = offline;
    });
    return unsub;
  }, []);

  // Also retry when the app returns to the foreground, and every 30s while
  // something is waiting and we're online. (retryAll itself skips overlapping runs.)
  useEffect(() => {
    const sub = AppState.addEventListener('change', s => {
      if (s === 'active') retryAll().catch(() => {});
    });
    const timer = setInterval(() => {
      if (!isOfflineRef.current && hasPendingRetries()) retryAll().catch(() => {});
    }, 30000);
    return () => { sub.remove(); clearInterval(timer); };
  }, []);

  if (!isOffline) return null;

  return (
    <View style={[styles.banner, { paddingTop: insets.top + 8 }]}>
      <Text style={styles.text}>No Internet Connection</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: '#B00020',
    paddingBottom: 8,
    alignItems: 'center',
    zIndex: 999,
  },
  text: { color: '#fff', fontSize: TYPE.label, fontFamily: FONTS.semiBold },
});
