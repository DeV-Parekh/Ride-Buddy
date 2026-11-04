import { resolveFlags, FLAG_DEFAULTS, RIDER_TOGGLES, createFeatureFlagService } from '@/data/flags';
import { migrate } from '@/data/migrations';
import type { ClimbSummary, CornerTrace, GradeSegment, LightSummary, SameRoadComparison, SameRoadResult, StoredRideExtras } from '@/engine/types';
import { createTestDb } from '@/test/betterSqliteDb';
import { engineFixture } from '@/test/fixtures';

import { climbsView, CLIMBS_FAILED_TEXT, formatGrade } from './climbs';
import { formatRelTime, ggPaths, ggScale, niceDomain, readoutAt, replayModel, seriesPaths } from './cornerTrace';
import { LIGHT_FAILED_TEXT, LIGHT_SCOPE_NOTE, lightView } from './light';
import { brakingText, cornerMatchView, metricView, METRICS, NOT_COMPARABLE_TEXT, orderRuns, sameRoadHeadline, sameRoadView } from './sameRoad';

const RANKING_WORDS = /rank|leaderboard|percentile|fastest|slowest|best run|beat|personal best|record/i;
const mv = (value: number | null, confidence: 'high' | 'medium' | 'low' | null, sd: number | null = null) => ({ value, confidence, sd });

function base() {
  return engineFixture().rideResult;
}

const extras = (e: Partial<StoredRideExtras> = {}): StoredRideExtras => {
  const { cornerTraces: _t, ...rest } = base().extras;
  return { ...rest, ...e };
};

describe('day / twilight / night (A8)', () => {
  const light: LightSummary = {
    method: 'NOAA_SOLAR_ELEVATION',
    confidence: 'high',
    day: { movingTimeS: mv(8100, 'high', 60), distanceM: mv(146200, 'high', 760) },
    civilTwilight: { movingTimeS: mv(1320, 'high', 84.9), distanceM: mv(23300, 'high', 1400) },
    night: { movingTimeS: mv(780, 'medium', 60), distanceM: mv(12840, 'low', 1010) },
    unknownMovingTimeS: 0,
    startState: 'DAY',
    transitions: [
      { offsetS: 9810.4, state: 'CIVIL_TWILIGHT' },
      { offsetS: 11200.9, state: 'NIGHT' },
    ],
  };

  it('formats time and distance per unit setting with ± and confidence', () => {
    const s = { ...base().summary, light };
    const v = lightView(s, extras(), 'metric');
    if (v.kind !== 'ok') throw new Error(v.kind);
    expect(v.rows.map((r) => r.label)).toEqual(['Daylight', 'Civil twilight', 'Night']);
    expect(v.rows[0]?.time.text).toBe('2 h 15 min');
    expect(v.rows[0]?.distance).toMatchObject({ text: '146', unit: 'km', sdText: '± 760 m' });
    expect(v.rows[2]?.time.text).toBe('≈13 min');
    expect(v.rows[2]?.distance).toMatchObject({ muted: true, chip: 'rough estimate' });
    expect(v.rows[0]?.share).toBeCloseTo(8100 / 10200, 5);
    expect(v.notes[0]).toBe('Started in daylight; civil twilight from 2:43:30, night from 3:06:40 into the ride (± about 1 min).');
    expect(v.notes).toContain(LIGHT_SCOPE_NOTE);
    const imp = lightView(s, extras(), 'imperial');
    if (imp.kind !== 'ok') throw new Error(imp.kind);
    expect(imp.rows[0]?.distance.unit).toBe('mi');
    expect(imp.rows[0]?.distance.text).toBe('90.8');
  });

  it('a measured 0 with no transition shows no "± 0 s"; unknown time is reported', () => {
    const v = lightView({ ...base().summary, light: { ...light, night: { movingTimeS: mv(0, 'high', 0), distanceM: mv(0, 'high', 0) }, unknownMovingTimeS: 125 } }, extras(), 'metric');
    if (v.kind !== 'ok') throw new Error(v.kind);
    expect(v.rows[2]?.time).toMatchObject({ text: '0 s', sdText: null, confidence: 'high' });
    expect(v.notes.join(' ')).toMatch(/2 min of moving time could not be placed/);
  });

  it('null → "—" reason; absent → re-analyse; failed analysis → "wasn’t available", never empty rows', () => {
    const s = base().summary;
    expect(lightView({ ...s, light: null }, extras(), 'metric')).toEqual({ kind: 'unavailable', text: 'Not available: no GPS position or GPS time.' });
    const noGps = { ...s, light: null, dataQuality: { ...s.dataQuality, notes: ['NO_GNSS' as const] } };
    expect(lightView(noGps, extras(), 'metric')).toMatchObject({ kind: 'unavailable', text: expect.stringMatching(/no GPS fix/) });
    const old = { ...s };
    delete old.light;
    expect(lightView(old, extras(), 'metric')).toMatchObject({ kind: 'unavailable', text: expect.stringMatching(/Re-analyse/) });
    expect(lightView({ ...s, light }, extras({ analysisNotes: ['LIGHT_FAILED'] }), 'metric')).toEqual({ kind: 'failed', text: LIGHT_FAILED_TEXT });
  });
});

describe('climbs (A7)', () => {
  const seg = (over: Partial<GradeSegment> = {}): GradeSegment => ({
    kind: 'CLIMB',
    start: { offsetS: 2210.5, lat: 13.37, lon: 77.68, altM: 905.2 },
    end: { offsetS: 2790.1, lat: 13.36, lon: 77.69, altM: 1401.8 },
    lengthM: mv(7420, 'medium', 160),
    heightChangeM: mv(496.6, 'medium', 50.2),
    meanGradeRatio: mv(0.0669, 'medium', 0.0071),
    maxGradeRatio: mv(0.0912, 'low', 0.0162),
    maxGradeWindowM: 500,
    maxGradeStartOffsetS: 2561,
    confidence: 'medium',
    ...over,
  });
  const climbs = (segments: GradeSegment[], over: Partial<ClimbSummary> = {}): ClimbSummary => ({
    source: 'GNSS',
    minHeightChangeM: 30,
    minLengthM: 500,
    segments,
    truncated: false,
    ...over,
  });

  it('lists climbs and descents with length, signed height, grade ± and confidence; GNSS says "no barometer"', () => {
    const s = {
      ...base().summary,
      climbs: climbs([
        seg(),
        seg({ kind: 'DESCENT', heightChangeM: mv(-152, 'low', 30), meanGradeRatio: mv(-0.08, 'low', 0.02), maxGradeRatio: mv(null, null), confidence: 'low' }),
      ]),
    };
    const v = climbsView(s, extras(), 'metric');
    if (v.kind !== 'ok') throw new Error(v.kind);
    expect(v.items.map((i) => i.title)).toEqual(['Climb 1', 'Descent 1']);
    const [c, d] = v.items;
    expect(c?.length).toMatchObject({ text: '≈7.4', unit: 'km', sdText: '± 160 m' });
    expect(c?.height).toMatchObject({ text: '≈+497', unit: 'm', sdText: '± 50 m' });
    expect(c?.meanGrade).toMatchObject({ text: '≈6.7', unit: '%', sdText: '± 0.7 %-pts' });
    expect(c?.maxGrade).toMatchObject({ text: '9.1', muted: true, chip: 'rough estimate' });
    expect(c?.maxGradeLabel).toBe('Steepest 500 m');
    expect(c?.when).toBe('from 36:50 to 46:30 into the ride');
    expect(d?.height.text).toBe('−152');
    expect(d?.meanGrade.text).toBe('−8.0');
    expect(d?.maxGrade).toMatchObject({ text: '—', chip: 'too short to tell', confidence: null });
    expect(v.sourceNote).toMatch(/no barometer/);
    expect(v.sourceNote).toMatch(/never high confidence/);
    expect(v.emptyText).toBeNull();
    const imp = climbsView(s, extras(), 'imperial');
    if (imp.kind !== 'ok') throw new Error(imp.kind);
    expect(imp.items[0]?.height).toMatchObject({ text: '≈+1,629', unit: 'ft' });
    expect(imp.sourceNote).toMatch(/98 ft of height over at least 0.3 mi/);
  });

  it('barometer climbs do not claim "no barometer"; empty and truncated lists are explained', () => {
    const baro = climbsView({ ...base().summary, climbs: climbs([], { source: 'BARO', minHeightChangeM: 20, minLengthM: 300 }) }, extras(), 'metric');
    if (baro.kind !== 'ok') throw new Error(baro.kind);
    expect(baro.sourceNote).not.toMatch(/no barometer/);
    expect(baro.emptyText).toBe('No sustained climbs or descents on this ride.');
    const many = climbsView({ ...base().summary, climbs: climbs([seg()], { truncated: true }) }, extras(), 'metric');
    expect(many.kind === 'ok' && many.truncatedNote).toMatch(/largest/);
    expect(formatGrade(-0.0004)).toEqual({ value: '0.0', unit: '%' });
  });

  it('null, absent and failed', () => {
    const s = base().summary;
    expect(climbsView({ ...s, climbs: null }, extras(), 'metric')).toEqual({ kind: 'unavailable', text: 'Not available: no usable elevation profile.' });
    const old = { ...s };
    delete old.climbs;
    expect(climbsView(old, extras(), 'metric').kind).toBe('unavailable');
    expect(climbsView({ ...s, climbs: climbs([seg()]) }, extras({ analysisNotes: ['CLIMBS_FAILED'] }), 'metric')).toEqual({ kind: 'failed', text: CLIMBS_FAILED_TEXT });
  });
});

describe('corner replay model (A4)', () => {
  const r = base();
  const corner = r.corners[0]!;
  const trace = r.extras.cornerTraces[0]!;

  it('times are relative to entry, the estimated bike lean is labelled, and the peak is "acceleration used"', () => {
    const m = replayModel(trace, corner, { units: 'metric', leanMethod: 'KINEMATIC', bikeLeanMethod: 'ESTIMATED' });
    expect(m.n).toBe(trace.confidence.length);
    expect(m.t0RelS).toBeCloseTo(trace.startOffsetS - corner.entry.offsetS, 6);
    expect(m.t0RelS).toBeCloseTo(-3, 1);
    expect(m.leanLabel).toBe('≈ bike lean (est.)');
    expect(m.leanEstimated).toBe(true);
    expect(m.leanSdText).toBe('± 2°');
    expect(m.effLean.some((v) => v != null)).toBe(true);
    expect(m.speedUnit).toBe('km/h');
    expect(m.speed[0]).toBeCloseTo((trace.speedMps[0] ?? 0) * 3.6, 0);
    expect(m.peak.display).toMatchObject({ text: '≈0.32', unit: 'g', confidence: 'medium' });
    expect(m.peak.display.a11y).toMatch(/^Acceleration used, peak/);
    expect(m.markers.map((k) => k.key)).toEqual(['entry', 'apex', 'exit']);
    expect(m.braking.length).toBe(trace.braking.length);
    const mounted = replayModel(trace, corner, { units: 'imperial', leanMethod: 'ATTITUDE', bikeLeanMethod: 'MEASURED' });
    expect(mounted.leanLabel).toBe('bike lean');
    expect(mounted.speedUnit).toBe('mph');
    const pocketOld = replayModel(trace, corner, { units: 'metric', leanMethod: 'KINEMATIC', bikeLeanMethod: null });
    expect(pocketOld.leanLabel).toBe('effective lean (bike + rider)');
    expect(formatRelTime(-3)).toBe('−3.0 s');
    expect(formatRelTime(0.04)).toBe('0.0 s');
  });

  it('draws low-confidence samples in a separate path and leaves gaps for missing data (never interpolated)', () => {
    const vals = [0, 1, 2, null, 4, 5, 6];
    const conf = ['high', 'high', 'low', 'high', 'high', null, 'medium'] as const;
    const p = seriesPaths(vals, [...conf], 60, 10, [0, 6]);
    // 0→1 solid; 1→2 low; 2→3 gap (null); 3→4 gap (null value at 3); 4→5 gap (no data at 5); 5→6 gap.
    expect(p.solid).toBe('M0 10L10 8.3');
    expect(p.low).toBe('M10 8.3L20 6.7');
    const all = seriesPaths([1, 2, 3], ['high', 'high', 'high'], 20, 10, [0, 4]);
    expect(all).toEqual({ solid: 'M0 7.5L10 5L20 2.5', low: '' });
    const gg = ggPaths([0, 0.5], [0, -0.5], ['high', 'high'], 100, 1);
    expect(gg.solid).toBe('M50 50L75 75'); // braking moves the trace down, right turn to the right
    expect(ggScale([0.1, 0.42], [0, -0.3])).toBe(0.75);
    expect(ggScale([null], [null])).toBe(0.5);
    expect(niceDomain([[null]], { minSpan: 10, floorZero: true })).toEqual([0, 10]);
    const [lo, hi] = niceDomain([[-0.2, 0.3]], { minSpan: 0.4, symmetric: true });
    expect(lo).toBeCloseTo(-0.33, 2);
    expect(hi).toBeCloseTo(0.33, 2);
  });

  it('the readout says "—" and "no data" for a sample without data, ≈ for medium', () => {
    const t: CornerTrace = { ...trace, confidence: `-${trace.confidence.slice(1)}` };
    const m = replayModel(t, corner, { units: 'metric', leanMethod: 'KINEMATIC', bikeLeanMethod: 'ESTIMATED' });
    const r0 = readoutAt(m, 0);
    expect(r0.confidence).toBe('no data at this moment');
    expect(r0.cells.every((c) => c.text === '—')).toBe(true);
    const r1 = readoutAt(m, 30);
    expect(r1.time).toBe('0.0 s from entry');
    expect(r1.cells[0]?.text).toMatch(/^≈\d+ km\/h$/);
    expect(r1.cells.map((c) => c.label)).toEqual(['Speed', '≈ bike lean (est.)', 'effective lean', 'Long g', 'Lat g']);
    expect(readoutAt(m, 9999).time).toMatch(/from entry$/);
  });
});

describe('same road (A3)', () => {
  const cmp = (change: SameRoadComparison['change'], over: Partial<SameRoadComparison> = {}): SameRoadComparison => ({
    current: mv(13.1, 'high', 0.2),
    previous: mv(16.2, 'high', 0.2),
    delta: change === 'NOT_COMPARABLE' ? null : -3.1,
    deltaSd: change === 'NOT_COMPARABLE' ? null : 0.2828,
    change,
    ...over,
  });
  const entry = METRICS.find((m) => m.key === 'entrySpeedMps')!;

  it('names a change only where core flagged it; NOT_COMPARABLE is "can’t compare", never "no change"', () => {
    const lower = metricView(entry, cmp('LOWER'), 'metric');
    expect(lower).toMatchObject({ status: 'lower', word: 'lower', deltaText: 'by 11 km/h (± 1 km/h)' });
    expect(lower.current.text).toBe('47');
    const none = metricView(entry, cmp('NO_CLEAR_CHANGE'), 'metric');
    expect(none).toMatchObject({ word: 'no clear change', deltaText: null });
    const nc = metricView(entry, cmp('NOT_COMPARABLE', { previous: mv(null, null) }), 'metric');
    expect(nc).toMatchObject({ status: 'cant_compare', word: NOT_COMPARABLE_TEXT, deltaText: null });
    expect(nc.word).not.toMatch(/no change|no clear change|same/i);
    expect(nc.previous).toMatchObject({ text: '—', chip: 'not measured' });
    // Even with a delta present, an unflagged change never shows one.
    expect(metricView(entry, cmp('NO_CLEAR_CHANGE'), 'imperial').deltaText).toBeNull();
    expect(metricView(entry, cmp('HIGHER', { delta: 3.1 }), 'imperial').deltaText).toBe('by 7 mph (± 1 mph)');
  });

  it('the engine fixture: every metric of every corner gets a status word, with no ranking words or times', () => {
    const { sameRoad } = engineFixture();
    // Inject one flagged change, so the test does not depend on what the (regenerated) fixture happens to flag.
    const c3x = sameRoad.runs[0]!.corners.find((c) => c.cornerIndex === 3)!;
    c3x.apexSpeedMps = { ...c3x.apexSpeedMps, delta: -2.03, deltaSd: 0.38, change: 'LOWER' };
    const v = sameRoadView(sameRoad, 'Asia/Kolkata', 'metric');
    expect(v.headline).toBe('Same road as 1 earlier ride');
    expect(v.runs[0]?.title).toBe('Earlier run · 5 Oct 2025');
    expect(v.runs[0]?.corners).toHaveLength(9);
    const words = new Set(v.runs.flatMap((r) => r.corners.flatMap((c) => c.all.map((m) => m.word))));
    for (const w of words) expect(['higher', 'lower', 'no clear change', NOT_COMPARABLE_TEXT]).toContain(w);
    const c3 = v.runs[0]?.corners.find((c) => c.cornerIndex === 3);
    expect(c3?.flagged.map((m) => m.key)).toContain('apexSpeedMps');
    const text = JSON.stringify(v);
    expect(text).not.toMatch(RANKING_WORDS);
    expect(text).not.toMatch(/\d+:\d\d/); // no clock times anywhere
  });

  it('orders earlier runs newest first by date (unknown dates last), corners in this ride’s order', () => {
    const run = (id: string, at: string | null) => ({ previousRideId: id, previousStartedAt: at, stretches: [], matchedLengthM: 2000, corners: [], changedCornerCount: 0 });
    expect(orderRuns([run('a', '2026-01-01T00:00:00Z'), run('b', null), run('c', '2026-03-01T00:00:00Z')]).map((r) => r.previousRideId)).toEqual(['c', 'a', 'b']);
    const { sameRoad } = engineFixture();
    const reversed: SameRoadResult = { ...sameRoad, runs: sameRoad.runs.map((r) => ({ ...r, corners: [...r.corners].reverse() })) };
    expect(sameRoadView(reversed, null, 'metric').runs[0]?.corners.map((c) => c.cornerIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(sameRoadHeadline(null)).toBeNull();
    expect(sameRoadHeadline({ ...sameRoad, runs: [] })).toBeNull();
  });

  it('braking changes need core’s flag; bike lean is left out when neither run has it', () => {
    expect(brakingText({ current: 'TRAIL_BRAKING', previous: 'BEFORE_TURN_IN', currentBrakedInCorner: true, previousBrakedInCorner: false, changed: true })).toEqual({
      text: 'Braking changed: trail braking (earlier run: before turn-in)',
      changed: true,
    });
    expect(brakingText({ current: 'TRAIL_BRAKING', previous: 'NONE', currentBrakedInCorner: true, previousBrakedInCorner: false, changed: false }).text).toMatch(/too low to call it a change/);
    const c = engineFixture().sameRoad.runs[0]!.corners[0]!;
    const noBike = { ...c, maxBikeLeanRad: cmp('NOT_COMPARABLE', { current: mv(null, null), previous: mv(null, null) }) };
    expect(cornerMatchView(noBike, 'metric').all.map((m) => m.key)).not.toContain('maxBikeLeanRad');
    expect(cornerMatchView(c, 'metric').all.map((m) => m.key)).toContain('maxBikeLeanRad');
  });
});

describe('v1.9 flags', () => {
  it('internal APK defaults: daylight, climbs and replay on; same road off', () => {
    expect(FLAG_DEFAULTS).toMatchObject({ daylight_stats: true, climbs: true, corner_replay: true, matched_runs: false });
    expect(RIDER_TOGGLES).toEqual(['daylight_stats', 'climbs', 'corner_replay', 'matched_runs', 'braking_drills', 'break_reminder', 'voice_prompts']);
  });

  it('the rider can switch them without developer mode (obd is an experimental toggle since 2026-11-04)', async () => {
    const rows = [
      { key: 'matched_runs', enabled: 1, source: 'local_override' as const },
      { key: 'obd_bike_health', enabled: 1, source: 'local_override' as const },
    ];
    const states = resolveFlags(rows, false);
    expect(states.find((f) => f.key === 'matched_runs')).toMatchObject({ enabled: true, source: 'local_override' });
    expect(states.find((f) => f.key === 'obd_bike_health')).toMatchObject({ enabled: true, source: 'local_override' });

    const db = createTestDb();
    await migrate(db);
    const flags = createFeatureFlagService(db);
    await flags.load(false);
    expect(flags.isOn('matched_runs')).toBe(false);
    await flags.setLocalOverride('matched_runs', true);
    await flags.setLocalOverride('corner_replay', false);
    await flags.load(false); // survives a reload (app restart)
    expect(flags.isOn('matched_runs')).toBe(true);
    expect(flags.isOn('corner_replay')).toBe(false);
    await flags.setLocalOverride('corner_replay', null);
    expect(flags.isOn('corner_replay')).toBe(true);
    db.close();
  });
});
