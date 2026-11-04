import { requireOptionalNativeModule } from 'expo';

/** Native event payloads are JSON strings (PHASE2_PLAN D6); the wrapper parses them. */
export interface NativeEvent {
  json: string;
}

export type NativeEventName = 'onLiveMetrics' | 'onRideState' | 'onWarning' | 'onRideFinished' | 'onObdStatus' | 'onCrashAlarm';

/**
 * The Kotlin module `RideEngine` (android/.../RideEngineModule.kt) as JS sees it: every function is async and returns
 * a JSON string (or nothing); complex arguments travel as JSON strings too.
 */
export interface NativeRideEngineModule {
  getCapabilities(): Promise<string>;
  checkPermissions(): Promise<string>;
  requestPermission(kind: string): Promise<string>;
  getPowerStatus(): Promise<string>;
  openPowerSettings(target: string): Promise<string>;
  openAppSettings(): Promise<void>;

  startRide(optionsJson: string): Promise<string>;
  pauseRide(): Promise<void>;
  resumeRide(): Promise<void>;
  stopRide(): Promise<string>;
  getActiveRide(): Promise<string | null>;
  getEngineState(): Promise<string>;
  setLiveRate(hz: number): Promise<void>;
  setFeatureFlags(flagsJson: string): Promise<void>;

  listPendingResults(): Promise<string>;
  getRideResult(rideId: string): Promise<string>;
  acknowledgeRideResult(rideId: string): Promise<void>;

  listUnfinishedRides(): Promise<string>;
  resumeUnfinishedRide(rideId: string): Promise<void>;
  finalizeUnfinishedRide(rideId: string): Promise<string>;
  discardUnfinishedRide(rideId: string): Promise<void>;

  /** bikeJson: null = keep the journal's bike; else a `ReanalyzeBike` as JSON (engine.md §14). */
  reanalyzeRide(rideId: string, baselineProfileJson: string | null, bikeJson: string | null): Promise<string>;
  aggregateStyleProfiles(entriesJson: string, nowUtcMs: number): Promise<string>;
  /** v1.9: each string a JSON object with `summary` and `corners` (CONTRACTS §5.6). */
  compareSameRoad(currentJson: string, previousJsons: string[]): Promise<string>;

  listRawRides(): Promise<string>;
  exportDebugBundle(rideId: string, notes: string, includeRaw: boolean): Promise<string>;
  deleteRawRide(rideId: string): Promise<void>;
  getStorageUsage(): Promise<string>;
  setRawRetention(maxRawBytes: number): Promise<void>;
  getDiagnostics(): Promise<string>;

  obdScan(timeoutMs: number): Promise<string>;
  obdConnect(address: string): Promise<void>;
  obdDisconnect(): Promise<void>;
  obdGetStatus(): Promise<string>;
  obdReadDtcs(): Promise<string>;
  obdGetLive(): Promise<string>;

  // crash alarm + SOS (2026-11-04): JSON strings as everywhere else
  setEmergencyContacts(configJson: string): Promise<string>;
  getEmergencyContacts(): Promise<string>;
  getCrashAlarmStatus(): Promise<string>;
  testCrashAlarm(): Promise<string>;
  crashAlarmOk(): Promise<void>;
  openCrashAlarmSettings(target: string): Promise<boolean>;

  // braking drills + break/voice prompts (2026-11-04)
  analyzeBrakingDrill(rideId: string, optionsJson: string): Promise<string>;
  setVoiceSettings(settingsJson: string): Promise<string>;
  getVoiceSettings(): Promise<string>;
  testVoicePrompt(settingsJson: string): Promise<string>;

  addListener(eventName: NativeEventName, listener: (event: NativeEvent) => void): { remove(): void };
}

/** The native module on Android; null on iOS, web and in Jest. */
export function loadNativeModule(): NativeRideEngineModule | null {
  try {
    return requireOptionalNativeModule<NativeRideEngineModule>('RideEngine');
  } catch {
    return null;
  }
}
