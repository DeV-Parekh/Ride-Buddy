import fs from 'node:fs';
import path from 'node:path';

import type { InsightKey, RidingStyleProfile, WarningEvent } from '@/engine/types';
import { fixtureRideResult, fixtureRolling, loadFixture } from '@/test/fixtures';

import { guideFor, shouldResurfaceGuide, stepDone } from './batteryGuide';
import { applyWarning, cornerMaxLean, dataQualityView, NOTE_TEXT, noteText, rideLeanView } from './dataQuality';
import { INSIGHT_COPY, insightViews } from './insights';
import { gnssWord, LEAN_MIN_SPEED_MPS, leanWaitingText, liveLayout, liveLeanNote, liveLeanView, shouldKeepAwake, sunlightActive } from './live';
import { decodePolyline, downsample, encodePolyline } from './polyline';
import { canStart, readinessChecks } from './readiness';
import { rideTitle } from './rideTitle';
import { evaluateSelfTest } from './selfTest';
import { brakingTimingSegments, leanBalanceText, styleTitle } from './style';

const KOTLIN = path.resolve(__dirname, '../../../core/src/commonMain/kotlin/app/ridebuddy/core');

function kotlinEnum(file: string, name: string): string[] {
  const src = fs.readFileSync(path.join(KOTLIN, file), 'utf8');
  const m = new RegExp(`enum class ${name}\\s*\\{([^}]*)\\}`).exec(src);
  if (!m?.[1]) throw new Error(`enum ${name} not found in ${file}`);
  return m[1]
    .split(';')[0]!
    .split(',')
    .map((s) => s.replace(/@SerialName\([^)]*\)/, '').trim())
    .filter((s) => /^[A-Z_a-z]+$/.test(s));
}

describe('copy completeness against core (plan §2.8)', () => {
  it('has app copy for every core InsightKey and nothing else', () => {
    const keys = kotlinEnum('model/StyleProfile.kt', 'InsightKey');
    expect(keys.length).toBeGreaterThanOrEqual(18);
    expect(Object.keys(INSIGHT_COPY).sort()).toEqual([...keys].sort());
  });

  it('has a sentence for every core DataQualityNote', () => {
    const keys = kotlinEnum('model/Enums.kt', 'DataQualityNote');
    expect(Object.keys(NOTE_TEXT).sort()).toEqual([...keys].sort());
    expect(noteText('SOMETHING_NEW')).toBe('Data note: something new.');
  });

  it('never mentions speed in insight copy', () => {
    for (const [key, copy] of Object.entries(INSIGHT_COPY)) {
      const text = `${copy.title} ${copy.body({ share: 0.4, count: 3, onsetOffsetS: 8400, brakingSmoothness: 6 })}`;
      if (/speed|km\/h|fast|quick/i.test(text)) throw new Error(`${key} mentions speed: ${text}`);
    }
  });
});

describe('fixture rides render through the presentation logic', () => {
  it.each(['pocket-twisty', 'mounted-twisty', 'short-no-corners', 'no-gnss'] as const)('%s', (name) => {
    const r = fixtureRideResult(name);
    const t = styleTitle(r.style);
    expect(t.title.length).toBeGreaterThan(0);
    const dq = dataQualityView(r.summary);
    expect(dq.rows.length).toBeGreaterThan(3);
    expect(insightViews(r.style.insights)).toHaveLength(r.style.insights.length);
    expect(brakingTimingSegments(r.style).reduce((a, s) => a + s.share, 0)).toBeGreaterThanOrEqual(0);
    expect(rideTitle({ title: null, startedAt: r.summary.startedAt, timezone: r.summary.timezone, distanceM: r.summary.distanceM }, 'metric')).toMatch(/ride/);
    const st = evaluateSelfTest(r);
    expect(st.checks).toHaveLength(5);
  });

  it('every fixture insight key is known to the app', () => {
    const keys = loadFixture().rides.flatMap((r) => r.payload.style.insights.map((i) => i.key));
    for (const k of keys) expect(INSIGHT_COPY).toHaveProperty(k);
  });
});

describe('style title (plan §3.4 rule 3)', () => {
  const base = (): RidingStyleProfile => fixtureRolling('ROLLING_30D');

  it('says "forming" without a medium+ overall trait', () => {
    const p = base();
    p.traits.overallSmoothness = { score: 90, band: 'EXCELLENT', confidence: 'low', basisCount: 5, inputs: {} };
    expect(styleTitle(p)).toMatchObject({ formed: false, title: 'Your style is forming' });
    expect(styleTitle(null).formed).toBe(false);
    expect(styleTitle(fixtureRideResult('short-no-corners').style).formed).toBe(false);
  });

  it('picks titles from bands and braking shares only', () => {
    const p = base();
    const trait = (band: 'EXCELLENT' | 'GOOD' | 'FAIR' | 'DEVELOPING') => ({ score: 70, band, confidence: 'high' as const, basisCount: 40, inputs: {} });
    p.traits.overallSmoothness = trait('EXCELLENT');
    p.traits.cornerConsistency = trait('GOOD');
    expect(styleTitle(p).title).toBe('Smooth & Consistent');
    p.traits.overallSmoothness = trait('GOOD');
    p.traits.brakingSmoothness = trait('GOOD');
    p.brakingTiming = { noBrakingShare: 0.5, beforeTurnInShare: 0.3, trailBrakingShare: 0.2, midCornerShare: 0 };
    expect(styleTitle(p).title).toBe('Trail-Braking Technician');
    p.brakingTiming = { noBrakingShare: 0.5, beforeTurnInShare: 0.45, trailBrakingShare: 0.05, midCornerShare: 0 };
    expect(styleTitle(p).title).toBe('Set-Up-Early Rider');
    p.brakingTiming = { noBrakingShare: 0.5, beforeTurnInShare: 0.2, trailBrakingShare: 0.05, midCornerShare: 0.25 };
    p.traits.corneringSmoothness = trait('GOOD');
    p.traits.accelerationSmoothness = trait('GOOD');
    expect(styleTitle(p).title).toBe('Mid-Corner Adjuster');
    // speed never feeds the title: no title text mentions it
    expect(styleTitle(p).subtitle).not.toMatch(/speed|fast/i);
  });

  it('describes lean balance', () => {
    expect(leanBalanceText(0.04)).toMatch(/Balanced/);
    expect(leanBalanceText(0.3)).toMatch(/less lean in left-hand/);
    expect(leanBalanceText(-0.3)).toMatch(/less lean in right-hand/);
    expect(leanBalanceText(null)).toBeNull();
  });
});

describe('readiness (research D-E)', () => {
  const perms = { location: 'granted', backgroundLocation: 'denied', notifications: 'granted', bluetooth: 'undetermined', locationServicesEnabled: true, gpsProviderEnabled: true } as const;
  const power = { ignoringBatteryOptimizations: true, backgroundRestricted: false, powerSaveMode: false, batteryPct: 80, charging: false, rom: { family: 'HYPEROS', name: 'HyperOS', version: '2.0' } } as const;

  it('allows starting when all is well', () => {
    expect(canStart(readinessChecks({ permissions: perms, power, freeBytes: 5e9, recordingConsent: true }))).toBe(true);
  });

  it('blocks on the Restricted battery state, missing location, GPS off, low storage or no consent', () => {
    expect(canStart(readinessChecks({ permissions: perms, power: { ...power, backgroundRestricted: true }, freeBytes: 5e9, recordingConsent: true }))).toBe(false);
    expect(canStart(readinessChecks({ permissions: { ...perms, location: 'denied' }, power, freeBytes: 5e9, recordingConsent: true }))).toBe(false);
    expect(canStart(readinessChecks({ permissions: { ...perms, gpsProviderEnabled: false }, power, freeBytes: 5e9, recordingConsent: true }))).toBe(false);
    expect(canStart(readinessChecks({ permissions: perms, power, freeBytes: 50e6, recordingConsent: true }))).toBe(false);
    expect(canStart(readinessChecks({ permissions: perms, power, freeBytes: 5e9, recordingConsent: false }))).toBe(false);
  });

  it('only warns for notifications and battery optimisation', () => {
    const checks = readinessChecks({ permissions: { ...perms, notifications: 'denied' }, power: { ...power, ignoringBatteryOptimizations: false }, freeBytes: 5e9, recordingConsent: true });
    expect(canStart(checks)).toBe(true);
    expect(checks.filter((c) => c.state === 'warn').map((c) => c.id).sort()).toEqual(['battery', 'notifications']);
    const blocked = readinessChecks({ permissions: { ...perms, location: 'blocked' }, power, freeBytes: null, recordingConsent: true });
    expect(blocked.find((c) => c.id === 'location')?.fix).toBe('appSettings');
  });
});

describe('battery guide', () => {
  it('has HyperOS steps incl. autostart, no-restrictions and lock in recents, and a generic fallback', () => {
    const ids = guideFor('HYPEROS').steps.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['autostart', 'battery_saver', 'lock_recents', 'ignore_optimisation', 'not_restricted']));
    expect(guideFor('MIUI').steps).toEqual(guideFor('HYPEROS').steps);
    expect(guideFor(null).steps.length).toBeGreaterThan(0);
    for (const fam of ['ONEUI', 'COLOROS', 'FUNTOUCH'] as const) expect(guideFor(fam).steps.length).toBeGreaterThanOrEqual(3);
  });

  it('marks auto steps from PowerStatus and manual steps from ticks', () => {
    const [autostart] = guideFor('HYPEROS').steps;
    const opt = guideFor('OTHER').steps[0]!;
    expect(stepDone(opt, { ignoringBatteryOptimizations: true, backgroundRestricted: false }, {})).toBe(true);
    expect(stepDone(autostart!, null, { autostart: true })).toBe(true);
    expect(stepDone(autostart!, null, {})).toBe(false);
  });

  it('re-surfaces after an interrupted ride, a failed self-test or a ROM update', () => {
    const base = { guideCompletedAt: '2026-10-01', guideRomVersion: '2.0', currentRomVersion: '2.0', lastSelfTestPassed: true, lastRideServiceRestarts: 0 };
    expect(shouldResurfaceGuide(base)).toBe(false);
    expect(shouldResurfaceGuide({ ...base, lastRideServiceRestarts: 1 })).toBe(true);
    expect(shouldResurfaceGuide({ ...base, lastSelfTestPassed: false })).toBe(true);
    expect(shouldResurfaceGuide({ ...base, currentRomVersion: '2.1' })).toBe(true);
    expect(shouldResurfaceGuide({ ...base, guideCompletedAt: null })).toBe(true);
  });
});

describe('self-test evaluation', () => {
  it('passes a healthy recording and fails a throttled one', () => {
    const r = fixtureRideResult('mounted-twisty');
    r.summary.dataQuality = { ...r.summary.dataQuality, accelRateHz: 199.6, gyroRateHz: 199.4, imuGapS: 0, serviceRestarts: 0 };
    expect(evaluateSelfTest(r).passed).toBe(true);
    r.summary.dataQuality.gyroRateHz = 60;
    const res = evaluateSelfTest(r);
    expect(res.passed).toBe(false);
    expect(res.checks.find((c) => c.id === 'gyro')?.passed).toBe(false);
  });

  it('does not require a GPS fix', () => {
    const r = fixtureRideResult('no-gnss');
    r.summary.dataQuality = { ...r.summary.dataQuality, accelRateHz: 200, gyroRateHz: 200, imuGapS: 0, serviceRestarts: 0 };
    const res = evaluateSelfTest(r);
    expect(res.checks.find((c) => c.id === 'gnss')?.passed).toBe(false);
    expect(res.passed).toBe(true);
  });
});

describe('live helpers', () => {
  it('keeps the screen on by placement unless overridden (research D-B)', () => {
    expect(shouldKeepAwake('byPlacement', 'MOUNTED', 'BODY')).toBe(true);
    expect(shouldKeepAwake('byPlacement', 'BODY', 'MOUNTED')).toBe(false);
    expect(shouldKeepAwake('byPlacement', 'UNKNOWN', 'MOUNTED')).toBe(true);
    expect(shouldKeepAwake('byPlacement', null, 'AUTO')).toBe(false);
    expect(shouldKeepAwake('on', 'BODY', 'BODY')).toBe(true);
    expect(shouldKeepAwake('off', 'MOUNTED', 'MOUNTED')).toBe(false);
    expect(liveLayout('BAG', 'MOUNTED')).toBe('pocket');
    expect(liveLayout(null, 'MOUNTED')).toBe('mounted');
  });

  it('maps GNSS state to a word', () => {
    expect(gnssWord(null).word).toBe('NO FIX');
    expect(gnssWord({ status: 'FIX', hAccM: 4, satellitesUsed: 12, fixAgeS: 0.5 }).word).toBe('FIX');
    expect(gnssWord({ status: 'FIX', hAccM: 35, satellitesUsed: 5, fixAgeS: 0.5 }).word).toBe('WEAK');
    expect(gnssWord({ status: 'STALE', hAccM: 4, satellitesUsed: 12, fixAgeS: 5 }).word).toBe('WEAK');
  });

  it('decides the sunlight scheme', () => {
    expect(sunlightActive('auto', 0.95, null)).toBe(true);
    expect(sunlightActive('auto', 0.5, null)).toBe(false);
    expect(sunlightActive('auto', null, null)).toBe(false);
    expect(sunlightActive('off', 1, true)).toBe(true);
    expect(sunlightActive('on', 0, null)).toBe(true);
  });
});

describe('warnings', () => {
  const w = (code: WarningEvent['code'], severity: WarningEvent['severity'], atUtcMs: number): WarningEvent => ({ code, severity, rideId: 'r', atUtcMs, details: {} });
  it('keeps one entry per code, clears gnss_lost on gnss_regained, and sorts most severe first', () => {
    let s = applyWarning([], w('gnss_lost', 'warn', 1));
    s = applyWarning(s, w('low_battery', 'critical', 2));
    s = applyWarning(s, w('gnss_lost', 'warn', 3));
    expect(s.map((x) => x.code)).toEqual(['low_battery', 'gnss_lost']);
    s = applyWarning(s, w('gnss_regained', 'info', 4));
    expect(s.map((x) => x.code)).toEqual(['low_battery']);
  });
});

describe('polyline', () => {
  it('round-trips and decodes the fixture route like the GeoJSON', () => {
    const r = fixtureRideResult('pocket-twisty');
    const decoded = decodePolyline(r.summary.route!.polyline);
    expect(decoded.length).toBe(r.summary.route!.pointCount);
    const first = decoded[0]!;
    expect(first.lat).toBeCloseTo(r.summary.route!.start.lat, 4);
    expect(first.lon).toBeCloseTo(r.summary.route!.start.lon, 4);
    const pts = [
      { lat: 38.5, lon: -120.2 },
      { lat: 40.7, lon: -120.95 },
      { lat: 43.252, lon: -126.453 },
    ];
    expect(encodePolyline(pts)).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')).toEqual(pts);
    expect(decodePolyline('garbage\u0001')).toEqual(expect.any(Array));
  });

  it('downsamples keeping the ends', () => {
    const pts = Array.from({ length: 100 }, (_, i) => i);
    const d = downsample(pts, 10);
    expect(d).toHaveLength(10);
    expect(d[0]).toBe(0);
    expect(d[9]).toBe(99);
  });
});

describe('ride title', () => {
  it('names rides by part of day and known distance', () => {
    expect(rideTitle({ title: null, startedAt: '2026-10-05T01:00:00.000Z', timezone: 'Asia/Kolkata', distanceM: { value: 64234, confidence: 'high', sd: 1 } }, 'metric')).toBe('Early morning ride · 64.2 km');
    expect(rideTitle({ title: null, startedAt: '2026-10-05T06:00:00.000Z', timezone: 'Asia/Kolkata', distanceM: { value: null, confidence: null, sd: null } }, 'metric')).toBe('Morning ride');
    expect(rideTitle({ title: 'Nandi', startedAt: 'x', timezone: null, distanceM: { value: 1, confidence: 'high', sd: 0 } }, 'metric')).toBe('Nandi');
    expect(rideTitle({ title: null, startedAt: '2026-10-05T01:00:00.000Z', timezone: 'Asia/Kolkata', distanceM: { value: 64234, confidence: 'medium', sd: 900 } }, 'metric')).toBe('Early morning ride · ≈64.2 km');
    expect(rideTitle({ title: null, startedAt: '2026-10-05T01:00:00.000Z', timezone: 'Asia/Kolkata', distanceM: { value: 64234, confidence: 'low', sd: 9000 } }, 'metric')).toBe('Early morning ride');
  });
});

it('InsightKey type stays in sync with the copy table', () => {
  const k: InsightKey = 'HARD_BRAKING_MOMENTS';
  expect(INSIGHT_COPY[k].body({ count: 1 })).toMatch(/1 hard stop\./);
});

describe('lean waiting text', () => {
  const base = { state: 'RECORDING' as const, gnss: { status: 'FIX' as const, hAccM: 4, satellitesUsed: 12, fixAgeS: 0.2 }, speedMps: { value: 2, confidence: 'high' as const, sd: 0.2 } };
  it('explains an idle dial instead of looking broken', () => {
    expect(leanWaitingText({ ...base, leanRad: { value: null, confidence: null, sd: null } }, 'metric')).toBe('Lean shows once you ride above 15 km/h');
    expect(leanWaitingText({ ...base, leanRad: { value: null, confidence: null, sd: null } }, 'imperial')).toBe('Lean shows once you ride above 9 mph');
    expect(leanWaitingText({ ...base, gnss: { ...base.gnss, status: 'NO_FIX' }, leanRad: { value: null, confidence: null, sd: null } }, 'metric')).toMatch(/^Waiting for GPS/);
    expect(leanWaitingText({ ...base, state: 'PAUSED', leanRad: { value: null, confidence: null, sd: null } }, 'metric')).toBe('Paused');
    expect(leanWaitingText(null, 'metric')).toMatch(/^Waiting for GPS/);
  });
  it('is silent while lean is live', () => {
    expect(leanWaitingText({ ...base, speedMps: { value: 12, confidence: 'high', sd: 0.2 }, leanRad: { value: 0.3, confidence: 'medium', sd: 0.05 } }, 'metric')).toBeNull();
  });
  it('matches the core threshold (4 m/s = 14.4 km/h, shown rounded up to 15)', () => {
    expect(LEAN_MIN_SPEED_MPS * 3.6).toBeLessThanOrEqual(15);
    expect(LEAN_MIN_SPEED_MPS * 2.2369).toBeLessThanOrEqual(9);
  });
});

describe('bike lean display (CONTRACTS §3.3 v1.8)', () => {
  const mv = (value: number | null, confidence: 'high' | 'medium' | 'low' | null = 'medium', sd: number | null = 0.05) => ({ value, confidence: value == null ? null : confidence, sd: value == null ? null : sd });
  const eff = { leanRad: mv(0.5), maxLeanLeftRad: mv(0.55), maxLeanRightRad: mv(0.45) };

  it('live: leads with estimated bike lean, showing its ± and the effective lean it came from', () => {
    const v = liveLeanView({ ...eff, bikeLeanRad: mv(0.56, 'medium', 0.06), bikeLeanMethod: 'ESTIMATED', maxBikeLeanLeftRad: mv(0.6), maxBikeLeanRightRad: mv(0.5) });
    expect(v.kind).toBe('bike-estimated');
    expect(v.cur.value).toBe(0.56);
    expect(v.maxL.value).toBe(0.6);
    expect(liveLeanNote(v)).toBe('bike lean, estimated ±3° · effective 29°');
  });

  it('live: a measured bike lean says so; an older engine without it falls back to effective lean', () => {
    expect(liveLeanNote(liveLeanView({ ...eff, bikeLeanRad: mv(0.5), bikeLeanMethod: 'MEASURED', maxBikeLeanLeftRad: mv(0.55), maxBikeLeanRightRad: mv(0.45) }))).toBe('bike lean · measured on the mount');
    const old = liveLeanView(eff);
    expect(old.kind).toBe('effective');
    expect(old.cur).toBe(eff.leanRad);
    expect(liveLeanNote(old)).toBe('effective lean (bike + rider)');
    expect(liveLeanView(null).cur.value).toBeNull();
  });

  it('summary: bike lean from the fixture rides, effective lean for results without it', () => {
    const pocket = fixtureRideResult('pocket-twisty').summary.lean;
    const v = rideLeanView(pocket);
    expect(v.bike).toBe(true);
    expect(v.maxLeftRad).toEqual(pocket.bike?.maxLeftRad);
    expect(v.caption).toMatch(/^Bike lean, estimated/);
    expect(v.caption).toMatch(/Effective lean .*° left, .*° right\./);
    expect(rideLeanView(fixtureRideResult('mounted-twisty').summary.lean).caption).toMatch(/measured/);
    const old = rideLeanView({ ...pocket, bike: undefined });
    expect(old.bike).toBe(false);
    expect(old.maxLeftRad).toEqual(pocket.maxLeftRad);
  });

  it('corners: bike lean when present, otherwise effective lean', () => {
    const c = fixtureRideResult('pocket-twisty').corners[0]!;
    expect(cornerMaxLean(c)).toEqual({ mv: c.maxBikeLeanRad, bike: true });
    expect(cornerMaxLean({ maxLeanRad: c.maxLeanRad })).toEqual({ mv: c.maxLeanRad, bike: false });
  });
});
