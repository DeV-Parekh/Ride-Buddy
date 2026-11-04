/**
 * The engine ⇄ app contract as the app consumes it: PHASE2_PLAN §1.2–§1.4 (engine API) and CONTRACTS §3–§5
 * (payload shapes, field names identical to core's `RideJson`).
 *
 * This file is the app's single seam to the engine. The engine team's TypeScript package in
 * `modules/ride-engine/src` is normative; these declarations mirror it structurally so app code compiles and is
 * unit-testable on its own. `src/engine/engine.ts` binds the real module at runtime, and
 * `src/engine/engineContract.test.ts` checks the shapes against `docs/fixtures/core-payloads.v1.json`.
 */
import type {
  AnalysisNote,
  ClimbSummary,
  CornerTrace,
  GradeKind,
  GradePoint,
  GradeSegment,
  LightBucket,
  LightSummary,
  SameRoadChange,
  SameRoadComparison,
  SameRoadCorner,
  SameRoadResult,
  SameRoadRun,
  SameRoadStretch,
  SunState,
} from '@ride-engine';

import type { ConfidenceLevel } from '@/format/confidence';

/**
 * v1.9 (CONTRACTS §5.1 light/climbs, §5.5 corner trace, §5.6 same road): re-exported from the engine package's zod
 * contracts (`modules/ride-engine/src/contracts`), so the app never drifts from what the engine parses. Type-only:
 * nothing from the native module is loaded by this import.
 */
export type {
  AnalysisNote,
  ClimbSummary,
  CornerTrace,
  GradeKind,
  GradePoint,
  GradeSegment,
  LightBucket,
  LightSummary,
  SameRoadChange,
  SameRoadComparison,
  SameRoadCorner,
  SameRoadResult,
  SameRoadRun,
  SameRoadStretch,
  SunState,
};

export type Confidence = ConfidenceLevel;

export interface MeasuredValue {
  value: number | null;
  confidence: Confidence | null;
  sd: number | null;
}

export type Placement = 'MOUNTED' | 'BODY' | 'BAG' | 'UNKNOWN';
export type LeanMethod = 'KINEMATIC' | 'ATTITUDE' | 'FUSED';
/** v1.8 (CONTRACTS §3.3): bike (chassis) lean measured on a rigid mount, or estimated from effective lean. */
export type BikeLeanMethod = 'MEASURED' | 'ESTIMATED';
export type LeanClass = 'SCOOTER' | 'COMMUTER' | 'STREET' | 'RETRO' | 'CRUISER' | 'ADV';

export interface BikeGeometry {
  tyreFrontWidthMm: number | null;
  tyreRearWidthMm: number | null;
  leanClass: LeanClass | null;
}
export type TurnDirection = 'LEFT' | 'RIGHT';
export type BrakingPattern = 'NONE' | 'BEFORE_TURN_IN' | 'TRAIL_BRAKING' | 'MID_CORNER';
export type StyleScope = 'RIDE' | 'ROLLING_30D' | 'ALL_TIME';
export type TraitBand = 'EXCELLENT' | 'GOOD' | 'FAIR' | 'DEVELOPING';
export type TraitKey =
  | 'brakingSmoothness'
  | 'accelerationSmoothness'
  | 'corneringSmoothness'
  | 'cornerConsistency'
  | 'overallSmoothness';
export const TRAIT_KEYS: readonly TraitKey[] = [
  'brakingSmoothness',
  'accelerationSmoothness',
  'corneringSmoothness',
  'cornerConsistency',
  'overallSmoothness',
];

// ---------------------------------------------------------------------------------------------- LiveMetrics (§4)

export interface LiveMetrics {
  schemaVersion: 1;
  rideId: string;
  tNs: number;
  utcMs: number | null;
  state: 'RECORDING' | 'PAUSED';
  motion: 'MOVING' | 'STOPPED';
  elapsedS: number;
  movingTimeS: number;
  stoppedTimeS: number;
  placement: Placement;
  placementConfidence: Confidence;
  gnss: { status: 'NO_FIX' | 'FIX' | 'STALE'; hAccM: number | null; satellitesUsed: number | null; fixAgeS: number | null };
  position: { lat: number; lon: number; altM: number | null; altRef: 'MSL' | 'ELLIPSOID'; hAccM: number | null } | null;
  courseRad: number | null;
  speedMps: MeasuredValue;
  maxSpeedMps: MeasuredValue;
  avgSpeedMps: MeasuredValue;
  movingAvgSpeedMps: MeasuredValue;
  distanceM: MeasuredValue;
  elevationGainM: MeasuredValue;
  elevationLossM: MeasuredValue;
  elevationSource: 'BARO' | 'GNSS' | 'FUSED';
  leanRad: MeasuredValue;
  leanMethod: LeanMethod;
  maxLeanLeftRad: MeasuredValue;
  maxLeanRightRad: MeasuredValue;
  /** v1.8 bike lean; absent from older engines. */
  bikeLeanRad?: MeasuredValue | null | undefined;
  bikeLeanMethod?: BikeLeanMethod | null | undefined;
  maxBikeLeanLeftRad?: MeasuredValue | null | undefined;
  maxBikeLeanRightRad?: MeasuredValue | null | undefined;
  longAccelMps2: MeasuredValue;
  latAccelMps2: MeasuredValue;
  yawRateRadps: number | null;
  longJerkMps3: number | null;
  maxBrakingMps2: MeasuredValue;
  maxAccelMps2: MeasuredValue;
  maxLatAccelMps2: MeasuredValue;
  corner: { index: number; direction: TurnDirection; phase: 'ENTRY' | 'APEX' | 'EXIT' } | null;
  cornerCount: number;
  braking: { active: boolean; inCorner: boolean };
  crashCandidate: boolean;
  dataQuality: {
    accelRateHz: number;
    gyroRateHz: number;
    baroAvailable: boolean;
    gnssGapS: number;
    imuGapS: number;
    mockLocation: boolean;
  };
  obd: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------------------------- RideSummary (§5.1)

export interface LatLon {
  lat: number;
  lon: number;
}

export type DataQualityNote =
  | 'GNSS_GAP_TUNNEL'
  | 'PLACEMENT_CHANGED'
  | 'LOW_IMU_RATE'
  | 'SERVICE_RESTART'
  | 'NO_GYRO'
  | 'NO_ACCEL'
  | 'NO_GNSS'
  | 'IMU_SATURATION'
  | 'DISTANCE_SOURCE_DISAGREE'
  | 'GNSS_SPEED_LAG_ESTIMATED'
  | 'BARO_DYNAMIC_PRESSURE'
  | 'LOW_SPEED_LEAN_SUPPRESSED'
  | 'LATE_SAMPLES_DROPPED'
  | 'GNSS_OUTLIERS_REJECTED'
  | 'MOCK_LOCATION'
  | 'BODY_MOTION_YAW_SUPPRESSED'
  | 'IMPLAUSIBLE_TIMESTAMPS_DROPPED';

export interface RideSummary {
  schemaVersion: 1;
  rideId: string;
  startedAt: string;
  endedAt: string;
  timezone: string;
  groupRideId: string | null;
  bikeId: string | null;
  device: {
    manufacturer: string;
    model: string;
    osName: string;
    osVersion: string;
    appVersion: string;
    engineVersion: string;
    coreVersion: string;
  };
  placement: { dominant: Placement; sharesByPlacement: Partial<Record<Placement, number>>; changes: number };
  durations: { elapsedS: number; movingTimeS: number; stoppedTimeS: number; userPausedS: number };
  distanceM: MeasuredValue;
  speed: { maxMps: MeasuredValue; avgMps: MeasuredValue; movingAvgMps: MeasuredValue };
  elevation: {
    gainM: MeasuredValue;
    lossM: MeasuredValue;
    minAltM: number | null;
    maxAltM: number | null;
    altRef: 'MSL' | 'ELLIPSOID';
    source: 'BARO' | 'GNSS' | 'FUSED';
  };
  lean: {
    method: LeanMethod;
    maxLeftRad: MeasuredValue;
    maxRightRad: MeasuredValue;
    p95LeftRad: number | null;
    p95RightRad: number | null;
    /** v1.8 bike lean; absent in results from older cores. */
    bike?: { method: BikeLeanMethod; maxLeftRad: MeasuredValue; maxRightRad: MeasuredValue; tyreK: number; tyreKSd: number } | null | undefined;
  };
  accel: {
    maxBrakingMps2: MeasuredValue;
    maxAccelMps2: MeasuredValue;
    maxLatAccelMps2: MeasuredValue;
    brakingEventCount: number;
    hardBrakingEventCount: number;
  };
  corners: { count: number; leftCount: number; rightCount: number };
  styleProfileRef: { scope: StyleScope; rideId: string };
  route: {
    polyline: string;
    pointCount: number;
    bbox: { minLat: number; minLon: number; maxLat: number; maxLon: number };
    start: LatLon;
    end: LatLon;
  } | null;
  dataQuality: {
    overallConfidence: Confidence;
    accelRateHz: number;
    gyroRateHz: number;
    baroAvailable: boolean;
    gnssGapS: number;
    gnssGapCount: number;
    imuGapS: number;
    serviceRestarts: number;
    mockLocation: boolean;
    notes: DataQualityNote[];
  };
  events: { crashCandidates: number; sosSent: boolean };
  obd: { signalsRecorded: string[]; coolantMaxC: number | null; batteryMinV: number | null; dtcsSeen: string[] } | null;
  rawSegments: { count: number; formatVersion: string };
  /** v1.9: day / civil twilight / night split; null when not computable, absent from older cores. */
  light?: LightSummary | null | undefined;
  /** v1.9: sustained climbs and descents; null when not computable, absent from older cores. */
  climbs?: ClimbSummary | null | undefined;
}

// ---------------------------------------------------------------------------------------------- Corner (§5.2)

export interface CornerPoint {
  offsetS: number;
  lat: number | null;
  lon: number | null;
  speedMps: MeasuredValue;
  leanRad: MeasuredValue;
}

export interface Corner {
  index: number;
  direction: TurnDirection;
  headingChangeRad: number;
  durationS: number;
  lengthM: number;
  entry: CornerPoint;
  apex: CornerPoint & { radiusM: MeasuredValue };
  exit: CornerPoint;
  maxLeanRad: MeasuredValue;
  /** v1.8: bike lean at the corner's max lean. */
  maxBikeLeanRad?: MeasuredValue | null | undefined;
  minSpeedMps: MeasuredValue;
  braking: {
    pattern: BrakingPattern;
    brakedInCorner: boolean;
    maxDecelMps2: MeasuredValue;
    decelAtEntryMps2: number | null;
    brakeReleaseOffsetS: number | null;
  };
  exitAccelMps2: MeasuredValue;
  smoothness: {
    score: number | null;
    leanRateRmsRadps: number | null;
    latJerkRmsMps3: number | null;
    longJerkRmsMps3: number | null;
  };
  confidence: Confidence;
}

// ---------------------------------------------------------------------------------------------- Style (§5.3)

export interface Trait {
  score: number | null;
  band: TraitBand | null;
  confidence: Confidence | null;
  basisCount: number;
  inputs: Record<string, number>;
}

export type InsightKey =
  | 'EARLY_ESTIMATE'
  | 'SMOOTH_BRAKING'
  | 'ABRUPT_BRAKING_ONSET'
  | 'SMOOTH_ACCELERATION'
  | 'ABRUPT_THROTTLE'
  | 'SMOOTH_CORNERING'
  | 'CONSISTENT_CORNERS'
  | 'VARIABLE_CORNERS'
  | 'BRAKING_DONE_BEFORE_TURN_IN'
  | 'TRAIL_BRAKING_USED'
  | 'MID_CORNER_BRAKING_FREQUENT'
  | 'LEAN_BALANCE_LEFT_LESS'
  | 'LEAN_BALANCE_RIGHT_LESS'
  | 'FATIGUE_LATE_RIDE'
  | 'STEADY_THROUGHOUT'
  | 'IMPROVED_VS_BASELINE'
  | 'DECLINED_VS_BASELINE'
  | 'HARD_BRAKING_MOMENTS';

export interface Insight {
  key: InsightKey;
  params: Record<string, number>;
  confidence: Confidence;
}

export interface RidingStyleProfile {
  schemaVersion: 1;
  scope: StyleScope;
  rideId: string | null;
  computedAt: string;
  coreVersion: string;
  basis: {
    rideCount: number;
    movingTimeS: number;
    distanceM: number;
    cornerCount: number;
    brakingEventCount: number;
    accelEventCount: number;
  };
  traits: Record<TraitKey, Trait>;
  brakingTiming: { noBrakingShare: number; beforeTurnInShare: number; trailBrakingShare: number; midCornerShare: number };
  leanUsage: {
    p50Rad: number | null;
    p95Rad: number | null;
    maxLeftRad: number | null;
    maxRightRad: number | null;
    leftRightBalance: number | null;
  };
  fatigue: {
    evaluated: boolean;
    detected: boolean;
    confidence: Confidence | null;
    onsetOffsetS: number | null;
    smoothnessDeltaPct: number | null;
    consistencyDeltaPct: number | null;
  };
  vsBaseline?: { baselineScope: StyleScope; traitDeltas: Partial<Record<TraitKey, number>> };
  progress?: { previousWindowRideCount: number; traitDeltas: Partial<Record<TraitKey, number>> };
  insights: Insight[];
}

// ---------------------------------------------------------------------------------------------- RideResult envelope

export interface EventInfo {
  startOffsetS: number;
  endOffsetS: number;
  peakMps2: number;
  onsetJerkMps3: number | null;
  releaseJerkMps3: number | null;
  inCorner: boolean;
}

/** core `RideExtras`: on-device analysis that is not part of a wire contract. */
export interface RideExtras {
  leanHistogramLeftS: number[];
  leanHistogramRightS: number[];
  leanHistogramBinDeg: number;
  brakingEvents: EventInfo[];
  accelerationEvents: EventInfo[];
  route: LatLon[];
  gnssSpeedLagS: number;
  crashRejections: number;
  /** v1.9 (CONTRACTS §5.5): one trace per corner, local only. The app stores them in `ride_corner_traces`, not here. */
  cornerTraces: CornerTrace[];
  /** v1.9: the trace budget stopped before the last corner. */
  cornerTracesTruncated: boolean;
  /** v1.9: analyses that failed and were left out (the rest of the result is unaffected). */
  analysisNotes: AnalysisNote[];
}

/**
 * `RideExtras` as stored in `rides.extras` (migration 3): the traces live in `ride_corner_traces` and are read only by
 * the replay view. Rides saved by older cores have none of the v1.9 keys.
 */
export type StoredRideExtras = Omit<RideExtras, 'cornerTraces' | 'cornerTracesTruncated' | 'analysisNotes'> & {
  cornerTracesTruncated?: boolean | undefined;
  analysisNotes?: AnalysisNote[] | undefined;
};

export interface RouteGeoJson {
  type: 'LineString';
  coordinates: [number, number][];
}

export interface RideResult {
  schemaVersion: 1;
  summary: RideSummary;
  corners: Corner[];
  style: RidingStyleProfile;
  extras: RideExtras;
  routeGeoJson: RouteGeoJson | null;
}

// ---------------------------------------------------------------------------------------------- Engine API (§1.2)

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

export type PermissionKind = 'location' | 'backgroundLocation' | 'notifications' | 'bluetooth';
export type PermissionStatus = 'granted' | 'denied' | 'blocked' | 'undetermined';

export interface PermissionsState {
  location: PermissionStatus;
  backgroundLocation: PermissionStatus;
  notifications: PermissionStatus;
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

export interface StartRideOptions {
  bikeId: string | null;
  declaredPlacement: Exclude<Placement, 'UNKNOWN'> | null;
  mountIsHandlebar: boolean;
  baselineProfileJson: string | null;
  selfTest: boolean;
  featureFlags: EngineFeatureFlags;
  liveRateHz?: 1 | 2 | 5;
  /** v1.8: the bike's tyre widths and class for bike lean; null when unknown. */
  bike?: BikeGeometry | null;
}

/**
 * `reanalyzeRide`'s bike override (modules/ride-engine `ReanalyzeBike`, engine.md §14): re-analyse with this bike and
 * its geometry and keep it in the engine journal. `bike: null` = no tyre geometry; omit the override to keep the
 * journal's bike.
 */
export interface ReanalyzeBike {
  bikeId: string | null;
  bike: BikeGeometry | null;
}

/** A ride for `compareSameRoad`: `{summary, corners}` as one JSON string, or as objects. Extras are never sent. */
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

export interface UnfinishedRide {
  rideId: string;
  startedAtUtcMs: number;
  lastSampleUtcMs: number | null;
  recordedS: number;
  segmentCount: number;
  totalBytes: number;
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

export interface ObdStatus {
  state: 'DISABLED' | 'IDLE' | 'SCANNING' | 'CONNECTING' | 'INITIALIZING' | 'POLLING' | 'ERROR';
  adapter: { name: string | null; elmVersion: string | null; isStn: boolean } | null;
  protocol: string | null;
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
  | 'write_failed';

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
  rideId: string;
  atUtcMs: number;
  details: Record<string, number | string | boolean>;
}

export interface RideEngineEvents {
  onLiveMetrics: LiveMetrics;
  onRideState: RideStateEvent;
  onWarning: WarningEvent;
  onRideFinished: { rideId: string };
  onObdStatus: ObdStatus;
}

export interface Subscription {
  remove(): void;
}

export interface RideEngineApi {
  getCapabilities(): Promise<Capabilities>;
  checkPermissions(): Promise<PermissionsState>;
  requestPermission(kind: PermissionKind): Promise<PermissionStatus>;
  getPowerStatus(): Promise<PowerStatus>;
  openPowerSettings(target: PowerSettingsTarget): Promise<{ opened: boolean; intentUsed: string | null }>;
  openAppSettings(): Promise<void>;

  startRide(options: StartRideOptions): Promise<{ rideId: string }>;
  pauseRide(): Promise<void>;
  resumeRide(): Promise<void>;
  stopRide(): Promise<RideResult>;
  getActiveRide(): Promise<ActiveRide | null>;
  getEngineState(): Promise<EngineState>;
  setLiveRate(hz: 1 | 2 | 5): Promise<void>;
  setFeatureFlags(flags: EngineFeatureFlags): Promise<void>;

  listPendingResults(): Promise<string[]>;
  getRideResult(rideId: string): Promise<RideResult>;
  acknowledgeRideResult(rideId: string): Promise<void>;

  listUnfinishedRides(): Promise<UnfinishedRide[]>;
  resumeUnfinishedRide(rideId: string): Promise<void>;
  finalizeUnfinishedRide(rideId: string): Promise<RideResult>;
  discardUnfinishedRide(rideId: string): Promise<void>;

  reanalyzeRide(rideId: string, baselineProfileJson: string | null, bike?: ReanalyzeBike): Promise<RideResult>;
  aggregateStyleProfiles(
    entries: { endedAtUtcMs: number; profileJson: string }[],
    nowUtcMs: number,
  ): Promise<{ rolling30d: RidingStyleProfile | null; allTime: RidingStyleProfile | null }>;

  /**
   * v1.9 same road vs the rider's own earlier runs (CONTRACTS §5.6), on an engine background thread. Each input is a
   * `{"summary":…,"corners":[…]}` JSON string (cheapest: concatenated from the stored SQLite columns, no parse) or the
   * objects. Previous rides newest first, at most 50. No rankings, no run times.
   */
  compareSameRoad(current: SameRoadRideInput, previous: SameRoadRideInput[]): Promise<SameRoadResult>;

  listRawRides(): Promise<RawRideInfo[]>;
  exportDebugBundle(rideId: string, opts: { notes: string; includeRaw: boolean }): Promise<{ sizeBytes: number }>;
  deleteRawRide(rideId: string): Promise<void>;
  getStorageUsage(): Promise<{ rawBytes: number; freeBytes: number; maxRawBytes: number }>;
  setRawRetention(maxRawBytes: number): Promise<void>;
  getDiagnostics(): Promise<{ lines: string[] }>;

  obdScan(timeoutMs: number): Promise<{ address: string; name: string | null; rssi: number }[]>;
  obdConnect(address: string): Promise<void>;
  obdDisconnect(): Promise<void>;
  obdGetStatus(): Promise<ObdStatus>;
  obdReadDtcs(): Promise<{ stored: string[]; pending: string[] }>;

  addListener<E extends keyof RideEngineEvents>(event: E, cb: (p: RideEngineEvents[E]) => void): Subscription;
}

/** `error.code` of a rejected engine promise (PHASE2_PLAN §1.4). */
export function engineErrorCode(e: unknown): EngineErrorCode | null {
  if (typeof e === 'object' && e !== null && 'code' in e) {
    const code = e.code;
    if (typeof code === 'string') return code as EngineErrorCode;
  }
  return null;
}

export function isEngineError(e: unknown, code?: EngineErrorCode): boolean {
  const c = engineErrorCode(e);
  return c !== null && (code === undefined || c === code);
}
