# Ride engine research (Android recording engine, `app/modules/ride-engine`)

Status: 2026-10-05. Author: engine researcher (Phase 2). Read with `docs/PHASE2_PLAN.md` (§0.2 D1–D9, §1) and `docs/CONTRACTS.md` (§2, §6).
This note checks the plan's engine decisions against current (2025–2026) platform rules and real measurements, and gives concrete
parameters. Where it disagrees with the plan, it says so in §0. (The plan's ownership table calls this file `ride-engine.md`; the brief
for this task named it `engine.md`.)

**Method.** developer.android.com pages were fetched directly (WebFetch, or `curl` + HTML-to-text for the big API reference pages).
`source.android.com`, `dontkillmyapp.com`, `developer.samsung.com`, `qualcomm.com`, `gsmarena.com`, the ELM327 datasheet mirrors and
`dl.google.com` are **blocked** by the proxy. Facts from those come from search-result snippets and are marked *(snippet)*. Expo, React
Native and OEM-intent facts come from reading the published npm tarballs. OBD protocol facts come from the python-OBD and elm327-obdii
source on PyPI. Core memory and CPU figures are **measured** here on the JVM (§9). Nothing in this note was run on an Android device.

---

## 0. Verdict on the plan, and changes recommended

The plan's engine design holds up: a location foreground service started from the UI, `GPS_PROVIDER` at 1 Hz, accel and gyro at 200 Hz
with batching, a partial wake lock, the core consumed as a JVM 17 jar, JSON strings to JS, and replay-based recovery. The research found
**six things that would break or hurt the exit criterion if built exactly as written**, and several smaller adjustments.

| # | Finding | Severity | Recommendation |
|---|---|---|---|
| R1 | **`RbrReplay.replay` runs out of memory on long rides.** It decodes every segment into object lists and then builds one `Item` (sample + lambda) per sample for the whole ride. Measured on the JVM: a 50-min ride peaks near the 256 MB heap; a **2.8 h ride fails with `OutOfMemoryError` at `-Xmx512m`** inside `RbrReplay.replay` (§9.2). Android apps usually get a 256–512 MB heap. Recovery (D7), `finalizeUnfinishedRide` and `reanalyzeRide` would all crash on the exact ride the exit criterion needs | **Blocker** | The §0.4 core addition `RbrReplay.restore` must be a **streaming** replay: decode one segment at a time and k-way-merge its per-stream lists by `tNs` (they are already sorted per stream), with a lookahead of one segment for the up-to-2 s late GNSS fixes that cross a segment boundary. Memory then stays at about two segments. Keep `replay()` = `restore()` + `finish()`. Test: simulator rides give identical JSON with the old and new paths, and a 3 h simulated ride replays under `-Xmx256m` |
| R2 | **Core's live state grows by about 45 MB per hour** (measured: 11 MB at 8 min, 34 MB at 50 min, 116 MB at 2.5 h, §9.1). A 3 h ride needs about 135 MB of Java heap before `finish()` allocates its analysis arrays. 6–8 h touring days would pass 256 MB | High | (a) Set `android:largeHeap="true"` (the config plugin adds it to `<application>`; it applies to both processes). (b) Add a heap watchdog in the engine: at > 70 % of `Runtime.maxMemory()` log it and raise a `low_memory` warning. (c) File a core follow-up: store the per-tick analysis series in primitive growable arrays (or spill them to disk). Not needed for the 3 h exit criterion if (a) is in place |
| R3 | **The core Maven repository is not visible to `:app`.** A `maven { url … }` declared only in the engine module's `build.gradle` is not used when Gradle resolves `:app:releaseRuntimeClasspath`. The transitive `app.ridebuddy:ridebuddy-core-jvm` would fail with "Could not find" at `assembleRelease` | High | The engine config plugin injects the repository into the **root** `build.gradle` `allprojects { repositories { … } }` with `url = rootProject.file("../../core/build/engine-repo")` and `content { includeGroup("app.ridebuddy") }`. Do not use `expo-build-properties` `extraMavenRepos` with a relative path: autolinking applies it via `maven.setUrl(url)` in **every** project, so a relative path resolves differently per project (`expo-autolinking-settings-plugin/.../ProjectExtension.kt`) |
| R4 | **`MainApplication.onCreate` also runs in the `:engine` process.** The SDK 57 template calls `loadReactNative(this)` and `ApplicationLifecycleDispatcher.onApplicationCreate(this)` unconditionally, so React Native's native libraries and every Expo lifecycle listener load in the engine process too | Medium | The config plugin (`withMainApplication`) inserts a guard at the top of `onCreate`: if `Application.getProcessName()` ends with `:engine`, call `super.onCreate()` and return. Content providers (Sentry, androidx.startup) only start in the main process by default, so they need nothing |
| R5 | **Binder's ~1 MB transaction limit.** A 3 h `RideResult` (432 corners, route, extras) can exceed it if it is sent through `Messenger` | Medium | IPC carries only ids and small JSON (live metrics ≈ 1–2 KB). Results, journals and the raw-ride list are **read from files** by the main-process module (same uid, same `filesDir`). Write them atomically (temp + `rename`). Never use `SharedPreferences` across the two processes |
| R6 | **AndroidX cannot be downloaded on this machine.** `maven.google.com` answers `301 → dl.google.com`, which is blocked (checked with `curl -I`). The plan's `verify/` typecheck "against AndroidX from maven.google.com" is not possible here | Medium | Write the engine's Android code against **framework APIs only**. With minSdk 29 that covers `Notification.Builder`, `Service.startForeground(id, n, type)`, `LocationManager`, `checkSelfPermission` and BLE GATT. `verify/` can then typecheck it against Robolectric `android-all-instrumented:15-robolectric-13954326-i7` (or `16-robolectric-13921718-i7`) from Maven Central (versions checked today). Only `RideEngineModule.kt` (Expo types) stays CI-only. Keep it thin |
| R7 | Play policy since **1 Mar 2026**: holding a non-exempt partial wake lock for ≥ 2 h with the screen off in > 5 % of sessions marks the app as "excessive", with store warnings and reduced discovery. Exempt wake locks are **system-held** ones (audio, location callbacks, UIDT). The engine's own wake lock would count | Later (Play) | Keep the wake lock for Phase 2 (sideload; gap-free data is the exit criterion, and the official sensor docs require it, §4). Put it behind a `WakePolicy` (`HOLD` default; `NONE_WAKEUP_SENSORS` experimental) and measure the alternative in the self-test before any Play release (§4.4) |
| R8 | `GnssStatus` (and NMEA and measurements) callbacks are documented as delivered "only … while the client app is in the foreground" | Low | Read `satellitesUsed` from the `Location` extras key `satellites` (documented for `GPS_PROVIDER`) as the primary source. `GnssStatus` is an optional enrichment. Whether a location FGS counts as "foreground" for it is unverified, so the self-test checks it |
| R9 | The POCO X5 Pro is listed with GPS, GLONASS, BDS and Galileo only. Spec listings show no dual-frequency (L5), no NavIC and **no barometer** *(snippet)* | Info | Do not promise L5, NavIC or barometric elevation on the founder's phone. Record what `GnssStatus` reports (carrier frequency, IRNSS) when it is available. Elevation falls back to GNSS altitude (core already handles a missing baro) |
| R10 | Many cheap ELM327 adapters sold in India are **Bluetooth Classic (SPP)**, not BLE | Info (flag off) | Put a `ElmTransport` interface under the protocol layer. Build `BleElmTransport` now and leave room for `SppElmTransport` (RFCOMM UUID `00001101-0000-1000-8000-00805F9B34FB`; Android supports it, only iOS does not) |

Everything else in PHASE2_PLAN §1 is confirmed below, with parameters.

---

## 1. Foreground service, permissions and background rules (Android 14/15/16/17)

### 1.1 Rules that apply (verified on developer.android.com unless marked)

- **Type `location`**: the manifest declares `android:foregroundServiceType="location"` plus the normal permission `FOREGROUND_SERVICE_LOCATION`
  (and `FOREGROUND_SERVICE`). `startForeground(…, FOREGROUND_SERVICE_TYPE_LOCATION)`. Runtime prerequisites: location services on, and
  `ACCESS_COARSE_LOCATION` or `ACCESS_FINE_LOCATION` granted. "Cannot create location foreground service while app is in background",
  unless the app holds `ACCESS_BACKGROUND_LOCATION`. Missing types throw `MissingForegroundServiceTypeException`; missing type permissions throw
  `SecurityException` ([service types](https://developer.android.com/develop/background-work/services/fgs/service-types),
  [Android 14 types](https://developer.android.com/about/versions/14/changes/fgs-types-required) *(snippet)*).
- **Type `connectedDevice`**: `FOREGROUND_SERVICE_CONNECTED_DEVICE`, plus at least one of the runtime permissions `BLUETOOTH_CONNECT`/`_SCAN`/`_ADVERTISE`/`UWB_RANGING`
  (or certain normal permissions such as `CHANGE_NETWORK_STATE`). So the plan's "add `CONNECTED_DEVICE` only after `BLUETOOTH_CONNECT` is granted" is right.
- **While-in-use rule (Android 14+)**: an FGS that needs while-in-use permissions (location) "cannot be created while the app is in the background,
  even if the app qualifies for background start exemptions". `PermissionChecker` still returns GRANTED in the background, so it cannot predict the
  exception. Logcat shows `Foreground service started from background can not have location/camera/microphone access`
  ([restrictions-bg-start](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)).
  **Consequence**: `startRide`/`resumeUnfinishedRide` must run while an activity is visible (the plan does this). The `:engine` process shares the
  app uid, so the visible activity in the main process counts.
- **Background start exemptions** include "user disables battery optimizations for the app", notification and widget interactions, and
  `BOOT_COMPLETED`. None of them lifts the while-in-use location restriction. The exception: with `ACCESS_BACKGROUND_LOCATION`, an FGS started in an
  exempt situation (for example the "Tap to resume" notification action) does get location. That is exactly the D9 opt-in.
- **Sticky restarts**: an AOSP CTS commit says the Android 12 background-start restriction "doesn't impact restarts of a sticky foreground
  service" *(snippet: android.googlesource.com cts commit 0f029d6e674)*. Whether the restarted service also gets **location** without
  `ACCESS_BACKGROUND_LOCATION` is not documented. That is the plan's open item §6.1; keep it measured in F3/F4.
- **Timeouts**: only `dataSync` and `mediaProcessing` have the 6 h / 24 h limit (Android 15), and `shortService` has its own. **`location` has none**
  ([timeout](https://developer.android.com/develop/background-work/services/fgs/timeout)). A 3 h or 10 h ride is fine.
- **Android 15**: `BOOT_COMPLETED` receivers may not start `dataSync`, `camera`, `mediaPlayback`, `phoneCall`, `mediaProjection` or `microphone` FGS.
  `SYSTEM_ALERT_WINDOW` holders need a visible overlay to start an FGS from the background
  ([behavior changes 15](https://developer.android.com/about/versions/15/behavior-changes-15) *(snippet)*;
  [FGS changes](https://developer.android.com/develop/background-work/services/fgs/changes)). Not relevant: the engine has no boot receiver and no overlay.
- **Android 16** (all apps): jobs started while an FGS runs keep their normal runtime quotas
  ([FGS changes](https://developer.android.com/develop/background-work/services/fgs/changes)). Irrelevant in Phase 2. In Phase 3, raw upload should use
  a user-initiated data transfer job or a normal WorkManager job, not rely on the ride FGS.
- **Android 17**: background audio hardening (an FGS must have while-in-use capability to play audio from the background once the app targets API 37),
  plus RAM-based per-app memory limits, reported as `ApplicationExitInfo` `REASON_OTHER` with `"MemoryLimiter:AnonSwap"` in the description
  ([behavior changes 17](https://developer.android.com/about/versions/17/behavior-changes-all)). Phase 3 voice alerts must play from the ride FGS
  (which is while-in-use capable because it was started from the foreground). R2's memory watchdog also matters here.
- **Notification**: FGS notification priority `PRIORITY_LOW` or higher (else the system adds its own "running in background" notice); id ≠ 0
  ([launch](https://developer.android.com/develop/background-work/services/fgs/launch)). Android 13+: without `POST_NOTIFICATIONS` the FGS still
  runs, but the notification is hidden and the app appears only in the Task Manager. Android 14+: users can **swipe the ongoing FGS notification
  away** (not on the lock screen, not with "Clear all"). The service keeps running
  ([Android 14 all apps](https://developer.android.com/about/versions/14/behavior-changes-all) *(snippet)*). So the engine should re-post the
  notification on the next 0.2 Hz text update only if it was dismissed. Use `setOngoing(true)` and `FOREGROUND_SERVICE_IMMEDIATE` so it shows at
  once and not after the default 10 s delay.
- **Sensors in the background** (since Android 9): continuous sensors (accelerometer, gyroscope) deliver no events to idle background apps. An FGS
  keeps the uid non-idle *(snippet: Android 9 background-sensor summaries, e.g. [Agora FAQ](https://docs.agora.io/cn/faq/android_background))*.
  So sensors must be registered **after** `startForeground` succeeds. If the FGS is lost, the IMU stops even if the process lives.

### 1.2 Doze and App Standby with an FGS

- Deep Doze needs the device stationary and screen off for a long time. Light Doze ("on the go") restricts network, jobs and syncs, not wake locks or
  GPS. A moving ride is in light Doze at most. Long stationary breaks (chai stops of 30+ min, screen off) can reach deep Doze.
- From AOSP knowledge (not re-verified here, because source.android.com is blocked): in deep Doze, wake locks are ignored only for uids **below**
  foreground-service process state that are not on the power allowlist. An FGS process's wake lock is kept. Doze allowlisting
  ("Unrestricted" / ignoring battery optimisations) is separate from App Standby buckets *(snippet: [slicker.me](https://slicker.me/android/battery-optimization.html))*.
- **Recommendation**: ask for the battery-optimisation exemption (the plan's `REQUEST_IGNORE_OPTIMIZATIONS`). It also adds a background-FGS-start
  exemption, which helps the sticky-restart path. Log `UsageStatsManager.getAppStandbyBucket()` at ride start into `engine.log`.

### 1.3 Concrete start/stop sequence (engine process)

1. Main-process module checks FINE location + provider enabled. It calls the framework `context.startForegroundService(intent)` (no `ContextCompat`, R6) while the
   activity is resumed, then binds.
2. `RideRecordingService.onStartCommand`: build the notification, then **immediately** call
   `startForeground(NOTIF_ID, n, FOREGROUND_SERVICE_TYPE_LOCATION)`. Do it before any disk I/O; the system allows 5 s, otherwise
   `ForegroundServiceDidNotStartInTimeException`. Catch `ForegroundServiceStartNotAllowedException` and `SecurityException` → state `IDLE`,
   reply `FGS_START_NOT_ALLOWED` / `PERMISSION_DENIED`.
3. Acquire the wake lock (§4.3), start the `rb-engine` HandlerThread, register location, then sensors, then open segment 0. Return `START_STICKY`.
4. Stop: unregister sensors and location → close segment → `stopForeground(STOP_FOREGROUND_REMOVE)` → release the wake lock → finalize on `rb-finalize`
   → `stopSelf()`. The FGS stays up during `finish()`, so the process keeps its priority while it runs (3 h ≈ several seconds, §9.1).
5. Implement `onTimeout(int, int)` (API 35) as stop + finalize. `location` never gets it, but a future type change would otherwise crash.

### 1.4 Google Play implications (for later; Phase 2 is sideload only)

- Play Console **foreground service declaration**: for each FGS type a description, the user impact if deferred, and a **video**
  ([Play Help 13392821](https://support.google.com/googleplay/android-developer/answer/13392821) *(snippet)*). `location` (user-started ride
  recording) and `connectedDevice` (OBD) both fit "user-initiated, perceptible, stoppable".
- `ACCESS_BACKGROUND_LOCATION` in the manifest triggers the background-location declaration and review (prominent disclosure + video). D9 makes it an
  opt-in, which helps. If F3/F4 show it is not needed for recovery, **remove it from the manifest** before Play.
- `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` is restricted to listed use cases. Health/fitness tracking and personal safety (SOS) are among them
  *(snippet: [react-native-background-guardian docs](https://www.mintlify.com/ivangonzalezg/react-native-background-guardian/resources/faq))*. A ride
  recorder with crash/SOS qualifies, but have a fallback: `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` (the list screen) needs no permission.
- Wake-lock vitals: see R7 and §4.4.

---

## 2. OEM battery killers (HyperOS/MIUI, ColorOS/Realme/OnePlus, Funtouch/OriginOS, One UI)

### 2.1 What actually keeps an FGS alive

| ROM | User settings that matter (community-sourced) | Notes |
|---|---|---|
| **Xiaomi HyperOS / MIUI** (founder) | (1) **Autostart** on (Settings → Apps → Manage apps → app → Autostart / "Background autostart" on MIUI 14+); (2) **Battery saver → No restrictions**; (3) **lock the app in Recents** (long-press the card → padlock); (4) on HyperOS also untick **"Pause app activity"** | "If Autostart stays off, MIUI/HyperOS will kill the app shortly after the screen turns off" *(snippet: [SportsTrackLive Xiaomi guide](https://docs.sportstracklive.com/android-battery-saving/xiaomi), [dontkillmyapp Xiaomi](https://dontkillmyapp.com/xiaomi), [DriveQuant HyperOS PDF](https://www.drivequant.com/hubfs/Tuto%20Smartphones%20-%20EN/Xiaomi/Xiaomi%20-%20HyperOS%20-%20EN.pdf))*. Swiping the app away from Recents on MIUI behaves like a force-stop, which also cancels sticky restarts. That is why the lock matters |
| **Samsung One UI 6–8** | Battery → **Unrestricted**; remove from Sleeping/Deep sleeping apps; add to **Never sleeping apps** | Samsung says that since One UI 6.0, FGS of apps targeting Android 14 "will be guaranteed to work as intended" if they follow the FGS type rules. Sleeping apps get Job/Alarm/FGS restrictions. dontkillmyapp reports Samsung once blocked wake locks in FGS *(snippets: [Samsung app management](https://developer.samsung.com/mobile/app-management.html), [dontkillmyapp Samsung](https://dontkillmyapp.com/samsung))* |
| **Oppo / Realme / OnePlus (ColorOS 13+)** | App → Battery usage → **Allow background activity**, **Allow auto launch**; "Optimise battery use" off; lock in Recents | Same ColorOS base for all three since OxygenOS 12 *(snippet: dontkillmyapp oppo/realme/oneplus)* |
| **Vivo / iQOO (Funtouch / OriginOS)** | Battery → Background power consumption → **Allow** / "High background power consumption"; **Autostart** on in i Manager | *(snippet: [dontkillmyapp Vivo](https://dontkillmyapp.com/vivo))* |

### 2.2 Deep links (candidate components, tried in order, fallback to app details)

Read from `react-native-background-guardian@1.3.1` (`BackgroundGuardianModule.kt`, npm, modified 2026-03-06). This matches the plan's §2.7 table,
with additions marked **+**:

| ROM | Components |
|---|---|
| Xiaomi | `com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity`; **+** `com.miui.securitycenter/com.miui.powercenter.PowerSettings`; `com.miui.powerkeeper/com.miui.powerkeeper.ui.HiddenAppsConfigActivity` (extras `package_name`, `package_label`; plan, community) |
| Samsung | `com.samsung.android.lool/com.samsung.android.sm.ui.battery.BatteryActivity`; **+** `com.samsung.android.sm/com.samsung.android.sm.ui.battery.BatteryActivity`. The plan's `…sm.battery.ui.BatteryActivity` is a third variant: keep all three |
| Oppo / Realme | `com.coloros.safecenter/com.coloros.safecenter.startupapp.StartupAppListActivity`; **+** `com.oppo.safe/com.oppo.safe.permission.startup.StartupAppListActivity`; **+** `com.coloros.oppoguardelf/com.coloros.powermanager.fuelga498.PowerUsageModelActivity` |
| OnePlus | **+** `com.oneplus.security/com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity`, then the ColorOS ones |
| Vivo | `com.vivo.permissionmanager/com.vivo.permissionmanager.activity.BgStartUpManagerActivity`; **+** `com.iqoo.secure/com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity`; **+** `com.vivo.abe/com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity` |
| All | `Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` (with `package:`), `ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`, `ACTION_APPLICATION_DETAILS_SETTINGS` |

Launch rules: resolve with `packageManager.resolveActivity(intent, 0)` first (needs `<queries>` entries for these packages on API 30+, or a
`try { startActivity } catch (ActivityNotFoundException, SecurityException)`; some OEM activities are not exported and throw `SecurityException`).
Always add `FLAG_ACTIVITY_NEW_TASK`. Return the component used (the plan's `intentUsed`) so the guide can show "opened Autostart" vs "opened App info".

### 2.3 ROM detection (`RomDetector(propMap)`, pure Kotlin)

Use `Build.MANUFACTURER`/`BRAND` plus system properties read with `getprop` via `Runtime.exec` at capability time (allowed for non-privileged
apps): `ro.mi.os.version.name` / `ro.mi.os.version.code` (HyperOS), `ro.miui.ui.version.name` (MIUI), `ro.build.version.opporom` /
`ro.build.version.oplusrom` (ColorOS), `ro.vivo.os.version` (Funtouch/OriginOS), `ro.build.version.oneui` (One UI). Feed the map into the pure
function so it is unit-tested on the JVM. The property names are from common knowledge and are unverified here. Treat a miss as `OTHER`.

### 2.4 Detecting that we were killed

1. **Heartbeat in the journal**: every flush cycle (≤ 5 s) `ride.json` gets `lastAliveElapsedNs` + `lastAliveUtcMs`. On restart, gap = now − lastAlive.
2. **`ActivityManager.getHistoricalProcessExitReasons(pkg, 0, 16)`** (API 30): filter `processName` ending in `:engine`. Log `reason`,
   `description`, `importance`, `pss`, `rss` and timestamp. Map reasons for the UI: `REASON_USER_REQUESTED` (force stop, **or swiped from Recents**,
   or OEM cleaner) → "the phone or you closed Ride Buddy"; `REASON_LOW_MEMORY`, `REASON_OTHER` (incl. Android 17 `MemoryLimiter`),
   `REASON_EXCESSIVE_RESOURCE_USAGE`, `REASON_FREEZER`, `REASON_SIGNALED` (OEM killers often SIGKILL), `REASON_CRASH`
   ([ApplicationExitInfo](https://developer.android.com/reference/android/app/ApplicationExitInfo)).
3. **`setProcessStateSummary(bytes)`** (API 30): store `rideId` + segment index while recording. It comes back in the next `ApplicationExitInfo`, so the
   kill can be tied to the right ride even when the journal write was torn.
4. **Main process**: `ServiceConnection.onServiceDisconnected` / `IBinder.DeathRecipient` → emit `onRideState` `RECOVERING` or an `engine_died`
   warning at once, so the live screen does not show frozen numbers.
5. `ActivityManager.isBackgroundRestricted()`, `PowerManager.isIgnoringBatteryOptimizations()` and the standby bucket go into the ride-start snapshot.
   As the plan notes, HyperOS "No restrictions" may not change `isIgnoringBatteryOptimizations`. The 3-minute self-test remains the ground truth.

---

## 3. GNSS

### 3.1 Provider choice: `LocationManager.GPS_PROVIDER` (confirms D2)

- `GPS_PROVIDER` "determines location using GNSS satellites". Its `Location` extras may contain `satellites` (the number used in the fix)
  ([LocationManager](https://developer.android.com/reference/android/location/LocationManager)). `FUSED_PROVIDER` (API 31) "may combine inputs from
  several other location providers". Google's FLP fuses GNSS with Wi-Fi, cell and inertial sensors and picks sources by power/accuracy policy
  *(snippet: [Android for Cars coarse location](https://developer.android.com/training/cars/platforms/automotive-os/coarse-location))*. Core does
  its own GNSS/IMU fusion with a lag estimator. An upstream fusion with unknown, variable smoothing and latency would bias that lag estimate and
  double-count the IMU. It also needs Play services. **Rejected**.
- Caveat: Qualcomm's GNSS engine can itself apply sensor-assisted smoothing below the HAL. `GPS_PROVIDER` speed is "what the chipset reports", not
  guaranteed to be raw Doppler. Core already learns the per-device lag (`gnssSpeedLagPriorS`). Log `getGnssHardwareModelName()` and
  `getGnssYearOfHardware()` per ride.
- **Doppler speed**: `Location.getSpeed()` from `GPS_PROVIDER` comes from the chipset's Doppler-based velocity. Smartphone Doppler is available more often
  than carrier phase *(snippet: [J. Navigation, Doppler from Android smartphones](https://cambridge.org/core/journals/journal-of-navigation/article/characterisation-and-positionaiding-performance-analysis-of-doppler-observation-from-android-smartphones/B5163AAD5F99C885E4ADB5F27DD93B75))*.
  `getSpeedAccuracyMetersPerSecond()` is the 68 % (1σ) bound and is valid only if `hasSpeedAccuracy()` ([Location](https://developer.android.com/reference/android/location/Location)).
  Map missing accuracy fields to `null`, never 0 (core's NaN sanitising handles bad values).

### 3.2 Request parameters

| Parameter | Value | Why |
|---|---|---|
| API | `LocationManager.requestLocationUpdates(GPS_PROVIDER, LocationRequest, Executor, LocationListener)` on API 31+; `requestLocationUpdates(GPS_PROVIDER, 1000L, 0f, listener, looper)` on 29–30 | Framework only (R6). The executor posts to the `rb-engine` Handler |
| interval / minUpdateInterval | 1000 ms / 1000 ms | Core is tuned at 1 Hz. Many devices cannot do more than 1 Hz anyway *(snippet: [LocationRequest](https://developers.google.com/android/reference/com/google/android/gms/location/LocationRequest))* |
| quality | `QUALITY_HIGH_ACCURACY` | — |
| minUpdateDistance | 0 | Stops must still produce fixes (ZUPT, pause accounting) |
| maxUpdateDelay | 0 (no location batching) | Live speed. Core tolerates fixes up to 2 s late |
| Provider status | `onProviderDisabled/Enabled` → `location_disabled` warning | "In case the provider you have selected is disabled, location updates will cease" |

- **Timestamps**: use `Location.getElapsedRealtimeNanos()` as `tNs` (guaranteed set, monotonic, counts deep sleep, same base as sensors). `getTime()`
  → `utcMs` only. Record `getElapsedRealtimeUncertaintyNanos()` when present (API 29) in diagnostics.
- **Mock location**: `Location.isMock()` (API 31) / `isFromMockProvider()` (29–30) → `GnssFix.isMock`, the `.rbr` flag bit, and a one-time `mock_location` warning.
- **Wake behaviour**: "When location callbacks are invoked, the system will hold a wakelock on your application's behalf for some period of time, but
  not indefinitely" (LocationManager reference). That is the system-held, exempt wake lock of R7.
- **Warm start**: start listening for `GPS_PROVIDER` on the pre-ride sheet (`ride/start`, app visible) so the first fix is usually there before Start.
  The engine reports `gnss.status` to the sheet through `getActiveRide`/capabilities or a lightweight `gnssProbe` call. Hand the same registration
  over to the service: stop the probe once the FGS has its own.
- **Background throttling**: background apps "may be throttled in their location accesses". A location FGS started from the foreground is exempt by
  design. If the engine ever sees fix intervals > 5 s while moving with good fixes before, log `gnss_throttled`. That would be the symptom of a lost
  while-in-use capability after a sticky restart.

### 3.3 Satellite status, dual frequency, NavIC

- `registerGnssStatusCallback` and `registerGnssMeasurementsCallback` deliver "only while the GPS_PROVIDER is enabled, and while the client app is in
  the foreground". Not all chipsets support measurements (`getGnssCapabilities()`). `GnssMeasurementRequest.setFullTracking(true)` "switches off duty
  cycling" (more power). GPSTest documents running a foreground service for background GNSS logging
  *(snippet: [gpstest#299](https://github.com/barbeau/gpstest/issues/299))*.
- **Recommendation**: register `GnssStatus.Callback` inside the FGS. Every 10 s write one `gnss_status` event to the `.rbr` events stream:
  satellites used/visible per constellation, mean of the top-4 C/N0, `usedL5` (any used satellite with `getCarrierFrequencyHz()` ≈ 1176.45 MHz),
  `irnssUsed` (`CONSTELLATION_IRNSS`). This is debug data only; core does not depend on it. No raw measurements and no full tracking in Phase 2.
- **POCO X5 Pro (Snapdragon 778G)**: GSMArena lists "GPS, GLONASS, BDS, GALILEO" and sensors "accelerometer, gyro, proximity, compass". No L5, NavIC or
  barometer is listed *(snippet: [GSMArena POCO X5 Pro](https://m.gsmarena.com/xiaomi_poco_x5_pro-12094.php))*. Qualcomm's dual-frequency + NavIC
  support began with the 720G/662/460 generation *(snippet: [CNX Software](https://www.cnx-software.com/2020/01/21/qualcomm-introduces-snapdragon-720g-662-and-460-4g-mobile-socs-with-navic-gnss/))*,
  but phone makers decide whether the antenna and RF path support L5. Verify on the device through the `gnss_status` events.
  NavIC itself is degraded: ISRO said in March 2026 that only about three satellites were fully working
  ([GPS World](https://www.gpsworld.com/indias-navic-constellation-in-jeopardy-as-majority-of-satellites-become-defunct/), from the Phase 0 report).

---

## 4. Motion sensors

### 4.1 Sensor choice (confirms CONTRACTS §2 and D3)

| Stream | Sensor | Why not the alternative |
|---|---|---|
| accel | `TYPE_ACCELEROMETER` (includes gravity) | `TYPE_LINEAR_ACCELERATION` is a vendor fusion output (gravity removed with an unknown filter and latency). Core's ESKF needs the raw specific force to estimate gravity and lean itself |
| gyro | `TYPE_GYROSCOPE` (drift-compensated) | `TYPE_GYROSCOPE_UNCALIBRATED` has "no gyro-drift compensation", with the bias reported separately ([Sensor](https://developer.android.com/reference/android/hardware/Sensor)). The contract asks for calibrated input. Optionally log the uncalibrated bias at 1 Hz as an event later (not Phase 2) |
| attitude | `TYPE_GAME_ROTATION_VECTOR` @ 50 Hz (20 000 µs) | Recorded only, cheap |
| baro | `TYPE_PRESSURE` @ 10 Hz (100 000 µs) if present | Absent on the founder's phone (R9) |
| mag | not recorded in v1 | Core ignores it |

Use the default (non-wake-up) sensors: `getDefaultSensor(type)` (§4.4 covers wake-up variants). Log for each sensor `name`, `vendor`,
`getMinDelay()`, `getFifoReservedEventCount()`, `getFifoMaxEventCount()`, `isWakeUpSensor()`, `maximumRange`, `resolution` (the plan's `SensorCapability`).

### 4.2 Rates, batching, timestamps

- **Rate cap**: since Android 12, `registerListener()` is limited to 200 Hz without `HIGH_SAMPLING_RATE_SENSORS` (direct channel: `RATE_NORMAL` ≈ 50 Hz).
  With the microphone privacy toggle off, motion sensors are always rate-limited
  ([sensors overview](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview)). Request exactly `samplingPeriodUs = 5000`.
  Never use `SENSOR_DELAY_FASTEST`. Do not declare `HIGH_SAMPLING_RATE_SENSORS`.
- The HAL may deliver a nearby native ODR (e.g. ~208 Hz or less). The engine measures the delivered rate from timestamps every 10 s (there is no API
  for it, per the docs) and raises `low_sensor_rate` below 150 Hz, as the plan says.
- **Batching**: `registerListener(listener, sensor, 5000, maxReportLatencyUs = 200_000, handler)`. Events stay in the hardware FIFO up to the latency,
  then the whole FIFO is delivered at once. With `fifoMaxEventCount == 0` the call is the same as no batching
  ([SensorManager](https://developer.android.com/reference/android/hardware/SensorManager)). 200 ms keeps live lean latency below the 5 Hz UI tick.
  (Google's wake-lock blog suggests ≥ 30 s for battery. That fits step counting, not a live lean gauge.)
- **Timestamps**: `SensorEvent.timestamp` uses the same base as `SystemClock.elapsedRealtimeNanos()`
  ([SensorEvent](https://developer.android.com/reference/android/hardware/SensorEvent) *(snippet)*), so it is directly comparable to `Location.getElapsedRealtimeNanos()`.
  Guard against broken HALs: on the first batch, check `event.timestamp` ≤ `elapsedRealtimeNanos()` + 50 ms and ≥ now − (latency + 2 s). If not, raise
  `sensor_timebase_suspect` (an engine event + diagnostics line). Do **not** silently rebase in Phase 2: core rejects future samples as `IMPLAUSIBLE_TIME`,
  and that rejection is logged and replayable.
- **Accuracy**: `onAccuracyChanged` → `SensorAccuracyEvent` (via `writer.addAccuracy`, as in core's replay test).
- **Threading**: register with a `Handler` on the `rb-engine` HandlerThread. Callbacks do the minimum (copy the 3 floats + timestamp, `writer.add…`,
  `processor.on…`). Measured core cost is about 1.5–3 µs per sample on a desktop JIT (§9.1). Even at 20× slower on a phone's little core, that is
  ≈ 60 µs × 450 samples/s ≈ 3 % of one core, so a separate ring-buffer thread is not needed. **Back-pressure**: measure lag = `elapsedRealtimeNanos() − event.timestamp`
  at delivery. If the p95 over 10 s exceeds `maxReportLatency + 300 ms`, raise `engine_lag`. Never block on I/O on this thread (the plan's `rb-io` handoff).
- **Flush before stop/rollover**: call `sensorManager.flush(listener)` and wait for `onFlushCompleted` (use `SensorEventListener2`, ≤ 500 ms timeout) before
  closing the last segment, so the final 200 ms of batched samples are not lost.

### 4.3 Wake lock (confirms D4, with parameters)

- The `SensorManager` reference says it plainly: "To ensure delivery of events from non-wake-up sensors even when the screen is OFF, the application
  registering to the sensor must hold a partial wake-lock". For non-wake-up sensors, when the FIFO fills during suspend "the older events are lost"
  ([Sensor.isWakeUpSensor](https://developer.android.com/reference/android/hardware/Sensor),
  [source.android.com batching](https://source.android.com/docs/core/interaction/sensors/batching) *(snippet)*).
- Parameters: one `PARTIAL_WAKE_LOCK`, tag `RideBuddy:ride` (no PII; Play vitals show the tag), `setReferenceCounted(false)`, `acquire(4 h)`,
  renewed every 60 min while recording, released on stop, pause > 10 min (optional, see below) and in `onDestroy`. Log acquire/release in `engine.log`.
- Optional saving (decide after F2): during a **user pause**, release the wake lock and unregister the IMU while keeping GNSS. Core's pause accounting
  already ignores paused time. Not required for the exit criterion.

### 4.4 Wake-lock-free alternative (for Play; measure, do not ship as default)

- Wake-up sensors "wake up the AP to deliver events … before the maximum reporting latency is elapsed or the hardware FIFO gets full" and lose no events
  (Sensor reference). `getDefaultSensor(TYPE_ACCELEROMETER, true)` / `(TYPE_GYROSCOPE, true)` exist on many Qualcomm phones, not on all.
- Design `WakePolicy.NONE_WAKEUP_SENSORS`: register the wake-up accel/gyro with `maxReportLatencyUs = 1_000_000`, hold no app wake lock, and rely on the
  system-held wake locks of sensor and location deliveries. Process each batch quickly. Risk: an event delivered while the app thread is not yet
  scheduled can still be delayed. The test is the 3-minute screen-off self-test: compare IMU gap totals and delivered rates under `HOLD` vs `NONE_WAKEUP_SENSORS`.
- Because of the March 2026 Play enforcement (R7), this experiment belongs before the first Play release, not in Phase 2.

### 4.5 Battery estimate (to be replaced by F2 measurements)

| Item | Estimate | Basis |
|---|---|---|
| GNSS tracking at 1 Hz, L1 | ~20–40 mW | Typical GNSS receiver tracking currents of ~30 mA cited for consumer GPS *(snippet: [wirelessmoves](https://blog.wirelessmoves.com/2023/02/when-all-else-fails-the-garmin-inreach-mini-2-part-11-more-about-power-consumption.html))*; modern SoC GNSS is lower |
| IMU (accel + gyro, high-performance mode) at 200 Hz | ~1 mW at the sensor; a few mW in the sensor hub | LSM6DSO-class IMU: 0.55 mA combo high-performance *(snippet: [ST LSM6DSO32](https://st.com/en/mems-and-sensors/lsm6dso32.html))* |
| AP held awake by the wake lock, mostly idle + ~3 % of a core | ~50–150 mW | Estimate (no source); dominates the engine's cost |
| Storage | negligible | ~10 MB/h compressed |
| **Total, screen off** | **~100–200 mW ≈ 0.5–1 % of the 5000 mAh (~19 Wh) battery per hour**, realistically **1–3 %/h** with radio and OS overheads | Estimate. YouTube audio and the screen will dominate total drain. F2 records start/end % and `BatteryManager` current samples (log `BATTERY_PROPERTY_CURRENT_NOW` every 60 s in `engine.log`) |

Running IMU at 100 Hz instead of 200 Hz saves little sensor power and about half of the per-sample CPU. Not worth the accuracy loss for core (it is
validated at 200 Hz and degrades confidence below 50 Hz).

---

## 5. Expo Modules API and the config plugin

Versions read from npm tarballs: `expo-modules-core@57.0.20`, `expo-modules-autolinking@57.0.13`, `expo-build-properties@57.0.22`,
`expo-template-bare-minimum@57.0.28`, `react-native@0.86.3`, `@react-native/gradle-plugin@0.86.3`.

### 5.1 Module definition

- Local module layout like official modules: `android/build.gradle` with `plugins { id 'com.android.library'; id 'expo-module-gradle-plugin' }`, a
  `namespace`, and `expo-module.config.json` `{ "platforms": ["android"], "android": { "modules": ["app.ridebuddy.engine.RideEngineModule"] } }`
  (same shape as `expo-battery@57.0.3`). The gradle plugin applies Kotlin (version from root `kotlinVersion`), default deps and SDK versions.
- DSL available in 57: `Name`, `Events(vararg)`, `OnStartObserving(eventName) {}` / `OnStopObserving(eventName) {}` (per-event variants exist, so
  `onLiveMetrics` can subscribe the IPC feed on its own), `OnCreate`, `OnDestroy`, `OnActivityEntersForeground`, `OnNewIntent`, `AsyncFunction(…)`
  with `Promise` or `Coroutine { }` (suspend), and `sendEvent(name, Bundle | Map)`. (`ObjectDefinitionBuilder.kt`, `ModuleDefinitionBuilder.kt`, `Module.kt`.)
- **JS reload**: the module instance is destroyed and recreated (`OnDestroy`/`OnCreate`). In `OnDestroy`: unsubscribe live metrics, unbind (do not stop) the
  service. In `OnCreate`: bind lazily on first use. The service never depends on the module. This gives the plan's "engine does not notice JS reloads".
- **Events from a background thread**: `sendEvent` may be called from any thread. Throttle in the engine (already at ≤ 5 Hz), not in the module.
  Events with no JS listener are dropped, which is why `OnStartObserving` controls the IPC subscription.
- **Visible-activity check for `startRide`**: `appContext.currentActivity` non-null and lifecycle ≥ RESUMED (or `ActivityManager.RunningAppProcessInfo.importance
  == IMPORTANCE_FOREGROUND` for the main process). Reject with `FGS_START_NOT_ALLOWED` otherwise, instead of letting the service throw.

### 5.2 IPC between the module and the `:engine` service (confirms D1, with R4/R5)

- `Messenger` over `bindService(BIND_AUTO_CREATE)` is enough: request id + `what` + a small `Bundle` (strings ≤ 64 KB). Replies through `replyTo`.
  A dedicated `HandlerThread` in the main process receives the replies and completes `CompletableDeferred`s. The coroutine-based `AsyncFunction` awaits them
  with a timeout (10 s, 30 s for stop/finalize).
- Large payloads (R5): `getRideResult`, `listUnfinishedRides`, `listRawRides`, `getDiagnostics` read files directly in the main process. The service only
  guarantees atomic writes (`.tmp` + `File.renameTo`, `FileChannel.force(true)` before rename for `result.json` and `ride.json`).
- Costs of the separate process (accepted): a second ART runtime (~15–30 MB), the `MainApplication` guard (R4), and IPC code. Benefit: the FGS process stays
  small and keeps `PROCESS_STATE_FOREGROUND_SERVICE` priority while the RN/Hermes heap of the UI process can be reclaimed during YouTube.
  Within the same oom_adj, larger processes are killed first, so a small engine process is safer.

### 5.3 Config plugin (`app/modules/ride-engine/plugin`)

| Mod | Change |
|---|---|
| `withAndroidManifest` | permissions (plan §1.7); `<service … android:process=":engine" android:exported="false" android:foregroundServiceType="location\|connectedDevice"/>`; FileProvider `${applicationId}.ridebuddy.export` + `res/xml` paths (cache/export only); `<queries>` with the OEM packages of §2.2 (for `resolveActivity`); `android:largeHeap="true"` (R2); `uses-feature` `android.hardware.location.gps`, `android.hardware.sensor.gyroscope`, `android.hardware.bluetooth_le` all `required="false"` (do not filter friends' phones) |
| `withProjectBuildGradle` (root) | `allprojects { repositories { maven { url = rootProject.file("../../core/build/engine-repo"); content { includeGroup("app.ridebuddy") } } } }` (R3). Idempotent: mark the block with a comment sentinel and skip if present |
| `withMainApplication` | process guard at the top of `onCreate` (R4): replace the template's first statement `super.onCreate()` with `super.onCreate(); if (android.app.Application.getProcessName().endsWith(":engine")) return`; make it idempotent and fail the prebuild loudly if the anchor text is not found |
| `withDangerousMod` (optional) | `res/xml/file_paths.xml`, notification small icon `ic_stat_ride` (monochrome vector) |

The engine's `android/build.gradle` adds `implementation "app.ridebuddy:ridebuddy-core-jvm:<coreVersion>"`, `kotlinx-coroutines-android`, and nothing from
AndroidX unless unavoidable (R6). Release builds: the Expo template keeps `minifyEnabled` off by default. If R8 is enabled later, kotlinx-serialization ships
its own consumer rules. Add `-keep class app.ridebuddy.core.** { *; }` as a safe default.

---

## 6. Consuming the KMP `/core` from the Android build (confirms D5, with R3)

| Option | Verdict | Reason |
|---|---|---|
| **A. Published JVM jar in a file-based Maven repo** (`core/build/engine-repo`, built with core's own Gradle 8.14.3 + KGP 2.2.21, `jvmTarget = 17`) | **Chosen** | The two builds stay independent: each keeps its own Gradle version and plugins. Core's `jvm` target uses only `java.util.zip`/`java.io` (both on Android). POM metadata brings `kotlinx-serialization-json` along. CI and local builds run one extra task before prebuild |
| B. Gradle composite build (`includeBuild("../../core")`) from the RN/Expo build | Rejected | **Unsupported combination**: Kotlin Multiplatform plugin 2.2.21 supports Gradle 7.6.3–8.14 and AGP 7.3.1–8.11.1. The app build uses Gradle 9.3.1 and AGP 8.12.0 ([KMP compatibility guide](https://kotlinlang.org/docs/multiplatform/multiplatform-compatibility-guide.html)). Only KMP 2.3.20+ covers Gradle 9.3 / AGP 8.12, which would mean changing core's compiler. It also mixes the KMP plugin into the RN settings-plugin classpath |
| C. Add an `androidTarget()` (or `com.android.kotlin.multiplatform.library`) to core | Rejected for now | Core would then need the Android SDK to build, so `./gradlew check` could no longer run on this machine (dl.google.com blocked). The jvm jar already runs on Android |
| D. Compile core's `commonMain` sources into the engine module | Rejected | `expect`/`actual` (DEFLATE) needs core's `jvmMain` too; the serialization compiler plugin would have to be applied in the engine module; two copies of the build logic drift |

Details that matter:

- **JVM target 17 is required**, not optional. The RN Gradle plugin forces `jvmToolchain(17)` and Java 17 source/target on every Android and Kotlin project
  (`JdkConfiguratorUtils.configureJavaToolChains`). Kotlin refuses to inline bytecode built for a newer JVM target than the consumer
  ("Cannot inline bytecode built with JVM target 21 into bytecode that is being built with JVM target 17"), and core exposes `inline` functions.
  Set `jvm { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }` and keep `jvmToolchain(21)` as the plan says. CI needs JDK 17 installed for the app build (plan §4.2 has it).
- **Kotlin version**: Expo 57's root plugin takes `kotlinVersion` from the RN version catalog (`kotlin = "2.1.20"` in RN 0.86.3) unless overridden. Expo's
  KSP table supports 2.1.20–2.2.21 and ≥ 2.3.0. Overriding to 2.2.21 (plan §0.1) matches core's compiler. AGP 9.0 itself depends on KGP 2.2.10, so KGP 2.2.x on
  Gradle 9 is a combination Google ships *(snippet: [AGP 9.0 release notes](https://developer.android.com/studio/releases/gradle-plugin.html))*. The fallback
  (stay on 2.1.20) works because a Kotlin compiler reads metadata one minor version ahead (from Kotlin's compatibility policy; not re-checked here).
- **Versioning**: publish as `app.ridebuddy:ridebuddy-core-jvm:<core version>` and pin it in the engine `build.gradle` from a single constant
  (`CORE_VERSION`) so `Capabilities.coreVersion` and `summary.device.coreVersion` stay consistent.

---

## 7. BLE OBD-II (flag `obd_bike_health`, default off)

### 7.1 Transport (Android, `obd/ble`)

- **GATT profiles seen in practice** (no standard; discover dynamically):
  - `FFF0` service, `FFF1` notify (read), `FFF2` write: the default pair in `elm327-obdii@0.0.5` (`DEFAULT_UUID_WRITE = 0000fff2-…`, `DEFAULT_UUID_READ = 0000fff1-…`);
  - `18F0` service (`2AF0`/`2AF1` characteristics in community reports): the library explicitly keeps `0x18F0` as "a common OBD-II adapter service UUID";
  - `FFE0`/`FFE1` (HM-10-style clones, one characteristic for notify + write): community knowledge.
  - Discovery rule (as in elm327-obdii `transport_ble.py`): try known pairs; else skip `1800/1801/180A/180F` and pick the first characteristic with
    write/write-without-response and the first with notify/indicate. Persist the discovered pair per adapter address.
- Android specifics: `connectGatt(ctx, false, cb, TRANSPORT_LE)`; one GATT operation in flight at a time (queue); `requestMtu(247)` (clones often stay at 23 →
  chunk writes to MTU−3); enable notifications (`setCharacteristicNotification` + CCCD `0x2902` = `ENABLE_NOTIFICATION_VALUE`); use API 33 `writeCharacteristic(c, value, type)`
  when available; `WRITE_TYPE_NO_RESPONSE` if supported; `requestConnectionPriority(CONNECTION_PRIORITY_HIGH)` while polling; retry `GATT_ERROR (133)` with
  `close()` + backoff (3 tries). Scans: filter by name patterns (`OBD`, `OBDII`, `V-LINK`, `Vgate`, `IOS-Vlink`, `OBDLink`, `VEEPEAK`) since many adapters do not
  advertise their service UUID; Android throttles to 5 scan starts per 30 s. `BLUETOOTH_SCAN` with `neverForLocation`.
- Responses arrive fragmented across notifications. Frame on the `>` prompt, as with serial.
- Classic SPP (R10): same protocol layer over an `RfcommSocket`. Optional in Phase 2.

### 7.2 Protocol layer (pure Kotlin, JVM-tested)

Init sequence (python-OBD 0.7.3 `elm327.py`, read from the PyPI source): `ATZ` (wait ~1 s) → `ATE0` → `ATH1` → `ATL0` → `AT RV` (battery voltage) →
`ATSP0` → `0100` (triggers the search) → `ATDPN`. If the protocol is unknown, try `ATTPn` in the order `6, 8, 1, 7, 9, 2, 3, 4, 5, A`. The protocol numbers are
`1` J1850 PWM, `2` J1850 VPW, `3` ISO 9141-2, `4` ISO 14230-4 KWP (5-baud init), `5` ISO 14230-4 KWP (fast init), `6`/`7` ISO 15765-4 CAN 11/29-bit 500 k,
`8`/`9` CAN 11/29-bit 250 k, `A` J1939.

Recommended engine sequence (adds motorcycle-oriented steps; the extra AT commands are from the ELM327 datasheet as commonly documented. The PDF was blocked here, so check
each against datasheet v2.3 when available):

1. `ATZ`, `ATE0`, `ATL0`, `ATS0` (no spaces, smaller responses over BLE), `ATH1`, `ATAT1` (adaptive timing), `ATI` (version string), `STI`/`STDI` (STN detection;
   `?` means plain ELM or clone), `AT RV`.
2. Two-wheelers: try `ATSP0` + `0100` first. If `UNABLE TO CONNECT`/`BUS INIT: …ERROR`, try `ATSP6` (CAN 11/500), then **`ATSP5` (KWP fast init)**, then `ATSP4`
   (KWP 5-baud), then `ATSP3`. For K-line, if init succeeds but responses fail keyword checks, retry with `ATKW0` (ignore key bytes). On STN adapters,
   `ATFI` forces a fast init.
3. `0100`, `0120`, `0140` → supported-PID bitmaps (`PidCatalog`). Store `ATDPN`, the bitmaps and the adapter version as the `obd_compat_reports` payload (CONTRACTS §10).

Response parser must handle: `>` prompt, `SEARCHING...`, `BUS INIT: ...OK` / `...ERROR`, `NO DATA`, `UNABLE TO CONNECT`, `CAN ERROR`, `BUFFER FULL`
(elm327-obdii checks for it), `STOPPED`, `?`, `ELM327 v1.5`-style banners (clones often fake versions), headers on/off, multi-frame ISO-TP (`0:`/`1:` lines or
first-frame/consecutive-frame bytes with headers), and multiple ECUs answering (group by header; prefer the engine ECU `7E8` on CAN, `10`/`11` source on KWP).

Signals (CONTRACTS §6.4 ids; standard SAE J1979 formulas):

| PID | Signal | Formula → unit |
|---|---|---|
| 01 0C | ENGINE_RPM | (256A+B)/4 rpm |
| 01 05 | COOLANT_TEMP | A−40 °C |
| 01 0F | INTAKE_AIR_TEMP | A−40 °C |
| 01 11 | THROTTLE_POS | 100·A/255 % |
| 01 04 | ENGINE_LOAD | 100·A/255 % |
| 01 0B | MAP | A kPa → ×1000 Pa |
| 01 10 | MAF | (256A+B)/100 g/s → /1000 kg/s |
| 01 14–1B | O2_B1S1_VOLTAGE (bank 1 sensor 1 = 0x14) | A/200 V (B = STFT, (B−128)·100/128 %, 0xFF = not used) |
| 01 06 / 07 | STFT_B1 / LTFT_B1 | (A−128)·100/128 % |
| 01 42 | CONTROL_MODULE_VOLTAGE | (256A+B)/1000 V |
| 01 0D | VEHICLE_SPEED | A km/h → /3.6 m/s |
| 01 01 | MIL_ON / DTC_COUNT | A bit 7 / A & 0x7F |
| 01 0E | TIMING_ADVANCE | A/2−64 ° → rad |
| 01 1F | RUNTIME_SINCE_START | 256A+B s |

**DTC decoding** (Mode 03 stored, 07 pending, 0A permanent): each code is two bytes. Bits 15–14 → letter `P`/`C`/`B`/`U`, bits 13–12 → first digit 0–3, then three
hex nibbles (e.g. `01 33` → `P0133`). On CAN the response starts with a count byte after `43`/`47`/`4A`. On K-line it does not, and `00 00` pairs are padding.
The plan's v1 is read-only (no Mode 04).

### 7.3 Polling budget

Estimates from protocol timing, to be measured on the Guerrilla 450:

- **K-line (ISO 14230, 10.4 kbaud)**: a request and response are each ~6–8 bytes (~6–8 ms on the wire). The ECU response time P2 is often 25–50 ms, and the minimum
  gap before the next request P3min is 55 ms by default. BLE adds roughly one connection interval per write and notify (7.5–50 ms). Realistic: **~4–8 single-PID
  requests per second total**. ELM327 sends keep-alive (wake-up) messages itself when idle (`ATSW` sets the period, `ATWM` the message).
- **CAN (ISO 15765, 500 k)**: wire time is negligible. Clones manage ~10–20 requests/s, STN chips much more. CAN allows up to 6 PIDs per Mode 01 request
  (`010C0D110405`). Use that when `ATDPN` is CAN.
- Scheduler (`ObdPoller`): RPM + throttle at the highest priority (target 2–4 Hz each on K-line), speed and load next, temperatures, voltage and O2/trims every
  5–10 s, MIL/DTC count every 60 s. Round-robin weighted by priority with a fake clock in tests. Back off (×2 up to 5 s) on `NO DATA`, and drop a PID after 3
  consecutive `NO DATA` until the next session.

### 7.4 Royal Enfield and Indian two-wheeler notes

- OBD-II has been mandatory on new Indian two-wheelers since 1 April 2023 (BS6 phase 2)
  ([TVS blog](https://www.tvsmotor.com/media/blog/bs6-phase-2-rde-and-obd-2-compliance-explained) *(snippet)*), but connectors are brand-specific. Royal Enfield
  needs a 6-pin to 16-pin cable; Flipkart sells "Bajaj + KTM" cables (Phase 0 research: [eBay RE cable](https://www.ebay.com/itm/205773956251)).
- No public source found for the Guerrilla 450's diagnostic protocol (K-line vs CAN) or its PID set. The engine must not assume either. `ATSP0` + the fallback
  order above covers both. The first real-bike session's `ATDPN` and PID bitmaps decide.
- Single-cylinder bikes often expose only a subset of PIDs. Every OBD field is nullable (already in ARCHITECTURE).

---

## 8. Pitfalls checklist for the engine team

1. Starting the FGS or calling `startForeground` after the activity paused → `SecurityException` for type location (Android 14+). Start only from `startRide` while resumed.
2. Registering sensors before `startForeground` succeeds, or after losing it → no IMU events in the background (Android 9+ rule).
3. Swiped from Recents on MIUI = force-stop, no sticky restart. Only the Recents lock prevents it. Detect with `REASON_USER_REQUESTED`.
4. `RbrReplay` OOM on long rides (R1). Core live heap ~45 MB/h (R2).
5. Binder 1 MB limit (R5). `SharedPreferences` across processes.
6. Core repository not visible to `:app` (R3). JVM 17 bytecode required (§6).
7. `MainApplication` runs in `:engine` (R4).
8. Requesting only COARSE: the FGS can start (`location` type accepts COARSE) but `GPS_PROVIDER` gives nothing. Require FINE; treat "approximate only" as `denied` (plan already does).
9. Missing speed/course accuracy reported as 0 instead of absent → over-confident fixes. Use `has…()` checks.
10. Not flushing the sensor FIFO before closing the last segment → losing the final ≤ 200 ms.
11. Notification dismissed on Android 14+ → re-post on the next update. `POST_NOTIFICATIONS` denied → FGS runs, but no status; tell the user (plan does).
12. OEM settings activities that exist but are not exported → `SecurityException`. Catch it and fall back.
13. Battery-optimisation dialog: Play-restricted permission (§1.4); fine for sideload.
14. `GnssStatus` may not arrive in the background → `satellitesUsed` from the Location extras.
15. Clock: `bootToUtcOffsetNs` is computed once at ride start (`System.currentTimeMillis()·1e6 − elapsedRealtimeNanos()`). NTP or user time changes mid-ride
    must not shift sample times. Core cross-checks with GNSS `utcMs`. Listen for `ACTION_TIME_CHANGED` and log it only.
16. Thermal: log `PowerManager.getCurrentThermalStatus()` changes. Pocket + sun + YouTube can reach SEVERE, and some OEMs then throttle sensors or kill background apps.

---

## 9. Measurements made for this note (JVM, this machine)

Method: core was copied to the scratchpad (not modified in the repo). Benchmark tests were added there and run with
`./gradlew jvmTest --tests 'app.ridebuddy.core.bench.*' --offline` (JDK 21, Gradle 8.14.3). Rides come from core's deterministic `RideSimulator`
(`Scenarios.twisty`, thigh pocket, 200 Hz IMU, 1 Hz GNSS). The bench code is in the session scratchpad only.

### 9.1 Live processing cost and retained heap

| Ride (simulated) | Samples | Feed cost | Retained heap after GC, before `finish()` | `finish()` |
|---|---|---|---|---|
| 503 s (24 corners) | 197 120 | — | 11 MB | 0.20 s |
| 2 975–3 003 s (144 corners) | ~1.2 M | 1.5–3.1 µs/sample (3 rounds; realtime factor 780–1 600×), live poll at 10 Hz | 34 MB | 0.18–0.78 s |
| 9 040 s (432 corners) | 3 535 551 | — | 116 MB | 1.3–1.5 s |

Reading: CPU is not a concern. Heap grows ~12–13 MB per 1 000 s of riding (R2). `finish()` for a 2.5 h ride is ~1.5 s on a desktop JIT. Expect several
times that on the phone's big cores, so the plan's "3 h ride < 10 s" target is plausible but must be measured (F2). The UI should show a "Analysing your ride…" state, not a frozen button.
The retained heap figure includes the test JVM's own baseline (a few MB).

### 9.2 Replay memory (R1)

A ride was written through `RbrWriter` exactly like core's `ReplayRunnerTest` (30-min segment rollover), then replayed with
`ReplayRunner.replayDirectory`:

| Ride | Raw size | Heap limit | Result |
|---|---|---|---|
| 562 s | 1 MB | 3 GB | OK, peak heap 119 MB |
| 3 028 s (50 min) | 6 MB | 256 MB | OK (peak ≈ limit) |
| 3 028 s | 6 MB | 512 MB | OK, peak 410 MB |
| ~2.8 h (400 corners) | ~20 MB | 256 MB | **`OutOfMemoryError`** |
| ~2.8 h | ~20 MB | 512 MB | **`OutOfMemoryError: Java heap space` at `RbrReplay.replay$add(RbrReplay.kt:45)`** |

So recovery after a kill late in a 3 h ride, `finalizeUnfinishedRide` and `reanalyzeRide` would fail on the phone with the current core. The streaming
`restore` in R1 fixes all three.

---

## 10. Validation plan (engine-specific additions to PHASE2_PLAN §5)

| Check | Where | Pass |
|---|---|---|
| Streaming `RbrReplay.restore` equals old `replay` JSON on all simulator rides; 3 h simulated ride replays under `-Xmx256m` | core `./gradlew check` (new tests) | identical JSON; no OOM |
| Pure-Kotlin engine logic (LiveThrottle, GapDetector, WarningRules, SegmentPolicy, JournalCodec, Uuid7, RomDetector, OBD parser/decoder/poller, DTC decoder) | `verify/` JUnit + CI `:ride-engine:testReleaseUnitTest` | green |
| OBD transcripts: CAN 11/500 multi-frame, KWP fast-init success, `BUS INIT: ...ERROR` then fallback, clone `?` to `STI`, `NO DATA` back-off, DTC P/C/B/U decoding incl. KWP padding | `verify/` | green |
| Framework-only engine code typechecks against `android-all-instrumented` (API 35/36) | `verify/` | compiles; report exactly which files were not covered (Expo-dependent) |
| Config plugin output: root repo block, manifest service/permissions/queries/largeHeap, MainApplication guard; idempotent on a second prebuild | CI after `expo prebuild` (grep the generated files) | all present once |
| Self-test (3 min, screen off) records: delivered accel/gyro Hz, IMU gap total, `engine_lag` p95, wake-lock state, `gnss_status` arriving with the screen off (R8), exit reasons since install | phone (F0) | ≥ 190 Hz, gaps < 0.5 s, lag p95 < 500 ms |
| WakePolicy experiment `HOLD` vs `NONE_WAKEUP_SENSORS` (if wake-up sensors exist) | phone, after F2 | decide the Play default from data |
| Heap: `Runtime.totalMemory − freeMemory` logged every 10 min in `engine.log` during F2; `finish()` duration logged | phone (F2) | < 60 % of `maxMemory`; finish < 10 s |
| Battery: start/end %, `CURRENT_NOW` every 60 s | phone (F2) | recorded (no pass threshold in Phase 2) |
| Kill/recovery: F3/F4 plus `ApplicationExitInfo` reasons in the debug bundle | phone | reason recorded for every restart |

---

## 11. Sources

Fetched directly (full page):
- [Foreground service types](https://developer.android.com/develop/background-work/services/fgs/service-types)
- [Restrictions on starting an FGS from the background](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)
- [Changes to foreground services](https://developer.android.com/develop/background-work/services/fgs/changes)
- [Foreground service timeout behavior](https://developer.android.com/develop/background-work/services/fgs/timeout)
- [Launch a foreground service](https://developer.android.com/develop/background-work/services/fgs/launch)
- [Android 17 behavior changes: all apps](https://developer.android.com/about/versions/17/behavior-changes-all)
- [Battery technical quality enforcement is here (wake locks), Android Developers blog, 2026](https://developer.android.com/blog/posts/battery-technical-quality-enforcement-is-here-how-to-optimize-common-wake-lock-use-cases)
- [Sensors overview](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview)
- API reference (curl + text extraction): [LocationManager](https://developer.android.com/reference/android/location/LocationManager), [Location](https://developer.android.com/reference/android/location/Location),
  [Sensor](https://developer.android.com/reference/android/hardware/Sensor), [SensorManager](https://developer.android.com/reference/android/hardware/SensorManager),
  [ApplicationExitInfo](https://developer.android.com/reference/android/app/ApplicationExitInfo)
- [Kotlin Multiplatform compatibility guide](https://kotlinlang.org/docs/multiplatform/multiplatform-compatibility-guide.html)
- npm tarballs read locally: `expo-modules-core@57.0.20`, `expo-modules-autolinking@57.0.13`, `expo-build-properties@57.0.22`, `expo-template-bare-minimum@57.0.28`,
  `expo-battery@57.0.3`, `react-native@0.86.3`, `@react-native/gradle-plugin@0.86.3`, `react-native-background-guardian@1.3.1`
- PyPI packages read locally: [python-OBD 0.7.3](https://pypi.org/project/obd/), [elm327-obdii 0.0.5](https://pypi.org/project/elm327-obdii/)
- Maven Central metadata: [org.robolectric:android-all-instrumented](https://repo1.maven.org/maven2/org/robolectric/android-all-instrumented/maven-metadata.xml)

Search snippets only (page blocked or not fetched):
- [Android 14 FGS types required](https://developer.android.com/about/versions/14/changes/fgs-types-required), [Android 14 behavior changes (dismissible notifications)](https://developer.android.com/about/versions/14/behavior-changes-all), [Android 15 behavior changes](https://developer.android.com/about/versions/15/behavior-changes-15), [Android 12 FGS restrictions](https://developer.android.com/about/versions/12/foreground-services)
- AOSP CTS commit on sticky FGS restarts: [android.googlesource.com cts 0f029d6e674](https://android.googlesource.com/platform/cts/+/0f029d6e674%5E%21) (blocked)
- [source.android.com sensor batching](https://source.android.com/docs/core/interaction/sensors/batching), [suspend mode](https://source.android.com/docs/core/interaction/sensors/suspend-mode) (blocked)
- [SensorEvent reference](https://developer.android.com/reference/android/hardware/SensorEvent)
- Android 9 background sensor limits: [Agora FAQ](https://docs.agora.io/cn/faq/android_background)
- [Android Developers blog, March 2026 battery enforcement](https://android-developers.googleblog.com/2026/03/battery-technical-quality-enforcement.html)
- [Play: foreground service requirements](https://support.google.com/googleplay/android-developer/answer/13392821), [Play: FGS declaration](https://support.google.com/googleplay/android-developer/answer/16965181)
- REQUEST_IGNORE_BATTERY_OPTIMIZATIONS use cases: [react-native-background-guardian FAQ](https://www.mintlify.com/ivangonzalezg/react-native-background-guardian/resources/faq) (blocked)
- OEM killers: [dontkillmyapp Xiaomi](https://dontkillmyapp.com/xiaomi), [Samsung](https://dontkillmyapp.com/samsung), [Vivo](https://dontkillmyapp.com/vivo), [Oppo](https://dontkillmyapp.com/oppo) (all blocked);
  [SportsTrackLive Xiaomi](https://docs.sportstracklive.com/android-battery-saving/xiaomi) (blocked); [DriveQuant HyperOS guide](https://www.drivequant.com/hubfs/Tuto%20Smartphones%20-%20EN/Xiaomi/Xiaomi%20-%20HyperOS%20-%20EN.pdf);
  [Samsung app management](https://developer.samsung.com/mobile/app-management.html) (blocked); [b4x HyperOS thread](https://b4x.com/android/forum/threads/how-to-prevent-a-app-from-killing-by-xiaomi-both-miui-and-hyper-os.169194) (blocked)
- [Doze/App Standby overview](https://slicker.me/android/battery-optimization.html)
- GNSS: [LocationRequest (Play services)](https://developers.google.com/android/reference/com/google/android/gms/location/LocationRequest), [Doppler from Android smartphones](https://cambridge.org/core/journals/journal-of-navigation/article/characterisation-and-positionaiding-performance-analysis-of-doppler-observation-from-android-smartphones/B5163AAD5F99C885E4ADB5F27DD93B75),
  [gpstest#299](https://github.com/barbeau/gpstest/issues/299), [GSMArena POCO X5 Pro](https://m.gsmarena.com/xiaomi_poco_x5_pro-12094.php) (blocked),
  [CNX Software: Qualcomm NavIC/L5](https://www.cnx-software.com/2020/01/21/qualcomm-introduces-snapdragon-720g-662-and-460-4g-mobile-socs-with-navic-gnss/), [GPS World NavIC](https://www.gpsworld.com/indias-navic-constellation-in-jeopardy-as-majority-of-satellites-become-defunct/) (via the Phase 0 report)
- Power: [ST LSM6DSO32](https://st.com/en/mems-and-sensors/lsm6dso32.html), [wirelessmoves GNSS power](https://blog.wirelessmoves.com/2023/02/when-all-else-fails-the-garmin-inreach-mini-2-part-11-more-about-power-consumption.html)
- [AGP 9.0 release notes (KGP 2.2.10 dependency)](https://developer.android.com/studio/releases/gradle-plugin.html)
- OBD: [ELM327 (Wikipedia)](https://en.wikipedia.org/wiki/ELM327), ELM327 datasheet mirrors ([SparkFun](https://cdn.sparkfun.com/assets/learn_tutorials/8/3/datasheet.pdf), [ScanTool](https://www.scantool.net/scantool/downloads/103/elm327dsh.pdf); both blocked),
  [TVS BS6-2/OBD-II](https://www.tvsmotor.com/media/blog/bs6-phase-2-rde-and-obd-2-compliance-explained), Phase 0 notes `research_notes/…/tech_stack.md` §6 and `india_competitors.md`

Not verified anywhere in this session (stated from general knowledge, flagged in the text): Doze wake-lock handling for FGS uids (§1.2), ROM system-property names
(§2.3), the extra ELM AT commands `ATS0`/`ATAT1`/`ATKW0`/`ATFI`/`ATSW`/`ATWM` (§7.2), K-line timing figures (§7.3), Kotlin's one-version-ahead metadata rule (§6), and all battery figures (§4.5).

---

## 12. Build notes (engine builder, 2026-10-05)

What was built from this note, what changed during the build, and what was and was not verified. Code: `app/modules/ride-engine`
(see its README for commands).

### 12.1 R1–R10 as implemented

| # | Implementation |
|---|---|
| R1 | Core `RbrReplay.restore`/`restoreStreaming` (CONTRACTS v1.7): two passes (each segment's earliest item time, then a k-way merge that loads a segment only when its items can come next). Same item order as the old replay (a test keeps the old implementation as the reference). **Measured**: a simulated 3.8 h ride (648 corners, 27 MB raw) replays in a child JVM with `-Xmx256m` in 12.9 s (core `StreamingReplayTest`) |
| R2 | `largeHeap` via the config plugin; `low_memory` warning at 70 % / 85 % of `maxMemory`; heap logged every 10 min in `engine.log` |
| R3 | Config plugin adds `maven { url = rootProject.file("../../core/build/engine-repo") … includeGroup 'app.ridebuddy' }` to the root `allprojects.repositories` (checked on a real `expo prebuild`; idempotent) |
| R4 | Config plugin inserts `if (Application.getProcessName().endsWith(":engine")) return` after `super.onCreate()` and `super.onConfigurationChanged(…)` in the SDK 57 `MainApplication.kt` (checked on a real prebuild) |
| R5 | IPC carries ids and small JSON only; `result.json`, journals, raw-ride lists and `reanalysis.json` are read from files by the main process. A 43-min simulated ride's `result.json` is 189 KB |
| R6 | No AndroidX: framework `Notification.Builder`, own `ExportFileProvider`, `PendingIntent` flags, `LocationRequest` (API 31+) with a pre-31 fallback |
| R7 | Wake lock kept (`RideBuddy:ride`, 4 h, renewed hourly). The no-wake-lock experiment is not built (Play-only concern) |
| R8 | `satellitesUsed` from the `Location` extras, `GnssStatus` as fallback and as a 10 s `gnss_status` event (used/visible per constellation, top-4 C/N0, L5, IRNSS) |
| R9 | Nothing assumes L5/NavIC/barometer; the barometer is recorded only if present |
| R10 | `ElmTransport` interface; `BleElmTransport` built, SPP left for later |

### 12.2 Found during the build

1. **Recovery parity needed a core change.** After a kill gap longer than 10 s, core's stream merger treats the first resumed sample as an
   implausible clock jump. The device logs that drop, but the replay of a logged drop does not set the merger's jump state, so the replay
   then dropped another sample and the results differed (caught by core's restore-then-continue test). Fix: `RideProcessor.noteServiceRestart(tNs)`
   moves the plausibility floor like a user resume; the replay applies `service_restarted` events at their time; the engine writes the event
   first in the new segment and never feeds samples older than it.
2. **Android 10 `LocationListener`**: `onStatusChanged`/`onProviderEnabled`/`onProviderDisabled` are abstract until API 29 and default from
   API 30. Without an `onStatusChanged` override the framework would throw `AbstractMethodError` on Android 10. Found by compiling against
   API 29's android-all; fixed.
3. `registerGnssStatusCallback(Executor, …)` is API 30; API 29 uses the `Handler` overload.
4. Event times given to core (pause, resume, accuracy, DTCs) are quantised exactly as the `.rbr` stores them (whole µs since the
   segment's `t0BootNs`), and the ride's end is `max(END.lastTNs, newest applied item)`, mirroring the replay, so device = replay.
5. Engine-side samples per hour: a simulated 43.5-min pocket ride wrote 5.5 MB in two segments (≈ 7.6 MB/h, inside CONTRACTS §6.5's 8–10 MB/h).

### 12.3 Verification status

| What | Where | Result |
|---|---|---|
| Core unchanged + additions | `cd core && ./gradlew check` | 153 tests, 0 failures (147 before + 6 new) |
| Engine pure logic, OBD layer, session (synthetic and simulator rides, kill + recovery, finalize from disk, low storage, rollover) | `gradle -p app/modules/ride-engine/verify check` | 35 JUnit tests pass (same tests CI runs as `:ride-engine:testReleaseUnitTest`, plus simulator-based ones) |
| Android code compiles | `verify` against `org.robolectric:android-all:15-robolectric-13954326` (API 35) | compiles, no warnings |
| minSdk 29 | `verify` `compileApi29Kotlin` (API 29 android-all) | every remaining error is version-guarded or a harmless newer-API override (reviewed by hand) |
| Expo module | `verify` against hand-written stubs of the Expo API (`verify/src/expoStubs`) | compiles; **the real Expo classes are only checked in CI** |
| Config plugin | Jest + a real `expo prebuild` in a scratch copy | outputs as intended; second prebuild byte-identical; autolinking finds `:ride-engine` |
| TS API, schemas, wrapper | the app's Jest (`data` project), `tsc`, ESLint `strictTypeChecked` | pass |
| Gradle Android build (`:ride-engine` with AGP 8.12 / Gradle 9.3.1), manifest merge, D8, APK | CI only | **not verified here** (no Android SDK) |
| Anything on a phone (FGS start, background survival, sensors at 200 Hz, HyperOS kills, BLE) | POCO X5 Pro field protocol (PHASE2_PLAN §5.2) | **not verified** |

### 12.4 Rebuild after the lost sources (2026-10-12)

The engine's Kotlin sources (`app/modules/ride-engine/android/`) from 2026-10-05 were never committed: `app/.gitignore` had an
unanchored `android/` rule (meant for the generated prebuild folder) that also matched the module's own `android/` folder, and the
session's container was reclaimed. The rule is now anchored (`/android/`, `/ios/`) and the module was rebuilt from this note, PHASE2_PLAN
§1 and the surviving `verify/` tests, TS wrapper, schemas and config plugin (the Kotlin class names and signatures those files use were
kept). What changed compared with §12.1–§12.3:

- **Verified again here**: `gradle -p app/modules/ride-engine/verify check` → 31 JUnit tests, 0 failures (the original `EngineFixtureTest`
  and both `SimulatedRideTest` cases — 35-min rollover ride and kill + recovery, each equal to its replay — plus new logic, session and OBD
  transcript tests); the Android code typechecks against `android-all` API 35 and the Expo module against the stubs with no warnings;
  `apiFloorReport` (API 29) lists only `SDK_INT`-guarded calls and newer-API overrides (reviewed by hand).
- **IPC split** (R5 made concrete): reads (`getRideResult`, `listPendingResults`, `listRawRides`, `getStorageUsage`, `getDiagnostics`,
  `exportDebugBundle`, `aggregateStyleProfiles`, `acknowledgeRideResult` of FINALIZED rides) run in the UI process on the files; everything that
  changes a ride or touches the session goes through the service. The engine process is started only when a ride is, or may be, active
  (an open journal or a STOPPED one without a result), so the app's start-up drains do not spawn it.
- `SegmentRecorder.close` returns the END record exactly as written (decoded from the bytes) so the device ends a ride where a replay does.
- Still **not verified here**: the Gradle Android build of `:ride-engine` (AGP 8.12 / Gradle 9.3), the merged manifest, and everything on a
  phone. These are CI and field-test items (PHASE2_PLAN §5).
- **Found by the first CI run (2026-10-12):** core was compiled with JDK 21 *APIs* (only the bytecode level was 17), so Kotlin bound
  `ArrayList.addLast` in `RideProcessor` (pause, resume, accuracy) to JDK 21's `SequencedCollection.addLast`. That method is missing on
  JDK 17 and on **Android below API 35 (Android 15)**: pausing a ride would have crashed with `NoSuchMethodError` on most phones, the
  founder's included. The engine's unit tests caught it on the CI runner (JDK 17). Fix: `add()`, and core plus the engine's Android-free
  code now compile with `-Xjdk-release=17`, so any JDK 21-only call fails at compile time.

## 13. Core 0.3.0 / contracts v1.9 integration (2026-11-03)

What the engine and its TypeScript wrapper do with `summary.light`, `summary.climbs`, `extras.cornerTraces`
(+ `cornerTracesTruncated`, `analysisNotes`) and `WireJson.compareSameRoad` (CONTRACTS §5.1, §5.5, §5.6; core.md §15).

- **`result.json` carries the new fields unchanged.** `RideRecovery.envelope` re-encodes `WireJson.encodeRideResult`
  (checked); the regenerated `src/__tests__/fixtures/engine-payloads.json` is identical to the committed one in
  `rideResult` and `liveMetrics` (light, climbs and 9 traces for 9 corners were already in it).
- **Schemas (`src/contracts/schemas.ts`).** zod `z.object` strips unknown keys, so before this change the app received
  the result without the v1.9 fields. Added, typed per CONTRACTS: `rideSummarySchema.light` / `.climbs` (`.nullish()`:
  null when not computable, absent from older cores), `rideExtrasSchema.cornerTraces` (default `[]`),
  `cornerTracesTruncated` (default `false`), `analysisNotes` (default `[]`). `dataQualityNoteSchema` is unchanged
  (closed set; core never writes the v1.9 notes there). `analysisNotes` is deliberately tolerant: a note this app does
  not know is dropped rather than rejecting the ride. A trace is checked for one channel entry and one confidence
  character per sample. Older stored results without any of the keys parse (test).
- **`compareSameRoad(current, previous[])`.** Kotlin `AsyncFunction` → `logic/SameRoadCall` → core; runs on
  `Dispatchers.Default` inside the module's error guard. That keeps it off the JS thread and off Expo's single
  async-function queue, which core's ~1 s worst case would otherwise hold. Inputs are `{summary, corners}` JSON strings.
  The TS wrapper also takes objects, but sends only `summary` and `corners`: extras would triple the parse (core.md
  §15.5). It rejects `INVALID_ARGUMENT` only when the current ride is not a ride; core skips previous rides it cannot
  parse. The reply is checked by `sameRoadResultSchema` (§5.6). The engine fixture now includes the reply for two
  simulated runs of one road (`sameRoad`: 1 run, 9 matched corners, 3.12 km), and the TS schema test runs on it.
  Simulated runs need a fixed `initialHeadingRad`: with the default random heading, two seeds ride the "same" road in
  different directions and never match.
- **Finding for core (simulation, not a real ride).** In those two runs of one road (`twisty(61, 8)`, seeds 61/62,
  thigh), corner 3 is flagged `LOWER` for `apexSpeedMps` (20.9 vs 22.9 m/s, Δ = −2.03, 2σ = 0.76) and
  `apexToEntrySpeedRatio`, though the rider did the same thing. This looks like the long-arc apex problem of §15.4: the
  apex is the point of minimum radius, so on a near-constant arc it falls at different places on each run. Entry and
  exit speeds were not flagged. The span rule matches the corner correctly, but the apex *values* are still compared
  point to point.

### 13.1 Stop-path cost (audit-app P8)

`createRideEngine` parses and validates the whole `RideResult` on the JS thread when `stopRide` (and `getRideResult`)
returns. Measured in Jest (Node 22, this machine, `jest-expo` transform) on a synthesised 3 h result: 480 corners, the
full 40,000-sample trace budget (1.41 MB of traces), 2,000 route points, 214 + 260 events, 2.19 MB of JSON in all. The
synthesiser is `src/__tests__/largeResult.ts`, the test is `v19.test.ts`.

| Step | Time (median) |
|---|---|
| `JSON.parse`, whole result / without traces | 13–21 ms / 4–8 ms |
| zod, traces with `z.array(z.number().nullable())` per channel (first version) | **182 ms** (whole result 209 ms) |
| zod, traces with a one-loop channel check (shipped) | **7 ms** (whole result 28–50 ms) |
| `engine.stopRide()` end to end, strict, with traces / without traces | **54–75 ms** / 37–41 ms |

- **Fix.** Each trace channel is a `z.custom` with one indexed loop (`null` or `typeof number`). The rule is the same as
  before (every sample is checked), but it builds no per-element zod issues and no copies. Two pitfalls under the
  Babel transform (jest-expo; Metro uses the same preset): a `for…of` loop and `Number.isFinite` each made the loop
  ~30× slower (27–42 ms instead of < 1 ms for 200,000 values). `JSON.parse` never produces NaN or Infinity, so the
  bare `typeof` check loses nothing. The summary, corners and style schemas are unchanged.
- **What is left.** Traces now add about 20–30 ms (mostly `JSON.parse` of 1.4 MB) to a 3 h stop. The pre-v1.9 part
  (480 corners × several `MeasuredValue` refinements) is ~40 ms. The test fails above 150 ms. Hermes interprets and
  does not JIT, so expect a few times more on a phone. Measure on the POCO X5 Pro before deciding on deeper changes,
  e.g. delivering traces as an unparsed string next to the result.
- **App storage.** `rideRepository.saveRideResult` writes `JSON.stringify(r.extras)` into `rides.extras`, so traces
  (up to 1.4 MB) would sit in the main ride row and be read back with every `getRide`. They belong in their own table
  or column, read only by the replay view (reported to the app owner).

## 14. Re-analysis with a changed bike (2026-11-04)

Founder field test: rides recorded with the wrong bike selected (Guerrilla 450 instead of a Hero Passion Pro). "Change
bike" on the summary only rewrote `rides.bike_id`; the ESTIMATED bike lean (CONTRACTS §3.3 v1.8: tyre factor k from
`StartRideOptions.bike`) and `summary.bikeId` kept the first bike, and "Re-analyse" replayed with the geometry stored in
`ride.json`, so it could not fix it.

- **API (additive, PHASE2_PLAN §1.2).** `reanalyzeRide(rideId, baselineProfileJson, bike?)` with
  `bike: ReanalyzeBike = { bikeId: string | null; bike: BikeGeometry | null }`. Omitted = keep the journal's bike (old
  behaviour). Given = replay with that `bikeId` and geometry; `bike: null` means "no tyre geometry" (core's default
  k = 0.10, σ_k 0.04), which is different from "keep". Native: third argument `bikeJson: string | null` (null = keep),
  sent to `:engine` as IPC `KEY_ARG3` of `OP_REANALYZE`. Older callers that send two arguments are unchanged.
- **Validation.** Strict, unlike start options (where odd geometry silently becomes "unknown" so a ride is never
  blocked): a bike change is a deliberate correction. Both keys required; `bikeId` null or a non-blank string ≤ 128;
  widths null or finite in 40–350 mm; `leanClass` null or a `LeanClass`. Anything else → `INVALID_ARGUMENT`, checked in
  the TS wrapper (`checkReanalyzeBike`), in the UI process (`BikeOverride.fromJson`) and again in the engine process.
  All-null geometry is normalised to `bike: null`.
- **Journal.** After a successful replay the journal's `options.bikeId` and `options.bike` are replaced (the baseline
  is not stored: it is the rider's profile at re-analysis time), so a later plain re-analysis, `rideConfig()` and the
  debug bundle describe the corrected bike. `result.json` stays the device's original result. A failed replay (e.g. no
  raw data → `NOT_FOUND`) leaves the journal unchanged.
- **App.** `rideService.changeBike(rideId, bikeId)`: geometry from `bikeGeometryFor(bike.catalogId)` (the same helper
  `startRide` uses) → `reanalyzeRide` → `saveRideResult(…, { replaceBike: true })`, which writes the result and the new
  `bike_id` in one SQLite transaction → rolling profiles recomputed (not for self-checks). Any failure (raw gone, engine
  error, SQLite error, bike unreadable) rejects before anything is written app-side: old result, old bike. A plain
  "Re-analyse" now also passes the ride's current bike from SQLite (the app is the source of truth), which repairs an
  engine journal left on the new bike if the SQLite write failed after the engine succeeded.
- **Tests.** JVM: `LogicTest.bikeOverrideIsStrictAndDistinguishesNoGeometry`,
  `RideSessionTest.reanalysisWithAChangedBikeUsesAndKeepsItsGeometry` (synthetic ride: k drops for narrower tyres,
  `summary.bikeId` follows, journal persisted, plain re-analysis equal, "no bike" gives k = 0.10, failed replay leaves
  the journal). Jest: wrapper argument encoding and rejections, `rideService` change/failure/self-check paths, and the
  summary screen flow.
- **Open.** A ride whose raw recording was already pruned cannot change bike at all (the lean would stay the old
  bike's). If the founder prefers to allow re-labelling with a visible "lean not recomputed" note, that is an app-only
  change.

## 15. Crash alarm + SOS for solo rides (flag `crash_detection`, 2026-11-04)

Research → build → test → audit for ARCHITECTURE §2.3 (solo part; group SOS needs Phase 3). Code: `logic/CrashAlarm.kt`,
`logic/Sos.kt`, `record/SosStore.kt` (pure, JVM-tested), `crash/` (Android: `CrashAlarmController`, `CrashAlarmEffects`,
`CrashAlarmActivity`, `CrashAlarmHub`, `SmsSender`), glue in `RideRecordingService`, two read/record methods in `RideSession`.

### 15.1 Design decisions

- **Core decides, the engine reacts.** Core's `CrashDetector` (impact/tumble/free-fall → speed collapse → 15 s without
  riding motion → `COUNTDOWN`) is unchanged. The engine polls `RideProcessor.crashStatus()` once a second (every 250 ms while
  an alarm runs) and runs its own 30 s countdown on `elapsedRealtime`.
- **Replay equality kept.** The engine never calls `cancelCrashAlert()`: a cancel that is not in the `.rbr` would make
  the phone's result differ from a replay (CONTRACTS §6.7). "I'm OK" dismisses that crash event in the engine only; core
  stays in COUNTDOWN/ALERT until riding speed is held for 5 s and then re-arms (≈ 10 s of riding without detection after a
  dismissed alarm). An unanswered alarm calls `RideSession.noteSosSent()`, which writes `sos_sent` (replayed) and sets
  `summary.events.sosSent`. Diagnostic `.rbr` events `crash_candidate` (trigger, peak g, speed before, orientation change)
  and `crash_alarm_ended` (reason) are ignored by replay. Test: `verify/.../CrashAlarmRideTest` (simulated high-side →
  one alarm, one SOS 30 s later, `sosSent=true`, device result == replay; flag off → nothing read or recorded; potholes,
  a speed breaker and a 0.87 g stop → no alarm).
- **Off means off.** Armed only when the ride was started with `crash_detection` on (start options **and** the engine's
  `app-settings.json`) and `engine/sos.json` holds consent (d). Otherwise the controller logs
  `crash_detection_not_armed` once and never reads core. Switching the flag off mid-ride disarms and ends a real alarm;
  switching it on mid-ride does not arm (start-options rule). Every step runs in the service's `EngineGuard` or a
  try/catch: an exception can never end the recording process.
- **Riding resumed** ends the countdown by itself (core goes to CANCELLED after 5 s at ≥ 15 km/h). After an SOS went out
  by SMS, the same event sends one "moving at riding speed again" follow-up; "I'm OK" after an SOS sends an all-clear.
- **Contacts reach the engine as a file**, written by the UI process (`setEmergencyContacts` → `sos.json`, atomic) and
  read by `:engine` at arm time and when the alarm expires (JS may be suspended or dead then).

### 15.2 Full-screen alarm, sound, vibration (Android 14/15 rules)

- `USE_FULL_SCREEN_INTENT`: since Android 14 (target 34) it is meant for calling and alarm apps; Google Play revokes the
  default grant for other apps, the user can toggle it, and `NotificationManager.canUseFullScreenIntent()` +
  `Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT` check and fix it [S-FSI]. The engine checks it, logs it with every
  candidate, and the Emergency screen offers the settings page. **Without it** the same `CATEGORY_ALARM`, IMPORTANCE_HIGH
  notification shows as a heads-up banner (the sound and vibration still run) instead of taking over the lock screen.
- Full-screen intents only launch the activity when the screen is off/locked; on an unlocked phone they show as heads-up.
  The controller also tries `startActivity` directly, which Android allows only while the app has a visible window
  (background activity starts are restricted; [S-BAL]); the failure is logged and harmless.
- `CrashAlarmActivity` runs in `:engine` (no React Native needed), `showWhenLocked` + `turnScreenOn`, own task,
  framework views (research R6). "I'M OK" needs a **1.2 s hold** (a pocket rarely holds that long; accessibility uses the
  long-click action); Back does not dismiss a running countdown. The notification's "I'm OK" action is a single tap
  (it needs the shade pulled down first).
- Sound: the service plays the default alarm tone itself with `USAGE_ALARM` (alarm stream: plays in silent/vibrate mode;
  Do Not Disturb lets alarms through by default), looping (`Ringtone.isLooping`, API 28+); the channel itself is silent so
  nothing plays twice. It keeps sounding 120 s after the SOS (to help people nearby find the rider), then stops. The alarm
  volume is reported in `getCrashAlarmStatus` (0 = silent alarm, said on screen). Vibration: repeating waveform with
  alarm attributes. A 60 s screen-on wake lock keeps the countdown readable.

### 15.3 SMS: what Android allows without the default-SMS role

- `SmsManager.sendTextMessage/sendMultipartTextMessage` only need the runtime permission `SEND_SMS`; the default-SMS-app
  role is needed to write the SMS provider, not to send [S-SMS]. API 31+: `getSystemService(SmsManager)` +
  `createForSubscriptionId(defaultSmsSubscriptionId)`, which never shows the "which SIM?" dialog `getDefault()` can raise
  on dual-SIM phones [S-SMS]; without a default SMS SIM the system uses slot 0. Result per part via an explicit,
  immutable `sentIntent` broadcast to a `RECEIVER_NOT_EXPORTED` receiver (Android 14 rules [S-FSI]); "sent" =
  `RESULT_OK` (the network accepted it). Delivery reports are not requested; the UI says delivery is not confirmed.
  60 s without a report counts as failed.
- **Play policy** (not binding for the internal APK, recorded for later): `SEND_SMS` is a restricted permission on Google
  Play, allowed for the default SMS handler or an approved exception; "SMS alerts in emergency situations" is a listed
  exception category, temporary and reviewed [S-PLAY]. A Play release needs that declaration or the composer-only path.
- **Sideloaded APK on Android 13–15**: "restricted settings" block some sensitive permissions for apps installed from a
  file; Android 15 extends them, reportedly including SMS permissions [S-RS]. If the prompt does not appear, the user opens
  App info → ⋮ → "Allow restricted settings" (wording varies by OEM; HyperOS may also show its own SMS prompt). The
  Emergency screen says exactly this when the request returns denied/blocked. Not verified on the POCO yet.
- **Fallback** (no permission, no telephony, or every send failed): the alarm screen and notification offer "Send SOS
  SMS", which opens the SMS composer (`ACTION_SENDTO smsto:a;b` + `sms_body`) with the text ready; **someone must press
  Send**. The text: plain ASCII (GSM 7-bit, 160 chars per part), name, time, `https://maps.google.com/?q=lat,lon`, accuracy
  and fix age (ride fix, else the phone's last known GPS/network fix), "did not answer a 30 s alarm". Numbers in
  `engine.log` keep only the last 3 digits.

### 15.4 Logging (validation)

`engine.log` (per ride) and `diagnostics.log`: `crash_detection_armed|not_armed|disarmed` (flag, consent, contacts, SMS
permission), `crash_candidate` (trigger, peak, speed, orientation change, FSI allowed), `crash_alarm_started` (sound,
vibration, alarm volume), `crash_alarm_ok` (source screen/notification/app), `crash_alarm_ended` (reason),
`crash_test_started|ended`, `sos_sending|sent|failed|not_sent|composer_fallback`, `sms_queued|sms_result`,
`sos_all_clear`, `sos_moving_again`, `crash_alarm_silenced`, `crash_alarm_lost` (service destroyed mid-alarm).

### 15.5 Known limits

- Process death during a countdown loses that countdown; after recovery the replayed detector is still in COUNTDOWN/ALERT,
  so a fresh 30 s alarm starts (it also re-rings an alarm that was answered before the kill: the safe side).
- Below 15 km/h, without GPS, or with a mock location nothing is detected (core limits). A phone thrown from a pocket
  while riding can look like a crash: that is what the cancellable alarm is for.
- Not run on a phone yet: lock-screen behaviour, the HyperOS SMS prompt, alarm audibility in a helmet.

## 16. OBD live snapshot and pairing support (flag `obd_bike_health`, 2026-11-04)

- `obdGetLive()` (op `obdLive`): `obd/ObdLiveSnapshot` keeps the newest value per signal from the poller (in or out of
  a ride) and returns the CONTRACTS §4 `ObdLive` field names, each null when unsupported or older than 10 s, with the
  bike's Mode 01 `supportedSignals` (not merely those seen) and the adapter's own `ATRV` voltage (`adapterVoltageV`, read
  every 10 s between PID polls; ≈ battery at the OBD socket, never written to the `.rbr` and never presented as the ECU's
  PID 0x42). Test: `ObdLiveTest` (scripted K-line single-cylinder transcript: RPM/coolant/throttle/MIL only, no 0x42).
- Scan name patterns gained `VLINK`, `KONNWEI`, `VIECAR`. BLE only; classic-Bluetooth (SPP) adapters are not found
  (research R10) and the screen says so.
- Not changed: connect/initialise/poll/DTC logic, read-only (no Mode 04), and the FGS type (`connectedDevice` is still
  not added during a ride, PHASE2_PLAN §1.7; deferred until a real-bike test shows it is needed).

Sources (§15–§16):
- [S-FSI] Android 14 behaviour changes (full-screen intents, `canUseFullScreenIntent`, settings intent; implicit/pending
  intent and runtime-receiver export rules): https://developer.android.com/about/versions/14/behavior-changes-14
- [S-BAL] Restrictions on starting activities from the background:
  https://developer.android.com/guide/components/activities/background-starts
- [S-SMS] `SmsManager` reference (deprecated `getDefault`, `createForSubscriptionId` without the disambiguation dialog,
  result codes): https://developer.android.com/reference/android/telephony/SmsManager
- [S-PLAY] Google Play Console Help, "Use of SMS or Call Log permission groups" (exceptions incl. SMS alerts in
  emergencies): https://support.google.com/googleplay/android-developer/answer/10208820 (read via search summary; the page
  itself is outside this session's network allowlist)
- [S-RS] Android 15 restricted settings for sideloaded apps (news reports, not Google docs):
  https://9to5google.com/2024/09/12/android-15-sideloaded-apps-restrictions/ ,
  https://www.androidauthority.com/android-15-restricted-settings-sideloading-3481098/

## 17. Braking drills and break/voice prompts (features A5, A6; 2026-11-04)

### 17.1 `analyzeBrakingDrill(rideId, optionsJson)` (A5)

A drill is an ordinary recording started with `selfTest: true` (so it stays out of history, style profiles, same-road
and the GNSS-lag prior). After it is stopped, the module (UI process, `Dispatchers.Default`) runs
`drill/BrakingDrillCall`: read the journal (refused while it is open: `INVALID_ARGUMENT`), refuse recordings over 8 MiB
(≈ 45 min at ≈ 10 MB/h) so the UI process never replays hours, `RideRecovery.restore` + `finish` with the journal's
`RideConfig`, then core `WireJson.analyzeBrakingDrill` (core.md §17). Read-only: nothing is written; `result.json` stays
the ride result (test: a second call gives the same JSON, the stored result is unchanged). Bad options →
`INVALID_ARGUMENT`; unknown ride or no raw → `NOT_FOUND`. The verify test records a simulated drill through
`RideSession`, checks ≥ 4 reps and writes `src/__tests__/fixtures/braking-drill.json` (shape-checked;
`RB_UPDATE_FIXTURES=1` rewrites it), which the TS schema test parses. Why replay and not the stored result: the stored
`extras.brakingEvents` have no onset speed, no distance and merged events; the IMU-rate fused series exists only inside
core during `finish`.

### 17.2 Break reminder and voice prompts (A6)

`voice/VoicePolicy` (Android-free, JVM-tested) + `voice/VoicePrompter` (Android), created in `began()` (start and
recovery) and released in `stopLoops()`; one `onTick(lastLive)` per second on `rb-engine`. Settings are a file the UI
process writes (`engine/voice-settings.json`, via `setVoiceSettings`; the service re-reads it every 30 s on a background
thread, so a change applies mid-ride without new IPC). The break timer is persisted in `engine/voice-state.json` (keyed by
ride id, written on a background thread on every change), so a killed-and-recovered service keeps it.

| Rule | Value | Source / why |
|---|---|---|
| Break | a stop (motion ≠ MOVING) or user pause of ≥ 10 min | research A6 (features.md §3.8): a 5 min stop must not reset |
| Riding time | moving time since the end of the last break | "2 h of riding" is the driver-fatigue rule borrowed for riders (SWOV/DfT review); a **time rule**, labelled so |
| Interval | 60–180 min, default 120 | features.md §5 A6 |
| Repeat | after 20 min of further riding | "one prompt, then silence for 20 min" |
| Calm moment | not braking, no corner phase, \|a_long\| and \|a_lat\| < 1.5 m/s²; wait ≤ 120 s, then a **silent** notification (a summary is dropped) | never startle the rider during hard braking or in a corner |
| Summary (optional) | every 15/30/60 min of riding: "Riding time 1 hour 20 minutes. Distance 42 kilometres." | **never speed** (founder §2 rule 3) |
| No prompt while stopped | | the rider may already be on the break |

**Delivery.** Break reminder = notification on the new channel `ride_breaks` (IMPORTANCE_DEFAULT: the phone's own
notification sound; respects silent and Do Not Disturb by itself). With voice on: `TextToSpeech` in the `:engine`
process with `AudioAttributes(USAGE_ASSISTANCE_NAVIGATION_GUIDANCE, CONTENT_TYPE_SPEECH)` and an `AudioFocusRequest`
of `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`, abandoned in the utterance listener; the written copy then goes on the silent
channel `ride_breaks_quiet`, so the rider does not hear both. Speech is skipped (notification instead, outcome logged
`voice_prompt … NOTIFIED_<reason>`) when the ringer is silent or vibrate, the interruption filter is not ALL (Do Not
Disturb), the audio mode is a call/ringtone, focus is refused, or no TTS voice is ready (en-IN, else en-GB, en-US).
`AndroidManifest.xml` declares `<queries><intent android.intent.action.TTS_SERVICE/></queries>`: on Android 11+ the
app cannot see the TTS engine without it (package visibility).

**The YouTube question.** Android 8+ ducks the current player automatically on a transient-may-duck request only if
that player uses `USAGE_MEDIA`/`USAGE_GAME`, is **not** playing `CONTENT_TYPE_SPEECH`, and did not call
`setWillPauseWhenDucked(true)` [A6-1]. Players that declare speech content (podcasts, many video apps) or opt out receive
`AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK` and usually **pause**; some do not resume (media-samples #116 [A6-2],
features.md §2). So the outcome is per app and per phone and cannot be decided in code: Settings → Breaks & voice
offers **"Notification sound only"** (`voiceMode SOUND_ONLY`: no speech, no summary, the notification with sound) and
a **"Play a test prompt"** button (`testVoicePrompt`, same checks and focus, from the UI process) so the founder can
check it with YouTube playing.

**Tests** (`verify/.../DrillAndVoiceTest.kt`, JVM): the 2 h rule with a 5 min stop that does not reset and a 12 min stop
that does; the 20 min repeat; restore after a "restart" from the persisted JSON (no early repeat); a 15 min user pause is
a break; nothing while braking, then speech at the first calm second; 2 min of braking → silent notification; summaries
only with voice + SPEECH, never containing "speed"/"per hour"; settings validation (30 min, 7 min summary, unknown mode
and units rejected; a damaged file → defaults: reminder on, voice off); a state of another ride is ignored. Android
code (`VoicePrompter`) is typechecked against API 35 and the API-29 floor; not run (no device here).

**Not verified (needs the phone):** how YouTube/Spotify on HyperOS react to the duck request; whether HyperOS throttles
TTS in a background process; the default TTS engine on the POCO X5 Pro has an English voice installed.

Sources:
- [A6-1] Android developers, "Manage audio focus" (automatic ducking conditions, `setWillPauseWhenDucked`, Android 12
  fade-out): https://developer.android.com/media/optimize/audio-focus
- [A6-2] android/media-samples issue #116 (apps pausing on transient-may-duck), cited in features.md §2
- `AudioFocusRequest` reference: https://developer.android.com/reference/android/media/AudioFocusRequest
- Package visibility for TTS (`TTS_SERVICE` intent query): https://developer.android.com/training/package-visibility/use-cases
- SWOV, motorcycle rider fatigue review (the 2 h rule is from driver research): https://swov.nl/en/publicatie/motorcycle-rider-fatigue-review
