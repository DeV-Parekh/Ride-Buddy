import { useEffect } from 'react';
import { Easing, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { useShallow } from 'zustand/react/shallow';

import { useLiveStore } from '@/engine/liveStore';
import type { LiveMetrics } from '@/engine/types';

/**
 * Gauge tween between engine ticks. Linear, so the needle moves at a steady rate from one sample toward the next
 * (`withTiming`'s default ease-in-out stops the needle at every 5 Hz sample, a visible 5 Hz pulse; audit P3). The
 * duration stays below the 200 ms tick interval, so the needle never lags more than one tick behind the number.
 */
export const GAUGE_TWEEN = { duration: 180, easing: Easing.linear } as const;

/**
 * Transient feed for gauges (research §3.3): a zustand subscription writes a Reanimated shared value outside React,
 * and the UI thread interpolates between 5 Hz samples. The host component never re-renders for these values.
 */
export function useLiveSharedValue(select: (m: LiveMetrics | null) => number, durationMs: number = GAUGE_TWEEN.duration): SharedValue<number> {
  const sv = useSharedValue(select(useLiveStore.getState().live));
  useEffect(
    () =>
      useLiveStore.subscribe((s, prev) => {
        if (s.live === prev.live) return;
        sv.set(withTiming(select(s.live), { duration: durationMs, easing: GAUGE_TWEEN.easing }));
      }),
    // `select` is expected to be a stable module-level function
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sv, durationMs],
  );
  return sv;
}

/** Narrow re-rendering selector for text values (one primitive or a shallow tuple per component). */
export function useLive<T>(select: (m: LiveMetrics | null) => T): T {
  return useLiveStore(useShallow((s) => select(s.live)));
}
