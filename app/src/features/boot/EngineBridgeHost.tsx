import { useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import { useRideChangeInvalidation } from '@/data/hooks';
import { useLiveStore, isRecordingState } from '@/engine/liveStore';
import { useServices } from '@/services/ServicesProvider';

/**
 * Mounted once under the navigator (PHASE2_PLAN §2.1): starts the engine bridge, re-syncs when the app returns to the
 * foreground, and on launch opens the live screen for a ride that is still recording, or the recovery screen for an
 * unfinished one (once per launch).
 */
export function EngineBridgeHost({ enabled }: { enabled: boolean }) {
  const { bridge, rideService } = useServices();
  const router = useRouter();
  const routed = useRef(false);
  useRideChangeInvalidation();

  useEffect(() => {
    if (!enabled) return;
    const stop = bridge.start();
    const refresh = () => void rideService.refreshRollingIfStale().catch(() => undefined);
    refresh();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') {
        void bridge.sync();
        refresh();
      }
    });
    return () => {
      sub.remove();
      stop();
    };
  }, [bridge, rideService, enabled]);

  const engineState = useLiveStore((s) => s.engineState);
  const unfinishedCount = useLiveStore((s) => s.unfinished.length);
  useEffect(() => {
    if (!enabled || routed.current) return;
    if (isRecordingState(engineState)) {
      routed.current = true;
      router.push('/ride/live');
    } else if (unfinishedCount > 0) {
      routed.current = true;
      router.push('/ride/recover');
    }
  }, [enabled, engineState, unfinishedCount, router]);

  return null;
}
