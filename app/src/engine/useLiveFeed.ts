import { useFocusEffect } from 'expo-router';
import { useCallback } from 'react';
import { AppState } from 'react-native';

import { useServices } from '@/services/ServicesProvider';

/**
 * Keeps live metrics flowing while the calling screen is focused and the app is in the foreground (ref-counted in
 * the bridge, so several screens can ask at once). Without it a screen would show the last tick, frozen.
 */
export function useLiveFeed(enabled: boolean): void {
  const { bridge } = useServices();
  useFocusEffect(
    useCallback(() => {
      if (!enabled) return undefined;
      let release: (() => void) | null = AppState.currentState !== 'background' ? bridge.subscribeLive() : null;
      const sub = AppState.addEventListener('change', (s) => {
        if (s === 'active' && !release) release = bridge.subscribeLive();
        if (s !== 'active' && release) {
          release();
          release = null;
        }
      });
      return () => {
        sub.remove();
        release?.();
      };
    }, [bridge, enabled]),
  );
}
