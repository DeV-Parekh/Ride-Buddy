import { migrate } from '@/data/migrations';
import { useLiveStore } from '@/engine/liveStore';
import { engineFromModule, unavailableEngine } from '@/engine/engine';
import { engineErrorCode, isEngineError } from '@/engine/types';
import { createTestDb } from '@/test/betterSqliteDb';
import { FakeRideEngine, sampleLive } from '@/test/fakeRideEngine';
import { fixtureRideResult, fixtureRolling, withIdAndStart } from '@/test/fixtures';

import { createServices } from './index';

async function setup() {
  const db = createTestDb();
  await migrate(db);
  const engine = new FakeRideEngine();
  const services = createServices({ db, engine: () => engine, appVersion: '0.2.0-test' });
  await services.flags.load(false);
  useLiveStore.getState().reset();
  return { db, engine, services };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('RideService', () => {
  it('starts with settings, flags and the rolling baseline, and remembers bike/self-test for the result', async () => {
    const { db, engine, services } = await setup();
    await services.settings.set('defaultPlacement', 'MOUNTED');
    await services.profiles.saveRolling(fixtureRolling('ROLLING_30D'));
    const bikeId = await services.bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: 2026, nickname: null, catalogId: 're-guerrilla-450' });
    const { rideId } = await services.rideService.startRide({ bikeId, selfTest: false });
    const opts = engine.calls.find((c) => c.name === 'startRide')?.args[0] as { declaredPlacement: string; baselineProfileJson: string; featureFlags: object; bike: unknown };
    expect(opts.declaredPlacement).toBe('MOUNTED');
    // Catalog bike → its stock tyres go to the engine for bike lean (Guerrilla 450: 120/70-17, 160/60-17).
    expect(opts.bike).toEqual({ tyreFrontWidthMm: 120, tyreRearWidthMm: 160, leanClass: 'STREET' });
    expect(JSON.parse(opts.baselineProfileJson)).toMatchObject({ scope: 'ROLLING_30D' });
    expect(opts.featureFlags).toEqual({ obd_bike_health: false, crash_detection: false });

    engine.nextResult = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: fixtureRolling('ALL_TIME') };
    await services.rideService.stopRide();
    const saved = await services.rides.getRide(rideId);
    expect(saved?.bikeId).toBe(bikeId);
    expect(engine.acked).toEqual([rideId]);
    expect(await services.meta.get(`pending_ride:${rideId}`)).toBeNull();
    // The rolling profiles follow in the background, after the ack (audit P4).
    await services.rideService.rollingIdle();
    expect(await services.profiles.getRolling('ALL_TIME')).not.toBeNull();
    db.close();
  });

  it('acknowledges only after the SQLite write committed; a failed write leaves the result pending', async () => {
    const { db, engine, services } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    engine.outbox.set(r.summary.rideId, r);
    const original = services.rides.saveRideResult.bind(services.rides);
    services.rides.saveRideResult = () => Promise.reject(new Error('disk full'));
    const first = await services.rideService.drainPending();
    expect(first.failed).toEqual([{ rideId: r.summary.rideId, error: 'disk full' }]);
    expect(engine.calls.some((c) => c.name === 'acknowledgeRideResult')).toBe(false);
    expect(engine.outbox.has(r.summary.rideId)).toBe(true);

    services.rides.saveRideResult = original;
    const second = await services.rideService.drainPending();
    expect(second.saved).toEqual([r.summary.rideId]);
    const order = engine.calls.map((c) => c.name).filter((n) => n === 'getRideResult' || n === 'acknowledgeRideResult');
    expect(order.slice(-2)).toEqual(['getRideResult', 'acknowledgeRideResult']);
    expect(await services.rides.getRide(r.summary.rideId)).not.toBeNull();
    db.close();
  });

  it('handles the stop result and the outbox racing for the same ride exactly once', async () => {
    const { db, engine, services } = await setup();
    const r = fixtureRideResult('mounted-twisty');
    engine.outbox.set(r.summary.rideId, r);
    const [a, b] = await Promise.all([services.rideService.persistResult(r), services.rideService.drainPending()]);
    expect(a).toBe(true);
    expect(b.failed).toEqual([]);
    expect(engine.acked).toEqual([r.summary.rideId]);
    expect((await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM rides'))?.n).toBe(1);
    // a later duplicate (already acknowledged → NOT_FOUND) is tolerated
    await expect(services.rideService.persistResult(r)).resolves.toBe(true);
    db.close();
  });

  it('a failing rolling-profile aggregate does not make a saved ride look unsaved (audit P4)', async () => {
    const { db, engine, services } = await setup();
    const { rideId } = await services.rideService.startRide({ bikeId: null, selfTest: false });
    engine.nextResult = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    engine.failNext.aggregateStyleProfiles = 'INTERNAL';
    // Before the fix stopRide rejected here and the ride stayed unacknowledged in the outbox.
    await expect(services.rideService.stopRide()).resolves.toEqual({ rideId });
    expect(engine.acked).toEqual([rideId]);
    await services.rideService.rollingIdle();
    expect(await services.rides.getRide(rideId)).not.toBeNull();
    // The next save recomputes normally.
    engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: fixtureRolling('ALL_TIME') };
    await services.rideService.recomputeRolling();
    expect(await services.profiles.getRolling('ROLLING_30D')).not.toBeNull();
    db.close();
  });

  it('acknowledges the ride before the rolling profiles are recomputed (stop → summary is not held up)', async () => {
    const { db, engine, services } = await setup();
    const { rideId } = await services.rideService.startRide({ bikeId: null, selfTest: false });
    engine.nextResult = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: fixtureRolling('ALL_TIME') };
    await services.rideService.stopRide();
    const names = engine.calls.map((c) => c.name);
    const ackAt = names.indexOf('acknowledgeRideResult');
    const aggAt = names.indexOf('aggregateStyleProfiles');
    expect(ackAt).toBeGreaterThanOrEqual(0);
    expect(aggAt === -1 || aggAt > ackAt).toBe(true);
    await services.rideService.rollingIdle();
    expect(engine.calls.map((c) => c.name).indexOf('aggregateStyleProfiles')).toBeGreaterThan(ackAt);
    db.close();
  });

  it('does not feed self-test rides into the rolling profiles', async () => {
    const { db, engine, services } = await setup();
    const { rideId } = await services.rideService.startRide({ bikeId: null, selfTest: true });
    expect((engine.calls.find((c) => c.name === 'startRide')?.args[0] as { bike: unknown }).bike).toBeNull();
    engine.nextResult = withIdAndStart(fixtureRideResult('short-no-corners'), rideId, '2026-10-05T01:00:00.000Z');
    await services.rideService.stopRide();
    expect(engine.calls.some((c) => c.name === 'aggregateStyleProfiles')).toBe(false);
    expect((await services.rides.getRide(rideId))?.isSelfTest).toBe(true);
    db.close();
  });

  it('recomputes a rolling profile computed on an earlier day, and leaves a fresh one alone (audit M7)', async () => {
    const { db, engine, services } = await setup();
    const stale = { ...fixtureRolling('ROLLING_30D'), computedAt: '2020-01-01T00:00:00.000Z' };
    engine.rolling = { rolling30d: stale, allTime: null };
    await services.rideService.persistResult(fixtureRideResult('pocket-twisty'));
    await services.rideService.rollingIdle();
    const fresh = { ...fixtureRolling('ROLLING_30D'), computedAt: new Date().toISOString() };
    engine.rolling = { rolling30d: fresh, allTime: null };
    const before = engine.calls.filter((c) => c.name === 'aggregateStyleProfiles').length;
    expect(await services.rideService.refreshRollingIfStale()).toBe(true);
    expect(engine.calls.filter((c) => c.name === 'aggregateStyleProfiles').length).toBe(before + 1);
    expect((await services.profiles.getRolling('ROLLING_30D'))?.computedAt).toBe(fresh.computedAt);
    expect(await services.rideService.refreshRollingIfStale()).toBe(false);
    db.close();
  });

  it('deletes a ride with its raw files and clears rolling profiles when no rides remain', async () => {
    const { db, engine, services } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: null };
    await services.rideService.persistResult(r);
    await services.rideService.rollingIdle();
    expect(await services.profiles.getRolling('ROLLING_30D')).not.toBeNull();
    await services.rideService.deleteRide(r.summary.rideId);
    expect(engine.calls.some((c) => c.name === 'deleteRawRide' && c.args[0] === r.summary.rideId)).toBe(true);
    expect(await services.profiles.getRolling('ROLLING_30D')).toBeNull();
    db.close();
  });

  it('re-analyses a ride keeping its title and bike', async () => {
    const { db, engine, services } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    await services.rideService.persistResult(r);
    await services.rides.setTitle(r.summary.rideId, 'Coastal run');
    const re = fixtureRideResult('pocket-twisty');
    re.summary.device.coreVersion = '0.2.0';
    engine.nextResult = re;
    await services.rideService.reanalyze(r.summary.rideId);
    const back = await services.rides.getRide(r.summary.rideId);
    expect(back?.title).toBe('Coastal run');
    expect(back?.summary.device.coreVersion).toBe('0.2.0');
    db.close();
  });

  async function rideOnGuerrilla(selfTest = false) {
    const ctx = await setup();
    const { engine, services } = ctx;
    const guerrilla = await services.bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: 2026, nickname: null, catalogId: 're-guerrilla-450' });
    const passion = await services.bikes.upsert({ make: 'Hero', model: 'Passion Pro', variant: null, year: 2024, nickname: null, catalogId: 'hero-passion-pro' });
    const { rideId } = await services.rideService.startRide({ bikeId: guerrilla, selfTest });
    engine.nextResult = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    engine.rolling = { rolling30d: fixtureRolling('ROLLING_30D'), allTime: fixtureRolling('ALL_TIME') };
    await services.rideService.stopRide();
    await services.rideService.rollingIdle();
    return { ...ctx, rideId, guerrilla, passion };
  }

  it('changes a ride\'s bike by re-analysing with the new bike\'s tyres, then saves result and bike together', async () => {
    const { db, engine, services, rideId, passion } = await rideOnGuerrilla();
    const re = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    re.summary.device.coreVersion = '0.2.0';
    engine.nextResult = re;
    const aggregatesBefore = engine.calls.filter((c) => c.name === 'aggregateStyleProfiles').length;
    await expect(services.rideService.changeBike(rideId, passion)).resolves.toBe(true);
    const call = engine.calls.filter((c) => c.name === 'reanalyzeRide').at(-1);
    // The exact geometry startRide would send for the Passion Pro (bikeGeometryFor of its catalog id).
    expect(call?.args).toEqual([rideId, expect.any(String), { bikeId: passion, bike: { tyreFrontWidthMm: 80, tyreRearWidthMm: 80, leanClass: 'COMMUTER' } }]);
    expect(JSON.parse(call?.args[1] as string)).toMatchObject({ scope: 'ROLLING_30D' });
    const back = await services.rides.getRide(rideId);
    expect(back?.bikeId).toBe(passion);
    expect(back?.summary.bikeId).toBe(passion);
    expect(back?.summary.device.coreVersion).toBe('0.2.0');
    // The rolling profiles were recomputed, as after a normal re-analysis.
    expect(engine.calls.filter((c) => c.name === 'aggregateStyleProfiles').length).toBe(aggregatesBefore + 1);
    // Same bike again: nothing to do.
    await expect(services.rideService.changeBike(rideId, passion)).resolves.toBe(false);
    // A plain re-analysis now uses the ride's (new) bike too.
    await services.rideService.reanalyze(rideId);
    expect(engine.calls.filter((c) => c.name === 'reanalyzeRide').at(-1)?.args[2]).toEqual({ bikeId: passion, bike: { tyreFrontWidthMm: 80, tyreRearWidthMm: 80, leanClass: 'COMMUTER' } });
    // "No bike": no tyre geometry, the bike id is cleared.
    await services.rideService.changeBike(rideId, null);
    expect(engine.calls.filter((c) => c.name === 'reanalyzeRide').at(-1)?.args[2]).toEqual({ bikeId: null, bike: null });
    expect((await services.rides.getRide(rideId))?.bikeId).toBeNull();
    db.close();
  });

  it('keeps the old result and the old bike when the bike change fails at any step', async () => {
    const { db, engine, services, rideId, guerrilla, passion } = await rideOnGuerrilla();
    const before = await services.rides.getRide(rideId);
    const changed = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    changed.summary.device.coreVersion = '9.9.9';
    engine.nextResult = changed;

    // 1. The raw recording is gone.
    engine.failNext.reanalyzeRide = 'NOT_FOUND';
    const e = await services.rideService.changeBike(rideId, passion).catch((x: unknown) => x);
    expect(engineErrorCode(e)).toBe('NOT_FOUND');
    // 2. The SQLite write fails after the engine succeeded.
    const original = services.rides.saveRideResult.bind(services.rides);
    services.rides.saveRideResult = () => Promise.reject(new Error('disk full'));
    await expect(services.rideService.changeBike(rideId, passion)).rejects.toThrow('disk full');
    services.rides.saveRideResult = original;
    // 3. The new bike cannot be read.
    const get = services.bikes.get.bind(services.bikes);
    services.bikes.get = () => Promise.reject(new Error('db locked'));
    await expect(services.rideService.changeBike(rideId, passion)).rejects.toThrow('db locked');
    services.bikes.get = get;

    const after = await services.rides.getRide(rideId);
    expect(after?.bikeId).toBe(guerrilla);
    expect(after?.summary).toEqual(before?.summary);
    // A plain re-analysis repairs the engine journal back to the ride's bike (the Guerrilla).
    await services.rideService.reanalyze(rideId);
    expect(engine.calls.filter((c) => c.name === 'reanalyzeRide').at(-1)?.args[2]).toEqual({ bikeId: guerrilla, bike: { tyreFrontWidthMm: 120, tyreRearWidthMm: 160, leanClass: 'STREET' } });
    db.close();
  });

  it('re-analyses a self-check with the new bike but leaves the rolling profiles alone', async () => {
    const { db, engine, services, rideId, passion } = await rideOnGuerrilla(true);
    const aggregatesBefore = engine.calls.filter((c) => c.name === 'aggregateStyleProfiles').length;
    await expect(services.rideService.changeBike(rideId, passion)).resolves.toBe(true);
    const back = await services.rides.getRide(rideId);
    expect(back?.bikeId).toBe(passion);
    expect(back?.isSelfTest).toBe(true);
    await services.rideService.rollingIdle();
    expect(engine.calls.filter((c) => c.name === 'aggregateStyleProfiles').length).toBe(aggregatesBefore);
    db.close();
  });
});

describe('EngineBridge', () => {
  it('syncs the active ride, drains finished results and lists unfinished rides on start', async () => {
    const { db, engine, services } = await setup();
    await services.rideService.startRide({ bikeId: null, selfTest: false });
    const done = fixtureRideResult('mounted-twisty');
    engine.outbox.set(done.summary.rideId, done);
    engine.unfinished = [{ rideId: 'u1', startedAtUtcMs: 1, lastSampleUtcMs: 2, recordedS: 600, segmentCount: 1, totalBytes: 1000, canResume: true, reason: 'PROCESS_DIED' }];
    const stop = services.bridge.start();
    await flush();
    await flush();
    const s = useLiveStore.getState();
    expect(s.activeRide?.state).toBe('RECORDING');
    expect(s.unfinished.map((u) => u.rideId)).toEqual(['u1']);
    expect(engine.acked).toEqual([done.summary.rideId]);
    stop();
    expect(engine.listenerCount('onRideState')).toBe(0);
    db.close();
  });

  it('applies state, warning and live events and saves a result on onRideFinished', async () => {
    const { db, engine, services } = await setup();
    const { rideId } = await services.rideService.startRide({ bikeId: null, selfTest: false });
    const stop = services.bridge.start();
    await flush();
    const unsubscribe = services.bridge.subscribeLive();
    const unsubscribe2 = services.bridge.subscribeLive();
    expect(engine.listenerCount('onLiveMetrics')).toBe(1);
    engine.emit('onLiveMetrics', sampleLive(rideId));
    expect(useLiveStore.getState().live?.rideId).toBe(rideId);
    engine.emit('onLiveMetrics', sampleLive('some-other-ride'));
    expect(useLiveStore.getState().live?.rideId).toBe(rideId);
    unsubscribe();
    expect(engine.listenerCount('onLiveMetrics')).toBe(1);
    unsubscribe2();
    unsubscribe2();
    expect(engine.listenerCount('onLiveMetrics')).toBe(0);

    engine.emit('onWarning', { code: 'gnss_lost', severity: 'warn', rideId, atUtcMs: 1, details: { gapS: 12 } });
    expect(useLiveStore.getState().warnings.map((w) => w.code)).toEqual(['gnss_lost']);
    engine.emit('onRideState', { rideId, state: 'PAUSED', previous: 'RECORDING', reason: 'USER', atUtcMs: 2 });
    expect(useLiveStore.getState().engineState).toBe('PAUSED');

    const result = withIdAndStart(fixtureRideResult('pocket-twisty'), rideId, '2026-10-05T01:00:00.000Z');
    engine.outbox.set(rideId, result);
    engine.active = null;
    engine.emit('onRideState', { rideId, state: 'IDLE', previous: 'FINALIZING', reason: 'USER', atUtcMs: 3 });
    engine.emit('onRideFinished', { rideId });
    await flush();
    await flush();
    await flush();
    expect(useLiveStore.getState().engineState).toBe('IDLE');
    expect(useLiveStore.getState().warnings).toEqual([]);
    expect(useLiveStore.getState().lastFinishedRideId).toBe(rideId);
    expect(await services.rides.getRide(rideId)).not.toBeNull();
    stop();
    db.close();
  });

  it('reports a persist failure without acknowledging', async () => {
    const { db, engine, services } = await setup();
    const r = fixtureRideResult('pocket-twisty');
    engine.outbox.set(r.summary.rideId, r);
    services.rides.saveRideResult = () => Promise.reject(new Error('locked'));
    await services.bridge.sync();
    expect(useLiveStore.getState().lastPersistError).toBe('locked');
    expect(engine.acked).toEqual([]);
    db.close();
  });
});

describe('engine binding', () => {
  it('finds the engine in any module export shape', () => {
    const e = new FakeRideEngine();
    expect(engineFromModule({ RideEngine: e })).toBe(e);
    expect(engineFromModule({ default: e })).toBe(e);
    expect(engineFromModule({ createRideEngine: () => e })).toBe(e);
    expect(engineFromModule({ something: 1 })).toBeNull();
    expect(engineFromModule(null)).toBeNull();
  });

  it('the unavailable engine rejects with a code but answers the startup queries safely', async () => {
    const e = unavailableEngine();
    await expect(e.getActiveRide()).resolves.toBeNull();
    await expect(e.listPendingResults()).resolves.toEqual([]);
    const err: unknown = await e.startRide({} as never).catch((x: unknown) => x);
    expect(engineErrorCode(err)).toBe('UNSUPPORTED_PLATFORM');
    expect(isEngineError(err, 'UNSUPPORTED_PLATFORM')).toBe(true);
    expect(isEngineError(new Error('x'))).toBe(false);
    e.addListener('onLiveMetrics', () => undefined).remove();
  });
});
