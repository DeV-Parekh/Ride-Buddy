/**
 * Core 0.3.0 / contracts v1.9 through the engine wrapper: `summary.light`, `summary.climbs`, `extras.cornerTraces`
 * (+ `cornerTracesTruncated`, `analysisNotes`) survive parsing, older results still parse, and `compareSameRoad`.
 */
import {
  cornerTraceSchema,
  createRideEngine,
  FakeRideEngineNative,
  isEngineError,
  rideResultSchema,
  sameRoadResultSchema,
  sampleCornerTrace,
  sampleRideResult,
  unavailableRideEngine,
} from '..';
import { engineFixtureResult, largeRideResult } from './largeResult';
import fs from 'node:fs';
import path from 'node:path';

const fixturePath = path.resolve(__dirname, 'fixtures/engine-payloads.json');

type Json = Record<string, unknown>;

describe('v1.9 ride result fields', () => {
  it('keep light, climbs and corner traces from the engine-written result', () => {
    const r = rideResultSchema.parse(engineFixtureResult());
    expect(r.summary.light?.method).toBe('NOAA_SOLAR_ELEVATION');
    expect(r.summary.light?.day.movingTimeS.value).toBeGreaterThan(0);
    expect(r.summary.climbs?.source).toBe('GNSS');
    expect(r.extras.cornerTraces.length).toBe(r.corners.length);
    const t = r.extras.cornerTraces[0]!;
    expect(t.speedMps.length).toBe(t.confidence.length);
    expect(t.peakCombinedAccelMps2.value).toBeGreaterThan(0);
    expect(r.extras.cornerTracesTruncated).toBe(false);
    expect(r.extras.analysisNotes).toEqual([]);
  });

  it('parse a stored result from an older core that has none of the v1.9 keys', () => {
    const base = sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000003') as unknown as Json;
    const { light: _l, climbs: _c, ...summary } = base.summary as Json;
    const { cornerTraces: _t, cornerTracesTruncated: _tt, analysisNotes: _n, ...extras } = base.extras as Json;
    const r = rideResultSchema.parse({ ...base, summary, extras });
    expect(r.summary.light).toBeUndefined();
    expect(r.summary.climbs).toBeUndefined();
    expect(r.extras.cornerTraces).toEqual([]);
    expect(r.extras.cornerTracesTruncated).toBe(false);
    expect(r.extras.analysisNotes).toEqual([]);
    // A core that could not compute them writes null.
    const withNulls = rideResultSchema.parse({ ...base, summary: { ...summary, light: null, climbs: null } });
    expect(withNulls.summary.light).toBeNull();
  });

  it('drop an analysis note a newer core added instead of rejecting the ride, and keep known ones', () => {
    const base = sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000004') as unknown as Json;
    const extras = { ...(base.extras as Json), analysisNotes: ['CLIMBS_FAILED', 'SOMETHING_NEW_FAILED'] };
    expect(rideResultSchema.parse({ ...base, extras }).extras.analysisNotes).toEqual(['CLIMBS_FAILED']);
    // dataQuality.notes stays a closed set (core never puts the v1.9 notes there).
    const summary = { ...(base.summary as Json), dataQuality: { ...((base.summary as Json).dataQuality as Json), notes: ['CLIMBS_FAILED'] } };
    expect(rideResultSchema.safeParse({ ...base, summary }).success).toBe(false);
  });

  it('validate every trace sample although channels use the fast check', () => {
    const good = sampleCornerTrace(0, 10);
    expect(cornerTraceSchema.safeParse(good).success).toBe(true);
    expect(cornerTraceSchema.safeParse({ ...good, speedMps: [...good.speedMps.slice(0, -1), 'x'] }).success).toBe(false);
    expect(cornerTraceSchema.safeParse({ ...good, leanRad: { 0: 1 } }).success).toBe(false);
    expect(cornerTraceSchema.safeParse({ ...good, latAccelMps2: good.latAccelMps2.slice(1) }).success).toBe(false);
    expect(cornerTraceSchema.safeParse({ ...good, confidence: 'h'.repeat(good.speedMps.length - 1) + 'x' }).success).toBe(false);
    expect(cornerTraceSchema.safeParse({ ...good, sampleIntervalS: 0 }).success).toBe(false);
    expect(cornerTraceSchema.safeParse({ ...good, peakCombinedAccelMps2: { value: 1, confidence: null, sd: null } }).success).toBe(false);
  });
});

describe('stop-path cost of a long ride (audit-app P8)', () => {
  function median(fn: () => unknown, n = 7): number {
    fn();
    const ts: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      fn();
      ts.push(performance.now() - t0);
    }
    return ts.sort((a, b) => a - b)[Math.floor(n / 2)]!;
  }

  it('validates a 3 h-size result with the full trace budget at about the cost of parsing its traces', async () => {
    const big = largeRideResult(480, 40_000);
    const json = JSON.stringify(big);
    const tracesJson = JSON.stringify((big.extras as Json).cornerTraces);
    const traces = JSON.parse(tracesJson) as unknown[];
    const parseTraces = median(() => JSON.parse(tracesJson));
    const validateTraces = median(() => cornerTraceSchema.array().parse(traces));

    const native = new FakeRideEngineNative();
    native.stopRide = () => Promise.resolve(json);
    const engine = createRideEngine(native, { validation: 'strict' });
    const stops: number[] = [];
    for (let i = 0; i < 7; i++) {
      const t0 = performance.now();
      const r = await engine.stopRide();
      stops.push(performance.now() - t0);
      expect(r.extras.cornerTraces.length).toBe(480);
    }
    stops.sort((a, b) => a - b);
    // docs/research/engine.md §13.1: alone on Node 22, stopRide 54–75 ms (2.19 MB), trace validation 7 ms vs 182 ms
    // with per-element zod arrays. Relative bound (machine load scales both sides), plus a loose absolute guard.
    console.log(
      `stopRide 3 h result ${(json.length / 1e6).toFixed(2)} MB: median ${stops[3]!.toFixed(1)} ms; ` +
        `traces ${(tracesJson.length / 1e6).toFixed(2)} MB parse ${parseTraces.toFixed(1)} ms, validate ${validateTraces.toFixed(1)} ms`,
    );
    expect(validateTraces).toBeLessThan(3 * parseTraces + 5);
    expect(stops[3]!).toBeLessThan(1000);
  });
});

describe('compareSameRoad', () => {
  const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as { sameRoad: unknown };

  it('the schema accepts the reply the Kotlin engine produced for two runs of one road', () => {
    const r = sameRoadResultSchema.parse(fx.sameRoad);
    expect(r.runs.length).toBe(1);
    const c = r.runs[0]!.corners[0]!;
    expect(['HIGHER', 'LOWER', 'NO_CLEAR_CHANGE', 'NOT_COMPARABLE']).toContain(c.entrySpeedMps.change);
    expect(r.runs[0]!.matchedLengthM).toBeGreaterThan(2000);
  });

  it('sends only summary and corners (strings verbatim) and parses the reply', async () => {
    const native = new FakeRideEngineNative();
    native.sameRoadFor = () => fx.sameRoad;
    const engine = createRideEngine(native, { validation: 'strict' });
    const current = sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000010');
    const stored = `{"summary":${JSON.stringify(sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000011').summary)},"corners":[]}`;
    const r = await engine.compareSameRoad(current, [stored, sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000012')]);
    expect(r.runs.length).toBe(1);
    const [currentJson, previousJsons] = native.calls.at(-1)!.args as [string, string[]];
    expect(Object.keys(JSON.parse(currentJson) as Json).sort()).toEqual(['corners', 'summary']);
    expect(previousJsons[0]).toBe(stored);
    expect(Object.keys(JSON.parse(previousJsons[1]!) as Json).sort()).toEqual(['corners', 'summary']);
  });

  it('rejects INVALID_ARGUMENT for a current ride that is not a ride, and is unsupported without the engine', async () => {
    const engine = createRideEngine(new FakeRideEngineNative(), { validation: 'strict' });
    const err = await engine.compareSameRoad('{"corners":[]}', []).catch((e: unknown) => e);
    expect(isEngineError(err) && err.code).toBe('INVALID_ARGUMENT');
    const none = await unavailableRideEngine().compareSameRoad('{}', []).catch((e: unknown) => e);
    expect(isEngineError(none) && none.code).toBe('UNSUPPORTED_PLATFORM');
  });

  it('rejects a reply that breaks §5.6 in strict mode', async () => {
    const native = new FakeRideEngineNative();
    native.sameRoadFor = () => ({ schemaVersion: 1, rideId: 'x', comparedRideCount: 1, runs: [{ previousRideId: 'y' }] });
    const engine = createRideEngine(native, { validation: 'strict' });
    const err = await engine.compareSameRoad(sampleRideResult('01928f3e-7c1a-7b4e-9a2d-000000000013'), []).catch((e: unknown) => e);
    expect(isEngineError(err) && err.code).toBe('INTERNAL');
  });
});
