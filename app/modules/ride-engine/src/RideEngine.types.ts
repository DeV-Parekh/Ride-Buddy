/**
 * The engine ⇄ JS API (PHASE2_PLAN §1.2–§1.4, normative). Payload shapes come from `./contracts` (zod schemas that
 * mirror core). Additions made by the engine build, recorded in PHASE2_PLAN §1.2/§1.3:
 * `RideResult.selfTest`, warning codes `low_memory` / `engine_lag` / `engine_disconnected`, `WarningEvent.rideId`
 * nullable (engine_disconnected), and `details.cleared` on the clear edge of a condition warning.
 */
import type { Corner, LiveMetrics, Placement, RideResult, RideSummary, RidingStyleProfile, SameRoadResult } from './contracts';
import type { BrakingDrillOptions, BrakingDrillResult, VoiceSettings, VoiceTestOutcome } from './DrillVoice.types';
import type {
  CrashAlarmSettingsTarget,
  CrashAlarmState,
  CrashAlarmStatus,
  EmergencyContactsConfig,
  ObdLiveSnapshot,
} from './SafetyEngine.types';

export type * from './SafetyEngine.types';


export type EngineState = 'IDLE' | 'STARTING' | 'RECORDING' | 'PAUSED' | 'STOPPING' | 'FINALIZING' | 'RECOVERING';

export type RomFamily = 'HYPEROS' | 'MIUI' | 'COLOROS' | 'FUNTOUCH' | 'ONEUI' | 'OTHER';

export interface SensorCapability {
  name: string;
  vendor: string;
  maxRateHz: number;
  fifoMaxEventCount: number;
  maxRange: number;
  resolution: number;
}

export interface Capabilities {
  platform: 'android';
  sdkInt: number;
  manufacturer: string;
  model: string;
  osVersion: string;
  rom: { family: RomFamily; name: string | null; version: string | null };
  sensors: Record<'accel' | 'gyro' | 'baro' | 'gameRotation' | 'mag', SensorCapability | null>;
  gnss: { present: boolean; hardwareModel: string | null; yearOfHardware: number | null };
  ble: { present: boolean };
  engineVersion: string;
  coreVersion: string;
}

/** `sms` (SEND_SMS, crash SOS; 2026-11-04) is only requested from the Emergency contacts screen. */
export type PermissionKind = 'location' | 'backgroundLocation' | 'notifications' | 'bluetooth' | 'sms';
/** `blocked` = "don't ask again": only the app settings screen can change it. */
export type PermissionStatus = 'granted' | 'denied' | 'blocked' | 'undetermined';

export interface PermissionsState {
  /** FINE (+COARSE requested together); 'denied' if only approximate location was granted. */
  location: PermissionStatus;
  backgroundLocation: PermissionStatus;
  /** POST_NOTIFICATIONS (API 33+); below 33 reflects whether the app's notifications are enabled. */
  notifications: PermissionStatus;
  /** BLUETOOTH_SCAN + BLUETOOTH_CONNECT; only meaningful with obd_bike_health. */
  bluetooth: PermissionStatus;
  locationServicesEnabled: boolean;
  gpsProviderEnabled: boolean;
}

export interface PowerStatus {
  ignoringBatteryOptimizations: boolean;
  backgroundRestricted: boolean;
  powerSaveMode: boolean;
  batteryPct: number | null;
  charging: boolean;
  rom: Capabilities['rom'];
}

export type PowerSettingsTarget =
  | 'REQUEST_IGNORE_OPTIMIZATIONS'
  | 'BATTERY_OPTIMIZATION_LIST'
  | 'OEM_AUTOSTART'
  | 'OEM_BATTERY'
  | 'APP_DETAILS'
  | 'LOCATION_SOURCE'
  | 'NOTIFICATION_SETTINGS';

export interface EngineFeatureFlags {
  obd_bike_health: boolean;
  crash_detection: boolean;
}

export type LiveRateHz = 1 | 2 | 5;

export interface StartRideOptions {
  bikeId: string | null;
  /** RideConfig.declaredPlacement (a prior), null = automatic. */
  declaredPlacement: Exclude<Placement, 'UNKNOWN'> | null;
  /** Only used with MOUNTED. */
  mountIsHandlebar: boolean;
  /** The rider's ROLLING_30D profile (JSON) → RideConfig.baseline. */
  baselineProfileJson: string | null;
  /** Battery self-check run: recorded and analysed, not meant for history. */
  selfTest: boolean;
  featureFlags: EngineFeatureFlags;
  /** Default 5 (CONTRACTS §4: ≤ 5 Hz). */
  liveRateHz?: LiveRateHz | undefined;
  /** v1.8: tyre widths (mm) and class for bike lean (CONTRACTS §2); null/absent = core's default. */
  bike?: BikeGeometry | null | undefined;
}

export interface BikeGeometry {
  tyreFrontWidthMm: number | null;
  tyreRearWidthMm: number | null;
  leanClass: 'SCOOTER' | 'COMMUTER' | 'STREET' | 'RETRO' | 'CRUISER' | 'ADV' | null;
}

/**
 * The bike override of `reanalyzeRide` (PHASE2_PLAN §1.2, additive; research engine.md §14): the ride's bike was
 * changed after recording. The replay uses this `bikeId` and geometry instead of the ones recorded at start, and the
 * engine keeps them in the ride journal (so a later plain re-analysis and the debug bundle agree). `bike: null` means
 * "no tyre geometry" (core's default k, wider ±), which is not the same as omitting the override ("keep the bike the
 * journal has"). Widths must be finite and 40–350 mm, `leanClass` one of the classes or null; anything else rejects
 * `INVALID_ARGUMENT`.
 */
export interface ReanalyzeBike {
  bikeId: string | null;
  bike: BikeGeometry | null;
}

/**
 * A ride for `compareSameRoad` (CONTRACTS §5.6): the `summary` and `corners` of a stored ride, either as objects or
 * as one JSON string of `{"summary":…,"corners":[…]}` (cheapest from SQLite: concatenate the stored JSON columns, no
 * parse). Extras are not needed and are never sent.
 */
export type SameRoadRideInput = string | { summary: RideSummary; corners: Corner[] };

export interface ActiveRide {
  rideId: string;
  state: Exclude<EngineState, 'IDLE'>;
  startedAtUtcMs: number;
  segmentCount: number;
  serviceRestarts: number;
  options: StartRideOptions;
  lastLive: LiveMetrics | null;
}

/** The journal says RECORDING/PAUSED (or the analysis was interrupted) but no live service owns the ride. */
export interface UnfinishedRide {
  rideId: string;
  startedAtUtcMs: number;
  lastSampleUtcMs: number | null;
  recordedS: number;
  segmentCount: number;
  totalBytes: number;
  /** false after a reboot (CLOCK_BOOTTIME reset), a gap > 30 min, or a ride that was already stopping. */
  canResume: boolean;
  reason: 'PROCESS_DIED' | 'REBOOTED' | 'RESTART_NOT_ALLOWED' | 'UNKNOWN';
}

export interface RawRideInfo {
  rideId: string;
  startedAtUtcMs: number;
  totalBytes: number;
  finalized: boolean;
  segments: { index: number; sizeBytes: number; closed: boolean; endReason: string | null }[];
}

export type EngineErrorCode =
  | 'PERMISSION_DENIED'
  | 'LOCATION_DISABLED'
  | 'ALREADY_RECORDING'
  | 'NOT_RECORDING'
  | 'NOT_FOUND'
  | 'FGS_START_NOT_ALLOWED'
  | 'SENSOR_UNAVAILABLE'
  | 'STORAGE_LOW'
  | 'INVALID_ARGUMENT'
  | 'FEATURE_DISABLED'
  | 'BLUETOOTH_UNAVAILABLE'
  | 'OBD_NOT_CONNECTED'
  | 'OBD_TIMEOUT'
  | 'OBD_PROTOCOL_ERROR'
  | 'EXPORT_FAILED'
  | 'ENGINE_UNAVAILABLE'
  | 'UNSUPPORTED_PLATFORM'
  | 'INTERNAL';

export const ENGINE_ERROR_CODES: readonly EngineErrorCode[] = [
  'PERMISSION_DENIED',
  'LOCATION_DISABLED',
  'ALREADY_RECORDING',
  'NOT_RECORDING',
  'NOT_FOUND',
  'FGS_START_NOT_ALLOWED',
  'SENSOR_UNAVAILABLE',
  'STORAGE_LOW',
  'INVALID_ARGUMENT',
  'FEATURE_DISABLED',
  'BLUETOOTH_UNAVAILABLE',
  'OBD_NOT_CONNECTED',
  'OBD_TIMEOUT',
  'OBD_PROTOCOL_ERROR',
  'EXPORT_FAILED',
  'ENGINE_UNAVAILABLE',
  'UNSUPPORTED_PLATFORM',
  'INTERNAL',
];

export interface ObdStatus {
  state: 'DISABLED' | 'IDLE' | 'SCANNING' | 'CONNECTING' | 'INITIALIZING' | 'POLLING' | 'ERROR';
  adapter: { name: string | null; elmVersion: string | null; isStn: boolean } | null;
  /** ELM `ATDPN` protocol number, e.g. "6" (ISO 15765-4 CAN 11/500), "5" (ISO 14230-4 KWP fast init). */
  protocol: string | null;
  /** ObdSignal ids (CONTRACTS §6.4). */
  supportedSignals: number[];
  lastError: EngineErrorCode | null;
}

export type WarningCode =
  | 'gnss_lost'
  | 'gnss_regained'
  | 'imu_gap'
  | 'low_sensor_rate'
  | 'killed_and_recovered'
  | 'recording_interrupted'
  | 'low_battery'
  | 'power_save_on'
  | 'location_disabled'
  | 'permission_revoked'
  | 'low_storage'
  | 'thermal'
  | 'mock_location'
  | 'write_failed'
  // engine additions (PHASE2_PLAN §1.3):
  | 'low_memory'
  | 'engine_lag'
  | 'engine_disconnected';

export type WarningSeverity = 'info' | 'warn' | 'critical';

export interface RideStateEvent {
  rideId: string | null;
  state: EngineState;
  previous: EngineState;
  reason: 'USER' | 'RECOVERED' | 'ERROR' | 'LOW_STORAGE' | null;
  atUtcMs: number;
}

export interface WarningEvent {
  code: WarningCode;
  severity: WarningSeverity;
  /** null only for `engine_disconnected` (the main process lost the engine and does not know the ride). */
  rideId: string | null;
  atUtcMs: number;
  /** Condition warnings send a raise and, when the condition ends, the same code with `cleared: true` (severity info). */
  details: Record<string, number | string | boolean | null>;
}

export interface RideEngineEvents {
  onLiveMetrics: LiveMetrics;
  onRideState: RideStateEvent;
  onWarning: WarningEvent;
  onRideFinished: { rideId: string };
  onObdStatus: ObdStatus;
  /** Crash alarm state changes (flag `crash_detection` or a test; 2026-11-04). */
  onCrashAlarm: CrashAlarmState;
}

export type RideEngineEventName = keyof RideEngineEvents;

export interface Subscription {
  remove(): void;
}

export interface RideEngineApi {
  // capabilities & environment
  getCapabilities(): Promise<Capabilities>;
  checkPermissions(): Promise<PermissionsState>;
  requestPermission(kind: PermissionKind): Promise<PermissionStatus>;
  getPowerStatus(): Promise<PowerStatus>;
  openPowerSettings(target: PowerSettingsTarget): Promise<{ opened: boolean; intentUsed: string | null }>;
  openAppSettings(): Promise<void>;

  // recording (start/resume MUST be called while the app is visible: FGS-from-foreground rule)
  startRide(options: StartRideOptions): Promise<{ rideId: string }>;
  pauseRide(): Promise<void>;
  resumeRide(): Promise<void>;
  stopRide(): Promise<RideResult>;
  getActiveRide(): Promise<ActiveRide | null>;
  getEngineState(): Promise<EngineState>;
  setLiveRate(hz: LiveRateHz): Promise<void>;
  setFeatureFlags(flags: EngineFeatureFlags): Promise<void>;

  // results outbox (exactly-once hand-over to SQLite)
  listPendingResults(): Promise<string[]>;
  getRideResult(rideId: string): Promise<RideResult>;
  acknowledgeRideResult(rideId: string): Promise<void>;

  // recovery
  listUnfinishedRides(): Promise<UnfinishedRide[]>;
  resumeUnfinishedRide(rideId: string): Promise<void>;
  finalizeUnfinishedRide(rideId: string): Promise<RideResult>;
  discardUnfinishedRide(rideId: string): Promise<void>;

  // analysis helpers (core on the JVM)
  /** Omit [bike] to keep the journal's bike; pass it after the ride's bike was changed (see [ReanalyzeBike]). */
  reanalyzeRide(rideId: string, baselineProfileJson: string | null, bike?: ReanalyzeBike): Promise<RideResult>;
  aggregateStyleProfiles(
    entries: { endedAtUtcMs: number; profileJson: string }[],
    nowUtcMs: number,
  ): Promise<{ rolling30d: RidingStyleProfile | null; allTime: RidingStyleProfile | null }>;
  /**
   * v1.9 same road vs the rider's own past runs (core `WireJson.compareSameRoad`, CONTRACTS §5.6), computed on a
   * background thread. Pass earlier rides newest first (core keeps the newest 50); a previous ride that cannot be
   * parsed is skipped. Rejects `INVALID_ARGUMENT` only when [current] is not a ride. No rankings and no run times.
   */
  compareSameRoad(current: SameRoadRideInput, previous: SameRoadRideInput[]): Promise<SameRoadResult>;

  // raw data & diagnostics
  listRawRides(): Promise<RawRideInfo[]>;
  exportDebugBundle(rideId: string, opts: { notes: string; includeRaw: boolean }): Promise<{ sizeBytes: number }>;
  deleteRawRide(rideId: string): Promise<void>;
  getStorageUsage(): Promise<{ rawBytes: number; freeBytes: number; maxRawBytes: number }>;
  setRawRetention(maxRawBytes: number): Promise<void>;
  getDiagnostics(): Promise<{ lines: string[] }>;

  // OBD — every call rejects FEATURE_DISABLED unless obd_bike_health is on (obdGetStatus reports DISABLED instead)
  obdScan(timeoutMs: number): Promise<{ address: string; name: string | null; rssi: number }[]>;
  obdConnect(address: string): Promise<void>;
  obdDisconnect(): Promise<void>;
  obdGetStatus(): Promise<ObdStatus>;
  obdReadDtcs(): Promise<{ stored: string[]; pending: string[] }>;
  /** The newest values (and the adapter voltage) for the Bike Health screen, in or out of a ride (engine.md §16). */
  obdGetLive(): Promise<ObdLiveSnapshot>;

  // Crash alarm + SOS (flag `crash_detection`, off by default; engine.md §15; additive 2026-11-04)
  /** Validates and stores the contacts + consent (d) in the engine (INVALID_ARGUMENT with `details.field`). */
  setEmergencyContacts(config: EmergencyContactsConfig): Promise<EmergencyContactsConfig>;
  getEmergencyContacts(): Promise<EmergencyContactsConfig>;
  getCrashAlarmStatus(): Promise<CrashAlarmStatus>;
  /** Runs the whole alarm (30 s, sound, screen) without sending; only while the app is visible. */
  testCrashAlarm(): Promise<CrashAlarmState>;
  /** "I'm OK" from the app (the alarm screen and notification have their own). */
  crashAlarmOk(): Promise<void>;
  /** Opens the system page for the full-screen permission, the alarm channel or the app; false if nothing opened. */
  openCrashAlarmSettings(target: CrashAlarmSettingsTarget): Promise<boolean>;

  // Braking drills (A5) and break/voice prompts (A6) — additive 2026-11-04; DrillVoice.types.ts, CONTRACTS §5.7
  analyzeBrakingDrill(rideId: string, options: BrakingDrillOptions): Promise<BrakingDrillResult>;
  setVoiceSettings(settings: VoiceSettings): Promise<VoiceSettings>;
  getVoiceSettings(): Promise<VoiceSettings>;
  testVoicePrompt(settings: VoiceSettings): Promise<{ outcome: VoiceTestOutcome }>;

  // events
  addListener<E extends RideEngineEventName>(event: E, cb: (p: RideEngineEvents[E]) => void): Subscription;
}
