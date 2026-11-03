import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(__dirname, '../../../../..');

type Json = Record<string, unknown>;

/** The engine-written RideResult fixture (simulated 4-min pocket ride, core 0.3.0). */
export function engineFixtureResult(): Json {
  const fx = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'app/modules/ride-engine/src/__tests__/fixtures/engine-payloads.json'), 'utf8'),
  ) as { rideResult: Json };
  return fx.rideResult;
}

/**
 * A RideResult the size of a long ride, built from the engine fixture: [corners] corners (copies of the fixture's,
 * re-indexed) and corner traces holding [traceSamples] samples in all (CONTRACTS §5.5 budget: 40,000), a 2,000-point
 * route and the braking/acceleration event counts of the CONTRACTS §5.1 example 3 h ride.
 */
export function largeRideResult(corners = 480, traceSamples = 40_000): Json {
  const base = engineFixtureResult();
  const baseCorners = base.corners as Json[];
  const extras = base.extras as Json;
  const baseTraces = extras.cornerTraces as Json[];
  const perCorner = Math.floor(traceSamples / corners);
  const pick = <T>(arr: T[], n: number): T[] => Array.from({ length: n }, (_, i) => arr[i % arr.length] as T);

  const outCorners = pick(baseCorners, corners).map((c, i) => ({ ...c, index: i }));
  const outTraces = Array.from({ length: corners }, (_, i) => {
    const t = baseTraces[i % baseTraces.length] as Json;
    const n = perCorner + (i < traceSamples - perCorner * corners ? 1 : 0);
    const ch = (k: string) => pick(t[k] as (number | null)[], n);
    const conf = (t.confidence as string).repeat(Math.ceil(n / (t.confidence as string).length)).slice(0, n);
    return {
      ...t,
      cornerIndex: i,
      speedMps: ch('speedMps'),
      leanRad: ch('leanRad'),
      bikeLeanRad: ch('bikeLeanRad'),
      longAccelMps2: ch('longAccelMps2'),
      latAccelMps2: ch('latAccelMps2'),
      confidence: conf,
    };
  });
  const route = Array.from({ length: 2000 }, (_, i) => ({ lat: 12.97 + i * 1e-4, lon: 77.59 + i * 1e-4 }));
  const ev = (extras.brakingEvents as Json[]).length > 0 ? (extras.brakingEvents as Json[]) : [{ startOffsetS: 1, endOffsetS: 2, peakMps2: 2, onsetJerkMps3: 3, releaseJerkMps3: 2, inCorner: false }];
  const summary = base.summary as Json;
  return {
    ...base,
    summary: { ...summary, corners: { count: corners, leftCount: corners / 2, rightCount: corners / 2 } },
    corners: outCorners,
    extras: {
      ...extras,
      route,
      brakingEvents: pick(ev, 214),
      accelerationEvents: pick(ev, 260),
      cornerTraces: outTraces,
    },
    routeGeoJson: { type: 'LineString', coordinates: route.map((p) => [p.lon, p.lat]) },
  };
}
