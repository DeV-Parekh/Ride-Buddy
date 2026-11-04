import type { DrillPhonePosition } from '@ride-engine';

import type { RideEngineApi } from '@/engine/types';
import { engineErrorCode } from '@/engine/types';
import type { RideService } from '@/services/rideService';

import { DRILL_CAP_MPS, type StoredDrillSession } from './drillLogic';
import { drillVoiceApi, type DrillStore, type PendingDrill } from './drillStore';

export type DrillOutcome =
  | { kind: 'saved'; session: StoredDrillSession }
  | { kind: 'discarded_over_cap' }
  | { kind: 'aborted' };

/**
 * A drill session = a self-check ride recorded by the engine as usual, then measured by core `BrakingDrill` from its
 * raw data (engine `analyzeBrakingDrill`). The pending drill is remembered, so a session stopped elsewhere (the live
 * screen, a crash of the UI) is still measured the next time the drill screen opens.
 */
export function createDrillService(deps: { engine: () => RideEngineApi; rides: RideService; store: DrillStore; log?: (m: string) => void }) {
  const log = deps.log ?? (() => undefined);

  async function deleteRide(rideId: string): Promise<void> {
    try {
      await deps.rides.deleteRide(rideId);
    } catch (e) {
      log(`drill ride delete failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function activeRideId(): Promise<string | null> {
    try {
      return (await deps.engine().getActiveRide())?.rideId ?? null;
    } catch {
      return null;
    }
  }

  async function measure(p: PendingDrill): Promise<DrillOutcome> {
    const result = await drillVoiceApi(deps.engine()).analyzeBrakingDrill(p.rideId, p.options);
    if (result.overSpeedCap) {
      // Research A5: a drill that went above the cap records nothing.
      await deleteRide(p.rideId);
      await deps.store.clearPending();
      return { kind: 'discarded_over_cap' };
    }
    const session = await deps.store.save({
      rideId: p.rideId,
      bikeId: p.bikeId,
      targetKmh: p.targetKmh,
      phonePosition: p.options.phonePosition,
      result,
    });
    await deps.store.clearPending();
    return { kind: 'saved', session };
  }

  return {
    async start(input: { bikeId: string | null; targetKmh: number; position: DrillPhonePosition }): Promise<PendingDrill> {
      if (!(input.targetKmh > 0 && input.targetKmh <= 40)) throw new Error('The drill speed must be 40 km/h or less.');
      const { rideId } = await deps.rides.startRide({ bikeId: input.bikeId, selfTest: true });
      const p: PendingDrill = {
        rideId,
        bikeId: input.bikeId,
        targetKmh: input.targetKmh,
        options: { targetSpeedMps: input.targetKmh / 3.6, speedCapMps: DRILL_CAP_MPS, phonePosition: input.position },
        startedAt: new Date().toISOString(),
      };
      await deps.store.setPending(p);
      return p;
    },

    /** Stops the recording (when it is still the drill's) and measures the stops. */
    async finish(): Promise<DrillOutcome> {
      const p = await deps.store.getPending();
      if (!p) throw new Error('No drill is running.');
      if ((await activeRideId()) === p.rideId) await deps.rides.stopRide();
      return measure(p);
    },

    /** Above the cap: stop, delete the recording and keep nothing. */
    async abort(): Promise<DrillOutcome> {
      const p = await deps.store.getPending();
      if (p) {
        if ((await activeRideId()) === p.rideId) {
          try {
            await deps.rides.stopRide();
          } catch (e) {
            if (engineErrorCode(e) !== 'NOT_RECORDING') throw e;
          }
        }
        await deleteRide(p.rideId);
        await deps.store.clearPending();
      }
      return { kind: 'aborted' };
    },

    /**
     * A drill whose recording already ended without being measured (stopped from the live screen or the app was
     * closed): measures it now. Returns null when there is nothing to do (no pending drill, or it is still recording).
     */
    async resumePending(): Promise<{ pending: PendingDrill; recording: boolean; outcome: DrillOutcome | null } | null> {
      const p = await deps.store.getPending();
      if (!p) return null;
      if ((await activeRideId()) === p.rideId) return { pending: p, recording: true, outcome: null };
      try {
        return { pending: p, recording: false, outcome: await measure(p) };
      } catch (e) {
        // The raw recording is gone (deleted, or never started): forget the pending drill.
        if (engineErrorCode(e) === 'NOT_FOUND') {
          await deps.store.clearPending();
          return null;
        }
        throw e;
      }
    },

    async deleteSession(s: StoredDrillSession): Promise<void> {
      await deps.store.remove(s.id);
      await deleteRide(s.rideId);
    },
  };
}

export type DrillService = ReturnType<typeof createDrillService>;
