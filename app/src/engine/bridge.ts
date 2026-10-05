import type { RideService } from '@/services/rideService';

import type { LiveState } from './liveStore';
import type { RideEngineApi, Subscription } from './types';

type Store = Pick<LiveState, 'setEngineState' | 'setActiveRide' | 'setLive' | 'addWarning' | 'setUnfinished' | 'setPersistError' | 'setLastFinished'>;

export interface EngineBridge {
  /** Subscribes to state, warning and finish events and runs the first sync. Returns a stop function. */
  start(): () => void;
  /** Re-reads the active ride, drains finished results and lists unfinished rides (app start, back to foreground). */
  sync(): Promise<void>;
  /** Live metrics only while a screen observes them (ref-counted); the engine sends 0 Hz otherwise. */
  subscribeLive(): () => void;
  refreshUnfinished(): Promise<void>;
  /** Reads the engine's active ride into the store (after a start, or when a screen needs it now). */
  refreshActiveRide(): Promise<void>;
}

/**
 * Pure controller behind `<EngineBridgeHost>` (PHASE2_PLAN §2.1). It owns no React state, so it is unit-tested with a
 * fake engine in Node.
 */
export function createEngineBridge(deps: { engine: () => RideEngineApi; rides: RideService; store: () => Store; log?: (msg: string) => void }): EngineBridge {
  const log = deps.log ?? (() => undefined);
  let liveSub: Subscription | null = null;
  let liveRefs = 0;

  const bridge: EngineBridge = {
    start() {
      const e = deps.engine();
      const subs: Subscription[] = [
        e.addListener('onRideState', (ev) => {
          deps.store().setEngineState(ev);
          if (ev.state === 'IDLE' || ev.state === 'RECORDING') void bridge.refreshUnfinished();
          if (ev.state === 'RECORDING' && ev.previous !== 'PAUSED') {
            void e.getActiveRide().then((r) => {
              if (r) deps.store().setActiveRide(r);
            }, () => undefined);
          }
        }),
        e.addListener('onWarning', (w) => deps.store().addWarning(w)),
        e.addListener('onRideFinished', ({ rideId }) => {
          void deps.rides.drainPending().then(
            ({ saved, failed }) => {
              if (saved.includes(rideId)) deps.store().setLastFinished(rideId);
              deps.store().setPersistError(failed[0]?.error ?? null);
            },
            (err: unknown) => deps.store().setPersistError(err instanceof Error ? err.message : String(err)),
          );
        }),
      ];
      void bridge.sync();
      return () => {
        for (const s of subs) s.remove();
        liveSub?.remove();
        liveSub = null;
        liveRefs = 0;
      };
    },

    async sync() {
      await bridge.refreshActiveRide();
      try {
        const { failed } = await deps.rides.drainPending();
        deps.store().setPersistError(failed[0]?.error ?? null);
      } catch (err) {
        deps.store().setPersistError(err instanceof Error ? err.message : String(err));
      }
      await bridge.refreshUnfinished();
    },

    async refreshActiveRide() {
      try {
        deps.store().setActiveRide(await deps.engine().getActiveRide());
      } catch (err) {
        log(`getActiveRide failed: ${String(err)}`);
      }
    },

    async refreshUnfinished() {
      try {
        deps.store().setUnfinished(await deps.engine().listUnfinishedRides());
      } catch (err) {
        log(`listUnfinishedRides failed: ${String(err)}`);
      }
    },

    subscribeLive() {
      liveRefs++;
      liveSub ??= deps.engine().addListener('onLiveMetrics', (m) => deps.store().setLive(m));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        liveRefs = Math.max(0, liveRefs - 1);
        if (liveRefs === 0) {
          liveSub?.remove();
          liveSub = null;
        }
      };
    },
  };
  return bridge;
}
