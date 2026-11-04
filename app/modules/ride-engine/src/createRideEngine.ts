import type { z } from 'zod';

import { liveMetricsSchema, rideResultSchema, sameRoadResultSchema } from './contracts';
import {
  activeRideSchema,
  aggregateResultSchema,
  capabilitiesSchema,
  diagnosticsSchema,
  dtcsSchema,
  engineStateSchema,
  exportResultSchema,
  obdCandidatesSchema,
  obdStatusSchema,
  openSettingsResultSchema,
  permissionsStateSchema,
  permissionStatusSchema,
  powerStatusSchema,
  rawRideInfoSchema,
  rideFinishedSchema,
  rideIdReplySchema,
  rideStateEventSchema,
  storageUsageSchema,
  stringArraySchema,
  unfinishedRideSchema,
  warningEventSchema,
} from './engineSchemas';
import { EngineError, toEngineError } from './errors';
import { crashAlarmStateSchema, crashAlarmStatusSchema, emergencyContactsConfigSchema, obdLiveSnapshotSchema } from './safetySchemas';
import { brakingDrillResultSchema, voiceSettingsSchema, voiceTestResultSchema } from './drillVoiceSchemas';
import { loadNativeModule, type NativeRideEngineModule } from './native';
import type {
  BikeGeometry,
  ReanalyzeBike,
  RideEngineApi,
  RideEngineEventName,
  RideEngineEvents,
  SameRoadRideInput,
  StartRideOptions,
  Subscription,
} from './RideEngine.types';

/**
 * How native payloads are checked against the schemas:
 * - `strict`: a mismatch rejects with `INTERNAL` (dev builds and tests: drift is caught at once);
 * - `warn`: a mismatch is reported to `onContractViolation` and the payload is passed through as parsed JSON
 *   (release builds: a newer engine field never breaks a ride);
 * - `off`: JSON.parse only.
 */
export type ValidationMode = 'strict' | 'warn' | 'off';

export interface CreateRideEngineOptions {
  validation?: ValidationMode;
  onContractViolation?: (what: string, issues: string) => void;
}

declare const __DEV__: boolean | undefined;

/** Only `summary` and `corners` cross the bridge: a stored or full RideResult object would drag its extras along. */
function sameRoadJson(r: SameRoadRideInput): string {
  return typeof r === 'string' ? r : JSON.stringify({ summary: r.summary, corners: r.corners });
}

const LEAN_CLASSES: readonly string[] = ['SCOOTER', 'COMMUTER', 'STREET', 'RETRO', 'CRUISER', 'ADV'];
/** Tyre widths the engine accepts in a bike override (the same range `StartRideOptions.bike` treats as known). */
export const BIKE_WIDTH_RANGE_MM = { min: 40, max: 350 } as const;

/**
 * Validates a `reanalyzeRide` bike override (engine.md §14) and returns exactly the fields the engine reads. Rejects
 * `INVALID_ARGUMENT` for anything malformed, unlike start options: a bike change is a deliberate correction.
 */
export function checkReanalyzeBike(input: ReanalyzeBike): ReanalyzeBike {
  const bad = (field: string): never => {
    throw new EngineError('INVALID_ARGUMENT', `reanalyzeRide bike: ${field}`, { field });
  };
  // Typed as unknown: JS callers (and JSON from elsewhere) are not held to the TypeScript types.
  const b: unknown = input;
  if (typeof b !== 'object' || b === null) return bad('bike override');
  const { bikeId, bike } = b as { bikeId?: unknown; bike?: unknown };
  if (bikeId !== null && (typeof bikeId !== 'string' || bikeId.trim() === '' || bikeId.length > 128)) return bad('bikeId');
  if (bike === null) return { bikeId, bike: null };
  if (typeof bike !== 'object') return bad('bike');
  const g = bike as Record<string, unknown>;
  const width = (field: 'tyreFrontWidthMm' | 'tyreRearWidthMm'): number | null => {
    const v = g[field];
    if (v === null || v === undefined) return null;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < BIKE_WIDTH_RANGE_MM.min || v > BIKE_WIDTH_RANGE_MM.max) return bad(field);
    return v;
  };
  const tyreFrontWidthMm = width('tyreFrontWidthMm');
  const tyreRearWidthMm = width('tyreRearWidthMm');
  const cls = g.leanClass;
  if (cls !== null && cls !== undefined && (typeof cls !== 'string' || !LEAN_CLASSES.includes(cls))) return bad('leanClass');
  const leanClass = (cls ?? null) as BikeGeometry['leanClass'];
  // All unknown is "no geometry", as the engine reads it.
  if (tyreFrontWidthMm === null && tyreRearWidthMm === null && leanClass === null) return { bikeId, bike: null };
  return { bikeId, bike: { tyreFrontWidthMm, tyreRearWidthMm, leanClass } };
}

function defaultValidation(): ValidationMode {
  return typeof __DEV__ !== 'undefined' && __DEV__ ? 'strict' : 'warn';
}

const EVENT_SCHEMAS: { [E in RideEngineEventName]: z.ZodType<RideEngineEvents[E]> } = {
  onLiveMetrics: liveMetricsSchema,
  onRideState: rideStateEventSchema,
  onWarning: warningEventSchema,
  onRideFinished: rideFinishedSchema,
  onObdStatus: obdStatusSchema,
  onCrashAlarm: crashAlarmStateSchema,
};

/**
 * Wraps the native `RideEngine` module (PHASE2_PLAN §1.1 `createRideEngine.ts`): JSON parsing, schema validation and
 * error mapping. Pass a fake native module in tests (`FakeRideEngineNative`). Without a native module (iOS, web, Jest)
 * the engine is [unavailableRideEngine].
 */
export function createRideEngine(
  native: NativeRideEngineModule | null = loadNativeModule(),
  options: CreateRideEngineOptions = {},
): RideEngineApi {
  if (native === null) return unavailableRideEngine();
  const mode = options.validation ?? defaultValidation();
  const report =
    options.onContractViolation ??
    ((what: string, issues: string) => {
      console.warn(`[ride-engine] ${what} does not match the contract: ${issues}`);
    });

  function decode<T>(schema: z.ZodType<T>, json: string, what: string): T {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      throw new EngineError('INTERNAL', `${what}: the engine returned invalid JSON`);
    }
    if (mode === 'off') return raw as T;
    const r = schema.safeParse(raw);
    if (r.success) return r.data;
    const issues = r.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    if (mode === 'strict') throw new EngineError('INTERNAL', `${what} does not match the contract: ${issues}`);
    report(what, issues);
    return raw as T;
  }

  async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw toEngineError(e);
    }
  }

  async function json<T>(what: string, schema: z.ZodType<T>, fn: () => Promise<string>): Promise<T> {
    const text = await call(what, fn);
    return decode(schema, text, what);
  }

  async function nothing(what: string, fn: () => Promise<unknown>): Promise<void> {
    await call(what, fn);
  }

  const api: RideEngineApi = {
    getCapabilities: () => json('getCapabilities', capabilitiesSchema, () => native.getCapabilities()),
    checkPermissions: () => json('checkPermissions', permissionsStateSchema, () => native.checkPermissions()),
    requestPermission: async (kind) => {
      const status = await call('requestPermission', () => native.requestPermission(kind));
      return decode(permissionStatusSchema, JSON.stringify(status), 'requestPermission');
    },
    getPowerStatus: () => json('getPowerStatus', powerStatusSchema, () => native.getPowerStatus()),
    openPowerSettings: (target) => json('openPowerSettings', openSettingsResultSchema, () => native.openPowerSettings(target)),
    openAppSettings: () => nothing('openAppSettings', () => native.openAppSettings()),

    startRide: (opts: StartRideOptions) => json('startRide', rideIdReplySchema, () => native.startRide(JSON.stringify(opts))),
    pauseRide: () => nothing('pauseRide', () => native.pauseRide()),
    resumeRide: () => nothing('resumeRide', () => native.resumeRide()),
    stopRide: () => json('stopRide', rideResultSchema, () => native.stopRide()),
    getActiveRide: async () => {
      const text = await call('getActiveRide', () => native.getActiveRide());
      return text === null || text === '' ? null : decode(activeRideSchema, text, 'getActiveRide');
    },
    getEngineState: async () => {
      const s = await call('getEngineState', () => native.getEngineState());
      return decode(engineStateSchema, JSON.stringify(s), 'getEngineState');
    },
    setLiveRate: (hz) => nothing('setLiveRate', () => native.setLiveRate(hz)),
    setFeatureFlags: (flags) => nothing('setFeatureFlags', () => native.setFeatureFlags(JSON.stringify(flags))),

    listPendingResults: () => json('listPendingResults', stringArraySchema, () => native.listPendingResults()),
    getRideResult: (rideId) => json('getRideResult', rideResultSchema, () => native.getRideResult(rideId)),
    acknowledgeRideResult: (rideId) => nothing('acknowledgeRideResult', () => native.acknowledgeRideResult(rideId)),

    listUnfinishedRides: () =>
      json('listUnfinishedRides', unfinishedRideSchema.array(), () => native.listUnfinishedRides()),
    resumeUnfinishedRide: (rideId) => nothing('resumeUnfinishedRide', () => native.resumeUnfinishedRide(rideId)),
    finalizeUnfinishedRide: (rideId) =>
      json('finalizeUnfinishedRide', rideResultSchema, () => native.finalizeUnfinishedRide(rideId)),
    discardUnfinishedRide: (rideId) => nothing('discardUnfinishedRide', () => native.discardUnfinishedRide(rideId)),

    reanalyzeRide: async (rideId, baselineProfileJson, bike) => {
      // Checked here too (the engine re-checks): a bad override never reaches the engine process.
      const bikeJson = bike === undefined ? null : JSON.stringify(checkReanalyzeBike(bike));
      return json('reanalyzeRide', rideResultSchema, () => native.reanalyzeRide(rideId, baselineProfileJson, bikeJson));
    },
    aggregateStyleProfiles: (entries, nowUtcMs) =>
      json('aggregateStyleProfiles', aggregateResultSchema, () =>
        native.aggregateStyleProfiles(JSON.stringify(entries), nowUtcMs),
      ),
    compareSameRoad: (current, previous) =>
      json('compareSameRoad', sameRoadResultSchema, () =>
        native.compareSameRoad(sameRoadJson(current), previous.map(sameRoadJson)),
      ),

    listRawRides: () => json('listRawRides', rawRideInfoSchema.array(), () => native.listRawRides()),
    exportDebugBundle: (rideId, opts) =>
      json('exportDebugBundle', exportResultSchema, () => native.exportDebugBundle(rideId, opts.notes, opts.includeRaw)),
    deleteRawRide: (rideId) => nothing('deleteRawRide', () => native.deleteRawRide(rideId)),
    getStorageUsage: () => json('getStorageUsage', storageUsageSchema, () => native.getStorageUsage()),
    setRawRetention: (maxRawBytes) => nothing('setRawRetention', () => native.setRawRetention(maxRawBytes)),
    getDiagnostics: () => json('getDiagnostics', diagnosticsSchema, () => native.getDiagnostics()),

    obdScan: (timeoutMs) => json('obdScan', obdCandidatesSchema, () => native.obdScan(timeoutMs)),
    obdConnect: (address) => nothing('obdConnect', () => native.obdConnect(address)),
    obdDisconnect: () => nothing('obdDisconnect', () => native.obdDisconnect()),
    obdGetStatus: () => json('obdGetStatus', obdStatusSchema, () => native.obdGetStatus()),
    obdReadDtcs: () => json('obdReadDtcs', dtcsSchema, () => native.obdReadDtcs()),
    obdGetLive: () => json('obdGetLive', obdLiveSnapshotSchema, () => native.obdGetLive()),

    setEmergencyContacts: (config) =>
      json('setEmergencyContacts', emergencyContactsConfigSchema, () => native.setEmergencyContacts(JSON.stringify(config))),
    getEmergencyContacts: () => json('getEmergencyContacts', emergencyContactsConfigSchema, () => native.getEmergencyContacts()),
    getCrashAlarmStatus: () => json('getCrashAlarmStatus', crashAlarmStatusSchema, () => native.getCrashAlarmStatus()),
    testCrashAlarm: () => json('testCrashAlarm', crashAlarmStateSchema, () => native.testCrashAlarm()),
    crashAlarmOk: () => nothing('crashAlarmOk', () => native.crashAlarmOk()),
    openCrashAlarmSettings: (target) => call('openCrashAlarmSettings', () => native.openCrashAlarmSettings(target)),

    analyzeBrakingDrill: (rideId, options) =>
      json('analyzeBrakingDrill', brakingDrillResultSchema, () => native.analyzeBrakingDrill(rideId, JSON.stringify(options))),
    setVoiceSettings: (settings) => json('setVoiceSettings', voiceSettingsSchema, () => native.setVoiceSettings(JSON.stringify(settings))),
    getVoiceSettings: () => json('getVoiceSettings', voiceSettingsSchema, () => native.getVoiceSettings()),
    testVoicePrompt: (settings) => json('testVoicePrompt', voiceTestResultSchema, () => native.testVoicePrompt(JSON.stringify(settings))),

    addListener<E extends RideEngineEventName>(event: E, cb: (p: RideEngineEvents[E]) => void): Subscription {
      const schema = EVENT_SCHEMAS[event];
      return native.addListener(event, (e) => {
        let payload: RideEngineEvents[E];
        try {
          payload = decode(schema, e.json, event);
        } catch (err) {
          // A malformed event is dropped (never thrown into the native event loop) and reported.
          report(event, err instanceof Error ? err.message : String(err));
          return;
        }
        cb(payload);
      });
    },
  };
  return api;
}

/**
 * The engine where there is no native module (iOS, web, Jest without a fake): reads return "nothing there", every
 * action rejects `UNSUPPORTED_PLATFORM`.
 */
export function unavailableRideEngine(): RideEngineApi {
  const reject = (): Promise<never> =>
    Promise.reject(new EngineError('UNSUPPORTED_PLATFORM', 'The ride engine is only available on Android'));
  return {
    getCapabilities: reject,
    checkPermissions: reject,
    requestPermission: reject,
    getPowerStatus: reject,
    openPowerSettings: reject,
    openAppSettings: reject,
    startRide: reject,
    pauseRide: reject,
    resumeRide: reject,
    stopRide: reject,
    getActiveRide: () => Promise.resolve(null),
    getEngineState: () => Promise.resolve('IDLE'),
    setLiveRate: reject,
    setFeatureFlags: () => Promise.resolve(),
    listPendingResults: () => Promise.resolve([]),
    getRideResult: reject,
    acknowledgeRideResult: reject,
    listUnfinishedRides: () => Promise.resolve([]),
    resumeUnfinishedRide: reject,
    finalizeUnfinishedRide: reject,
    discardUnfinishedRide: reject,
    reanalyzeRide: reject,
    aggregateStyleProfiles: reject,
    compareSameRoad: reject,
    listRawRides: () => Promise.resolve([]),
    exportDebugBundle: reject,
    deleteRawRide: reject,
    getStorageUsage: reject,
    setRawRetention: reject,
    getDiagnostics: () => Promise.resolve({ lines: [] }),
    obdScan: reject,
    obdConnect: reject,
    obdDisconnect: reject,
    obdGetStatus: () =>
      Promise.resolve({ state: 'DISABLED', adapter: null, protocol: null, supportedSignals: [], lastError: null }),
    obdReadDtcs: reject,
    obdGetLive: reject,
    setEmergencyContacts: reject,
    getEmergencyContacts: reject,
    getCrashAlarmStatus: reject,
    testCrashAlarm: reject,
    crashAlarmOk: () => Promise.resolve(),
    openCrashAlarmSettings: () => Promise.resolve(false),
    analyzeBrakingDrill: reject,
    setVoiceSettings: reject,
    getVoiceSettings: reject,
    testVoicePrompt: reject,
    addListener: () => ({ remove: () => undefined }),
  };
}
