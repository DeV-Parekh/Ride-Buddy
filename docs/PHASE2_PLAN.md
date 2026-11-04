# Ride Buddy — Phase 2 Plan (shared build contract)

Status: v1, 2026-10-05. Owner: Phase 2 Architect. Binding for the **engine**, **app** and **CI** teams, who build in parallel against it.
Read with: `docs/PROJECT_STATUS.md` (§2 founder decisions are binding), `docs/ARCHITECTURE.md`, `docs/CONTRACTS.md`.
Precedence: CONTRACTS.md wins for wire/data formats; this file wins for Phase 2 module boundaries, the engine⇄JS API, the local data model and CI.
Research and sources for the version/platform facts used here: `docs/research/phase2-architect.md`.

**Exit criterion (from the brief).** The founder installs an APK on his POCO X5 Pro (HyperOS, Android 14/15), rides his Royal Enfield
Guerrilla 450 for 3 h, phone in pocket, YouTube/music in use, and gets a gap-free recording, a plausible ride summary and a Bike
Riding Analysis. He then sideloads the APK onto 10–15 friends' Android phones.

**Phase 2 is local-first.** No account, no backend, no network needed. Supabase, Cloudflare and Firebase are not set up. Rides are
recorded, analysed and stored on the device. Sign-in, sync and group rides are Phase 3: this plan defines the seams (§2.5) and does not
use them.

Contents: 0 Decisions and ownership · 1 Engine ⇄ JS contract · 2 App structure and local data · 3 Design system and analysis rules ·
4 CI, release and install · 5 Verification and field test · 6 Open items

---

## 0. Decisions and ownership

### 0.1 Platform versions (checked against npm on 2026-10-05)

| Item | Version | Note |
|---|---|---|
| Expo SDK | **57** (`expo@57.0.x`, latest stable, released 2026-06-30) | SDK 58 exists only as canary/`next` → not used |
| React Native / React | 0.86.x / 19.2.x (as pinned by `expo@57` `bundledNativeModules.json`) | New Architecture only (legacy arch removed since SDK 55) |
| Android toolchain (from the SDK 57 template + RN 0.86 version catalog) | Gradle wrapper 9.3.1, AGP 8.12.0, compileSdk 36, targetSdk 36, NDK 27.1 | The app does not override these, except `minSdkVersion` and `kotlinVersion` below |
| `minSdkVersion` | **29** (Android 10), via `expo-build-properties` | Typed FGS attributes, `Location.speedAccuracyMetersPerSecond`, modern BLE; Android ≤ 9 is out of scope |
| `kotlinVersion` | **2.2.21**, via `expo-build-properties` | The same compiler as `/core` (KGP 2.2.21). Expo 57 lists 2.2.21 as supported (its KSP lookup table) |
| Install all Expo packages with | `npx expo install <pkg>` | It pins the SDK-57 compatible versions (e.g. react-native-maps 1.27.2, Skia 2.6.2, Reanimated 4.5.1) |

Always use the versions `npx expo install` picks. Do not copy the "latest" version from npm.

### 0.2 Key architecture decisions

| # | Decision | Why |
|---|---|---|
| D1 | The recording engine runs in a **separate process `:engine`** (`android:process=":engine"` on the service). The Expo module in the main (UI) process is a thin client over a bound-service `Messenger` IPC | The engine survives a JS/Hermes/Fabric crash, a JS reload, and the UI process being reclaimed while YouTube runs. The FGS process stays small (core + sensors, ~40–60 MB) at foreground-service priority, while the RN heap (~200 MB) can be reclaimed as a cached process. Moving back to a single process only means deleting the manifest attribute, because `Messenger` binding works in the same process too |
| D2 | **GNSS = `LocationManager.GPS_PROVIDER` at 1 Hz** (`LocationRequest` interval 1000 ms, `QUALITY_HIGH_ACCURACY`), not the fused provider | CONTRACTS §2: core needs chipset Doppler speed + `speedAccuracyMetersPerSecond` without the fused provider's smoothing, Wi-Fi/cell blending or variable latency. Requesting faster than 1 Hz is out of scope (core is tuned and simulated at 1 Hz) |
| D3 | **IMU**: accel + gyro at 200 Hz (`samplingPeriodUs = 5000`, `maxReportLatencyUs = 200_000`), game rotation vector at 50 Hz, barometer at ≤ 10 Hz if present. Magnetometer is not recorded in v1 | 200 Hz is the Android 12+ cap without `HIGH_SAMPLING_RATE_SENSORS` (not requested). Batching cuts callback overhead, and 200 ms keeps live latency low. `onMag`/`onAttitude` are no-ops in core, but attitude is cheap to record for later research |
| D4 | A **`PARTIAL_WAKE_LOCK`** is held for the whole recording (acquired with a 4 h timeout and re-acquired every hour) | Non-wake-up sensor FIFOs drop samples while the CPU suspends with the screen off. A ride recorder must keep the CPU awake. The location FGS alone does not do that |
| D5 | **`/core` is consumed as a prebuilt Maven artifact**: `core` publishes `app.ridebuddy:ridebuddy-core-jvm:<version>` to `core/build/engine-repo` (Gradle task `publishAllPublicationsToEngineLocalRepository`). The engine's `build.gradle` adds that directory as a Maven repository and depends on `ridebuddy-core-jvm`. Core's jvm compilation targets **JVM 17 bytecode** | A Gradle composite build (`includeBuild("../../core")`) puts core's KGP 2.2.21 / Gradle 8.14 build inside the RN/Expo Gradle 9.3 build, next to the RN settings plugin and Expo autolinking. Plugin classloader and version clashes are likely, and nobody can debug them locally (no Android SDK here). Compiling core sources into the module breaks on `expect`/`actual` and needs the serialization plugin twice. A published jar keeps the two builds independent and also brings `kotlinx-serialization-json` in transitively. JVM 17 bytecode avoids D8 and inline-target mismatches with RN modules, which compile to 17. Android accepts a KMP `jvm` jar (core's `jvmMain` uses only `java.util.zip` and `java.io`, both present on Android) |
| D6 | **Engine → JS payloads are JSON strings produced by core's `RideJson`.** They cross IPC and the Expo bridge as strings, and the TS wrapper parses them (and validates them with zod in dev/tests) | The JSON is byte-identical to the contract and to `docs/fixtures/core-payloads.v1.json`, so no field can drift through hand-written Kotlin→Map mapping. Parsing 5 small JSONs/s is negligible |
| D7 | **Crash recovery = replay.** After process death the engine rebuilds `RideProcessor` by replaying the ride's own `.rbr` segments (deterministic, CONTRACTS §6.7), then continues in a new segment | Core state is in memory only, so replay is the one exact way to restore it. This needs the minimal core addition `RbrReplay.restore` (§0.4) |
| D8 | **Permissions are requested by the ride-engine module** (`requestPermission`), not by `expo-location` / `expo-notifications` | One owner for the manifest and for permission state. It avoids `expo-location` pulling in its own background-location/FGS manifest entries |
| D9 | **`ACCESS_BACKGROUND_LOCATION` is not requested in onboarding.** It is an opt-in under Settings → Recording reliability ("Resume GPS automatically if the system interrupts a ride") | A user-started location FGS keeps while-in-use location for the whole ride (Android 11+ rules). Background location only matters when the system restarts a killed service from the background (§1.6) |
| D10 | Activity recognition is **not used** | Core detects motion itself. That is one permission fewer |
| D11 | Local DB = **expo-sqlite** behind a small `Db` interface, so migrations and repositories run against real SQLite in Jest (better-sqlite3 adapter) | Migrations get tested for real, with no mocks |
| D12 | Charts: **victory-native 42 (Skia-based)** on `@shopify/react-native-skia` | Maintained (Aug 2026 release). Its peers (Skia ≥ 2.6, Reanimated ≥ 3.19, Gesture Handler) match the SDK 57 pins. It draws on the GPU, which is smooth on the long corner charts |
| D13 | Maps: `react-native-maps` (Google provider) only when a key was injected at build time. Otherwise a Skia/SVG route drawing (§2.6) | Google Maps SDK crashes (`IllegalStateException: API key not found`) if `MapView` mounts without the manifest key |
| D14 | Server state / caching in JS: **TanStack Query** over the repositories. Live engine state: **zustand** | Query invalidation after a ride is saved. The same hooks keep working when Phase 3 adds remote sources |

### 0.3 Ownership (each team edits only its area + `docs/research/<team>.md`)

| Team | Owns | Must not touch |
|---|---|---|
| **Engine** | `app/modules/ride-engine/**` (Kotlin, TS wrapper `src/`, config plugin `plugin/`, JVM tests, `verify/`), the minimal core additions in §0.4 (`core/**` limited to those), the CONTRACTS changelog entry for them, `docs/research/ride-engine.md` | `app/src/**`, workflows |
| **App** | `app/**` except `app/modules/ride-engine/**`, `app/credentials/**` and `app/plugins/withInternalSigning.js`; includes `app/package.json`, `app/app.config.ts`, `app/src/**`, `docs/research/app.md` | engine Kotlin, workflows |
| **CI** | `.github/workflows/**`, `app/credentials/**`, `app/plugins/withInternalSigning.js`, `docs/INSTALL_ANDROID.md` (founder install/update guide), `docs/research/ci.md` | app source, engine source |

Shared-file protocol: the app team owns `app/package.json` and `app/app.config.ts`. The engine team asks for its deps through its own
`expo-module.config.json` + config plugin, which the app registers in `app.config.ts` as `./modules/ride-engine/plugin`. The CI team asks for
the signing plugin entry `./plugins/withInternalSigning`. The app team adds both entries and the npm scripts in §4.3.

### 0.4 Minimal `/core` changes (engine team; no behaviour change; `cd core && ./gradlew check` stays green)

1. `core/build.gradle.kts`: apply `maven-publish` and add a `maven { name = "engineLocal"; url = layout.buildDirectory.dir("engine-repo") }`
   repository. In `jvm { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }`, keep `jvmToolchain(21)`. This is a build change only.
2. `RbrReplay.restore(segments: List<RbrSegment>, config: RideConfig): RideProcessor` returns the processor after feeding every item, unfinished.
   `replay()` becomes `restore(...)` + `finish(...)`. Test: for the simulator rides, `restore` then `finish` equals `replay` (identical JSON).
3. `app.ridebuddy.core.WireJson` (commonMain) holds the engine's string codec, built on `RideJson`:
   `encodeLiveMetrics(m): String`, `encodeRideResult(r): String` (the `RideResult` envelope in §1.2; `routeGeoJson` embedded as a JSON object), `encodeProfile(p)`, `decodeProfile(json)`.
   Test: `encodeRideResult` of each fixture ride parses and has the CONTRACTS field set.

Record 1–3 as **CONTRACTS v1.7** (§2 additions; "additive, no wire change").

---

## 1. Engine ⇄ JS contract (`app/modules/ride-engine`)

### 1.1 Module layout

```
app/modules/ride-engine/
  expo-module.config.json        { "platforms": ["android"], "android": { "modules": ["app.ridebuddy.engine.RideEngineModule"] } }
  index.ts                       re-exports src/
  src/RideEngine.types.ts        the TS API below (normative)
  src/contracts/                 TS types + zod schemas mirroring CONTRACTS §3–§5 (+ RideExtras); single source for the app
  src/createRideEngine.ts        wraps the native module: JSON parsing, validation, error mapping; injectable for Jest
  src/native.ts                  requireOptionalNativeModule('RideEngine') → falls back to UnavailableRideEngine (iOS/web/Jest)
  plugin/                        config plugin: manifest permissions, <service>, FileProvider, notification channels
  android/build.gradle           maven { url "$rootDir/../../core/build/engine-repo" }; deps below
  android/src/main/java/app/ridebuddy/engine/
    RideEngineModule.kt          Expo module (main process): thin IPC client, permission and settings intents, share sheet
    ipc/                         EngineClient (bind, Messenger, request/response ids, reconnect), message codes
    service/                     RideRecordingService (FGS, :engine), RideNotification, WakeLockHolder, BootCheck
    sensors/                     SensorHub (engine HandlerThread), ImuSource, GnssSource (+ GnssStatus satellites)
    session/                     RideSession (owns RideProcessor + SegmentRecorder; state machine), Recovery
    record/                      SegmentRecorder (RbrWriter + rollover), IoWriter (append + fsync thread), RideJournal, RideStore
    power/                       PowerStatus, OemSettingsIntents
    export/                      DebugBundleExporter (zip → FileProvider → ACTION_SEND)
    logic/                       ANDROID-FREE: LiveThrottle, GapDetector, WarningRules, SegmentPolicy, JournalCodec, Uuid7,
                                 StorageBudget, RomDetector(propMap) — compiled and unit-tested as plain JVM (verify/)
    obd/                         ANDROID-FREE protocol layer: ElmCommand, ElmResponseParser, ElmInitSequence, PidCatalog,
                                 PidDecoder, DtcDecoder, ObdPoller (with a fake clock); obd/ble/BleElmTransport (Android)
  android/src/test/...           JUnit tests (logic/, obd/; Robolectric only where Android types are unavoidable)
  verify/                        standalone Gradle JVM project, NOT shipped: compiles logic/ + obd/ (+ typecheck against
                                 Robolectric android-all + AndroidX from maven.google.com), runs their tests, and a
                                 `replay` task (ReplayRunner over a folder of .rbr → prints summary JSON)
```

Engine Android dependencies: `app.ridebuddy:ridebuddy-core-jvm`, `kotlinx-serialization-json`, `kotlinx-coroutines-android`. No AndroidX
(framework APIs only, research R6), no Google Play services (GPS_PROVIDER is framework). No OkHttp in Phase 2 (the live socket is Phase 3).

### 1.2 TypeScript API (normative; `src/RideEngine.types.ts`)

All functions are async. They never block the JS thread. The native side does IPC on a coroutine and replies.

```ts
import type { LiveMetrics, RideSummary, Corner, RidingStyleProfile, RideExtras, Placement } from './contracts';

export type EngineState =
  | 'IDLE' | 'STARTING' | 'RECORDING' | 'PAUSED' | 'STOPPING' | 'FINALIZING' | 'RECOVERING';

export interface RideResult {            // engine envelope, = WireJson.encodeRideResult
  schemaVersion: 1;
  summary: RideSummary;                  // CONTRACTS §5.1
  corners: Corner[];                     // §5.2, index order
  style: RidingStyleProfile;             // §5.3, scope RIDE
  extras: RideExtras;                    // non-contract on-device analysis (core RideResult.extras)
  routeGeoJson: { type: 'LineString'; coordinates: [number, number][] } | null; // [lon, lat]; = submit_ride payload
}                                        // (same shape as docs/fixtures/core-payloads.v1.json rides[].payload); null with < 2 points

export interface Capabilities {
  platform: 'android';
  sdkInt: number; manufacturer: string; model: string; osVersion: string;
  rom: { family: 'HYPEROS' | 'MIUI' | 'COLOROS' | 'FUNTOUCH' | 'ONEUI' | 'OTHER'; name: string | null; version: string | null };
  sensors: Record<'accel' | 'gyro' | 'baro' | 'gameRotation' | 'mag', SensorCapability | null>;
  gnss: { present: boolean; hardwareModel: string | null; yearOfHardware: number | null };
  ble: { present: boolean };
  engineVersion: string; coreVersion: string;
}
export interface SensorCapability { name: string; vendor: string; maxRateHz: number; fifoMaxEventCount: number; maxRange: number; resolution: number }

export type PermissionKind = 'location' | 'backgroundLocation' | 'notifications' | 'bluetooth';
export type PermissionStatus = 'granted' | 'denied' | 'blocked' | 'undetermined';   // blocked = "don't ask again" → open settings
export interface PermissionsState {
  location: PermissionStatus;            // FINE (+COARSE requested together). 'denied' if only approximate was granted
  backgroundLocation: PermissionStatus;
  notifications: PermissionStatus;       // POST_NOTIFICATIONS (API 33+); 'granted' below 33
  bluetooth: PermissionStatus;           // BLUETOOTH_SCAN + BLUETOOTH_CONNECT; only meaningful with obd_bike_health
  locationServicesEnabled: boolean;      // LocationManager.isLocationEnabled
  gpsProviderEnabled: boolean;
}

export interface PowerStatus {
  ignoringBatteryOptimizations: boolean; // PowerManager.isIgnoringBatteryOptimizations
  backgroundRestricted: boolean;         // ActivityManager.isBackgroundRestricted (user "Restricted" battery)
  powerSaveMode: boolean;
  batteryPct: number | null; charging: boolean;
  rom: Capabilities['rom'];
}
export type PowerSettingsTarget =
  | 'REQUEST_IGNORE_OPTIMIZATIONS'       // system dialog (REQUEST_IGNORE_BATTERY_OPTIMIZATIONS permission is declared)
  | 'BATTERY_OPTIMIZATION_LIST' | 'OEM_AUTOSTART' | 'OEM_BATTERY' | 'APP_DETAILS' | 'LOCATION_SOURCE' | 'NOTIFICATION_SETTINGS';

export interface StartRideOptions {
  bikeId: string | null;
  declaredPlacement: Exclude<Placement, 'UNKNOWN'> | null;   // RideConfig.declaredPlacement (prior), null = auto
  mountIsHandlebar: boolean;             // only used with MOUNTED
  baselineProfileJson: string | null;    // the rider's ROLLING_30D profile (JSON) → RideConfig.baseline
  selfTest: boolean;                     // battery self-check run: recorded and analysed, not meant for history
  featureFlags: { obd_bike_health: boolean; crash_detection: boolean };
  liveRateHz?: 1 | 2 | 5;                // default 5 (CONTRACTS §4: ≤ 5 Hz)
}

export interface ActiveRide {
  rideId: string; state: Exclude<EngineState, 'IDLE'>;
  startedAtUtcMs: number; segmentCount: number; serviceRestarts: number;
  options: StartRideOptions; lastLive: LiveMetrics | null;
}

export interface UnfinishedRide {        // journal says RECORDING/PAUSED but no live service owns it
  rideId: string; startedAtUtcMs: number; lastSampleUtcMs: number | null;
  recordedS: number; segmentCount: number; totalBytes: number;
  canResume: boolean;                    // false after a reboot (CLOCK_BOOTTIME reset) or a gap > 30 min
  reason: 'PROCESS_DIED' | 'REBOOTED' | 'RESTART_NOT_ALLOWED' | 'UNKNOWN';
}

export interface RawRideInfo {
  rideId: string; startedAtUtcMs: number; totalBytes: number; finalized: boolean;
  segments: { index: number; sizeBytes: number; closed: boolean; endReason: string | null }[];
}

export interface RideEngineApi {
  // capabilities & environment
  getCapabilities(): Promise<Capabilities>;
  checkPermissions(): Promise<PermissionsState>;
  requestPermission(kind: PermissionKind): Promise<PermissionStatus>;
  getPowerStatus(): Promise<PowerStatus>;
  openPowerSettings(target: PowerSettingsTarget): Promise<{ opened: boolean; intentUsed: string | null }>;
  openAppSettings(): Promise<void>;

  // recording (start/resume MUST be called while the app is visible: FGS-from-foreground rule)
  startRide(options: StartRideOptions): Promise<{ rideId: string }>;
  pauseRide(): Promise<void>;
  resumeRide(): Promise<void>;
  stopRide(): Promise<RideResult>;       // closes the last segment (END USER_STOP, isLastSegment=true), runs finish()
  getActiveRide(): Promise<ActiveRide | null>;
  getEngineState(): Promise<EngineState>;
  setLiveRate(hz: 1 | 2 | 5): Promise<void>;
  setFeatureFlags(flags: StartRideOptions['featureFlags']): Promise<void>;

  // results outbox (exactly-once hand-over to SQLite)
  listPendingResults(): Promise<string[]>;            // rideIds with result.json not yet acknowledged
  getRideResult(rideId: string): Promise<RideResult>;
  acknowledgeRideResult(rideId: string): Promise<void>; // after the app committed it to SQLite

  // recovery
  listUnfinishedRides(): Promise<UnfinishedRide[]>;
  resumeUnfinishedRide(rideId: string): Promise<void>;     // foreground only; new segment + service_restarted
  finalizeUnfinishedRide(rideId: string): Promise<RideResult>; // RbrReplay of what is on disk
  discardUnfinishedRide(rideId: string): Promise<void>;

  // analysis helpers (core on the JVM)
  reanalyzeRide(rideId: string, baselineProfileJson: string | null): Promise<RideResult>; // replay raw with current core
  // + optional 3rd arg (additive, 2026-11-04): bike?: { bikeId: string | null; bike: BikeGeometry | null } — re-analyse with that bike (bike null = no tyre geometry) and keep it in ride.json; omitted = keep the journal's bike; bad widths/class → INVALID_ARGUMENT (research/engine.md §14)
  aggregateStyleProfiles(entries: { endedAtUtcMs: number; profileJson: string }[], nowUtcMs: number):
    Promise<{ rolling30d: RidingStyleProfile | null; allTime: RidingStyleProfile | null }>; // core StyleAggregator

  // raw data & diagnostics
  listRawRides(): Promise<RawRideInfo[]>;
  exportDebugBundle(rideId: string, opts: { notes: string; includeRaw: boolean }): Promise<{ sizeBytes: number }>; // opens share sheet
  deleteRawRide(rideId: string): Promise<void>;           // keeps nothing of that ride in engine storage
  getStorageUsage(): Promise<{ rawBytes: number; freeBytes: number; maxRawBytes: number }>;
  setRawRetention(maxRawBytes: number): Promise<void>;    // oldest finalized+acked raw deleted first; never an active ride
  getDiagnostics(): Promise<{ lines: string[] }>;         // last 500 engine lifecycle log lines (JSONL)

  // OBD — every call rejects FEATURE_DISABLED unless obd_bike_health is on
  obdScan(timeoutMs: number): Promise<{ address: string; name: string | null; rssi: number }[]>;
  obdConnect(address: string): Promise<void>;
  obdDisconnect(): Promise<void>;
  obdGetStatus(): Promise<ObdStatus>;
  obdReadDtcs(): Promise<{ stored: string[]; pending: string[] }>;   // Mode 03 / 07; read-only (no Mode 04 clear in v1)
  // + additive (2026-11-04, research/engine.md §15–§16; types in src/SafetyEngine.types.ts):
  //   obdGetLive(): Promise<ObdLiveSnapshot>                      — newest ObdLive values (+ adapterVoltageV), in or out of a ride
  //   setEmergencyContacts(c): Promise<EmergencyContactsConfig>    — contacts + consent (d) → engine/sos.json (INVALID_ARGUMENT details.field)
  //   getEmergencyContacts(); getCrashAlarmStatus(): Promise<{ setup, alarm }>; testCrashAlarm() (visible only, never sends);
  //   crashAlarmOk(); openCrashAlarmSettings('FULL_SCREEN_INTENT'|'ALARM_CHANNEL'|'APP_DETAILS'): Promise<boolean>
  //   PermissionKind += 'sms' (SEND_SMS); event onCrashAlarm: CrashAlarmState
  // + additive (2026-11-04, A5/A6, research/engine.md §17, CONTRACTS §5.7; types in src/DrillVoice.types.ts):
  //   analyzeBrakingDrill(rideId, { targetSpeedMps, speedCapMps?, phonePosition }): Promise<BrakingDrillResult>
  //                                                                 — read-only replay of a finished (selfTest) drill ride; ≤ 8 MiB raw
  //   setVoiceSettings(s) / getVoiceSettings(): Promise<VoiceSettings> — break reminder + voice → engine/voice-settings.json
  //   testVoicePrompt(s): Promise<{ outcome: 'SPOKEN'|'NOTIFIED'|'SILENT_MODE'|'DO_NOT_DISTURB'|'IN_CALL'|'FOCUS_DENIED'|'TTS_UNAVAILABLE' }>

  // events
  addListener<E extends keyof RideEngineEvents>(event: E, cb: (p: RideEngineEvents[E]) => void): { remove(): void };
}

export interface ObdStatus {
  state: 'DISABLED' | 'IDLE' | 'SCANNING' | 'CONNECTING' | 'INITIALIZING' | 'POLLING' | 'ERROR';
  adapter: { name: string | null; elmVersion: string | null; isStn: boolean } | null;
  protocol: string | null;               // ELM "ATDPN" result, e.g. "A6" (ISO 15765-4 CAN 11/500), "5" (ISO 14230-4 KWP fast)
  supportedSignals: number[];            // ObdSignal ids (CONTRACTS §6.4)
  lastError: EngineErrorCode | null;
}
```

### 1.3 Events

| Event | Payload | Rate / when |
|---|---|---|
| `onLiveMetrics` | `LiveMetrics` (CONTRACTS §4, unchanged field names; the native payload is `{ json }`, parsed by the wrapper) | `liveRateHz` (default 5 Hz) **only while JS observes** (Expo `OnStartObserving`/`OnStopObserving` → IPC subscribe). 0 Hz otherwise |
| `onRideState` | `{ rideId: string \| null; state: EngineState; previous: EngineState; reason: 'USER' \| 'RECOVERED' \| 'ERROR' \| 'LOW_STORAGE' \| null; atUtcMs: number }` | On every transition |
| `onWarning` | `{ code: WarningCode; severity: 'info' \| 'warn' \| 'critical'; rideId: string \| null; atUtcMs: number; details: Record<string, number \| string \| boolean \| null> }` | On the edge (raise/clear), never repeated more than once per 30 s per code (§1.9) |
| `onRideFinished` | `{ rideId: string }` | After `result.json` is durable. The app then calls `getRideResult` → persist → `acknowledgeRideResult` |
| `onObdStatus` | `ObdStatus` | On change (flag on only) |

`WarningCode` (lowercase, the same vocabulary as `.rbr` event types where they overlap; each is also written as a `.rbr` EVENTS line):

| code | Raised when | details |
|---|---|---|
| `gnss_lost` / `gnss_regained` | `gnss.status` leaves/returns to `FIX` for > 5 s while moving | `gapS` |
| `imu_gap` | accel or gyro silent > 0.5 s | `stream`, `gapS` |
| `low_sensor_rate` | delivered accel/gyro rate < 150 Hz over 10 s | `stream`, `rateHz` |
| `killed_and_recovered` | the service restarted and replay restored the ride | `gapS`, `restartPath` (`STICKY` \| `USER_RESUME`) |
| `recording_interrupted` | the service restarted but could not start the FGS or get location; a "Tap to resume" notification is posted | `reason` |
| `low_battery` | battery ≤ 15 % (warn), ≤ 5 % (critical), not charging | `pct` |
| `power_save_on` | the system power-save mode turned on during a ride | — |
| `location_disabled` | location services or the GPS provider were switched off | — |
| `permission_revoked` | fine location was revoked during a ride | `permission` |
| `low_storage` | free < 300 MB (warn); < 100 MB (critical) → segment closed with `LOW_STORAGE`, processing continues **without raw** | `freeBytes` |
| `thermal` | `PowerManager.getCurrentThermalStatus() ≥ THERMAL_STATUS_SEVERE` | `status` |
| `mock_location` | a fix had `isMock` | — |
| `write_failed` | an IO error, or the IO queue > 8 MB | `error` |
| `low_memory` | Java heap > 70 % (warn) / > 85 % (critical) of `maxMemory` (§1.9) | `usedMb`, `maxMb` |
| `engine_lag` | sensor delivery lag p95 over 10 s > 500 ms (§1.9) | `p95LagMs` |
| `engine_disconnected` | the main process lost the `:engine` process (sent by the module, `rideId` null; §1.9) | — |

### 1.4 Error codes

Promises reject with an Expo `CodedException`, and JS sees `error.code`:

`PERMISSION_DENIED` (details: `permission`), `LOCATION_DISABLED`, `ALREADY_RECORDING`, `NOT_RECORDING`, `NOT_FOUND`,
`FGS_START_NOT_ALLOWED` (start attempted while not visible), `SENSOR_UNAVAILABLE` (no accelerometer or gyroscope; GNSS-less rides are allowed),
`STORAGE_LOW` (< 100 MB free at start), `INVALID_ARGUMENT`, `FEATURE_DISABLED`, `BLUETOOTH_UNAVAILABLE`, `OBD_NOT_CONNECTED`,
`OBD_TIMEOUT`, `OBD_PROTOCOL_ERROR`, `EXPORT_FAILED`, `ENGINE_UNAVAILABLE` (IPC bind failed after 3 tries), `UNSUPPORTED_PLATFORM`
(iOS/web/Jest fallback), `INTERNAL`.
The TS wrapper exports `type EngineErrorCode` and `isEngineError(e, code)`.

### 1.5 Threading (engine process)

| Thread | Does | Must not |
|---|---|---|
| main | Service lifecycle, IPC `Handler` (posts commands to `rb-engine`), notification posting | touch the processor or the writer |
| `rb-engine` (HandlerThread, `THREAD_PRIORITY_URGENT_DISPLAY`-1) | sensor + location callbacks (registered with its Looper), `writer.add…` → returned sample → `processor.on…`, `flushDue` at 1 Hz, `liveMetrics()` at 10 Hz while subscribed (else 1 Hz for warnings), warning rules, notification text at 0.2 Hz | block on IO. It hands bytes to `rb-io` |
| `rb-io` (single thread) | append bytes to the segment file, `FileChannel.force(false)` after each flush cycle, atomic journal writes (temp + rename) | — |
| `rb-finalize` (on demand) | `finish()`, `RbrReplay.restore/replay`, `StyleAggregator`, zip export | run while sensors still feed the same processor (stop unregisters first) |

Ordering rule: the engine passes core the sample **returned by `RbrWriter.add…`** (quantised), so the device result equals a replay (core
contract). Each stream is kept strictly increasing. A non-monotonic sample is dropped and logged as `sample_dropped_nonmonotonic`. `LATE` or
`IMPLAUSIBLE_TIME` statuses from core are logged with `writer.addRejection` (CONTRACTS §2/§6.3). User pause/resume calls `processor.pause/resume`
and writes the `user_pause`/`user_resume` events.

### 1.6 Lifecycle, persistence and recovery

On-disk layout (engine process, `filesDir/rides/<rideId>/`): `ride.json` (journal), `0000.rbr`, `0001.rbr`, …, `result.json`, `engine.log` (JSONL).
`ride.json` holds: `rideId`, state, the full `RideConfig` inputs (declared placement, mount, baseline JSON, gnss lag prior, device, timezone,
`bootToUtcOffsetNs`), `bootCount` (`Settings.Global.BOOT_COUNT`), the segment list, pauses, `serviceRestarts`, permission/power snapshot at start,
and `resultAcked`.

```
IDLE ─startRide─▶ STARTING ─FGS up, sensors on─▶ RECORDING ⇄ PAUSED
RECORDING/PAUSED ─stopRide─▶ STOPPING (unregister, close segment END USER_STOP) ─▶ FINALIZING (finish, result.json) ─▶ IDLE
(process death) ─service restart (START_STICKY) or user resume─▶ RECOVERING (RbrReplay.restore of all segments) ─▶ RECORDING
```

- **Start**: called only from a visible activity. The engine calls `startForegroundService` → `startForeground(TYPE_LOCATION)` within 5 s → sensors
  on → segment 0. A fresh UUIDv7 `rideId` is made by the engine. Segment rollover happens every 30 min or 16 MiB (CONTRACTS §6). Data lost on
  process death ≤ 5 s (flush interval) + the time the process was dead.
- **JS reload / UI process death**: the engine does not notice. On the next JS start the app calls `getActiveRide()`, re-subscribes, then
  `listPendingResults()` and `listUnfinishedRides()`. A stop requested while the UI is gone still produces `result.json`, which the outbox
  hands over later. The result is kept until `acknowledgeRideResult`.
- **Engine process death** (OEM kill, LMK, crash): `onStartCommand` with a null intent (sticky restart), or the next `bind`, finds a journal in
  RECORDING/PAUSED:
  1. Same `bootCount` and gap < 30 min → try `startForeground(TYPE_LOCATION)`. If that succeeds and location can be read → RECOVERING:
     read segments (a torn tail ends cleanly: reader `truncated=true`), `restore`, `processor.noteServiceRestart()`, open the next segment,
     write `service_restarted`, raise `killed_and_recovered`. Live samples that arrive during replay are queued (bounded to 120 s) and fed
     after it.
  2. If the FGS start throws (`ForegroundServiceStartNotAllowedException`/`SecurityException`), or location is unavailable (no background
     location for a background-started FGS) → post a high-priority notification "Ride recording was interrupted — tap to resume", which opens
     `ridebuddy://ride/recover`. Raise `recording_interrupted`. The ride shows as unfinished.
  3. Different `bootCount` (CLOCK_BOOTTIME reset) → the ride cannot continue. `canResume=false`. Finalize from disk.
- **Shutdown** (`ACTION_SHUTDOWN`): flush + fsync. The segment is left without END (valid per §6.3). The next launch shows it as unfinished (REBOOTED).
- **Stop**: unregister sensors → close writer (END `USER_STOP`, `isLastSegment=true`) → `finish(endTNs, segmentCount)` → write `result.json`
  atomically → `onRideFinished` → resolve `stopRide`. A 3 h ride must finish in < 10 s on the POCO X5 Pro (measured and logged in `engine.log`).
- **Self-test rides** are normal rides with `selfTest=true` in the journal and the result. The app shows the check result and deletes the ride
  unless the user keeps it.
- **Retention**: raw segments stay on the device after the ride (needed for `reanalyzeRide` after a core upgrade and for debug export) until
  `maxRawBytes` (default 2 GiB, setting) forces deleting the oldest acknowledged ones. A 3 h ride is ≈ 25–35 MB.
- **Per-device GNSS lag prior**: the engine stores `extras.gnssSpeedLagS` of the last good ride in its own prefs and passes it as
  `RideConfig.gnssSpeedLagPriorS`. JS is not involved.

### 1.7 Foreground service, manifest and notification (config plugin)

- `<service android:name="app.ridebuddy.engine.service.RideRecordingService" android:process=":engine" android:exported="false"
  android:foregroundServiceType="location|connectedDevice" />`. `startForeground` passes only `FOREGROUND_SERVICE_TYPE_LOCATION`. It adds
  `CONNECTED_DEVICE` (second `startForeground` call) only when `obd_bike_health` is on, an adapter is connected and `BLUETOOTH_CONNECT` is granted.
- Permissions: `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `ACCESS_BACKGROUND_LOCATION` (requested only through the D9 opt-in),
  `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION`, `FOREGROUND_SERVICE_CONNECTED_DEVICE`, `POST_NOTIFICATIONS`, `WAKE_LOCK`,
  `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, `BLUETOOTH_SCAN` (`usesPermissionFlags="neverForLocation"`), `BLUETOOTH_CONNECT`,
  `BLUETOOTH`/`BLUETOOTH_ADMIN` (`maxSdkVersion=30`). Not requested: `ACTIVITY_RECOGNITION`, `HIGH_SAMPLING_RATE_SENSORS`,
  `RECEIVE_BOOT_COMPLETED`, exact alarms. The app sets `android.blockedPermissions` for `RECORD_AUDIO`, `SYSTEM_ALERT_WINDOW`,
  `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`.
- `FileProvider` authority `${applicationId}.ridebuddy.export` for the debug bundle (cache dir only).
- Notification channels: `ride_recording` (IMPORTANCE_LOW, ongoing, silent: "Recording · 1:23:45 · 64.2 km · GPS ✓", actions **Pause/Resume** and
  **Open**; Stop is only in the app, with a long-press, to avoid pocket stops) and `ride_alerts` (IMPORTANCE_HIGH: interrupted, low battery,
  low storage). If notifications are denied the FGS still runs. The app explains in onboarding that the status will not be visible.
- `android:allowBackup="false"`: ride data is local, raw files are large, and DPDP minimisation applies. The in-app data export (§2.1) is the backup.

### 1.8 OBD layer (flag `obd_bike_health`, default off)

`obd/` is pure Kotlin and tested on the JVM with recorded/scripted ELM327 transcripts:
`ElmInitSequence` (`ATZ`, `ATE0`, `ATL0`, `ATS0`, `ATH1`, `ATSP0` auto, then explicit fallbacks `ATSP6` ISO 15765-4 CAN 11/500 and `ATSP5` ISO 14230-4
KWP fast init (K-line) / `ATSP4` slow init; `ATDPN` to read the protocol; `STI`/`STDI` to detect STN chips), `ElmResponseParser` (`>` prompt framing,
`NO DATA`, `SEARCHING...`, `BUS INIT: ...ERROR`, `?`, multi-frame CAN responses), `PidCatalog` (Mode 01 bitmaps 00/20/40, the CONTRACTS §6.4 signal
set with SI conversion), `DtcDecoder` (Mode 03/07 → `P0123` format), `ObdPoller` (round-robin by priority, fast PIDs ≈ 2–5 Hz total throughput,
slow PIDs every 10 s). `BleElmTransport` (GATT: discover the UART-like service, write without response, notify) is Android code. With the flag off:
no scanning, no BLE permission prompt, the JS functions reject `FEATURE_DISABLED`, and the UI shows "Bike Health — coming soon".

Crash detection (`crash_detection`, default off): the engine never acts on `crashCandidate` in Phase 2. It records core's events in the `.rbr`
only. The UI shows "Crash detection — coming soon".
**Amended 2026-11-04 (research engine.md §15):** with the flag switched on locally (experimental, warned) **and** consent (d)
stored in `engine/sos.json`, the engine runs the solo crash alarm: 30 s full-screen/heads-up alarm with sound and vibration, then
an SOS SMS (`SEND_SMS`) or the prefilled SMS composer; riding resumed or "I'm OK" cancels; "Test the alarm" runs it without
sending. With the flag off nothing changes from the rule above. Bike Health (`obd_bike_health`, same local switch) gains
`obdGetLive` and the app's pairing / live / fault-code / trends screens; the OBD layer above is unchanged.

### 1.9 Amendments from the engine build (2026-10-05, engine team; additive)

- `RideResult` gains `selfTest: boolean` (the engine envelope = `WireJson.encodeRideResult` + `selfTest`), so results drained after a JS
  restart still say whether they were self-checks. Missing in older files → `false`.
- `WarningCode` gains `low_memory` (heap > 70 % warn / > 85 % critical, research R2), `engine_lag` (sensor delivery lag p95 > 500 ms) and
  `engine_disconnected` (sent by the main-process module when the `:engine` process died; its `rideId` is `null`, so `WarningEvent.rideId`
  is `string | null`). A condition warning (battery, power save, storage, thermal, location, permission, sensor rate, memory, lag) sends a
  raise and, when the condition ends, the same code with `severity: 'info'` and `details.cleared: true`.
- `reanalyzeRide(rideId, null)` replays without a baseline (null means "none", not "the ride's own").
- Recovery calls core `RideProcessor.noteServiceRestart(tNs)` at the `service_restarted` event time and drops samples older than it
  (CONTRACTS v1.7), so a recovered ride equals its replay. When the app becomes visible during a ride the module restarts the FGS from the
  foreground (`REFRESH`), which restores while-in-use location after a background (sticky) restart.
- The service, the export provider (framework `ExportFileProvider`, authority `${applicationId}.ridebuddy.export`), `<queries>` and the
  permissions are declared in the module's own `AndroidManifest.xml` (merged into every build). The config plugin adds largeHeap,
  allowBackup=false, the permissions (again, explicitly), the root-project core repository (R3) and the `MainApplication` process guard (R4).
- `verify/` typechecks the Android code against Robolectric's plain `android-all` (API 35) and API 29 (minSdk floor report) and the Expo
  module against stubs; AndroidX cannot be downloaded here (R6). The JS API is exported as `RideEngine` (instance) and `createRideEngine`.

---

## 2. App structure and local data (`/app`)

### 2.1 Screen map (expo-router, `app/src/app/`)

```
_layout.tsx                    providers: DbProvider (migrations), QueryClient, ThemeProvider, EngineBridge; onboarding gate
(onboarding)/welcome           what Ride Buddy does; local-first, no account
(onboarding)/consent           DPDP notice + consents (§2.4); 18+ self-declaration
(onboarding)/bike              bike picker (catalog + free text) — skippable
(onboarding)/placement         "Where will your phone usually be?" pocket / jacket / bag / mounted
(onboarding)/permissions       location (rationale first, then system prompt), notifications
(onboarding)/battery           ROM-specific battery guide (§2.7) with deep links + optional self-check
(onboarding)/ready
(tabs)/_layout                 bottom tabs, 64 dp targets
(tabs)/index                   Home: big Start button (64+ dp), ride-in-progress banner, last ride card, quick stats (week)
(tabs)/history                 ride list (chronological, newest first), filter by bike
(tabs)/progress                personal stats & trends vs own past (no speed aggregates)
(tabs)/settings                settings hub
ride/start                     pre-ride sheet: bike, placement (defaults from settings), checks (GPS fix, battery opt.)
ride/live                      LIVE RIDE (§3.3); back returns Home, the ride continues
ride/recover                   unfinished ride: Resume (if canResume) / Finish & analyse / Discard
ride/[rideId]/index            Ride summary (map, stats, confidence, data quality)
ride/[rideId]/analysis         Bike Riding Analysis (§3.4)
ride/[rideId]/corners          corner chart + list;  ride/[rideId]/corner/[index] corner detail
ride/[rideId]/map              full-screen route
settings/units | placement | bikes | bike/[id] | battery (guide + self-check) | reliability (background-location opt-in)
settings/privacy               consents (withdraw), export my data (JSON zip), delete all data
settings/debug                 raw recordings list, export debug bundle (+notes), diagnostics, storage cap
settings/flags                 feature flags (read-only; developer mode → local override of obd_bike_health only)
settings/about                 version, build sha, engine/core versions, maps on/off, "internal test build" notice, licences
self-test                      3-min screen-off check (§2.7)
```

Deep-link scheme `ridebuddy://` (the notification "Open" → `ridebuddy://ride/live`, interrupted → `ridebuddy://ride/recover`).
**EngineBridge** (mounted once at the root): on start it calls `getActiveRide` → navigates to `ride/live` if recording; drains
`listPendingResults` (persist → ack); checks `listUnfinishedRides` → `ride/recover`; subscribes to `onRideState`, `onWarning` and `onRideFinished`.
It subscribes to `onLiveMetrics` only while `ride/live` (or the Home banner) is focused.

### 2.2 Local SQLite schema (migration 1; names = CONTRACTS §10 so Phase 3 sync maps 1:1)

Rules: `PRAGMA user_version` holds the migration number. Each migration runs in one transaction. `PRAGMA foreign_keys=ON`, `journal_mode=WAL`.
Times are ISO-8601 UTC with ms and `Z` (`…_at` = CONTRACTS `…At`). JSON columns hold the contract objects verbatim. `user_id` is NULL until
Phase 3 sign-in claims local rows. `sync_state ∈ ('LOCAL','PENDING','SYNCED','FAILED')`: everything is `LOCAL` in Phase 2.

```sql
CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);           -- install_id (UUIDv4), first_run_at
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE feature_flags (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('default','local_override','remote')), updated_at TEXT NOT NULL);
CREATE TABLE consents (                                                      -- append-only, like DB `consents`
  id TEXT PRIMARY KEY, user_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('ride_recording','group_location_sharing','raw_upload','crash_detection','crash_reporting')),
  granted INTEGER NOT NULL, notice_version TEXT NOT NULL, notice_sha256 TEXT, app_version TEXT, install_id TEXT,
  created_at TEXT NOT NULL, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE TABLE bikes (
  id TEXT PRIMARY KEY, user_id TEXT, make TEXT NOT NULL, model TEXT NOT NULL, variant TEXT, year INTEGER,
  nickname TEXT, is_default INTEGER NOT NULL DEFAULT 0, obd_profile TEXT, catalog_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE UNIQUE INDEX bikes_one_default ON bikes (is_default) WHERE is_default = 1 AND deleted_at IS NULL;
CREATE TABLE rides (
  id TEXT PRIMARY KEY, user_id TEXT, bike_id TEXT REFERENCES bikes(id) ON DELETE SET NULL, group_ride_id TEXT,
  title TEXT, summary TEXT NOT NULL, route_geojson TEXT, extras TEXT,
  is_self_test INTEGER NOT NULL DEFAULT 0, raw_state TEXT NOT NULL DEFAULT 'ON_DEVICE' CHECK (raw_state IN ('ON_DEVICE','DELETED')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, sync_state TEXT NOT NULL DEFAULT 'LOCAL', synced_at TEXT,
  -- generated from summary, like the Postgres columns:
  started_at TEXT GENERATED ALWAYS AS (json_extract(summary,'$.startedAt')) STORED,
  ended_at TEXT GENERATED ALWAYS AS (json_extract(summary,'$.endedAt')) STORED,
  timezone TEXT GENERATED ALWAYS AS (json_extract(summary,'$.timezone')) STORED,
  distance_m REAL GENERATED ALWAYS AS (json_extract(summary,'$.distanceM.value')) STORED,
  moving_time_s REAL GENERATED ALWAYS AS (json_extract(summary,'$.durations.movingTimeS')) STORED,
  elapsed_s REAL GENERATED ALWAYS AS (json_extract(summary,'$.durations.elapsedS')) STORED,
  max_lean_left_rad REAL GENERATED ALWAYS AS (json_extract(summary,'$.lean.maxLeftRad.value')) STORED,
  max_lean_right_rad REAL GENERATED ALWAYS AS (json_extract(summary,'$.lean.maxRightRad.value')) STORED,
  corner_count INTEGER GENERATED ALWAYS AS (json_extract(summary,'$.corners.count')) STORED,
  overall_confidence TEXT GENERATED ALWAYS AS (json_extract(summary,'$.dataQuality.overallConfidence')) STORED,
  elevation_gain_m REAL GENERATED ALWAYS AS (json_extract(summary,'$.elevation.gainM.value')) STORED,
  lean_method TEXT GENERATED ALWAYS AS (json_extract(summary,'$.lean.method')) STORED,
  placement TEXT GENERATED ALWAYS AS (json_extract(summary,'$.placement.dominant')) STORED,
  app_version TEXT GENERATED ALWAYS AS (json_extract(summary,'$.device.appVersion')) STORED,
  engine_version TEXT GENERATED ALWAYS AS (json_extract(summary,'$.device.engineVersion')) STORED,
  core_version TEXT GENERATED ALWAYS AS (json_extract(summary,'$.device.coreVersion')) STORED,
  schema_version INTEGER GENERATED ALWAYS AS (json_extract(summary,'$.schemaVersion')) STORED);
CREATE INDEX rides_started_at ON rides (started_at DESC) WHERE deleted_at IS NULL;
CREATE TABLE ride_corners (ride_id TEXT PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE, user_id TEXT,
  schema_version INTEGER NOT NULL, corners TEXT NOT NULL, corner_count INTEGER NOT NULL);
CREATE TABLE riding_style_profiles (
  id TEXT PRIMARY KEY, user_id TEXT, scope TEXT NOT NULL CHECK (scope IN ('RIDE','ROLLING_30D','ALL_TIME')),
  ride_id TEXT REFERENCES rides(id) ON DELETE CASCADE, computed_at TEXT NOT NULL, core_version TEXT NOT NULL,
  profile TEXT NOT NULL, sync_state TEXT NOT NULL DEFAULT 'LOCAL');
CREATE UNIQUE INDEX rsp_ride ON riding_style_profiles (ride_id) WHERE scope = 'RIDE';
CREATE UNIQUE INDEX rsp_rolling ON riding_style_profiles (scope) WHERE scope <> 'RIDE';   -- one local rider
```

Deleting a ride: a ride that was never synced is hard-deleted (cascade) and `deleteRawRide` is called. A synced ride (Phase 3) gets `deleted_at` (tombstone) until
the remote delete succeeds. Saving a result is **idempotent on `rides.id`** (`INSERT … ON CONFLICT(id) DO UPDATE`) and covers rides, corners and the RIDE
profile in one transaction. After it commits: rolling profiles are recomputed with `aggregateStyleProfiles` over all RIDE profiles (excluding
self-tests), upserted, then `acknowledgeRideResult`.

Settings keys (typed in `src/data/settings.ts`): `units` (`metric`|`imperial`, default metric), `defaultPlacement`
(`BODY`|`MOUNTED`|`BAG`|`AUTO`), `mountIsHandlebar`, `keepScreenOnDuringRide` (default true on the live screen), `sunlightMode` (`auto`|`on`|`off`),
`haptics`, `liveRateHz`, `rawRetentionMaxBytes` (2 GiB), `adultConfirmed`, `onboardingCompletedVersion`, `batteryGuideCompletedAt`,
`developerMode`, `backgroundLocationOptIn`.

Feature flags: `feature_flags` is seeded from CONTRACTS §11 defaults. Resolution order: `local_override` (developer mode only, `obd_bike_health` only) >
`remote` (Phase 3) > `default`. `crash_detection` cannot be overridden in Phase 2. `group_rides` and `raw_upload` are shown as "Phase 3" and have no effect.

### 2.3 Data access layer and repositories

`src/data/db.ts` defines `interface Db { exec(sql); run(sql, params); all<T>(sql, params); first<T>(sql, params); tx<T>(fn) }`, with an expo-sqlite
implementation (app) and a better-sqlite3 implementation (Jest). Repositories take a `Db`:

```ts
interface RideRepository {
  saveRideResult(r: RideResult, meta: { bikeId: string | null; isSelfTest: boolean }): Promise<void>; // idempotent
  getRide(id: string): Promise<RideRecord | null>;            // parsed summary, extras, route
  listRides(q: { limit: number; before?: string; bikeId?: string }): Promise<RideListItem[]>; // keyset on started_at
  getCorners(id: string): Promise<Corner[]>;
  setTitle(id: string, title: string | null): Promise<void>;
  setBike(id: string, bikeId: string | null): Promise<void>;
  deleteRide(id: string): Promise<void>;
  getPersonalStats(range: { from?: string; to?: string; bikeId?: string }): Promise<PersonalStats>; // MeasuredValue sums per CONTRACTS v1.4 rule
  getTrends(range: { from: string; to: string }, bucket: 'week' | 'month'): Promise<TrendBucket[]>;
}
interface StyleProfileRepository { getRideProfile(rideId: string); getRolling(scope: 'ROLLING_30D' | 'ALL_TIME'); listRideProfiles(): Promise<{ endedAtUtcMs: number; profileJson: string }[]>; saveRolling(p: RidingStyleProfile): Promise<void> }
interface BikeRepository { list(); get(id); upsert(b); setDefault(id); remove(id) }
interface ConsentRepository { record(purpose: ConsentPurpose, granted: boolean, notice: { version: string; sha256: string }): Promise<void>; current(): Promise<Record<ConsentPurpose, ConsentRow | null>> }
interface SettingsRepository { get<K extends SettingKey>(k: K): Promise<Settings[K]>; set<K extends SettingKey>(k: K, v: Settings[K]): Promise<void> }
interface FeatureFlagService { isOn(k: FlagKey): boolean; list(): FlagState[]; setLocalOverride(k: 'obd_bike_health', v: boolean | null): Promise<void> }
```

`PersonalStats` follows `get_personal_stats` (CONTRACTS §10 v1.4): `distanceM` and `elevationGainM` as MeasuredValue (Σ known values, min confidence,
Σ sd), `ridesWithUnknownDistance`, ride count, moving time, corners, max lean L/R as the record ride's own MeasuredValue (medium+ only). **No
speed aggregates.**

### 2.4 Consent (DPDP-style, local)

The notice is versioned (`notice_version = "2026-10-local-1"`, `notice_sha256` = SHA-256 of the exact text shown). Purposes recorded in Phase 2:
- `ride_recording` — **required** to record. The text says: sensors and GPS are recorded only during a ride you start, stored only on this phone,
  not sent anywhere, and you can delete everything any time.
- `crash_reporting` — optional, shown only if the build has `SENTRY_DSN`. Default off. Sentry runs with `sendDefaultPii=false` and coordinates
  scrubbed (ARCHITECTURE §6).
- Debug sharing is not a stored consent: each export is a user action through the share sheet, with a disclosure on the export screen ("contains
  your precise route and times; share only with the Ride Buddy developer").
- 18+ self-declaration → `settings.adultConfirmed` (it becomes `profiles.adult_confirmed` in Phase 3).
Withdrawing `ride_recording` stops new rides (the Start button explains) and offers to delete all data. Settings → Privacy offers "Export my
data" (zip: rides JSON + optional raw) and "Delete all data" (SQLite wipe + `deleteRawRide` for every ride).

### 2.5 Phase 3 seams

`src/services/index.ts` is the single composition root. Phase 2 wires `AuthService = LocalOnlyAuth` (`getSession()` → null) and
`SyncService = NoopSyncService` (`enabled: false`, `enqueueRide()` no-op). Phase 3 replaces these with Supabase Auth and a WorkManager/HTTP sync that
reads `sync_state='PENDING'` rows, calls `submit_ride({summary, corners, style, routeGeoJson})` (the stored JSON exactly as the engine produced it) and
`upsert_style_profile`, uploads consents, and sets `user_id` on claim. Nothing in screens imports Supabase directly. The engine's Phase 3 live
socket attaches to `RideSession` behind `group_rides`. No Phase 2 API changes are needed for that.

### 2.6 Maps

`app.config.ts`: if `process.env.GOOGLE_MAPS_API_KEY` is non-empty, add the `react-native-maps` plugin with `androidGoogleMapsApiKey` and
set `extra.mapsEnabled = true`. Otherwise do not add the plugin and set `mapsEnabled = false`. The key is never put in `extra`.
`<RouteView>` renders `MapView` (provider google, polyline, start/end markers, braking/corner markers optional) only when `mapsEnabled`. Otherwise it draws
the route as a Skia path (equirectangular projection at the route's mean latitude, fitted to the bbox, start/end dots) with the caption "Map
preview unavailable in this build". The route comes from `extras.route`, or from decoding `summary.route.polyline`. A ride without GNSS shows the
placeholder "No GPS route recorded".

### 2.7 Battery guide and self-check

Content per ROM family (from `getCapabilities().rom`). Every deep link is tried with `openPowerSettings`. The engine resolves the target to
a list of candidate intents and launches the first that resolves, falling back to `APP_DETAILS`. The OEM component names are community-sourced
(dontkillmyapp.com, forum reports) and are **unverified on current ROM builds**. They are tried, never assumed:

| ROM | Steps shown | Candidate intents (in order) |
|---|---|---|
| HyperOS / MIUI (founder) | Autostart **on**; Battery saver → **No restrictions**; lock the app in Recents (long-press card → lock); allow notifications | `com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity`; `com.miui.powerkeeper/com.miui.powerkeeper.ui.HiddenAppsConfigActivity` (extras `package_name`, `package_label`); `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` |
| Samsung One UI | Battery → **Unrestricted**; remove from "Sleeping/Deep sleeping apps"; add to "Never sleeping apps" | `com.samsung.android.lool/com.samsung.android.sm.battery.ui.BatteryActivity`; app details |
| Oppo / Realme / OnePlus (ColorOS) | Allow background activity; Auto launch on; battery "Don't optimise" | `com.coloros.safecenter/com.coloros.safecenter.startupapp.StartupAppListActivity`; app details |
| Vivo / iQOO (Funtouch / OriginOS) | Allow high background power consumption; Autostart on | `com.vivo.permissionmanager/com.vivo.permissionmanager.activity.BgStartUpManagerActivity`; `com.iqoo.secure/com.iqoo.secure.ui.phoneoptimize.BgStartUpManager`; app details |
| Other | Battery → Unrestricted | `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` |

**Self-check** = automatic checks (`getPowerStatus`: ignoring optimisations, not background-restricted, power save off, notifications, location
permission + provider) + manual confirmations that cannot be read (autostart, lock in recents; ticked by the user) + an optional **3-minute
screen-off test ride** (`selfTest: true`). In the test ride the user locks the phone; afterwards the app shows the delivered accel/gyro rates, the IMU gap
total, GNSS gaps and service restarts. It passes at accel and gyro ≥ 190 Hz, imuGapS < 0.5 s and serviceRestarts = 0.

### 2.8 JS quality rules

TypeScript `strict` (+ `noUncheckedIndexedAccess`). ESLint flat config (`eslint-config-expo` + `@typescript-eslint` strict, `react-hooks`).
Jest via `jest-expo`. Required unit tests: formatters (units, durations, lean deg L/R, g, confidence labels), migrations (fresh DB + upgrade path,
on better-sqlite3), repositories (idempotent save, stats sums incl. unknown distance, cascade delete), the engine wrapper and EngineBridge with a fake
native module (event parsing, pending-result drain → ack ordering, ack not sent when the DB write fails, unfinished-ride routing, error code mapping),
zod schemas against **`docs/fixtures/core-payloads.v1.json`** (every fixture ride/profile parses), insight copy completeness (every `InsightKey`
in `core/.../model/StyleProfile.kt` has copy; the test reads the Kotlin enum), and flag resolution.

---

## 3. Design system and analysis presentation

### 3.1 Direction

Dark-first, premium and calm: a "cockpit" feel, not a gamer one. Glanceable from 60–80 cm with gloves, in direct Indian sun. The display font is Inter
(via `expo-font`; tabular numerals `fontVariant: ['tabular-nums']` for every live number). Colour is never the only cue: L/R carry letters and
position, and confidence carries a glyph + word.

### 3.2 Tokens (`app/src/design/tokens.ts`)

| Token | Dark (default) | Sunlight (high-contrast) | Contrast vs bg (dark) |
|---|---|---|---|
| `bg` | `#0A0C0F` | `#000000` | — |
| `surface1` / `surface2` | `#14181E` / `#1D232B` | `#000000` / `#111111` (2 px `#FFFFFF` borders) | — |
| `text` | `#F4F6F8` | `#FFFFFF` | 18.1:1 (14.6 on surface2) |
| `text2` | `#AEB6C1` | `#FFFFFF` | 9.6:1 |
| `text3` (muted, low-confidence values) | `#8B95A3` | `#D0D0D0` | 6.5:1 (5.2 on surface2) |
| `accent` (primary action, brand amber) | `#FFB23F`, text on it `#0A0C0F` (10.9:1) | `#FFD166` | 10.9:1 |
| `leanLeft` / `leanRight` | `#5CC8FF` / `#B59CFF` | `#7FD6FF` / `#CDBBFF` | 10.4 / 8.6:1 |
| `ok` / `warn` / `danger` | `#3DD68C` / `#FFD84D` / `#FF6B6B` | same | 10.4 / 14.2 / 7.1:1 |

Every pair meets WCAG AA (≥ 4.5:1) on all surfaces. Body text uses `text`/`text2` (AAA).
Type scale (sp): `liveHero 112` (speed), `liveLarge 64`, `liveMedium 40`, `display 34`, `title 24`, `headline 20`, `body 16`, `label 14`, `caption 12`
(the minimum; never on the live screen). Weights: live numbers 700, labels 600. Spacing: 4-pt grid `4, 8, 12, 16, 24, 32, 48, 64`. Radius `8, 14, 22`.
Touch targets: ≥ 48 dp everywhere, **≥ 64 dp on the live screen and Start**. Haptics (`expo-haptics`): Start = success, long-press progress = light
ticks, Stop confirmed = heavy, warning raised = warning. Haptics are off when the `haptics` setting is false. Sunlight mode: `auto` switches when
the live screen is at full brightness (or the user toggles it there). Light theme for non-live screens is a later item. The tokens support it.

### 3.3 Live ride screen (portrait; landscape uses the same blocks in two columns)

```
┌──────────────────────────────────────────┐
│ ● REC 01:23:45   GPS ✓ 4 m   🔋 62 %  POCKET│  status row (48 dp): rec dot pulses; GPS state word (FIX/WEAK/NO FIX)
│                                          │
│                 64                        │  speed, liveHero, km/h unit small; "≈" prefix if medium; muted if low
│                km/h                       │
│  ┌──── lean arc (semicircle 0–60°) ────┐  │  needle = current lean; ticks = max L / max R
│  │  L 23°            ▲          R 31°   │  │  max L/R in leanLeft/leanRight; confidence glyph next to each
│  └ effective lean (bike + rider) · high ┘  │  label per CONTRACTS §3.3 (KINEMATIC); "bike lean" if ATTITUDE
│   g-ball (long/lat, 1 g ring)  | 0.42 g   │  combined g; braking shown red-tinted only while braking.active
│  DISTANCE 64.2 km   |  MOVING 1:12:03     │  liveMedium
│  [☀ Sunlight] [💡 Keep screen on]  [❚❚]   │  64 dp toggles; pause
│  [■ HOLD TO STOP ────────────── ring 1.5 s]│  long-press with a progress ring + haptics; release cancels
└──────────────────────────────────────────┘
```

Rules: no maxima of speed on the live screen (only current speed). Lean shows "—" below the core's low-speed suppression. Warnings appear as a
single banner row (most severe first) that never covers speed. `keepScreenOn` uses `expo-keep-awake` only while this screen is focused. Re-renders
are capped at the live rate. Gauge animations run with Reanimated on the UI thread.

### 3.4 Ride summary and Bike Riding Analysis — presentation rules (binding)

1. **No rankings and no speed glorification.** Nothing compares the rider with other riders, there are no percentiles or badges for speed or lean,
   and no shareable speed graphics. Max speed appears once, as an ordinary row in the stats table, never as a hero or a highlight. Progress is
   **vs the rider's own past only** (`vsBaseline`, rolling `progress`).
2. **Confidence is always visible**, and is never hidden in a tooltip for headline values:
   - `high` → plain value; `medium` → "≈" prefix + "medium" on tap; `low` → `text3` value + "low confidence" chip ("rough estimate");
   - `null` → "—" plus the reason (from the data-quality notes, e.g. "no GPS fix", "not enough corners yet");
   - `sd` → "± x" in detail sheets; trait scores are always paired with their **band**. With `basisCount < 8`, or confidence low, the trait shows
     "early estimate" and the score is muted;
   - pocket lean is labelled **"effective lean (bike + rider)"**.
3. **Style card** (top of Analysis): five trait rows (band pill + own score + confidence), braking-timing stacked bar (before turn-in / trail /
   mid-corner / none), lean usage (p50/p95, L/R balance). The title comes from a deterministic app-side table over **bands and braking-timing
   shares only** (e.g. overall EXCELLENT + consistency ≥ GOOD → "Smooth & Consistent"; trailBrakingShare ≥ 0.15 with braking smoothness ≥ GOOD →
   "Trail-Braking Technician"). It needs ≥ medium confidence. Otherwise the title is "Your style is forming — ride more". It never uses speed.
4. **Corners**: a chart of apex lean per corner over ride time (L below / R above the axis, marker shape = braking pattern) and a list in
   **chronological order** (sortable by heading change or lean, never by speed). Corner detail: entry/apex/exit speed and lean with confidence,
   radius, braking pattern explained in plain words, smoothness.
5. **Braking & acceleration**: an events timeline (offset vs peak g; `extras.brakingEvents/accelerationEvents`). `hardBrakingEventCount` is framed
   as a safety note ("3 hard stops — anticipate earlier?"), never as a score.
6. **Smoothness, consistency, fatigue**: trait bars. Fatigue card: "first third vs last third" deltas, onset time, shown only when
   `fatigue.evaluated`.
7. **Insights**: core `InsightKey` → app copy (supportive, personal, no speed; reference wording = core `InsightText.english`). Each carries its confidence.
8. **Data quality card** (summary): overall confidence, placement shares, sampling rates, GNSS gaps, service restarts, notes as plain sentences.
   It is shown on every ride. It is the honesty mechanism.
9. **Progress tab**: distance/time/corners per week (bars) and trait trends from RIDE profiles (≥ medium = filled points, low = hollow). The rolling
   profile vs the previous 30 days. Self-test rides are excluded.

---

## 4. CI, release and install

### 4.1 Workflows (`.github/workflows/`)

All workflows are triggered by `push` to `main` and `claude/eager-ride-r298wf` (with path filters), `pull_request` to `main` (checks only, no release) and
`workflow_dispatch` (runs everything). They use `concurrency: { group: <workflow>-${{ github.ref }}, cancel-in-progress: true }`, `permissions: contents:
read` (except the release job) and `runs-on: ubuntu-24.04`.

| File | Paths | Job steps |
|---|---|---|
| `core.yml` | `core/**`, `docs/fixtures/**`, itself | setup-java Temurin 21 → `gradle/actions/setup-gradle` (cache) → `cd core && ./gradlew check` → upload test reports on failure |
| `worker.yml` | `backend/worker/**`, itself | `pnpm/action-setup` (version from `packageManager`, pnpm 10.28) → setup-node 22 (cache pnpm) → `pnpm install --frozen-lockfile` → `pnpm run check` |
| `db.yml` | `backend/db/**`, `docs/fixtures/**`, itself | `sudo apt-get install -y postgresql-16 postgresql-16-postgis-3 postgresql-16-pgtap libtap-parser-sourcehandler-pgtap-perl` → `backend/db/harness/run-tests.sh` (exit 2 = prerequisites missing → **fail** the job) → cache `harness/.cache` |
| `app-js.yml` | `app/**`, `docs/fixtures/**`, `core/src/commonMain/**/StyleProfile.kt`, itself | setup-node 22 (cache npm, `app/package-lock.json`) → `npm ci` → `npm run typecheck` → `npm run lint` → `npm test -- --ci` |
| `android.yml` | `app/**`, `core/**`, itself (`!**/*.md`) | §4.2 |

### 4.2 Android APK job (`android.yml`)

1. Checkout. setup-java Temurin **17 and 21** (`JAVA_HOME_17_X64`, `JAVA_HOME_21_X64`). setup-node 22 + npm cache. `gradle/actions/setup-gradle` (caches
   both Gradle builds).
2. Core artifact: `cd core && JAVA_HOME=$JAVA_HOME_21_X64 ./gradlew publishAllPublicationsToEngineLocalRepository`.
3. `cd app && npm ci`.
4. Prebuild: `npx expo prebuild --platform android --clean --no-install`, with env `GOOGLE_MAPS_API_KEY`, `SENTRY_DSN` (secrets, may be empty),
   `RB_VERSION_CODE=$((100 + github.run_number))`, `RB_VERSION_NAME=0.2.${{ github.run_number }}`, `RB_BUILD_SHA`, `RB_CHANNEL=internal`,
   `SENTRY_DISABLE_AUTO_UPLOAD=true`. `app.config.ts` reads these (defaults: versionCode 1, versionName `0.2.0-dev`).
5. Engine unit tests: `cd android && ./gradlew :ride-engine:testReleaseUnitTest`. Use the Gradle project name that autolinking prints. Fail the job if
   it is not found. Never skip silently.
6. Build: `./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a --no-daemon` with `JAVA_HOME=$JAVA_HOME_17_X64`.
   Signing comes from `app/plugins/withInternalSigning.js` (a config plugin that adds a `release` signingConfig reading
   `app/credentials/internal-test.properties`. The release build type uses it. A `RB_SIGNING_PROPERTIES` env var may point elsewhere for a future Play key).
7. Verify: `apksigner verify --print-certs` (build-tools from `$ANDROID_HOME`). The SHA-256 must equal `app/credentials/internal-test.sha256`, or the
   job fails. Print `aapt2 dump badging` (package, versionCode, versionName) to the log.
8. Rename to `RideBuddy-0.2.<run>-<sha7>.apk` → `actions/upload-artifact` (retention 30 days).
9. Release job (`needs: build`, only for `push` and `workflow_dispatch`, `permissions: contents: write`, `concurrency: release-internal` without cancel):
   `git tag -f internal-latest $GITHUB_SHA && git push -f origin internal-latest`; `gh release create internal-latest --prerelease --title "Ride Buddy
   internal (latest)"` if missing, else `gh release edit` with new notes. Then `gh release upload internal-latest RideBuddy-internal.apk <versioned apk> --clobber`.
   The notes contain the version, branch, commit, date, `maps: on/off`, `sentry: on/off` and the "test build, not for Play Store" notice. A tag pushed
   with `GITHUB_TOKEN` does not trigger workflows, so there is no loop.

Expected cost: about 15–25 min per APK build. With the path filters and cancel-in-progress, a busy month of ≈ 50 APK builds stays under ~1,250 of the 2,000
private-repo minutes. The CI team reports measured times in `docs/research/ci.md`.

### 4.3 npm scripts (app team provides; CI calls only these)

`typecheck` = `tsc --noEmit`, `lint` = `eslint . --max-warnings 0`, `test` = `jest`, `check` = all three. Lockfile: `app/package-lock.json` (npm).

### 4.4 Secrets and the keystore policy

- Secrets (all optional; the build must succeed without them): `GOOGLE_MAPS_API_KEY` (restricted to package `com.ridebuddy.app` + the internal
  keystore SHA-1, Maps SDK for Android only) and `SENTRY_DSN`. Never echo them. Their presence is logged as a boolean only.
- **Internal test keystore** (CI team creates it once with `keytool`, PKCS12, RSA 2048, validity 30 years, alias `ridebuddy-internal`):
  `app/credentials/internal-test.keystore` + `internal-test.properties` (passwords, committed) + `internal-test.sha256` / `.sha1` +
  `README.md` stating: **TEST-ONLY, publicly known to anyone with repo access, NEVER use for Play Store or any public release**. It is fixed so every
  internal build installs over the previous one and keeps the rider's data. A Play release later uses a new upload key from secrets + Play App Signing,
  under a key that cannot update internal builds, so testers then export their data (Settings → Privacy) and reinstall.

### 4.5 How the founder installs and updates (CI team writes `docs/INSTALL_ANDROID.md`)

1. On the phone, open GitHub (the app or a browser signed in; the repo is private) → Releases → **Ride Buddy internal (latest)** → download
   `RideBuddy-internal.apk`. The fixed link is `https://github.com/DeV-Parekh/Ride-Buddy/releases/download/internal-latest/RideBuddy-internal.apk` (it needs
   the GitHub login).
2. Allow "Install unknown apps" for the browser/Files app once. On HyperOS, accept the security-scan prompt. If Play Protect warns "unrecognised developer" →
   "Install anyway".
3. **Update** = download the newer APK and install over the old one. **Never uninstall**: rides are only on the phone. Uninstalling deletes them unless
   they were exported.
4. Friends (no GitHub access): the founder sends them the APK file (WhatsApp/Drive). They follow steps 2–3. Each friend runs the in-app battery guide.

---

## 5. Verification plan

### 5.1 Where each thing is verified

| What | Locally (this cloud machine) | CI (GitHub Actions) | Founder's phone |
|---|---|---|---|
| core unchanged + additions | `cd core && ./gradlew check` | `core.yml` | — |
| engine pure logic (throttle, gaps, warnings, segment policy, journal codec, UUIDv7, ROM detection, OBD parser/decoder/poller) | `verify/` Gradle JVM project: compile + JUnit | `:ride-engine:testReleaseUnitTest` | — |
| engine Android code compiles | `verify/` typecheck against Robolectric `android-all` (API 35) + AndroidX from maven.google.com + Expo module stubs where needed (best effort; report exactly what was and wasn't covered) | full Gradle build | — |
| replay parity (device result = replay) | `verify/` `replay` task on simulator `.rbr` | — | founder rides replayed on the JVM by the developer (§5.3) |
| JS logic, migrations, wrapper, fixtures | `npm run check` | `app-js.yml` | — |
| APK builds, signed with the internal key | — | `android.yml` (+ signature check) | installs over the previous build |
| worker / db unchanged | `pnpm run check`, `run-tests.sh` | `worker.yml`, `db.yml` | — |
| background survival, HyperOS, sensors, battery | — | — | field protocol §5.2 |

Rule (CLAUDE.md): report exact commands and real outcomes. Anything not run is reported as **not verified**, never as passed.

### 5.2 Field test protocol (POCO X5 Pro, HyperOS; repeat per new APK that changes the engine)

Before the protocol: the APK is installed, onboarding is done, the battery guide is done (autostart on, battery saver "No restrictions", app locked in recents),
placement = pocket, the founder notes the bike's **trip meter** reading.

| Step | Procedure | Pass criteria |
|---|---|---|
| F0 Desk self-test | Settings → Battery → Self-check, 3 min, screen locked | accel/gyro ≥ 190 Hz, imuGapS < 0.5 s, 0 restarts |
| F1 30-min pocket ride | Start → phone in the trouser pocket → screen off → start YouTube (background audio or PiP) and/or music → ride a mixed route with known corners | Recording continuous: `serviceRestarts = 0`, no `imu_gap`; GNSS gaps only where explainable (tunnel, flyover); summary + analysis render; distance within 5 % of the trip meter (both have errors; Google Maps route distance is a second check); max speed plausible vs the speedometer (Indian speedometers read ~5–10 % high) |
| F2 3-hour ride (exit criterion) | As F1, with normal stops (chai, fuel, phone use at stops). Note the battery % at start/end | All F1 criteria over 3 h; battery drain per hour recorded; stop → result in < 10 s; the history/progress screens update |
| F3 Interruption | During a short ride: (a) swipe the app away from Recents; (b) open the camera and 3–4 heavy apps; (c) toggle airplane mode for 1 min | (a, b) recording continues or recovers (`killed_and_recovered`, gap logged); (c) `gnss_lost`/`regained` only if the fix was actually lost; no crash |
| F4 Recovery | Developer build or `adb shell am kill` is not available to the founder, so this uses a reboot during a 5-min test ride | After the reboot the app shows "Unfinished ride" with `canResume=false` → Finish produces a result from the recorded part |
| F5 Mounted (optional) | 20 min with a handlebar mount, placement = mounted | `leanMethod = ATTITUDE` once placement is detected MOUNTED; the lean label switches |

### 5.3 Debug data the founder sends back

After every field test: History → ride → ⋯ → **Export debug bundle** (share sheet → Google Drive/WhatsApp to the developer). The zip contains:
- `segments/*.rbr` (raw, CONTRACTS §6; ~10 MB/h);
- `ride.json` (journal: config, segments, restarts, pauses, permission + power snapshot at start);
- `result.json` (the RideResult the phone produced);
- `engine.log` (JSONL lifecycle: service create/destroy, `onStartCommand` flags, `onTaskRemoved`, `onTrimMemory`, wake lock, battery %,
  power-save and thermal transitions, location provider changes, FGS start failures, recovery timing, finish duration);
- `device.json` (capabilities incl. ROM, sensor list/FIFO sizes, GNSS hardware model, power status);
- `notes.txt` (typed in the export screen: trip meter start/end, placement, route description, anything odd).

The developer checks it with `verify/` `replay` (the JVM `ReplayRunner` result must equal `result.json` exactly). Raw rides are kept **out of git**
(size and precise location). They go in a private Drive folder. A trimmed segment becomes a golden-file fixture only with the founder's approval.

---

## 6. Open items (do not block the build)

1. A sticky restart of a location FGS from the background on HyperOS/Android 14–15 is not guaranteed. §1.6 handles both outcomes. F3/F4 measure which
   one happens, and the D9 opt-in is the remedy if the restart works but location is denied.
2. `isIgnoringBatteryOptimizations` may not reflect HyperOS "No restrictions". The 3-minute self-test is the ground truth.
3. If the Kotlin 2.2.21 override (§0.1) breaks an Expo/RN module build in CI, fall back to the SDK default Kotlin (2.1.20) and rely on Kotlin's one-version-ahead
   metadata compatibility. If that also fails, compile core with `languageVersion/apiVersion = 2.1` (a build change only, recorded in CONTRACTS).
4. Application id stays `com.ridebuddy.app` (founder decision 10). The Play-key consequence is in §4.4.
5. Phase 3 seams: the engine live socket (`LiveGroupClient`) and the WorkManager raw upload attach to `RideSession` and `RideStore`. No Phase 2 API change is
   expected.
