import fs from 'node:fs';
import path from 'node:path';

import type { Corner, RideExtras, RideResult, RideSummary, RidingStyleProfile, RouteGeoJson, SameRoadResult } from '@/engine/types';

/** `docs/fixtures/core-payloads.v1.json`: real core output (CONTRACTS v1.6), shared by core, DB and app tests. */
interface FixtureFile {
  coreVersion: string;
  rides: { name: string; about: string; payload: { summary: RideSummary; corners: Corner[]; style: RidingStyleProfile; routeGeoJson: RouteGeoJson | null } }[];
  rollingProfiles: RidingStyleProfile[];
}

export const FIXTURE_PATH = path.resolve(__dirname, '../../../docs/fixtures/core-payloads.v1.json');

let cache: FixtureFile | null = null;

export function loadFixture(): FixtureFile {
  cache ??= JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as FixtureFile;
  return cache;
}

export type FixtureRideName = 'pocket-twisty' | 'mounted-twisty' | 'short-no-corners' | 'no-gnss';

/** Extras derived from the payload (the fixture has no `extras`), shaped like core's `RideExtras`. */
function extrasFor(p: FixtureFile['rides'][number]['payload']): RideExtras {
  const route = (p.routeGeoJson?.coordinates ?? []).map(([lon, lat]) => ({ lat, lon }));
  return {
    leanHistogramLeftS: [30, 12, 8, 4, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    leanHistogramRightS: [28, 14, 9, 5, 3, 1, 0.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    leanHistogramBinDeg: 5,
    brakingEvents: p.corners.slice(0, 5).map((c) => ({
      startOffsetS: c.entry.offsetS - 3,
      endOffsetS: c.entry.offsetS - 1,
      peakMps2: 3.2,
      onsetJerkMps3: 4.1,
      releaseJerkMps3: 3.5,
      inCorner: c.braking.brakedInCorner,
    })),
    accelerationEvents: p.corners.slice(0, 3).map((c) => ({
      startOffsetS: c.exit.offsetS,
      endOffsetS: c.exit.offsetS + 3,
      peakMps2: 2.1,
      onsetJerkMps3: 2.4,
      releaseJerkMps3: null,
      inCorner: false,
    })),
    route,
    gnssSpeedLagS: 0.3,
    crashRejections: 0,
    cornerTraces: [],
    cornerTracesTruncated: false,
    analysisNotes: [],
  };
}

/** A complete engine `RideResult` envelope for a fixture ride; deep-copied, so tests may mutate it. */
export function fixtureRideResult(name: FixtureRideName): RideResult {
  const ride = loadFixture().rides.find((r) => r.name === name);
  if (!ride) throw new Error(`fixture ride ${name} not found`);
  const p = JSON.parse(JSON.stringify(ride.payload)) as typeof ride.payload;
  return { schemaVersion: 1, summary: p.summary, corners: p.corners, style: p.style, extras: extrasFor(p), routeGeoJson: p.routeGeoJson };
}

/** The same ride under another id and start time (for history/stats tests). */
export function withIdAndStart(r: RideResult, rideId: string, startedAt: string): RideResult {
  const copy = JSON.parse(JSON.stringify(r)) as RideResult;
  const dur = new Date(copy.summary.endedAt).getTime() - new Date(copy.summary.startedAt).getTime();
  copy.summary.rideId = rideId;
  copy.summary.startedAt = startedAt;
  copy.summary.endedAt = new Date(new Date(startedAt).getTime() + dur).toISOString();
  copy.summary.styleProfileRef.rideId = rideId;
  copy.style.rideId = rideId;
  return copy;
}

export function fixtureRolling(scope: 'ROLLING_30D' | 'ALL_TIME'): RidingStyleProfile {
  const p = loadFixture().rollingProfiles.find((x) => x.scope === scope);
  if (!p) throw new Error(`rolling ${scope} not in fixture`);
  return JSON.parse(JSON.stringify(p)) as RidingStyleProfile;
}

/**
 * The engine package's fixture (`modules/ride-engine/src/__tests__/fixtures/engine-payloads.json`, core 0.3.0 output
 * through the engine): a v1.9 `RideResult` with light, climbs and 9 corner traces, and a `compareSameRoad` reply for
 * two simulated runs of one road. Read-only here; the engine team regenerates it.
 */
export const ENGINE_FIXTURE_PATH = path.resolve(__dirname, '../../modules/ride-engine/src/__tests__/fixtures/engine-payloads.json');

interface EngineFixtureFile {
  rideResult: RideResult & { selfTest?: boolean };
  sameRoad: SameRoadResult;
}

let engineCache: EngineFixtureFile | null = null;

/** Deep copies, so tests may mutate them. */
export function engineFixture(): { rideResult: RideResult; sameRoad: SameRoadResult } {
  engineCache ??= JSON.parse(fs.readFileSync(ENGINE_FIXTURE_PATH, 'utf8')) as EngineFixtureFile;
  const copy = JSON.parse(JSON.stringify(engineCache)) as EngineFixtureFile;
  delete copy.rideResult.selfTest;
  return { rideResult: copy.rideResult, sameRoad: copy.sameRoad };
}
