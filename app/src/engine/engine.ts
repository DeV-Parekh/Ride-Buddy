import type { EngineErrorCode, RideEngineApi, Subscription } from './types';

/**
 * Binds the engine instance. On Android the local Expo module `modules/ride-engine` provides it (PHASE2_PLAN §1.1:
 * `src/createRideEngine.ts` wraps the native module and parses the JSON payloads). Tests and previews inject a fake
 * with `setRideEngine`. Without the native module (iOS, web, Jest) every call rejects `UNSUPPORTED_PLATFORM`.
 */
let instance: RideEngineApi | null = null;

class EngineError extends Error {
  constructor(readonly code: EngineErrorCode, message: string) {
    super(message);
    this.name = 'EngineError';
  }
}

function looksLikeEngine(x: unknown): x is RideEngineApi {
  return typeof x === 'object' && x !== null && typeof (x as { startRide?: unknown }).startRide === 'function' && typeof (x as { addListener?: unknown }).addListener === 'function';
}

/** Picks the engine from the module's exports, whichever shape the module uses (instance, default or factory). */
export function engineFromModule(mod: Record<string, unknown> | null | undefined): RideEngineApi | null {
  if (!mod) return null;
  for (const key of ['RideEngine', 'rideEngine', 'default']) {
    const v = mod[key];
    if (looksLikeEngine(v)) return v;
  }
  const factory = mod.createRideEngine;
  if (typeof factory === 'function') {
    const v = (factory as () => unknown)();
    if (looksLikeEngine(v)) return v;
  }
  return null;
}

export function unavailableEngine(code: EngineErrorCode = 'UNSUPPORTED_PLATFORM'): RideEngineApi {
  const reject = () => Promise.reject(new EngineError(code, 'The ride engine is not available on this platform'));
  const noSub: Subscription = { remove: () => undefined };
  return new Proxy({} as RideEngineApi, {
    get(_t, prop) {
      if (prop === 'addListener') return () => noSub;
      if (prop === 'getActiveRide') return () => Promise.resolve(null);
      if (prop === 'listPendingResults' || prop === 'listUnfinishedRides' || prop === 'listRawRides') return () => Promise.resolve([]);
      if (prop === 'getEngineState') return () => Promise.resolve('IDLE');
      if (prop === 'then') return undefined;
      return reject;
    },
  });
}

function loadNative(): RideEngineApi {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../modules/ride-engine') as Record<string, unknown>;
    return engineFromModule(mod) ?? unavailableEngine('ENGINE_UNAVAILABLE');
  } catch {
    return unavailableEngine();
  }
}

export function getRideEngine(): RideEngineApi {
  instance ??= loadNative();
  return instance;
}

export function setRideEngine(e: RideEngineApi | null): void {
  instance = e;
}
