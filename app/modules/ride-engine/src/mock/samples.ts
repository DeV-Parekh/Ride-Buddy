/**
 * Small, contract-valid sample payloads for tests and previews (they pass the schemas in `../contracts`). Values are
 * plausible, not measured; real core output is in `docs/fixtures/core-payloads.v1.json`.
 */
import type { CornerTrace, LiveMetrics, MeasuredValue, RideResult, RidingStyleProfile, Trait } from '../contracts';

const mv = (value: number | null, confidence: MeasuredValue['confidence'] = 'high', sd: number | null = null): MeasuredValue =>
  value === null ? { value: null, confidence: null, sd: null } : { value, confidence: confidence ?? 'high', sd };

const trait = (score: number | null, basisCount: number): Trait => ({
  score,
  band: score === null ? null : score >= 80 ? 'EXCELLENT' : score >= 60 ? 'GOOD' : score >= 40 ? 'FAIR' : 'DEVELOPING',
  confidence: score === null ? null : basisCount >= 20 ? 'high' : basisCount >= 8 ? 'medium' : 'low',
  basisCount,
  inputs: {},
});

/** A short 10 Hz corner trace (CONTRACTS §5.5): 12 samples, lean null below 4 m/s on the first one. */
export function sampleCornerTrace(cornerIndex: number, startOffsetS: number): CornerTrace {
  const n = 12;
  const at = (f: (i: number) => number) => Array.from({ length: n }, (_, i) => Math.round(f(i) * 1000) / 1000);
  const lean = at((i) => 0.04 * i);
  return {
    cornerIndex,
    startOffsetS,
    sampleIntervalS: 0.1,
    speedMps: at((i) => 3.8 + 0.6 * i),
    leanRad: [null, ...lean.slice(1)],
    bikeLeanRad: [null, ...lean.slice(1).map((v) => Math.round(v * 1.1 * 1000) / 1000)],
    longAccelMps2: at((i) => -1.5 + 0.2 * i),
    latAccelMps2: at((i) => 0.4 * i),
    confidence: '-' + 'm'.repeat(n - 1),
    braking: [{ startOffsetS: startOffsetS - 2, endOffsetS: startOffsetS + 0.5 }],
    sd: { speedMps: 0.2, leanRad: 0.04, bikeLeanRad: 0.06, longAccelMps2: 0.25, latAccelMps2: 0.4 },
    peakCombinedAccelMps2: mv(4.4, 'medium', 0.4),
    peakCombinedOffsetS: startOffsetS + 1.0,
    confidenceOverall: 'medium',
  };
}

export function sampleLiveMetrics(rideId: string, overrides: Partial<LiveMetrics> = {}): LiveMetrics {
  return {
    schemaVersion: 1,
    rideId,
    tNs: 1_000_000_000_000,
    utcMs: 1_759_626_000_000,
    state: 'RECORDING',
    motion: 'MOVING',
    elapsedS: 600,
    movingTimeS: 560,
    stoppedTimeS: 40,
    placement: 'BODY',
    placementConfidence: 'high',
    gnss: { status: 'FIX', hAccM: 3.5, satellitesUsed: 14, fixAgeS: 0.4 },
    position: { lat: 12.9716, lon: 77.5946, altM: 920, altRef: 'MSL', hAccM: 3.5 },
    courseRad: 1.2,
    speedMps: mv(13.9, 'high', 0.2),
    maxSpeedMps: mv(22.1, 'high', 0.25),
    avgSpeedMps: mv(10.2, 'medium', 0.6),
    movingAvgSpeedMps: mv(11.0, 'medium', 0.6),
    distanceM: mv(6120, 'medium', 120),
    elevationGainM: mv(35, 'low'),
    elevationLossM: mv(28, 'low'),
    elevationSource: 'GNSS',
    leanRad: mv(0.21, 'medium', 0.05),
    leanMethod: 'KINEMATIC',
    maxLeanLeftRad: mv(0.48, 'medium', 0.05),
    maxLeanRightRad: mv(0.52, 'medium', 0.05),
    longAccelMps2: mv(-0.8, 'medium', 0.3),
    latAccelMps2: mv(2.1, 'medium', 0.3),
    yawRateRadps: 0.15,
    longJerkMps3: -0.4,
    maxBrakingMps2: mv(4.1, 'medium', 0.3),
    maxAccelMps2: mv(2.6, 'medium', 0.3),
    maxLatAccelMps2: mv(5.0, 'medium', 0.4),
    corner: { index: 12, direction: 'RIGHT', phase: 'APEX' },
    cornerCount: 12,
    braking: { active: false, inCorner: false },
    crashCandidate: false,
    dataQuality: { accelRateHz: 199.8, gyroRateHz: 199.7, baroAvailable: false, gnssGapS: 0, imuGapS: 0, mockLocation: false },
    obd: null,
    ...overrides,
  };
}

export function sampleStyleProfile(rideId: string | null, scope: RidingStyleProfile['scope'] = 'RIDE'): RidingStyleProfile {
  return {
    schemaVersion: 1,
    scope,
    rideId,
    computedAt: '2025-10-05T01:30:00.000Z',
    coreVersion: '0.1.0',
    basis: { rideCount: 1, movingTimeS: 3000, distanceM: 32000, cornerCount: 42, brakingEventCount: 18, accelEventCount: 20 },
    traits: {
      brakingSmoothness: trait(74, 18),
      accelerationSmoothness: trait(81, 20),
      corneringSmoothness: trait(68, 42),
      cornerConsistency: trait(63, 42),
      overallSmoothness: trait(71, 80),
    },
    brakingTiming: { noBrakingShare: 0.55, beforeTurnInShare: 0.35, trailBrakingShare: 0.07, midCornerShare: 0.03 },
    leanUsage: { p50Rad: 0.18, p95Rad: 0.45, maxLeftRad: 0.48, maxRightRad: 0.52, leftRightBalance: 0.04 },
    fatigue: { evaluated: true, detected: false, confidence: 'medium', onsetOffsetS: null, smoothnessDeltaPct: -2, consistencyDeltaPct: 1 },
    insights: [{ key: 'BRAKING_DONE_BEFORE_TURN_IN', params: { share: 0.35 }, confidence: 'medium' }],
  };
}

export function sampleRideResult(rideId: string, overrides: Partial<RideResult> = {}): RideResult {
  const point = (offsetS: number, lean: number) => ({
    offsetS,
    lat: 12.97 + offsetS * 1e-5,
    lon: 77.59 + offsetS * 1e-5,
    speedMps: mv(12, 'high', 0.2),
    leanRad: mv(lean, 'medium', 0.05),
  });
  return {
    schemaVersion: 1,
    summary: {
      schemaVersion: 1,
      rideId,
      startedAt: '2025-10-05T00:40:00.000Z',
      endedAt: '2025-10-05T01:30:00.000Z',
      timezone: 'Asia/Kolkata',
      groupRideId: null,
      bikeId: null,
      device: {
        manufacturer: 'Xiaomi',
        model: '22101320I',
        osName: 'android',
        osVersion: '15',
        appVersion: '0.2.0',
        engineVersion: '0.2.0',
        coreVersion: '0.1.0',
      },
      placement: { dominant: 'BODY', sharesByPlacement: { MOUNTED: 0, BODY: 0.97, BAG: 0, UNKNOWN: 0.03 }, changes: 0 },
      durations: { elapsedS: 3000, movingTimeS: 2800, stoppedTimeS: 200, userPausedS: 0 },
      distanceM: mv(32000, 'medium', 600),
      speed: { maxMps: mv(24, 'high', 0.2), avgMps: mv(10.7, 'medium', 0.3), movingAvgMps: mv(11.4, 'medium', 0.3) },
      elevation: { gainM: mv(120, 'low'), lossM: mv(110, 'low'), minAltM: 880, maxAltM: 960, altRef: 'MSL', source: 'GNSS' },
      lean: { method: 'KINEMATIC', maxLeftRad: mv(0.48, 'medium', 0.05), maxRightRad: mv(0.52, 'medium', 0.05), p95LeftRad: 0.44, p95RightRad: 0.47 },
      accel: {
        maxBrakingMps2: mv(4.1, 'medium', 0.3),
        maxAccelMps2: mv(2.6, 'medium', 0.3),
        maxLatAccelMps2: mv(5, 'medium', 0.4),
        brakingEventCount: 18,
        hardBrakingEventCount: 1,
      },
      corners: { count: 2, leftCount: 1, rightCount: 1 },
      styleProfileRef: { scope: 'RIDE', rideId },
      route: {
        polyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
        pointCount: 3,
        bbox: { minLat: 12.97, minLon: 77.59, maxLat: 12.99, maxLon: 77.61 },
        start: { lat: 12.97, lon: 77.59 },
        end: { lat: 12.99, lon: 77.61 },
      },
      dataQuality: {
        overallConfidence: 'medium',
        accelRateHz: 199.8,
        gyroRateHz: 199.7,
        baroAvailable: false,
        gnssGapS: 0,
        gnssGapCount: 0,
        imuGapS: 0,
        serviceRestarts: 0,
        mockLocation: false,
        notes: [],
      },
      events: { crashCandidates: 0, sosSent: false },
      obd: null,
      rawSegments: { count: 2, formatVersion: '1.0' },
      light: {
        method: 'NOAA_SOLAR_ELEVATION',
        confidence: 'high',
        day: { movingTimeS: mv(2400, 'high', 60), distanceM: mv(27400, 'medium', 700) },
        civilTwilight: { movingTimeS: mv(400, 'high', 85), distanceM: mv(4600, 'medium', 1000) },
        night: { movingTimeS: mv(0, 'high', 0), distanceM: mv(0, 'high', 0) },
        unknownMovingTimeS: 0,
        startState: 'DAY',
        transitions: [{ offsetS: 2600, state: 'CIVIL_TWILIGHT' }],
      },
      climbs: { source: 'GNSS', minHeightChangeM: 30, minLengthM: 500, segments: [], truncated: false },
    },
    corners: [0, 1].map((index) => ({
      index,
      direction: index === 0 ? ('LEFT' as const) : ('RIGHT' as const),
      headingChangeRad: index === 0 ? -1.2 : 1.4,
      durationS: 6,
      lengthM: 70,
      entry: point(100 + index * 60, 0.1),
      apex: { ...point(103 + index * 60, 0.45), radiusM: mv(40, 'medium', 5) },
      exit: point(106 + index * 60, 0.12),
      maxLeanRad: mv(0.47, 'medium', 0.05),
      minSpeedMps: mv(11, 'high', 0.2),
      braking: {
        pattern: 'BEFORE_TURN_IN' as const,
        brakedInCorner: false,
        maxDecelMps2: mv(2.5, 'medium', 0.3),
        decelAtEntryMps2: 0.3,
        brakeReleaseOffsetS: 99 + index * 60,
      },
      exitAccelMps2: mv(1.2, 'medium', 0.3),
      smoothness: { score: 72, leanRateRmsRadps: 0.08, latJerkRmsMps3: 1.1, longJerkRmsMps3: 0.9 },
      confidence: 'medium' as const,
    })),
    style: sampleStyleProfile(rideId),
    extras: {
      leanHistogramLeftS: [600, 300, 120, 40, 10, 0, 0, 0, 0, 0, 0, 0],
      leanHistogramRightS: [620, 310, 130, 45, 12, 1, 0, 0, 0, 0, 0, 0],
      leanHistogramBinDeg: 5,
      brakingEvents: [{ startOffsetS: 95, endOffsetS: 99, peakMps2: 2.5, onsetJerkMps3: 3.2, releaseJerkMps3: 2.1, inCorner: false }],
      accelerationEvents: [{ startOffsetS: 107, endOffsetS: 112, peakMps2: 1.6, onsetJerkMps3: 1.8, releaseJerkMps3: 1.0, inCorner: false }],
      route: [
        { lat: 12.97, lon: 77.59 },
        { lat: 12.98, lon: 77.6 },
        { lat: 12.99, lon: 77.61 },
      ],
      gnssSpeedLagS: 0.32,
      crashRejections: 0,
      cornerTraces: [0, 1].map((index) => sampleCornerTrace(index, 97 + index * 60)),
      cornerTracesTruncated: false,
      analysisNotes: [],
    },
    routeGeoJson: { type: 'LineString', coordinates: [[77.59, 12.97], [77.6, 12.98], [77.61, 12.99]] },
    selfTest: false,
    ...overrides,
  };
}
