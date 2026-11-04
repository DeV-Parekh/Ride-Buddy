import { bikeGeometryFor } from '@/data/bikeCatalog';
import type { Bike, BikeRepository } from '@/data/repositories/bikeRepository';
import type { MetaRepository } from '@/data/repositories/metaRepository';
import type { RideRepository } from '@/data/repositories/rideRepository';
import type { StyleProfileRepository } from '@/data/repositories/styleProfileRepository';
import type { FeatureFlagService } from '@/data/flags';
import type { SettingsRepository } from '@/data/settings';
import {
  engineErrorCode,
  type ReanalyzeBike,
  type RideEngineApi,
  type RideResult,
  type SameRoadResult,
  type StartRideOptions,
} from '@/engine/types';

import type { SyncService } from './seams';

export interface RideMeta {
  bikeId: string | null;
  selfTest: boolean;
}

const PENDING_KEY = (rideId: string) => `pending_ride:${rideId}`;

/**
 * Orchestrates the engine and local storage for a ride's life cycle (PHASE2_PLAN §1.6, §2.2):
 * start → (engine records) → stop/outbox → save in SQLite → acknowledge to the engine → recompute rolling profiles.
 * The acknowledgement is sent only after the SQLite transaction committed, so a failed save leaves the result in the
 * engine's outbox and it is retried on the next drain (exactly-once hand-over).
 */
export interface RideService {
  startRide(input: { bikeId: string | null; selfTest: boolean }): Promise<{ rideId: string }>;
  stopRide(): Promise<{ rideId: string }>;
  /** Saves an engine result (idempotent) and acknowledges it. Returns false when it was already being handled. */
  persistResult(result: RideResult): Promise<boolean>;
  /** Drains `listPendingResults`; returns the ride ids saved. Failed ones stay pending. */
  drainPending(): Promise<{ saved: string[]; failed: { rideId: string; error: string }[] }>;
  finalizeUnfinished(rideId: string): Promise<string>;
  discardUnfinished(rideId: string): Promise<void>;
  reanalyze(rideId: string): Promise<void>;
  /**
   * Changes a ride's bike (engine.md §14): re-analyses the raw ride with the new bike's tyre geometry, then saves the
   * new result and the new bike id in one transaction and refreshes the rolling profiles (not for self-checks). Any
   * failure (e.g. `NOT_FOUND`: the raw recording is gone) rejects and leaves the old result and the old bike.
   * Resolves false when the ride already has that bike (nothing to do).
   */
  changeBike(rideId: string, bikeId: string | null): Promise<boolean>;
  deleteRide(rideId: string): Promise<void>;
  recomputeRolling(): Promise<void>;
  /**
   * v1.9 same road (CONTRACTS §5.6) against the rider's own earlier rides whose route bbox overlaps, newest first,
   * at most 50, self-checks excluded. Never on the stop path: the summary asks for it lazily. The stored JSON is
   * handed to the engine as text (no parse in JS). null when there is nothing to compare (no route, self-check, or no
   * earlier ride nearby).
   */
  compareSameRoad(rideId: string): Promise<SameRoadResult | null>;
  /**
   * Recomputes the rolling profiles when they were last computed on an earlier local day, so "last 30 days" never
   * describes rides that have aged out of the window (audit M7). Returns true when it recomputed.
   */
  refreshRollingIfStale(): Promise<boolean>;
  /** Resolves once the rolling-profile recompute queued by a saved ride has finished (or failed). */
  rollingIdle(): Promise<void>;
  onChanged(cb: (rideId: string | null) => void): () => void;
}

export function createRideService(deps: {
  engine: () => RideEngineApi;
  rides: RideRepository;
  profiles: StyleProfileRepository;
  meta: MetaRepository;
  settings: SettingsRepository;
  flags: FeatureFlagService;
  sync: SyncService;
  /** For the bike's tyre geometry (bike lean, CONTRACTS §2 v1.8). */
  bikes?: Pick<BikeRepository, 'get'>;
  now?: () => number;
  log?: (msg: string) => void;
}): RideService {
  const now = deps.now ?? (() => Date.now());
  const inFlight = new Map<string, Promise<boolean>>();
  const listeners = new Set<(rideId: string | null) => void>();
  let draining: Promise<{ saved: string[]; failed: { rideId: string; error: string }[] }> | null = null;
  let rollingQueue: Promise<void> = Promise.resolve();
  const log = deps.log ?? (() => undefined);

  /**
   * The rolling profiles are recomputed after a saved ride is acknowledged, off the stop → summary path (audit P4):
   * the summary needs only this ride's own result, and the aggregate over every ride profile grows with the ride
   * count. A failing aggregate also no longer makes a saved ride look unsaved (it used to throw before the ack, so the
   * stop reported "Could not finish the ride" and the result was re-saved on every drain).
   */
  // Serialised, so a delete or re-analysis never races an earlier ride's recompute and leaves a stale profile.
  const queueRolling = () => {
    rollingQueue = rollingQueue
      .then(() => service.recomputeRolling())
      .then(
        () => emit(null),
        (e: unknown) => log(`recomputeRolling failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  };

  const emit = (id: string | null) => {
    for (const l of listeners) l(id);
  };

  async function readMeta(r: RideResult): Promise<RideMeta> {
    const raw = await deps.meta.get(PENDING_KEY(r.summary.rideId));
    if (raw) {
      try {
        const m = JSON.parse(raw) as Partial<RideMeta>;
        return { bikeId: typeof m.bikeId === 'string' ? m.bikeId : null, selfTest: m.selfTest === true };
      } catch {
        // fall through
      }
    }
    return { bikeId: r.summary.bikeId, selfTest: false };
  }

  /**
   * The bike and tyre geometry the engine analyses a ride with: the same rule for a new ride (startRide) and for a
   * re-analysis. A known catalog bike → its stock tyres; otherwise null and core uses a wider default (honest ±).
   * `strict` rejects when the bike cannot be read (a bike change must not fall back to "no geometry" by accident).
   */
  async function rideBike(bikeId: string | null, strict: boolean): Promise<ReanalyzeBike> {
    let bike: Bike | null = null;
    if (bikeId && deps.bikes) {
      try {
        bike = await deps.bikes.get(bikeId);
      } catch (e) {
        if (strict) throw e;
      }
    }
    return { bikeId, bike: bikeGeometryFor(bike?.catalogId) };
  }

  const baselineJson = async (): Promise<string | null> => {
    const rolling = await deps.profiles.getRolling('ROLLING_30D');
    return rolling ? JSON.stringify(rolling) : null;
  };

  async function ack(rideId: string): Promise<void> {
    try {
      await deps.engine().acknowledgeRideResult(rideId);
    } catch (e) {
      // Already acknowledged (e.g. stop and the outbox raced): nothing left to hand over.
      if (engineErrorCode(e) !== 'NOT_FOUND') throw e;
    }
  }

  const service: RideService = {
    async startRide({ bikeId, selfTest }) {
      const [placement, mountIsHandlebar, liveRateHz, baselineProfileJson, bike] = await Promise.all([
        deps.settings.get('defaultPlacement'),
        deps.settings.get('mountIsHandlebar'),
        deps.settings.get('liveRateHz'),
        baselineJson(),
        rideBike(bikeId, false),
      ]);
      const options: StartRideOptions = {
        bikeId,
        declaredPlacement: placement === 'AUTO' ? null : placement,
        mountIsHandlebar,
        baselineProfileJson,
        selfTest,
        featureFlags: { obd_bike_health: deps.flags.isOn('obd_bike_health'), crash_detection: deps.flags.isOn('crash_detection') },
        liveRateHz,
        bike: bike.bike,
      };
      const { rideId } = await deps.engine().startRide(options);
      await deps.meta.set(PENDING_KEY(rideId), JSON.stringify({ bikeId, selfTest } satisfies RideMeta));
      emit(null);
      return { rideId };
    },

    async stopRide() {
      const result = await deps.engine().stopRide();
      await service.persistResult(result);
      return { rideId: result.summary.rideId };
    },

    persistResult(result) {
      const id = result.summary.rideId;
      const running = inFlight.get(id);
      if (running) return running.then(() => false);
      const p = (async () => {
        const meta = await readMeta(result);
        await deps.rides.saveRideResult(result, { bikeId: meta.bikeId, isSelfTest: meta.selfTest });
        await ack(id);
        await deps.meta.remove(PENDING_KEY(id));
        await deps.sync.enqueueRide(id);
        emit(id);
        if (!meta.selfTest) queueRolling();
        return true;
      })();
      inFlight.set(id, p);
      return p.finally(() => inFlight.delete(id));
    },

    drainPending() {
      if (draining) return draining;
      draining = (async () => {
        const saved: string[] = [];
        const failed: { rideId: string; error: string }[] = [];
        const ids = await deps.engine().listPendingResults();
        for (const id of ids) {
          try {
            const result = await deps.engine().getRideResult(id);
            if (await service.persistResult(result)) saved.push(id);
          } catch (e) {
            failed.push({ rideId: id, error: e instanceof Error ? e.message : String(e) });
          }
        }
        return { saved, failed };
      })().finally(() => {
        draining = null;
      });
      return draining;
    },

    async finalizeUnfinished(rideId) {
      const result = await deps.engine().finalizeUnfinishedRide(rideId);
      await service.persistResult(result);
      return result.summary.rideId;
    },

    async discardUnfinished(rideId) {
      await deps.engine().discardUnfinishedRide(rideId);
      await deps.meta.remove(PENDING_KEY(rideId));
      emit(null);
    },

    async reanalyze(rideId) {
      const existing = await deps.rides.getRide(rideId);
      // The app's bike is the truth: re-analyse with its geometry, which also repairs an engine journal left on another
      // bike. Without a bikes repository (or an unknown ride) the journal's bike is kept.
      const bike = existing && deps.bikes ? await rideBike(existing.bikeId, false) : undefined;
      const result = await deps.engine().reanalyzeRide(rideId, await baselineJson(), bike);
      await deps.rides.saveRideResult(result, { bikeId: existing?.bikeId ?? null, isSelfTest: existing?.isSelfTest ?? false });
      emit(rideId);
      if (existing?.isSelfTest !== true) {
        queueRolling();
        await rollingQueue;
      }
    },

    async changeBike(rideId, bikeId) {
      const existing = await deps.rides.getRide(rideId);
      if (!existing) throw new Error('This ride is no longer on the phone.');
      if (existing.bikeId === bikeId) return false;
      const [baselineProfileJson, bike] = await Promise.all([baselineJson(), rideBike(bikeId, true)]);
      // Nothing is written before the engine succeeded; then result and bike id go into SQLite in one transaction.
      const result = await deps.engine().reanalyzeRide(rideId, baselineProfileJson, bike);
      await deps.rides.saveRideResult(result, { bikeId, isSelfTest: existing.isSelfTest, replaceBike: true });
      emit(rideId);
      if (!existing.isSelfTest) {
        queueRolling();
        await rollingQueue;
      }
      return true;
    },

    async deleteRide(rideId) {
      const existing = await deps.rides.getRide(rideId);
      await deps.rides.deleteRide(rideId);
      try {
        await deps.engine().deleteRawRide(rideId);
      } catch (e) {
        if (engineErrorCode(e) !== 'NOT_FOUND' && engineErrorCode(e) !== 'UNSUPPORTED_PLATFORM') throw e;
      }
      emit(rideId);
      if (existing && !existing.isSelfTest) {
        queueRolling();
        await rollingQueue;
      }
    },

    async recomputeRolling() {
      const entries = await deps.profiles.listRideProfiles();
      if (entries.length === 0) {
        await deps.profiles.clearRolling('ROLLING_30D');
        await deps.profiles.clearRolling('ALL_TIME');
        return;
      }
      const { rolling30d, allTime } = await deps.engine().aggregateStyleProfiles(entries, now());
      if (rolling30d) await deps.profiles.saveRolling(rolling30d);
      else await deps.profiles.clearRolling('ROLLING_30D');
      if (allTime) await deps.profiles.saveRolling(allTime);
      else await deps.profiles.clearRolling('ALL_TIME');
    },

    async compareSameRoad(rideId) {
      const inputs = await deps.rides.getSameRoadInputs(rideId);
      if (!inputs || inputs.previous.length === 0) return null;
      return deps.engine().compareSameRoad(inputs.current, inputs.previous);
    },

    async refreshRollingIfStale() {
      const rolling = await deps.profiles.getRolling('ROLLING_30D');
      if (!rolling) return false;
      const computed = new Date(rolling.computedAt);
      const today = new Date(now());
      const sameDay =
        computed.getFullYear() === today.getFullYear() && computed.getMonth() === today.getMonth() && computed.getDate() === today.getDate();
      if (sameDay && !Number.isNaN(computed.getTime())) return false;
      queueRolling();
      await rollingQueue;
      return true;
    },

    rollingIdle() {
      return rollingQueue;
    },

    onChanged(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return service;
}
