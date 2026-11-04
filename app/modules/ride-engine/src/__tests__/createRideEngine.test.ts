import {
  createRideEngine,
  EngineError,
  FakeRideEngineNative,
  isEngineError,
  sampleLiveMetrics,
  unavailableRideEngine,
  type LiveMetrics,
  type RideStateEvent,
  type StartRideOptions,
  type WarningEvent,
} from '..';

const options: StartRideOptions = {
  bikeId: 'bike-1',
  declaredPlacement: 'BODY',
  mountIsHandlebar: true,
  baselineProfileJson: null,
  selfTest: false,
  featureFlags: { obd_bike_health: false, crash_detection: false },
  liveRateHz: 5,
};

describe('createRideEngine', () => {
  it('runs a ride through start, pause, resume and stop with parsed events and result', async () => {
    const native = new FakeRideEngineNative();
    const engine = createRideEngine(native, { validation: 'strict' });
    const states: RideStateEvent[] = [];
    const finished: string[] = [];
    const subs = [
      engine.addListener('onRideState', (e) => states.push(e)),
      engine.addListener('onRideFinished', (e) => finished.push(e.rideId)),
    ];

    const { rideId } = await engine.startRide(options);
    expect(JSON.parse(native.calls[0]!.args[0] as string)).toEqual(options);
    expect(await engine.getEngineState()).toBe('RECORDING');
    const active = await engine.getActiveRide();
    expect(active?.rideId).toBe(rideId);
    expect(active?.options.bikeId).toBe('bike-1');

    await engine.pauseRide();
    await engine.resumeRide();
    const result = await engine.stopRide();
    expect(result.summary.rideId).toBe(rideId);
    expect(result.selfTest).toBe(false);
    expect(states.map((s) => s.state)).toEqual(['STARTING', 'RECORDING', 'PAUSED', 'RECORDING', 'STOPPING', 'FINALIZING', 'IDLE']);
    expect(finished).toEqual([rideId]);

    expect(await engine.listPendingResults()).toEqual([rideId]);
    expect((await engine.getRideResult(rideId)).summary.rideId).toBe(rideId);
    await engine.acknowledgeRideResult(rideId);
    expect(await engine.listPendingResults()).toEqual([]);
    expect(await engine.getActiveRide()).toBeNull();

    subs.forEach((s) => s.remove());
    expect(native.listenerCount('onRideState')).toBe(0);
  });

  it('maps native rejections to EngineError with the code, a clean message and the details', async () => {
    const native = new FakeRideEngineNative();
    const engine = createRideEngine(native, { validation: 'strict' });
    native.failNext('startRide', 'PERMISSION_DENIED', 'precise location is needed\n@details {"permission":"location"}');
    const err: unknown = await engine.startRide(options).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(isEngineError(err, 'PERMISSION_DENIED')).toBe(true);
    const e = err as EngineError;
    expect(e.message).toBe('precise location is needed');
    expect(e.details).toEqual({ permission: 'location' });

    await expect(engine.pauseRide()).rejects.toMatchObject({ code: 'NOT_RECORDING' });
    await expect(engine.getRideResult('01928f3e-7c1a-7b4e-9a2d-000000000099')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('parses live metrics and drops (and reports) malformed events in strict mode', () => {
    const native = new FakeRideEngineNative();
    const violations: string[] = [];
    const engine = createRideEngine(native, { validation: 'strict', onContractViolation: (what) => violations.push(what) });
    const live: LiveMetrics[] = [];
    const warnings: WarningEvent[] = [];
    engine.addListener('onLiveMetrics', (m) => live.push(m));
    engine.addListener('onWarning', (w) => warnings.push(w));

    native.emit('onLiveMetrics', sampleLiveMetrics('01928f3e-7c1a-7b4e-9a2d-000000000003'));
    native.emit('onLiveMetrics', { schemaVersion: 1, rideId: 'x' });
    native.emit('onWarning', { code: 'low_battery', severity: 'warn', rideId: 'r', atUtcMs: 1, details: { pct: 14 } });
    native.emit('onWarning', { code: 'engine_disconnected', severity: 'warn', rideId: null, atUtcMs: 2, details: {} });
    native.emit('onWarning', { code: 'low_battery', severity: 'info', rideId: 'r', atUtcMs: 3, details: { pct: 30, cleared: true } });

    expect(live).toHaveLength(1);
    expect(live[0]?.speedMps.value).toBeCloseTo(13.9);
    expect(warnings.map((w) => w.code)).toEqual(['low_battery', 'engine_disconnected', 'low_battery']);
    expect(warnings[2]?.details.cleared).toBe(true);
    expect(violations).toEqual(['onLiveMetrics']);
  });

  it('rejects a result that breaks the contract in strict mode and passes it through in warn mode', async () => {
    const strictNative = new FakeRideEngineNative();
    strictNative.resultFor = (rideId) => ({ schemaVersion: 1, summary: { rideId } });
    const strict = createRideEngine(strictNative, { validation: 'strict' });
    await strict.startRide(options);
    await expect(strict.stopRide()).rejects.toMatchObject({ code: 'INTERNAL' });

    const warnNative = new FakeRideEngineNative();
    warnNative.resultFor = (rideId) => ({ schemaVersion: 1, summary: { rideId } });
    const reports: string[] = [];
    const warn = createRideEngine(warnNative, { validation: 'warn', onContractViolation: (what) => reports.push(what) });
    const { rideId } = await warn.startRide(options);
    const r = await warn.stopRide();
    expect(r.summary.rideId).toBe(rideId);
    expect(reports).toEqual(['stopRide']);
  });

  it('serialises complex arguments for the native side', async () => {
    const native = new FakeRideEngineNative();
    const engine = createRideEngine(native, { validation: 'strict' });
    await engine.setFeatureFlags({ obd_bike_health: true, crash_detection: false });
    await engine.aggregateStyleProfiles([{ endedAtUtcMs: 5, profileJson: '{}' }], 10);
    await engine.exportDebugBundle('01928f3e-7c1a-7b4e-9a2d-000000000004', { notes: 'trip 123 km', includeRaw: true });
    expect(native.calls.map((c) => [c.method, ...c.args])).toEqual([
      ['setFeatureFlags', '{"obd_bike_health":true,"crash_detection":false}'],
      ['aggregateStyleProfiles', '[{"endedAtUtcMs":5,"profileJson":"{}"}]', 10],
      ['exportDebugBundle', '01928f3e-7c1a-7b4e-9a2d-000000000004', 'trip 123 km', true],
    ]);
    expect(await engine.requestPermission('location')).toBe('granted');
    expect((await engine.getCapabilities()).rom.family).toBe('HYPEROS');
    expect((await engine.obdGetStatus()).state).toBe('DISABLED');
  });

  it('re-analyses with a bike override, keeps the journal bike without one and rejects a bad override', async () => {
    const native = new FakeRideEngineNative();
    const engine = createRideEngine(native, { validation: 'strict' });
    const id = '01928f3e-7c1a-7b4e-9a2d-000000000009';
    const plain = await engine.reanalyzeRide(id, null);
    const passion = { tyreFrontWidthMm: 80, tyreRearWidthMm: 100, leanClass: 'COMMUTER' as const };
    const changed = await engine.reanalyzeRide(id, '{"scope":"ROLLING_30D"}', { bikeId: 'bike-2', bike: passion });
    expect(changed.summary.bikeId).toBe('bike-2');
    await engine.reanalyzeRide(id, null, { bikeId: null, bike: null });
    await engine.reanalyzeRide(id, null, { bikeId: 'b', bike: { tyreFrontWidthMm: null, tyreRearWidthMm: null, leanClass: null } });
    expect(native.calls.map((c) => c.args)).toEqual([
      [id, null, null],
      [id, '{"scope":"ROLLING_30D"}', JSON.stringify({ bikeId: 'bike-2', bike: passion })],
      [id, null, '{"bikeId":null,"bike":null}'],
      [id, null, '{"bikeId":"b","bike":null}'], // all unknown = no geometry
    ]);
    expect(plain.summary.rideId).toBe(id);

    const bad: unknown[] = [
      null,
      { bikeId: '', bike: null },
      { bikeId: 5, bike: null },
      { bikeId: 'b', bike: { ...passion, tyreFrontWidthMm: Number.NaN } },
      { bikeId: 'b', bike: { ...passion, tyreRearWidthMm: Number.POSITIVE_INFINITY } },
      { bikeId: 'b', bike: { ...passion, tyreRearWidthMm: 9000 } },
      { bikeId: 'b', bike: { ...passion, tyreFrontWidthMm: 39 } },
      { bikeId: 'b', bike: { ...passion, tyreFrontWidthMm: '80' } },
      { bikeId: 'b', bike: { ...passion, leanClass: 'HYPERBIKE' } },
      { bikeId: 'b', bike: 'COMMUTER' },
    ];
    for (const b of bad) {
      await expect(engine.reanalyzeRide(id, null, b as never)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(native.calls).toHaveLength(4); // none of the bad ones reached the native side
    await expect(unavailableRideEngine().reanalyzeRide(id, null, { bikeId: null, bike: null })).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
  });

  it('recovers an unfinished ride or finalizes it from disk', async () => {
    const native = new FakeRideEngineNative();
    const engine = createRideEngine(native, { validation: 'strict' });
    const base = { startedAtUtcMs: 1, lastSampleUtcMs: 2, recordedS: 600, segmentCount: 1, totalBytes: 1000, reason: 'PROCESS_DIED' as const };
    native.unfinished = [
      { rideId: '01928f3e-7c1a-7b4e-9a2d-00000000000a', canResume: true, ...base },
      { rideId: '01928f3e-7c1a-7b4e-9a2d-00000000000b', canResume: false, ...base },
    ];
    const list = await engine.listUnfinishedRides();
    expect(list.map((u) => u.canResume)).toEqual([true, false]);
    await engine.resumeUnfinishedRide('01928f3e-7c1a-7b4e-9a2d-00000000000a');
    expect(await engine.getEngineState()).toBe('RECORDING');
    const r = await engine.finalizeUnfinishedRide('01928f3e-7c1a-7b4e-9a2d-00000000000b');
    expect(r.summary.rideId).toBe('01928f3e-7c1a-7b4e-9a2d-00000000000b');
    expect(await engine.listUnfinishedRides()).toEqual([]);
  });

  it('is the unavailable engine without a native module', async () => {
    const engine = createRideEngine(null);
    await expect(engine.startRide(options)).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
    expect(await engine.getActiveRide()).toBeNull();
    expect(await engine.listPendingResults()).toEqual([]);
    expect(await engine.getEngineState()).toBe('IDLE');
    engine.addListener('onLiveMetrics', () => undefined).remove();
    expect((await unavailableRideEngine().obdGetStatus()).state).toBe('DISABLED');
  });
});
