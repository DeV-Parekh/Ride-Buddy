import fs from 'node:fs';
import path from 'node:path';

import {
  liveMetricsSchema,
  measuredValueSchema,
  rideResultSchema,
  ridingStyleProfileSchema,
  sampleLiveMetrics,
  sampleRideResult,
  sampleStyleProfile,
  submitRidePayloadSchema,
} from '..';

const repoRoot = path.resolve(__dirname, '../../../../..');

function readJson(rel: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
}

interface CoreFixture {
  rides: { name: string; payload: unknown }[];
  rollingProfiles: unknown[];
}

describe('contract schemas', () => {
  it('accept every ride and rolling profile core produced for the database fixture', () => {
    const fx = readJson('docs/fixtures/core-payloads.v1.json') as CoreFixture;
    expect(fx.rides.length).toBeGreaterThan(0);
    for (const ride of fx.rides) {
      const r = submitRidePayloadSchema.safeParse(ride.payload);
      if (!r.success) throw new Error(`${ride.name}: ${JSON.stringify(r.error.issues.slice(0, 3))}`);
    }
    for (const p of fx.rollingProfiles) {
      expect(ridingStyleProfileSchema.safeParse(p).success).toBe(true);
    }
  });

  it('accept the engine RideResult envelope and LiveMetrics written by the Kotlin engine', () => {
    const fx = readJson('app/modules/ride-engine/src/__tests__/fixtures/engine-payloads.json') as {
      rideResult: unknown;
      liveMetrics: unknown;
    };
    const result = rideResultSchema.parse(fx.rideResult);
    expect(result.summary.rideId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.corners.length).toBe(result.summary.corners.count);
    expect(result.selfTest).toBe(false);
    expect(result.routeGeoJson?.type).toBe('LineString');
    const live = liveMetricsSchema.parse(fx.liveMetrics);
    expect(live.schemaVersion).toBe(1);
  });

  it('accept the sample payloads shipped for tests', () => {
    expect(rideResultSchema.safeParse(sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000001')).success).toBe(true);
    expect(liveMetricsSchema.safeParse(sampleLiveMetrics('01928f3e-7c1a-7b4e-9a2d-000000000001')).success).toBe(true);
    expect(ridingStyleProfileSchema.safeParse(sampleStyleProfile(null, 'ROLLING_30D')).success).toBe(true);
  });

  it('enforce the MeasuredValue rule (value null ⇔ confidence null, sd ≥ 0)', () => {
    expect(measuredValueSchema.safeParse({ value: 1, confidence: 'high', sd: 0.1 }).success).toBe(true);
    expect(measuredValueSchema.safeParse({ value: null, confidence: null, sd: null }).success).toBe(true);
    expect(measuredValueSchema.safeParse({ value: 1, confidence: null, sd: null }).success).toBe(false);
    expect(measuredValueSchema.safeParse({ value: null, confidence: 'low', sd: null }).success).toBe(false);
    expect(measuredValueSchema.safeParse({ value: 1, confidence: 'high', sd: -1 }).success).toBe(false);
  });

  it('default selfTest to false for results written before the field existed', () => {
    const { selfTest: _omit, ...legacy } = sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000002');
    expect(rideResultSchema.parse(legacy).selfTest).toBe(false);
  });
});
