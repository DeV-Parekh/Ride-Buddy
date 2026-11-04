import { sampleBrakingDrillResult, sampleDrillRep, type BrakingDrillResult, type VoiceSettings } from '@ride-engine';

import { migrate } from '@/data/migrations';
import { createFeatureFlagService } from '@/data/flags';
import { exportAllData, wipeAllData } from '@/data/privacy';
import { createServices } from '@/services';
import { createTestDb } from '@/test/betterSqliteDb';
import { FakeRideEngine, sampleLive } from '@/test/fakeRideEngine';
import { fixtureRideResult, withIdAndStart } from '@/test/fixtures';
import { fakeNotifier, fakePhotoStore } from '@/test/renderHelpers';
import {
  DEFAULT_VOICE_PREFS,
  effectiveVoiceSettings,
  loadVoicePrefs,
  parseVoicePrefs,
  saveVoicePrefs,
  syncVoiceSettings,
} from '@/features/voice/voicePrefs';

import {
  brakingContext,
  coachingCue,
  compareWithOwnSessions,
  drillTick,
  INITIAL_DRILL_STATE,
  LIVE_ABORT_TICKS,
  sessionStats,
  type DrillLiveState,
  type StoredDrillSession,
} from './drillLogic';
import { createDrillService } from './drillService';
import { createDrillStore, drillVoiceApi } from './drillStore';

const RIDE = '0192f000-0000-7000-8000-000000000001';

function tick(s: DrillLiveState, speedMps: number, opts: { braking?: boolean; longAccel?: number; movingS?: number } = {}) {
  const m = sampleLive(RIDE, {
    speedMps: { value: speedMps, confidence: 'high', sd: 0.1 },
    longAccelMps2: { value: opts.longAccel ?? 0, confidence: 'high', sd: 0.2 },
    braking: { active: opts.braking ?? false, inCorner: false },
    movingTimeS: opts.movingS ?? 120,
  });
  return drillTick(s, m, 30 / 3.6);
}

describe('drill live guidance', () => {
  it('warms up, then counts a stop only after a real run-up to the target speed', () => {
    let s = tick(INITIAL_DRILL_STATE, 0, { movingS: 10 });
    expect(s.phase).toBe('warmup');
    s = tick(s, 0, { movingS: 61 });
    expect(s.phase).toBe('ready');
    s = tick(s, 5);
    expect(s.phase).toBe('runUp');
    s = tick(s, 8.2);
    expect(s.phase).toBe('atSpeed');
    s = tick(s, 6, { braking: true, longAccel: -3 });
    expect(s.phase).toBe('braking');
    s = tick(s, 0.4);
    expect(s).toMatchObject({ phase: 'ready', stops: 1 });
    // A slow roll (never reaching the target) is not counted.
    s = tick(tick(tick(s, 4), 4.5), 0.2);
    expect(s.stops).toBe(1);
  });

  it('aborts above the 40 km/h cap after 0.4 s, but not on a single noisy tick', () => {
    let s: DrillLiveState = { ...INITIAL_DRILL_STATE, phase: 'ready' };
    s = tick(s, 11.6);
    expect(s.phase).not.toBe('aborted');
    s = tick(s, 10.5);
    expect(s.overCapTicks).toBe(0);
    for (let i = 0; i < LIVE_ABORT_TICKS; i++) s = tick(s, 11.6);
    expect(s.phase).toBe('aborted');
    expect(tick(s, 0).phase).toBe('aborted');
  });
});

function stored(id: string, createdAt: string, peaks: number[], targetKmh = 30, result?: BrakingDrillResult): StoredDrillSession {
  return { id, rideId: RIDE, createdAt, bikeId: null, targetKmh, phonePosition: 'TROUSER_POCKET', result: result ?? sampleBrakingDrillResult(RIDE, peaks) };
}

describe('drill reading', () => {
  it('compares only with the rider’s own earlier sessions from a similar speed, and calls a change only when it is clear', () => {
    const first = stored('a', '2026-11-01T10:00:00Z', [3.0, 3.1, 2.9, 3.0]);
    expect(compareWithOwnSessions(first, [first])).toEqual({ kind: 'none' });
    const firmer = stored('b', '2026-11-02T10:00:00Z', [4.4, 4.5, 4.3, 4.6]);
    const c = compareWithOwnSessions(firmer, [first, firmer]);
    expect(c).toMatchObject({ kind: 'clear', direction: 'firmer', previousCount: 1 });
    const same = stored('c', '2026-11-03T10:00:00Z', [3.05, 3.0, 3.1, 2.95]);
    expect(compareWithOwnSessions(same, [first, same])).toMatchObject({ kind: 'no_clear_change' });
    // A 20 km/h session is not compared with 40 km/h ones.
    const slow = stored('d', '2026-11-04T10:00:00Z', [2.0, 2.0, 2.1], 20);
    expect(compareWithOwnSessions(slow, [stored('e', '2026-11-01T09:00:00Z', [5, 5, 5], 40)])).toEqual({ kind: 'none' });
  });

  it('gives one cue: squeeze when most stops grabbed, consistency otherwise, and never a reaction time', () => {
    const grabbed = sampleBrakingDrillResult(RIDE, [5, 5, 5]);
    grabbed.reps = grabbed.reps.map((r) => ({ ...r, buildUpS: { value: 0.2, confidence: 'low', sd: 0.06 }, buildUpBelowResolution: true }));
    expect(coachingCue(grabbed)).toMatch(/progressive squeeze/);
    expect(coachingCue(sampleBrakingDrillResult(RIDE, [3.0, 3.02, 2.98]))).toMatch(/consistent/);
    const none = { ...sampleBrakingDrillResult(RIDE, []), reps: [] };
    expect(coachingCue(none)).toMatch(/No stop could be measured/);
    for (const r of [grabbed, none]) expect(coachingCue(r)).not.toMatch(/reaction/i);
  });

  it('low-confidence reps are left out of the session statistics', () => {
    const r = sampleBrakingDrillResult(RIDE, [3, 3, 3]);
    r.reps.push(sampleDrillRep(3, 9, { peakDecelMps2: { value: 9, confidence: 'low', sd: 4 } }));
    expect(sessionStats(r).reps).toBe(3);
    expect(sessionStats(r).peakMeanMps2).toBeCloseTo(3);
  });

  it('context is sourced and bike-appropriate, never a target', () => {
    const c = brakingContext('COMMUTER');
    expect(c.sources.length).toBeGreaterThanOrEqual(3);
    expect(c.bikeLine).toMatch(/drum or combined/);
    expect(brakingContext('STREET').bikeLine).toMatch(/your own earlier stops/);
  });
});

async function setup() {
  const db = createTestDb();
  await migrate(db);
  const engine = new FakeRideEngine();
  const drill = jest.fn((rideId: string) => Promise.resolve(sampleBrakingDrillResult(rideId)));
  const voice: VoiceSettings[] = [];
  Object.assign(engine, {
    analyzeBrakingDrill: drill,
    setVoiceSettings: (s: VoiceSettings) => {
      voice.push(s);
      return Promise.resolve(s);
    },
  });
  const services = createServices({ db, engine: () => engine, appVersion: 'test', notifier: fakeNotifier(), photos: fakePhotoStore() });
  await services.flags.load(false);
  const store = createDrillStore(db);
  const service = createDrillService({ engine: () => engine, rides: services.rideService, store });
  return { db, engine, services, store, service, drill, voice };
}

describe('drill sessions', () => {
  it('records a drill as a self-check ride, measures it and keeps it out of the ride history', async () => {
    const { engine, services, store, service, drill } = await setup();
    const p = await service.start({ bikeId: null, targetKmh: 30, position: 'TROUSER_POCKET' });
    expect(engine.active?.options.selfTest).toBe(true);
    expect(p.options).toMatchObject({ targetSpeedMps: 30 / 3.6, phonePosition: 'TROUSER_POCKET' });
    engine.nextResult = withIdAndStart(fixtureRideResult('short-no-corners'), p.rideId, '2026-11-04T06:00:00Z');
    const o = await service.finish();
    expect(o.kind).toBe('saved');
    expect(drill).toHaveBeenCalledWith(p.rideId, p.options);
    expect((await store.list()).map((s) => s.rideId)).toEqual([p.rideId]);
    expect(await store.getPending()).toBeNull();
    expect((await services.rides.listRides({ limit: 10 })).items).toHaveLength(0); // self-checks are hidden
  });

  it('discards a session that went above the cap (nothing kept, raw deleted)', async () => {
    const { engine, store, service, drill } = await setup();
    const p = await service.start({ bikeId: null, targetKmh: 40, position: 'MOUNTED' });
    engine.nextResult = withIdAndStart(fixtureRideResult('short-no-corners'), p.rideId, '2026-11-04T06:00:00Z');
    drill.mockResolvedValueOnce({ ...sampleBrakingDrillResult(p.rideId), overSpeedCap: true });
    expect((await service.finish()).kind).toBe('discarded_over_cap');
    expect(await store.list()).toHaveLength(0);
    expect(engine.calls.some((c) => c.name === 'deleteRawRide' && c.args[0] === p.rideId)).toBe(true);
  });

  it('a live abort stops and deletes the recording; a drill stopped elsewhere is measured later', async () => {
    const { engine, store, service } = await setup();
    const p = await service.start({ bikeId: null, targetKmh: 20, position: 'JACKET_POCKET' });
    engine.nextResult = withIdAndStart(fixtureRideResult('short-no-corners'), p.rideId, '2026-11-04T06:00:00Z');
    expect((await service.abort()).kind).toBe('aborted');
    expect(await store.getPending()).toBeNull();
    expect(engine.active).toBeNull();

    const q = await service.start({ bikeId: null, targetKmh: 20, position: 'TROUSER_POCKET' });
    expect((await service.resumePending())?.recording).toBe(true);
    engine.nextResult = withIdAndStart(fixtureRideResult('short-no-corners'), q.rideId, '2026-11-04T07:00:00Z');
    await engine.stopRide(); // e.g. from the live screen
    const r = await service.resumePending();
    expect(r?.outcome?.kind).toBe('saved');
    expect(await service.resumePending()).toBeNull();
    await expect(service.start({ bikeId: null, targetKmh: 50, position: 'MOUNTED' })).rejects.toThrow(/40 km\/h/);
  });

  it('drill sessions are part of the data export and of "delete all data"', async () => {
    const { db, store } = await setup();
    await store.save({ rideId: RIDE, bikeId: null, targetKmh: 30, phonePosition: 'MOUNTED', result: sampleBrakingDrillResult(RIDE) });
    const out = await exportAllData(db, { appVersion: 't', exportedAt: '2026-11-04T00:00:00Z' });
    expect(JSON.stringify(out)).toContain('drill_session:');
    await wipeAllData(db);
    expect(await store.list()).toHaveLength(0);
  });

  it('an engine without the drill calls rejects UNSUPPORTED_PLATFORM', async () => {
    const api = drillVoiceApi(new FakeRideEngine());
    await expect(api.analyzeBrakingDrill(RIDE, { targetSpeedMps: 8, phonePosition: 'MOUNTED' })).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
  });
});

describe('break and voice settings', () => {
  it('parses leniently and lets a flag that is off win over the rider’s switch', async () => {
    expect(parseVoicePrefs('nope')).toEqual(DEFAULT_VOICE_PREFS);
    expect(parseVoicePrefs('{"breakIntervalMin":20,"summaryEveryMin":7,"voiceMode":"LOUD"}')).toEqual(DEFAULT_VOICE_PREFS);
    const db = createTestDb();
    await migrate(db);
    const flags = createFeatureFlagService(db);
    await flags.load(false);
    // Internal APK defaults: reminder on (notification), voice off.
    expect(effectiveVoiceSettings(DEFAULT_VOICE_PREFS, flags, 'metric')).toEqual({
      breakReminderEnabled: true, breakIntervalMin: 120, voiceEnabled: false, voiceMode: 'SPEECH', summaryEveryMin: 0, units: 'metric',
    });
    await flags.setLocalOverride('voice_prompts', true);
    const prefs = { ...DEFAULT_VOICE_PREFS, summaryEveryMin: 30 as const, breakIntervalMin: 90 };
    expect(effectiveVoiceSettings(prefs, flags, 'imperial')).toMatchObject({ voiceEnabled: true, summaryEveryMin: 30, breakIntervalMin: 90, units: 'imperial' });
    await flags.setLocalOverride('break_reminder', false);
    expect(effectiveVoiceSettings(prefs, flags, 'metric').breakReminderEnabled).toBe(false);
  });

  it('pushes the effective settings to the engine and never throws when the engine cannot take them', async () => {
    const { db, services, engine, voice } = await setup();
    await saveVoicePrefs(db, { ...DEFAULT_VOICE_PREFS, breakIntervalMin: 150 });
    expect((await loadVoicePrefs(db)).breakIntervalMin).toBe(150);
    expect(await syncVoiceSettings({ db, flags: services.flags, engine: () => engine, units: 'metric' })).toBe(true);
    expect(voice.at(-1)).toMatchObject({ breakIntervalMin: 150, breakReminderEnabled: true, voiceEnabled: false });
    expect(await syncVoiceSettings({ db, flags: services.flags, engine: () => new FakeRideEngine(), units: 'metric' })).toBe(false);
  });
});
