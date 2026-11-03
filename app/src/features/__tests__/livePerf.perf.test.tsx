/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
/**
 * Render-count measurements of the live path (app audit P1–P3, docs/research/audit-app.md). Runs in the `perf` Jest
 * project, which compiles the app with the React Compiler as the APK does. It feeds 25 realistic 5 Hz ticks (5 s of
 * riding: the clock advances, speed and lean jitter below the display resolution, a new gnss object every tick) and
 * counts component renders. The counts are printed so the audit can quote them.
 */
import { Profiler, type ReactNode } from 'react';
import { act, renderRouter, screen } from 'expo-router/testing-library';
import { router } from 'expo-router';

import HomeScreen from '@/features/home/HomeScreen';
import LiveRideScreen from '@/features/live/LiveRideScreen';
import { useLiveStore } from '@/engine/liveStore';
import type { LiveMetrics } from '@/engine/types';
import { sampleLive } from '@/test/fakeRideEngine';
import { createTestApp } from '@/test/renderHelpers';

const counts = new Map<string, number>();
const bump = (k: string) => {
  counts.set(k, (counts.get(k) ?? 0) + 1);
};
const reset = () => counts.clear();

jest.mock('@/design/components/Text', () => {
  const actual = jest.requireActual<typeof import('@/design/components/Text')>('@/design/components/Text');
  return {
    ...actual,
    Text: (p: import('@/design/components/Text').TextProps) => {
      bump('Text');
      return actual.Text(p);
    },
  };
});
jest.mock('@/features/garage/BikeArt', () => ({
  BikeArt: () => {
    bump('BikeArt');
    return null;
  },
}));
jest.mock('@/features/live/useLiveValue', () => {
  const actual = jest.requireActual<typeof import('@/features/live/useLiveValue')>('@/features/live/useLiveValue');
  return {
    ...actual,
    // LeanArc calls it 3× per render, GBall 2×: the count is 3·LeanArc + 2·GBall renders.
    useLiveSharedValue: (...args: Parameters<typeof actual.useLiveSharedValue>) => {
      bump('gaugeHook');
      return actual.useLiveSharedValue(...args);
    },
  };
});

/** Tick i of a steady ride at ~64 km/h: values move, but mostly below what the screen can show. */
function tick(rideId: string, i: number): LiveMetrics {
  const base = sampleLive(rideId);
  return {
    ...base,
    tNs: base.tNs + i * 200_000_000,
    elapsedS: 5025 + 0.2 * i,
    movingTimeS: 4323 + 0.2 * i,
    speedMps: { value: 17.88 + 0.01 * Math.sin(i), confidence: 'high', sd: 0.1 },
    distanceM: { value: 64234 + 3.6 * i, confidence: 'high', sd: 300 },
    leanRad: { value: -0.4 + 0.0005 * i, confidence: 'medium', sd: 0.06 },
    longAccelMps2: { value: -2.1 + 0.001 * Math.sin(i), confidence: 'high', sd: 0.1 },
    latAccelMps2: { value: -3.0 + 0.001 * Math.cos(i), confidence: 'high', sd: 0.1 },
    gnss: { status: 'FIX', hAccM: 4 + 0.01 * i, satellitesUsed: 14, fixAgeS: 0.2 },
  };
}

function profiled(id: string, node: ReactNode) {
  return (
    <Profiler id={id} onRender={() => bump(`commit:${id}`)}>
      {node}
    </Profiler>
  );
}

describe('live path render counts (React Compiler on, as in the APK)', () => {
  it('runs with the React Compiler applied to app code', () => {
    const src = String(jest.requireActual<{ default: () => unknown }>('@/features/live/LiveRideScreen').default);
    expect(src).toMatch(/compilerRuntime|_c\(/);
  });

  it('a 5 Hz tick re-renders only the live values that changed, never the Garage under the live screen', async () => {
    const app = await createTestApp();
    const { rideId } = await app.services.rideService.startRide({ bikeId: null, selfTest: false });
    useLiveStore.getState().setActiveRide(await app.engine.getActiveRide());
    useLiveStore.getState().setLive(tick(rideId, 0));
    // A stack, as in the app: the Garage stays mounted under the live screen.
    const { Stack } = jest.requireActual<typeof import('expo-router')>('expo-router');
    await renderRouter(
      {
        _layout: { default: () => <app.Wrapper><Stack screenOptions={{ headerShown: false }} /></app.Wrapper> },
        index: () => profiled('home', <HomeScreen />),
        'ride/live': () => profiled('live', <LiveRideScreen />),
      },
      { initialUrl: '/' },
    );
    await screen.findByTestId('home');
    await act(async () => {
      router.push('/ride/live');
      jest.advanceTimersByTime(100);
    });
    await screen.findByTestId('live-screen');
    await act(async () => {
      jest.advanceTimersByTime(500);
    });

    const reanimated = jest.requireMock<typeof import('react-native-reanimated')>('react-native-reanimated');
    const timing = jest.spyOn(reanimated, 'withTiming');
    reset();
    for (let i = 1; i <= 25; i++) {
      await act(async () => {
        useLiveStore.getState().setLive(tick(rideId, i));
      });
    }
    const result: Record<string, number | undefined> = Object.fromEntries(counts);
    console.log(`[perf] 25 ticks → ${JSON.stringify(result)}`);

    // Measured before the fix (same 25 ticks, compiler on): {"Text":111,"commit:home":25,"commit:live":25}.
    // The Garage stays mounted under the live screen. Only its ride-in-progress card reads live metrics, and only the
    // drawn clock text, so it commits once per second (5×), never per tick, and the rest of the Garage never renders.
    expect(result['commit:home'] ?? 0).toBeLessThanOrEqual(5);
    expect(result.BikeArt ?? 0).toBe(0);
    // Gauges are fed through shared values; their components never re-render for a tick.
    expect(result.gaugeHook ?? 0).toBe(0);
    // The live screen commits only when a drawn value changes (clock seconds, a whole degree, 0.1 km).
    expect(result['commit:live'] ?? 0).toBeLessThanOrEqual(10);
    expect(result.Text ?? 0).toBeLessThanOrEqual(30);
    // The needle and g-ball tween linearly between ticks (audit P3): 5 gauge values × 25 ticks, never ease-in-out.
    expect(timing).toHaveBeenCalledTimes(125);
    expect(typeof reanimated.Easing.linear).toBe('function');
    for (const call of timing.mock.calls) expect(call[1]?.easing).toBe(reanimated.Easing.linear);
    app.db.close();
  });
});
