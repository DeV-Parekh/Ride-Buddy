import type {
  ActiveRide,
  Capabilities,
  EngineErrorCode,
  EngineState,
  LiveMetrics,
  PermissionsState,
  PowerStatus,
  ReanalyzeBike,
  RideEngineApi,
  RideEngineEvents,
  RideResult,
  RidingStyleProfile,
  SameRoadResult,
  SameRoadRideInput,
  StartRideOptions,
  UnfinishedRide,
} from '@/engine/types';

class FakeEngineError extends Error {
  constructor(readonly code: EngineErrorCode) {
    super(code);
  }
}

type Listener = (p: unknown) => void;

/**
 * In-memory engine implementing the PHASE2_PLAN §1.2 API for tests: an outbox of results, unfinished rides, events
 * that tests emit by hand, and a call log.
 */
export class FakeRideEngine implements RideEngineApi {
  calls: { name: string; args: unknown[] }[] = [];
  state: EngineState = 'IDLE';
  active: ActiveRide | null = null;
  outbox = new Map<string, RideResult>();
  acked: string[] = [];
  unfinished: UnfinishedRide[] = [];
  nextResult: RideResult | null = null;
  rolling: { rolling30d: RidingStyleProfile | null; allTime: RidingStyleProfile | null } = { rolling30d: null, allTime: null };
  permissions: PermissionsState = {
    location: 'granted',
    backgroundLocation: 'denied',
    notifications: 'granted',
    bluetooth: 'undetermined',
    locationServicesEnabled: true,
    gpsProviderEnabled: true,
  };
  power: PowerStatus = {
    ignoringBatteryOptimizations: true,
    backgroundRestricted: false,
    powerSaveMode: false,
    batteryPct: 80,
    charging: false,
    rom: { family: 'HYPEROS', name: 'Xiaomi HyperOS', version: 'OS2.0.1' },
  };
  /** Reply of `compareSameRoad`; null → an empty comparison for the current ride. */
  sameRoad: SameRoadResult | null = null;
  failNext: Partial<Record<keyof RideEngineApi, EngineErrorCode>> = {};
  private listeners = new Map<string, Set<Listener>>();

  private track(name: keyof RideEngineApi, args: unknown[]): void {
    this.calls.push({ name, args });
    const code = this.failNext[name];
    if (code) {
      this.failNext = Object.fromEntries(Object.entries(this.failNext).filter(([k]) => k !== name));
      throw new FakeEngineError(code);
    }
  }

  private async call<T>(name: keyof RideEngineApi, args: unknown[], fn: () => T | Promise<T>): Promise<T> {
    this.track(name, args);
    return fn();
  }

  listenerCount(event: keyof RideEngineEvents): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  emit<E extends keyof RideEngineEvents>(event: E, payload: RideEngineEvents[E]): void {
    for (const l of this.listeners.get(event) ?? []) l(payload);
  }

  addListener<E extends keyof RideEngineEvents>(event: E, cb: (p: RideEngineEvents[E]) => void) {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    set.add(cb as Listener);
    this.listeners.set(event, set);
    return { remove: () => void set.delete(cb as Listener) };
  }

  getCapabilities(): Promise<Capabilities> {
    return this.call('getCapabilities', [], () => ({
      platform: 'android' as const,
      sdkInt: 35,
      manufacturer: 'Xiaomi',
      model: '22101320I',
      osVersion: '15',
      rom: this.power.rom,
      sensors: { accel: null, gyro: null, baro: null, gameRotation: null, mag: null },
      gnss: { present: true, hardwareModel: null, yearOfHardware: null },
      ble: { present: true },
      engineVersion: '0.2.0-test',
      coreVersion: '0.1.0',
    }));
  }
  checkPermissions() {
    return this.call('checkPermissions', [], () => ({ ...this.permissions }));
  }
  requestPermission(kind: Parameters<RideEngineApi['requestPermission']>[0]) {
    return this.call('requestPermission', [kind], () => {
      if (kind === 'location') this.permissions.location = 'granted';
      if (kind === 'notifications') this.permissions.notifications = 'granted';
      return 'granted' as const;
    });
  }
  getPowerStatus() {
    return this.call('getPowerStatus', [], () => ({ ...this.power }));
  }
  openPowerSettings(target: Parameters<RideEngineApi['openPowerSettings']>[0]) {
    return this.call('openPowerSettings', [target], () => ({ opened: true, intentUsed: target }));
  }
  openAppSettings() {
    return this.call('openAppSettings', [], () => undefined);
  }
  startRide(options: StartRideOptions) {
    return this.call('startRide', [options], () => {
      if (this.active) throw new FakeEngineError('ALREADY_RECORDING');
      const rideId = `0192f000-0000-7000-8000-${String(this.calls.length).padStart(12, '0')}`;
      this.active = { rideId, state: 'RECORDING', startedAtUtcMs: 1_760_000_000_000, segmentCount: 1, serviceRestarts: 0, options, lastLive: null };
      this.state = 'RECORDING';
      return { rideId };
    });
  }
  pauseRide() {
    return this.call('pauseRide', [], () => {
      this.state = 'PAUSED';
    });
  }
  resumeRide() {
    return this.call('resumeRide', [], () => {
      this.state = 'RECORDING';
    });
  }
  stopRide() {
    return this.call('stopRide', [], () => {
      if (!this.active || !this.nextResult) throw new FakeEngineError('NOT_RECORDING');
      const r = this.nextResult;
      this.outbox.set(r.summary.rideId, r);
      this.active = null;
      this.state = 'IDLE';
      return r;
    });
  }
  getActiveRide() {
    return this.call('getActiveRide', [], () => this.active);
  }
  getEngineState() {
    return this.call('getEngineState', [], () => this.state);
  }
  setLiveRate(hz: 1 | 2 | 5) {
    return this.call('setLiveRate', [hz], () => undefined);
  }
  setFeatureFlags(flags: StartRideOptions['featureFlags']) {
    return this.call('setFeatureFlags', [flags], () => undefined);
  }
  listPendingResults() {
    return this.call('listPendingResults', [], () => [...this.outbox.keys()]);
  }
  getRideResult(rideId: string) {
    return this.call('getRideResult', [rideId], () => {
      const r = this.outbox.get(rideId);
      if (!r) throw new FakeEngineError('NOT_FOUND');
      return r;
    });
  }
  acknowledgeRideResult(rideId: string) {
    return this.call('acknowledgeRideResult', [rideId], () => {
      if (!this.outbox.delete(rideId)) throw new FakeEngineError('NOT_FOUND');
      this.acked.push(rideId);
    });
  }
  listUnfinishedRides() {
    return this.call('listUnfinishedRides', [], () => [...this.unfinished]);
  }
  resumeUnfinishedRide(rideId: string) {
    return this.call('resumeUnfinishedRide', [rideId], () => {
      this.unfinished = this.unfinished.filter((u) => u.rideId !== rideId);
    });
  }
  finalizeUnfinishedRide(rideId: string) {
    return this.call('finalizeUnfinishedRide', [rideId], () => {
      if (!this.nextResult) throw new FakeEngineError('NOT_FOUND');
      this.unfinished = this.unfinished.filter((u) => u.rideId !== rideId);
      this.outbox.set(this.nextResult.summary.rideId, this.nextResult);
      return this.nextResult;
    });
  }
  discardUnfinishedRide(rideId: string) {
    return this.call('discardUnfinishedRide', [rideId], () => {
      this.unfinished = this.unfinished.filter((u) => u.rideId !== rideId);
    });
  }
  /** Like the engine, a bike override sets `summary.bikeId` of the re-analysed result. */
  reanalyzeRide(rideId: string, baselineProfileJson: string | null, bike?: ReanalyzeBike) {
    return this.call('reanalyzeRide', bike === undefined ? [rideId, baselineProfileJson] : [rideId, baselineProfileJson, bike], () => {
      if (!this.nextResult) throw new FakeEngineError('NOT_FOUND');
      return bike === undefined ? this.nextResult : { ...this.nextResult, summary: { ...this.nextResult.summary, bikeId: bike.bikeId } };
    });
  }
  aggregateStyleProfiles(entries: { endedAtUtcMs: number; profileJson: string }[], nowUtcMs: number) {
    return this.call('aggregateStyleProfiles', [entries, nowUtcMs], () => this.rolling);
  }
  compareSameRoad(current: SameRoadRideInput, previous: SameRoadRideInput[]) {
    return this.call('compareSameRoad', [current, previous], () => {
      const cur = typeof current === 'string' ? (JSON.parse(current) as { summary: { rideId: string } }) : current;
      return this.sameRoad ?? { schemaVersion: 1 as const, rideId: cur.summary.rideId, comparedRideCount: previous.length, runs: [] };
    });
  }
  listRawRides() {
    return this.call('listRawRides', [], () => []);
  }
  exportDebugBundle(rideId: string, opts: { notes: string; includeRaw: boolean }) {
    return this.call('exportDebugBundle', [rideId, opts], () => ({ sizeBytes: 1234 }));
  }
  deleteRawRide(rideId: string) {
    return this.call('deleteRawRide', [rideId], () => undefined);
  }
  getStorageUsage() {
    return this.call('getStorageUsage', [], () => ({ rawBytes: 30e6, freeBytes: 20e9, maxRawBytes: 2 * 1024 ** 3 }));
  }
  setRawRetention(maxRawBytes: number) {
    return this.call('setRawRetention', [maxRawBytes], () => undefined);
  }
  getDiagnostics() {
    return this.call('getDiagnostics', [], () => ({ lines: ['{"event":"service_create"}'] }));
  }
  obdScan(timeoutMs: number) {
    return this.call('obdScan', [timeoutMs], (): { address: string; name: string | null; rssi: number }[] => {
      throw new FakeEngineError('FEATURE_DISABLED');
    });
  }
  obdConnect(address: string) {
    return this.call('obdConnect', [address], () => {
      throw new FakeEngineError('FEATURE_DISABLED');
    });
  }
  obdDisconnect() {
    return this.call('obdDisconnect', [], () => undefined);
  }
  obdGetStatus() {
    return this.call('obdGetStatus', [], () => ({ state: 'DISABLED' as const, adapter: null, protocol: null, supportedSignals: [], lastError: null }));
  }
  obdReadDtcs() {
    return this.call('obdReadDtcs', [], (): { stored: string[]; pending: string[] } => {
      throw new FakeEngineError('FEATURE_DISABLED');
    });
  }
}

/** A plausible LiveMetrics snapshot for UI tests. */
export function sampleLive(rideId: string, over: Partial<LiveMetrics> = {}): LiveMetrics {
  const mv = (value: number | null, confidence: 'high' | 'medium' | 'low' | null = 'high', sd: number | null = 0.1) => ({
    value,
    confidence: value === null ? null : confidence,
    sd: value === null ? null : sd,
  });
  return {
    schemaVersion: 1,
    rideId,
    tNs: 1_000_000_000,
    utcMs: 1_760_000_000_000,
    state: 'RECORDING',
    motion: 'MOVING',
    elapsedS: 5025,
    movingTimeS: 4323,
    stoppedTimeS: 702,
    placement: 'BODY',
    placementConfidence: 'high',
    gnss: { status: 'FIX', hAccM: 4, satellitesUsed: 14, fixAgeS: 0.4 },
    position: { lat: 12.97, lon: 77.59, altM: 900, altRef: 'MSL', hAccM: 4 },
    courseRad: 1.2,
    speedMps: mv(17.88),
    maxSpeedMps: mv(27.1),
    avgSpeedMps: mv(12.7),
    movingAvgSpeedMps: mv(14.8),
    distanceM: mv(64234, 'high', 300),
    elevationGainM: mv(120, 'low', 20),
    elevationLossM: mv(110, 'low', 20),
    elevationSource: 'GNSS',
    leanRad: mv(-0.4, 'medium', 0.06),
    leanMethod: 'KINEMATIC',
    maxLeanLeftRad: mv(0.55),
    maxLeanRightRad: mv(0.6),
    longAccelMps2: mv(-2.1),
    latAccelMps2: mv(-3.0),
    yawRateRadps: -0.2,
    longJerkMps3: 0.5,
    maxBrakingMps2: mv(5.1),
    maxAccelMps2: mv(3.2),
    maxLatAccelMps2: mv(6.4),
    corner: { index: 41, direction: 'LEFT', phase: 'APEX' },
    cornerCount: 41,
    braking: { active: false, inCorner: false },
    crashCandidate: false,
    dataQuality: { accelRateHz: 199.5, gyroRateHz: 199.5, baroAvailable: false, gnssGapS: 0, imuGapS: 0, mockLocation: false },
    obd: null,
    ...over,
  };
}
