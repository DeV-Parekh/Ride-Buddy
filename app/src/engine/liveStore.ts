import { create } from 'zustand';

import { applyWarning } from '@/analysis/dataQuality';

import type { ActiveRide, EngineState, LiveMetrics, RideStateEvent, UnfinishedRide, WarningEvent } from './types';

/**
 * Engine and live-ride state (research §3.1). Written only by the EngineBridge; components read narrow selectors so a
 * 5 Hz tick re-renders only the few text nodes that changed. Gauges subscribe transiently (no React re-render).
 */
export interface LiveState {
  engineState: EngineState;
  activeRide: ActiveRide | null;
  live: LiveMetrics | null;
  warnings: WarningEvent[];
  unfinished: UnfinishedRide[];
  /** Ride ids whose result is being saved after a stop. */
  finishing: string | null;
  lastPersistError: string | null;
  /** The ride whose result was saved most recently (the live screen navigates to its summary). */
  lastFinishedRideId: string | null;
  setEngineState(e: RideStateEvent): void;
  setActiveRide(r: ActiveRide | null): void;
  setLive(m: LiveMetrics): void;
  addWarning(w: WarningEvent): void;
  setUnfinished(u: UnfinishedRide[]): void;
  setFinishing(id: string | null): void;
  setPersistError(msg: string | null): void;
  setLastFinished(id: string | null): void;
  reset(): void;
}

const initial = {
  engineState: 'IDLE' as EngineState,
  activeRide: null,
  live: null,
  warnings: [] as WarningEvent[],
  unfinished: [] as UnfinishedRide[],
  finishing: null,
  lastPersistError: null,
  lastFinishedRideId: null,
};

export const useLiveStore = create<LiveState>()((set, get) => ({
  ...initial,
  setEngineState: (e) => {
    const s = get();
    const idle = e.state === 'IDLE';
    const st = e.state;
    set({
      engineState: st,
      activeRide: st === 'IDLE' ? null : s.activeRide && (e.rideId === null || s.activeRide.rideId === e.rideId) ? { ...s.activeRide, state: st } : s.activeRide,
      live: idle ? null : s.live,
      warnings: idle ? [] : s.warnings,
    });
  },
  setActiveRide: (r) => {
    const cur = get().live;
    // Keep a fresher tick of the same ride; `lastLive` from a query can be older than the event stream.
    const live = !r ? null : cur && cur.rideId === r.rideId && (r.lastLive === null || cur.tNs >= r.lastLive.tNs) ? cur : r.lastLive;
    // A new active ride makes an earlier "ride has ended" notice stale.
    set({ activeRide: r, engineState: r?.state ?? 'IDLE', live, warnings: r ? get().warnings : [], ...(r ? { lastFinishedRideId: null } : {}) });
  },
  setLive: (m) => {
    const ar = get().activeRide;
    // Ignore a late tick from a ride that already ended.
    if (ar && ar.rideId !== m.rideId) return;
    set({ live: m });
  },
  addWarning: (w) => set({ warnings: applyWarning(get().warnings, w) }),
  setUnfinished: (u) => set({ unfinished: u }),
  setFinishing: (id) => set({ finishing: id }),
  setPersistError: (msg) => set({ lastPersistError: msg }),
  setLastFinished: (id) => set({ lastFinishedRideId: id }),
  reset: () => set({ ...initial }),
}));

export const isRecordingState = (s: EngineState): boolean => s === 'RECORDING' || s === 'PAUSED' || s === 'STARTING' || s === 'RECOVERING';
