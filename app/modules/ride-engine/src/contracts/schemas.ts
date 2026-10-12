/**
 * Zod schemas of the payloads core produces (CONTRACTS §3–§5, core `RideJson`: explicit nulls, defaults encoded).
 * They mirror core's Kotlin models field for field (`core/src/commonMain/.../model`) and are the single source of the
 * TypeScript payload types (`z.infer`). Unknown keys are dropped on parse (a later core minor version may add fields).
 */
import { z } from 'zod';

export const confidenceSchema = z.enum(['low', 'medium', 'high']);

/** CONTRACTS §3.1: `value` null ⇔ `confidence` null; `sd` ≥ 0 or null. */
export const measuredValueSchema = z
  .object({
    value: z.number().nullable(),
    confidence: confidenceSchema.nullable(),
    sd: z.number().nonnegative().nullable(),
  })
  .refine((m) => (m.value === null) === (m.confidence === null), { message: 'confidence is null iff value is null' });

export const placementSchema = z.enum(['MOUNTED', 'BODY', 'BAG', 'UNKNOWN']);
export const leanMethodSchema = z.enum(['KINEMATIC', 'ATTITUDE', 'FUSED']);
/** v1.8 (CONTRACTS §3.3): bike (chassis) lean measured on a rigid mount or estimated from effective lean. */
export const bikeLeanMethodSchema = z.enum(['MEASURED', 'ESTIMATED']);
export const leanClassSchema = z.enum(['SCOOTER', 'COMMUTER', 'STREET', 'RETRO', 'CRUISER', 'ADV']);
export const turnDirectionSchema = z.enum(['LEFT', 'RIGHT']);
export const brakingPatternSchema = z.enum(['NONE', 'BEFORE_TURN_IN', 'TRAIL_BRAKING', 'MID_CORNER']);
export const styleScopeSchema = z.enum(['RIDE', 'ROLLING_30D', 'ALL_TIME']);
export const traitBandSchema = z.enum(['EXCELLENT', 'GOOD', 'FAIR', 'DEVELOPING']);
export const traitKeySchema = z.enum([
  'brakingSmoothness',
  'accelerationSmoothness',
  'corneringSmoothness',
  'cornerConsistency',
  'overallSmoothness',
]);
export const altRefSchema = z.enum(['MSL', 'ELLIPSOID']);
export const elevationSourceSchema = z.enum(['BARO', 'GNSS', 'FUSED']);
export const obdSignalSchema = z.enum([
  'ENGINE_RPM',
  'COOLANT_TEMP',
  'INTAKE_AIR_TEMP',
  'THROTTLE_POS',
  'ENGINE_LOAD',
  'MAP',
  'MAF',
  'O2_B1S1_VOLTAGE',
  'STFT_B1',
  'LTFT_B1',
  'CONTROL_MODULE_VOLTAGE',
  'VEHICLE_SPEED',
  'MIL_ON',
  'DTC_COUNT',
  'TIMING_ADVANCE',
  'RUNTIME_SINCE_START',
]);
export const dataQualityNoteSchema = z.enum([
  'GNSS_GAP_TUNNEL',
  'PLACEMENT_CHANGED',
  'LOW_IMU_RATE',
  'SERVICE_RESTART',
  'NO_GYRO',
  'NO_ACCEL',
  'NO_GNSS',
  'IMU_SATURATION',
  'DISTANCE_SOURCE_DISAGREE',
  'GNSS_SPEED_LAG_ESTIMATED',
  'BARO_DYNAMIC_PRESSURE',
  'LOW_SPEED_LEAN_SUPPRESSED',
  'LATE_SAMPLES_DROPPED',
  'GNSS_OUTLIERS_REJECTED',
  'MOCK_LOCATION',
  'BODY_MOTION_YAW_SUPPRESSED',
  'IMPLAUSIBLE_TIMESTAMPS_DROPPED',
]);
export const insightKeySchema = z.enum([
  'EARLY_ESTIMATE',
  'SMOOTH_BRAKING',
  'ABRUPT_BRAKING_ONSET',
  'SMOOTH_ACCELERATION',
  'ABRUPT_THROTTLE',
  'SMOOTH_CORNERING',
  'CONSISTENT_CORNERS',
  'VARIABLE_CORNERS',
  'BRAKING_DONE_BEFORE_TURN_IN',
  'TRAIL_BRAKING_USED',
  'MID_CORNER_BRAKING_FREQUENT',
  'LEAN_BALANCE_LEFT_LESS',
  'LEAN_BALANCE_RIGHT_LESS',
  'FATIGUE_LATE_RIDE',
  'STEADY_THROUGHOUT',
  'IMPROVED_VS_BASELINE',
  'DECLINED_VS_BASELINE',
  'HARD_BRAKING_MOMENTS',
]);

export const latLonSchema = z.object({ lat: z.number(), lon: z.number() });

// ------------------------------------------------------------------------------------------------ LiveMetrics (§4)

export const obdLiveSchema = z.object({
  connected: z.boolean(),
  supportedSignals: z.array(obdSignalSchema),
  engineRpm: z.number().nullable(),
  coolantTempC: z.number().nullable(),
  intakeAirTempC: z.number().nullable(),
  throttlePct: z.number().nullable(),
  engineLoadPct: z.number().nullable(),
  mapPa: z.number().nullable(),
  mafKgps: z.number().nullable(),
  o2Voltage1V: z.number().nullable(),
  stftPct: z.number().nullable(),
  ltftPct: z.number().nullable(),
  batteryV: z.number().nullable(),
  vehicleSpeedMps: z.number().nullable(),
  milOn: z.boolean().nullable(),
  dtcCount: z.number().int().nullable(),
});

export const liveMetricsSchema = z.object({
  schemaVersion: z.literal(1),
  rideId: z.string(),
  tNs: z.number(),
  utcMs: z.number().nullable(),
  state: z.enum(['RECORDING', 'PAUSED']),
  motion: z.enum(['MOVING', 'STOPPED']),
  elapsedS: z.number(),
  movingTimeS: z.number(),
  stoppedTimeS: z.number(),
  placement: placementSchema,
  placementConfidence: confidenceSchema,
  gnss: z.object({
    status: z.enum(['NO_FIX', 'FIX', 'STALE']),
    hAccM: z.number().nullable(),
    satellitesUsed: z.number().int().nullable(),
    fixAgeS: z.number().nullable(),
  }),
  position: z
    .object({ lat: z.number(), lon: z.number(), altM: z.number().nullable(), altRef: altRefSchema, hAccM: z.number().nullable() })
    .nullable(),
  courseRad: z.number().nullable(),
  speedMps: measuredValueSchema,
  maxSpeedMps: measuredValueSchema,
  avgSpeedMps: measuredValueSchema,
  movingAvgSpeedMps: measuredValueSchema,
  distanceM: measuredValueSchema,
  elevationGainM: measuredValueSchema,
  elevationLossM: measuredValueSchema,
  elevationSource: elevationSourceSchema,
  leanRad: measuredValueSchema,
  leanMethod: leanMethodSchema,
  maxLeanLeftRad: measuredValueSchema,
  maxLeanRightRad: measuredValueSchema,
  longAccelMps2: measuredValueSchema,
  latAccelMps2: measuredValueSchema,
  yawRateRadps: z.number().nullable(),
  longJerkMps3: z.number().nullable(),
  maxBrakingMps2: measuredValueSchema,
  maxAccelMps2: measuredValueSchema,
  maxLatAccelMps2: measuredValueSchema,
  corner: z.object({ index: z.number().int(), direction: turnDirectionSchema, phase: z.enum(['ENTRY', 'APEX', 'EXIT']) }).nullable(),
  cornerCount: z.number().int(),
  braking: z.object({ active: z.boolean(), inCorner: z.boolean() }),
  crashCandidate: z.boolean(),
  dataQuality: z.object({
    accelRateHz: z.number(),
    gyroRateHz: z.number(),
    baroAvailable: z.boolean(),
    gnssGapS: z.number(),
    imuGapS: z.number(),
    mockLocation: z.boolean(),
  }),
  obd: obdLiveSchema.nullable(),
  // v1.8 bike (chassis) lean; absent from older engines
  bikeLeanRad: measuredValueSchema.nullish(),
  bikeLeanMethod: bikeLeanMethodSchema.nullish(),
  maxBikeLeanLeftRad: measuredValueSchema.nullish(),
  maxBikeLeanRightRad: measuredValueSchema.nullish(),
});

// ------------------------------------------------------------------------------------------------ RideSummary (§5.1)

export const rideSummarySchema = z.object({
  schemaVersion: z.literal(1),
  rideId: z.string(),
  startedAt: z.string(),
  endedAt: z.string(),
  timezone: z.string(),
  groupRideId: z.string().nullable(),
  bikeId: z.string().nullable(),
  device: z.object({
    manufacturer: z.string(),
    model: z.string(),
    osName: z.string(),
    osVersion: z.string(),
    appVersion: z.string(),
    engineVersion: z.string(),
    coreVersion: z.string(),
  }),
  placement: z.object({
    dominant: placementSchema,
    sharesByPlacement: z.partialRecord(placementSchema, z.number()),
    changes: z.number().int(),
  }),
  durations: z.object({ elapsedS: z.number(), movingTimeS: z.number(), stoppedTimeS: z.number(), userPausedS: z.number() }),
  distanceM: measuredValueSchema,
  speed: z.object({ maxMps: measuredValueSchema, avgMps: measuredValueSchema, movingAvgMps: measuredValueSchema }),
  elevation: z.object({
    gainM: measuredValueSchema,
    lossM: measuredValueSchema,
    minAltM: z.number().nullable(),
    maxAltM: z.number().nullable(),
    altRef: altRefSchema,
    source: elevationSourceSchema,
  }),
  lean: z.object({
    method: leanMethodSchema,
    maxLeftRad: measuredValueSchema,
    maxRightRad: measuredValueSchema,
    p95LeftRad: z.number().nullable(),
    p95RightRad: z.number().nullable(),
    // v1.8; absent in results from older cores
    bike: z
      .object({ method: bikeLeanMethodSchema, maxLeftRad: measuredValueSchema, maxRightRad: measuredValueSchema, tyreK: z.number(), tyreKSd: z.number() })
      .nullish(),
  }),
  accel: z.object({
    maxBrakingMps2: measuredValueSchema,
    maxAccelMps2: measuredValueSchema,
    maxLatAccelMps2: measuredValueSchema,
    brakingEventCount: z.number().int(),
    hardBrakingEventCount: z.number().int(),
  }),
  corners: z.object({ count: z.number().int(), leftCount: z.number().int(), rightCount: z.number().int() }),
  styleProfileRef: z.object({ scope: styleScopeSchema, rideId: z.string() }),
  route: z
    .object({
      polyline: z.string(),
      pointCount: z.number().int(),
      bbox: z.object({ minLat: z.number(), minLon: z.number(), maxLat: z.number(), maxLon: z.number() }),
      start: latLonSchema,
      end: latLonSchema,
    })
    .nullable(),
  dataQuality: z.object({
    overallConfidence: confidenceSchema,
    accelRateHz: z.number(),
    gyroRateHz: z.number(),
    baroAvailable: z.boolean(),
    gnssGapS: z.number(),
    gnssGapCount: z.number().int(),
    imuGapS: z.number(),
    serviceRestarts: z.number().int(),
    mockLocation: z.boolean(),
    notes: z.array(dataQualityNoteSchema),
  }),
  events: z.object({ crashCandidates: z.number().int(), sosSent: z.boolean() }),
  obd: z
    .object({
      signalsRecorded: z.array(obdSignalSchema),
      coolantMaxC: z.number().nullable(),
      batteryMinV: z.number().nullable(),
      dtcsSeen: z.array(z.string()),
    })
    .nullable(),
  rawSegments: z.object({ count: z.number().int(), formatVersion: z.string() }),
});

// ------------------------------------------------------------------------------------------------ Corner (§5.2)

const cornerPointShape = {
  offsetS: z.number(),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  speedMps: measuredValueSchema,
  leanRad: measuredValueSchema,
};

export const cornerPointSchema = z.object(cornerPointShape);

export const cornerSchema = z.object({
  index: z.number().int(),
  direction: turnDirectionSchema,
  headingChangeRad: z.number(),
  durationS: z.number(),
  lengthM: z.number(),
  entry: cornerPointSchema,
  apex: z.object({ ...cornerPointShape, radiusM: measuredValueSchema }),
  exit: cornerPointSchema,
  maxLeanRad: measuredValueSchema,
  minSpeedMps: measuredValueSchema,
  braking: z.object({
    pattern: brakingPatternSchema,
    brakedInCorner: z.boolean(),
    maxDecelMps2: measuredValueSchema,
    decelAtEntryMps2: z.number().nullable(),
    brakeReleaseOffsetS: z.number().nullable(),
  }),
  exitAccelMps2: measuredValueSchema,
  smoothness: z.object({
    score: z.number().int().nullable(),
    leanRateRmsRadps: z.number().nullable(),
    latJerkRmsMps3: z.number().nullable(),
    longJerkRmsMps3: z.number().nullable(),
  }),
  confidence: confidenceSchema,
  maxBikeLeanRad: measuredValueSchema.nullish(), // v1.8
});

// ------------------------------------------------------------------------------------------------ Style (§5.3)

export const traitSchema = z.object({
  score: z.number().int().min(0).max(100).nullable(),
  band: traitBandSchema.nullable(),
  confidence: confidenceSchema.nullable(),
  basisCount: z.number().int(),
  inputs: z.record(z.string(), z.number()),
});

export const insightSchema = z.object({
  key: insightKeySchema,
  params: z.record(z.string(), z.number()),
  confidence: confidenceSchema,
});

export const ridingStyleProfileSchema = z.object({
  schemaVersion: z.literal(1),
  scope: styleScopeSchema,
  rideId: z.string().nullable(),
  computedAt: z.string(),
  coreVersion: z.string(),
  basis: z.object({
    rideCount: z.number().int(),
    movingTimeS: z.number(),
    distanceM: z.number(),
    cornerCount: z.number().int(),
    brakingEventCount: z.number().int(),
    accelEventCount: z.number().int(),
  }),
  traits: z.object({
    brakingSmoothness: traitSchema,
    accelerationSmoothness: traitSchema,
    corneringSmoothness: traitSchema,
    cornerConsistency: traitSchema,
    overallSmoothness: traitSchema,
  }),
  brakingTiming: z.object({
    noBrakingShare: z.number(),
    beforeTurnInShare: z.number(),
    trailBrakingShare: z.number(),
    midCornerShare: z.number(),
  }),
  leanUsage: z.object({
    p50Rad: z.number().nullable(),
    p95Rad: z.number().nullable(),
    maxLeftRad: z.number().nullable(),
    maxRightRad: z.number().nullable(),
    leftRightBalance: z.number().nullable(),
  }),
  fatigue: z.object({
    evaluated: z.boolean(),
    detected: z.boolean(),
    confidence: confidenceSchema.nullable(),
    onsetOffsetS: z.number().nullable(),
    smoothnessDeltaPct: z.number().nullable(),
    consistencyDeltaPct: z.number().nullable(),
  }),
  /** Present only for scope RIDE when a baseline exists (omitted otherwise). */
  vsBaseline: z.object({ baselineScope: styleScopeSchema, traitDeltas: z.partialRecord(traitKeySchema, z.number()) }).optional(),
  /** Present only for rolling scopes when a previous window exists (omitted otherwise). */
  progress: z.object({ previousWindowRideCount: z.number().int(), traitDeltas: z.partialRecord(traitKeySchema, z.number()) }).optional(),
  insights: z.array(insightSchema),
});

// ------------------------------------------------------------------------------------------------ RideResult envelope

export const eventInfoSchema = z.object({
  startOffsetS: z.number(),
  endOffsetS: z.number(),
  peakMps2: z.number(),
  onsetJerkMps3: z.number().nullable(),
  releaseJerkMps3: z.number().nullable(),
  inCorner: z.boolean(),
});

/** core `RideExtras`: on-device analysis, not a wire contract. */
export const rideExtrasSchema = z.object({
  leanHistogramLeftS: z.array(z.number()),
  leanHistogramRightS: z.array(z.number()),
  leanHistogramBinDeg: z.number(),
  brakingEvents: z.array(eventInfoSchema),
  accelerationEvents: z.array(eventInfoSchema),
  route: z.array(latLonSchema),
  gnssSpeedLagS: z.number(),
  crashRejections: z.number().int(),
});

export const routeGeoJsonSchema = z.object({
  type: z.literal('LineString'),
  coordinates: z.array(z.tuple([z.number(), z.number()])),
});

/**
 * The engine's `RideResult` (PHASE2_PLAN §1.2 = core `WireJson.encodeRideResult` + `selfTest`). `summary`, `corners`,
 * `style` and `routeGeoJson` are exactly the `submit_ride` payload (CONTRACTS §10).
 */
export const rideResultSchema = z.object({
  schemaVersion: z.literal(1),
  summary: rideSummarySchema,
  corners: z.array(cornerSchema),
  style: ridingStyleProfileSchema,
  extras: rideExtrasSchema,
  routeGeoJson: routeGeoJsonSchema.nullable(),
  /** Engine addition: the ride was a battery self-check (PHASE2_PLAN §2.7). Absent in results written before v0.2. */
  selfTest: z.boolean().default(false),
});

/** `submit_ride` payload (`docs/fixtures/core-payloads.v1.json` `rides[].payload`). */
export const submitRidePayloadSchema = z.object({
  summary: rideSummarySchema,
  corners: z.array(cornerSchema),
  style: ridingStyleProfileSchema,
  routeGeoJson: routeGeoJsonSchema.nullable(),
});

export type Confidence = z.infer<typeof confidenceSchema>;
export type MeasuredValue = z.infer<typeof measuredValueSchema>;
export type Placement = z.infer<typeof placementSchema>;
export type LeanMethod = z.infer<typeof leanMethodSchema>;
export type BikeLeanMethod = z.infer<typeof bikeLeanMethodSchema>;
export type LeanClass = z.infer<typeof leanClassSchema>;
export type TurnDirection = z.infer<typeof turnDirectionSchema>;
export type BrakingPattern = z.infer<typeof brakingPatternSchema>;
export type StyleScope = z.infer<typeof styleScopeSchema>;
export type TraitBand = z.infer<typeof traitBandSchema>;
export type TraitKey = z.infer<typeof traitKeySchema>;
export type ObdSignal = z.infer<typeof obdSignalSchema>;
export type DataQualityNote = z.infer<typeof dataQualityNoteSchema>;
export type InsightKey = z.infer<typeof insightKeySchema>;
export type LatLon = z.infer<typeof latLonSchema>;
export type ObdLive = z.infer<typeof obdLiveSchema>;
export type LiveMetrics = z.infer<typeof liveMetricsSchema>;
export type RideSummary = z.infer<typeof rideSummarySchema>;
export type CornerPoint = z.infer<typeof cornerPointSchema>;
export type Corner = z.infer<typeof cornerSchema>;
export type Trait = z.infer<typeof traitSchema>;
export type Insight = z.infer<typeof insightSchema>;
export type RidingStyleProfile = z.infer<typeof ridingStyleProfileSchema>;
export type EventInfo = z.infer<typeof eventInfoSchema>;
export type RideExtras = z.infer<typeof rideExtrasSchema>;
export type RouteGeoJson = z.infer<typeof routeGeoJsonSchema>;
export type RideResult = z.infer<typeof rideResultSchema>;
export type SubmitRidePayload = z.infer<typeof submitRidePayloadSchema>;
