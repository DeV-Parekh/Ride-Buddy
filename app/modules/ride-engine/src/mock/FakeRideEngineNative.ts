/**
 * A scriptable in-memory stand-in for the native `RideEngine` module, for Jest (the app's EngineBridge tests and this
 * module's wrapper tests): it keeps a tiny engine state machine, an outbox of results, records every call, lets a test
 * emit events and make the next call of a method fail with an engine error code, the way Expo rejects.
 */
import type { NativeEvent, NativeEventName, NativeRideEngineModule } from '../native';
import type { EngineErrorCode, EngineState, ReanalyzeBike, StartRideOptions, UnfinishedRide } from '../RideEngine.types';
import { sampleRideResult } from './samples';
import type { DrillPhonePosition, VoiceSettings } from '../DrillVoice.types';
import { DEFAULT_VOICE_SETTINGS, sampleBrakingDrillResult } from './drillSamples';

type Listener = (event: NativeEvent) => void;

export interface FakeCall {
  method: string;
  args: unknown[];
}

let idCounter = 0;

/** A UUIDv7-shaped id (time-ordered) without native randomness. */
export function fakeRideId(): string {
  idCounter += 1;
  const ms = (Date.now() + idCounter).toString(16).padStart(12, '0').slice(-12);
  const tail = idCounter.toString(16).padStart(12, '0').slice(-12);
  return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7000-8000-${tail}`;
}

export class FakeRideEngineNative implements NativeRideEngineModule {
  readonly calls: FakeCall[] = [];
  state: EngineState = 'IDLE';
  rideId: string | null = null;
  startedAtUtcMs = 0;
  options: StartRideOptions | null = null;
  /** rideId → RideResult JSON not yet acknowledged. */
  readonly outbox = new Map<string, string>();
  unfinished: UnfinishedRide[] = [];
  /** rideId → the bike override of its last re-analysis (the engine keeps it in the journal). */
  readonly rideBikes = new Map<string, ReanalyzeBike>();
  /** Builds the result of a stopped or finalized ride. */
  resultFor: (rideId: string) => unknown = (rideId) => sampleRideResult(rideId);
  /**
   * Builds the `compareSameRoad` reply from the parsed inputs (previous rides that are not objects with a `summary`
   * are skipped, like core). Default: no matched road.
   */
  sameRoadFor: (current: { summary: { rideId: string } }, previous: unknown[]) => unknown = (current, previous) => ({
    schemaVersion: 1,
    rideId: current.summary.rideId,
    comparedRideCount: Math.min(previous.length, 50),
    runs: [],
  });

  private readonly listeners = new Map<NativeEventName, Set<Listener>>();
  private readonly failures = new Map<string, { code: EngineErrorCode; message: string }>();

  /** The next call of [method] rejects like Expo does for a Kotlin `CodedException`. */
  failNext(method: keyof NativeRideEngineModule, code: EngineErrorCode, message = 'fake failure'): void {
    this.failures.set(method, { code, message });
  }

  /** Delivers an engine event as the native module would (payload serialised to `{ json }`). */
  emit(event: NativeEventName, payload: unknown): void {
    const e: NativeEvent = { json: JSON.stringify(payload) };
    for (const l of this.listeners.get(event) ?? []) l(e);
  }

  listenerCount(event: NativeEventName): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  private async run<T>(method: string, args: unknown[], fn: () => T): Promise<T> {
    this.calls.push({ method, args });
    await Promise.resolve();
    const f = this.failures.get(method);
    if (f) {
      this.failures.delete(method);
      throw Object.assign(new Error(`Call to function 'RideEngine.${method}' has been rejected.\n→ Caused by: ${f.message}`), {
        code: f.code,
      });
    }
    return fn();
  }

  private setState(next: EngineState, reason: 'USER' | 'RECOVERED' | 'ERROR' | 'LOW_STORAGE' | null = 'USER'): void {
    const previous = this.state;
    this.state = next;
    this.emit('onRideState', { rideId: this.rideId, state: next, previous, reason, atUtcMs: Date.now() });
  }

  getCapabilities = () =>
    this.run('getCapabilities', [], () =>
      JSON.stringify({
        platform: 'android',
        sdkInt: 35,
        manufacturer: 'Xiaomi',
        model: '22101320I',
        osVersion: '15',
        rom: { family: 'HYPEROS', name: 'HyperOS', version: 'OS2.0' },
        sensors: {
          accel: { name: 'accel', vendor: 'fake', maxRateHz: 400, fifoMaxEventCount: 3000, maxRange: 78.4, resolution: 0.0024 },
          gyro: { name: 'gyro', vendor: 'fake', maxRateHz: 400, fifoMaxEventCount: 3000, maxRange: 34.9, resolution: 0.0011 },
          baro: null,
          gameRotation: null,
          mag: null,
        },
        gnss: { present: true, hardwareModel: 'fake', yearOfHardware: 2022 },
        ble: { present: true },
        engineVersion: '0.2.0',
        coreVersion: '0.1.0',
      }),
    );

  checkPermissions = () =>
    this.run('checkPermissions', [], () =>
      JSON.stringify({
        location: 'granted',
        backgroundLocation: 'undetermined',
        notifications: 'granted',
        bluetooth: 'undetermined',
        locationServicesEnabled: true,
        gpsProviderEnabled: true,
      }),
    );

  requestPermission = (kind: string) => this.run('requestPermission', [kind], () => 'granted');

  getPowerStatus = () =>
    this.run('getPowerStatus', [], () =>
      JSON.stringify({
        ignoringBatteryOptimizations: false,
        backgroundRestricted: false,
        powerSaveMode: false,
        batteryPct: 80,
        charging: false,
        rom: { family: 'HYPEROS', name: 'HyperOS', version: 'OS2.0' },
      }),
    );

  openPowerSettings = (target: string) =>
    this.run('openPowerSettings', [target], () => JSON.stringify({ opened: true, intentUsed: 'android.settings.APPLICATION_DETAILS_SETTINGS' }));

  openAppSettings = () => this.run('openAppSettings', [], () => undefined);

  startRide = (optionsJson: string) =>
    this.run('startRide', [optionsJson], () => {
      if (this.state !== 'IDLE') {
        throw Object.assign(new Error('a ride is already being recorded'), { code: 'ALREADY_RECORDING' });
      }
      this.options = JSON.parse(optionsJson) as StartRideOptions;
      this.rideId = fakeRideId();
      this.startedAtUtcMs = Date.now();
      this.setState('STARTING');
      this.setState('RECORDING');
      return JSON.stringify({ rideId: this.rideId });
    });

  pauseRide = () =>
    this.run('pauseRide', [], () => {
      if (this.state !== 'RECORDING' && this.state !== 'PAUSED') throw Object.assign(new Error('not recording'), { code: 'NOT_RECORDING' });
      this.setState('PAUSED');
    });

  resumeRide = () =>
    this.run('resumeRide', [], () => {
      if (this.state !== 'RECORDING' && this.state !== 'PAUSED') throw Object.assign(new Error('not recording'), { code: 'NOT_RECORDING' });
      this.setState('RECORDING');
    });

  stopRide = () =>
    this.run('stopRide', [], () => {
      const id = this.rideId;
      if (id === null) throw Object.assign(new Error('not recording'), { code: 'NOT_RECORDING' });
      this.setState('STOPPING');
      this.setState('FINALIZING');
      const json = JSON.stringify(this.resultFor(id));
      this.outbox.set(id, json);
      this.rideId = null;
      this.options = null;
      this.setState('IDLE');
      this.emit('onRideFinished', { rideId: id });
      return json;
    });

  getActiveRide = () =>
    this.run('getActiveRide', [], () =>
      this.rideId === null || this.options === null
        ? null
        : JSON.stringify({
            rideId: this.rideId,
            state: this.state,
            startedAtUtcMs: this.startedAtUtcMs,
            segmentCount: 1,
            serviceRestarts: 0,
            options: this.options,
            lastLive: null,
          }),
    );

  getEngineState = () => this.run('getEngineState', [], () => this.state);
  setLiveRate = (hz: number) => this.run('setLiveRate', [hz], () => undefined);
  setFeatureFlags = (flagsJson: string) => this.run('setFeatureFlags', [flagsJson], () => undefined);

  listPendingResults = () => this.run('listPendingResults', [], () => JSON.stringify([...this.outbox.keys()]));

  getRideResult = (rideId: string) =>
    this.run('getRideResult', [rideId], () => {
      const r = this.outbox.get(rideId);
      if (r === undefined) throw Object.assign(new Error(`no result for ride ${rideId}`), { code: 'NOT_FOUND' });
      return r;
    });

  acknowledgeRideResult = (rideId: string) =>
    this.run('acknowledgeRideResult', [rideId], () => {
      if (!this.outbox.delete(rideId)) throw Object.assign(new Error(`no result for ride ${rideId}`), { code: 'NOT_FOUND' });
    });

  listUnfinishedRides = () => this.run('listUnfinishedRides', [], () => JSON.stringify(this.unfinished));

  resumeUnfinishedRide = (rideId: string) =>
    this.run('resumeUnfinishedRide', [rideId], () => {
      const u = this.unfinished.find((r) => r.rideId === rideId);
      if (!u) throw Object.assign(new Error('no unfinished ride'), { code: 'NOT_FOUND' });
      this.unfinished = this.unfinished.filter((r) => r.rideId !== rideId);
      this.rideId = rideId;
      this.startedAtUtcMs = u.startedAtUtcMs;
      this.options = { bikeId: null, declaredPlacement: null, mountIsHandlebar: true, baselineProfileJson: null, selfTest: false, featureFlags: { obd_bike_health: false, crash_detection: false } };
      this.setState('RECOVERING', 'RECOVERED');
      this.setState('RECORDING', 'RECOVERED');
    });

  finalizeUnfinishedRide = (rideId: string) =>
    this.run('finalizeUnfinishedRide', [rideId], () => {
      if (!this.unfinished.some((r) => r.rideId === rideId)) throw Object.assign(new Error('no unfinished ride'), { code: 'NOT_FOUND' });
      this.unfinished = this.unfinished.filter((r) => r.rideId !== rideId);
      const json = JSON.stringify(this.resultFor(rideId));
      this.outbox.set(rideId, json);
      this.emit('onRideFinished', { rideId });
      return json;
    });

  discardUnfinishedRide = (rideId: string) =>
    this.run('discardUnfinishedRide', [rideId], () => {
      this.unfinished = this.unfinished.filter((r) => r.rideId !== rideId);
    });

  /**
   * Like the engine: a bike override (engine.md §14) must be `{bikeId, bike}`; it replaces the ride's bike for this
   * and later re-analyses ([rideBikes]) and sets `summary.bikeId`. null keeps what the ride has.
   */
  reanalyzeRide = (rideId: string, baselineProfileJson: string | null, bikeJson: string | null = null) =>
    this.run('reanalyzeRide', [rideId, baselineProfileJson, bikeJson], () => {
      if (bikeJson !== null) {
        let o: unknown;
        try {
          o = JSON.parse(bikeJson);
        } catch {
          o = null;
        }
        if (typeof o !== 'object' || o === null || !('bikeId' in o) || !('bike' in o)) {
          throw Object.assign(new Error('reanalyzeRide bike: bikeId and bike are required'), { code: 'INVALID_ARGUMENT' });
        }
        this.rideBikes.set(rideId, o as ReanalyzeBike);
      }
      const result = this.resultFor(rideId) as { summary?: { bikeId?: string | null } };
      const bike = this.rideBikes.get(rideId);
      if (bike && result.summary) result.summary = { ...result.summary, bikeId: bike.bikeId };
      return JSON.stringify(result);
    });

  aggregateStyleProfiles = (entriesJson: string, nowUtcMs: number) =>
    this.run('aggregateStyleProfiles', [entriesJson, nowUtcMs], () => JSON.stringify({ rolling30d: null, allTime: null }));

  compareSameRoad = (currentJson: string, previousJsons: string[]) =>
    this.run('compareSameRoad', [currentJson, previousJsons], () => {
      const ride = (json: string): { summary: { rideId: string } } | null => {
        try {
          const o = JSON.parse(json) as { summary?: { rideId?: unknown } } | null;
          return typeof o?.summary?.rideId === 'string' ? (o as { summary: { rideId: string } }) : null;
        } catch {
          return null;
        }
      };
      const current = ride(currentJson);
      if (current === null) throw Object.assign(new Error('the current ride is not a ride summary with corners'), { code: 'INVALID_ARGUMENT' });
      const previous = previousJsons.map(ride).filter((r) => r !== null && r.summary.rideId !== current.summary.rideId);
      return JSON.stringify(this.sameRoadFor(current, previous));
    });

  listRawRides = () => this.run('listRawRides', [], () => '[]');
  exportDebugBundle = (rideId: string, notes: string, includeRaw: boolean) =>
    this.run('exportDebugBundle', [rideId, notes, includeRaw], () => JSON.stringify({ sizeBytes: 1024 }));
  deleteRawRide = (rideId: string) => this.run('deleteRawRide', [rideId], () => undefined);
  getStorageUsage = () =>
    this.run('getStorageUsage', [], () => JSON.stringify({ rawBytes: 0, freeBytes: 8_000_000_000, maxRawBytes: 2_147_483_648 }));
  setRawRetention = (maxRawBytes: number) => this.run('setRawRetention', [maxRawBytes], () => undefined);
  getDiagnostics = () => this.run('getDiagnostics', [], () => JSON.stringify({ lines: [] }));

  obdScan = (timeoutMs: number) => this.run('obdScan', [timeoutMs], () => '[]');
  obdConnect = (address: string) => this.run('obdConnect', [address], () => undefined);
  obdDisconnect = () => this.run('obdDisconnect', [], () => undefined);
  obdGetStatus = () =>
    this.run('obdGetStatus', [], () => JSON.stringify({ state: 'DISABLED', adapter: null, protocol: null, supportedSignals: [], lastError: null }));
  obdReadDtcs = () => this.run('obdReadDtcs', [], () => JSON.stringify({ stored: [], pending: [] }));
  obdGetLive = () =>
    this.run('obdGetLive', [], () =>
      JSON.stringify({
        connected: false, supportedSignals: [], engineRpm: null, coolantTempC: null, intakeAirTempC: null, throttlePct: null,
        engineLoadPct: null, mapPa: null, mafKgps: null, o2Voltage1V: null, stftPct: null, ltftPct: null, batteryV: null,
        vehicleSpeedMps: null, milOn: null, dtcCount: null, timingAdvanceRad: null, runtimeS: null, adapterVoltageV: null, ageMs: null,
      }),
    );

  /** The engine's stored emergency contacts (crash SOS, 2026-11-04). */
  sosConfig: { contacts: { name: string; phone: string }[]; riderName: string | null; consentGranted: boolean; consentNoticeVersion: string | null } = {
    contacts: [],
    riderName: null,
    consentGranted: false,
    consentNoticeVersion: null,
  };
  setEmergencyContacts = (configJson: string) =>
    this.run('setEmergencyContacts', [configJson], () => {
      this.sosConfig = JSON.parse(configJson) as FakeRideEngineNative['sosConfig'];
      return JSON.stringify({ ...this.sosConfig, updatedAtUtcMs: Date.now() });
    });
  getEmergencyContacts = () => this.run('getEmergencyContacts', [], () => JSON.stringify(this.sosConfig));
  getCrashAlarmStatus = () =>
    this.run('getCrashAlarmStatus', [], () =>
      JSON.stringify({
        setup: {
          smsPermission: 'undetermined', telephony: true, fullScreenIntent: true, notifications: true, alarmChannelEnabled: true,
          alarmVolume: 5, alarmVolumeMax: 7, sdkInt: 34, contacts: this.sosConfig.contacts.length,
          consentGranted: this.sosConfig.consentGranted, crashDetectionFlag: false,
        },
        alarm: null,
      }),
    );
  testCrashAlarm = () =>
    this.run('testCrashAlarm', [], () =>
      JSON.stringify({
        phase: 'COUNTDOWN', cause: 'TEST', remainingS: 30, countdownS: 30, startedAtUtcMs: Date.now(), endedAtUtcMs: null, endReason: null,
        sentTo: 0, failed: 0, recipients: this.sosConfig.contacts.length, message: 'SOS from Ride Buddy: test', armed: false, rideId: null,
      }),
    );
  crashAlarmOk = () => this.run('crashAlarmOk', [], () => undefined);
  openCrashAlarmSettings = (target: string) => this.run('openCrashAlarmSettings', [target], () => true);

  // braking drills + break/voice prompts (DrillVoice.types.ts)
  /** Builds the `analyzeBrakingDrill` reply for a ride and the parsed options. */
  drillFor: (rideId: string, options: { phonePosition?: DrillPhonePosition }) => unknown = (rideId, options) =>
    sampleBrakingDrillResult(rideId, undefined, options.phonePosition ?? 'TROUSER_POCKET');
  voiceSettings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS };
  voiceTestOutcome = 'SPOKEN';
  analyzeBrakingDrill = (rideId: string, optionsJson: string) =>
    this.run('analyzeBrakingDrill', [rideId, optionsJson], () => JSON.stringify(this.drillFor(rideId, JSON.parse(optionsJson) as { phonePosition?: DrillPhonePosition })));
  setVoiceSettings = (settingsJson: string) =>
    this.run('setVoiceSettings', [settingsJson], () => {
      this.voiceSettings = JSON.parse(settingsJson) as VoiceSettings;
      return JSON.stringify(this.voiceSettings);
    });
  getVoiceSettings = () => this.run('getVoiceSettings', [], () => JSON.stringify(this.voiceSettings));
  testVoicePrompt = (settingsJson: string) => this.run('testVoicePrompt', [settingsJson], () => JSON.stringify({ outcome: this.voiceTestOutcome }));

  addListener = (eventName: NativeEventName, listener: Listener) => {
    let set = this.listeners.get(eventName);
    if (!set) {
      set = new Set();
      this.listeners.set(eventName, set);
    }
    set.add(listener);
    return {
      remove: () => {
        this.listeners.get(eventName)?.delete(listener);
      },
    };
  };
}
