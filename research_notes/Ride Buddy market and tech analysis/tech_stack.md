# Tech Stack for a Realtime Motorcycle Ride-Analytics + Group-Ride App (India, late 2026)

Research date: 2026-10-05. Scope: mobile framework and background execution, sensor fusion and algorithms, realtime backend, storage, push and voice, OBD over BLE, maps, and tooling. Several primary-source domains (support.google.com, firebase.google.com, supabase.com, ifz.de) were blocked by the research proxy. Facts that come only from search-engine snippets of those pages are marked "(snippet)". Statements based on general engineering knowledge and not verified in this session are kept under Inferences or Gaps.

---

## 1. Mobile framework and background execution (Android/iOS rules, OEM killers, comparable apps)

### Takeaway
The core of this app is a long-running background service that fuses sensors, and the OS rules for that service are platform-specific: Android foreground-service types and permissions, and iOS Core Location keeping CoreMotion alive. The recording engine should therefore be written natively (Kotlin on Android, Swift on iOS), with a cross-platform UI on top. The recommended UI layer is React Native via Expo (New Architecture only since SDK 55) with the engine as an Expo Module. Kotlin Multiplatform with Compose Multiplatform (iOS stable since May 2025) is a strong alternative for a Kotlin-heavy team. Comparable leaders such as Strava ship fully native apps.

### Cited Findings

**Comparable apps**
- Strava uses Swift on iOS and Kotlin on Android, and its Android roles ask for Jetpack Compose. This is native, not cross-platform. — [Strava Android job listing](https://androiddev.careers/software-engineering-intern-android-at-strava-1583); [Strava Senior Android Engineer listing](https://us.joinrise.co/jobs/strava-senior-android-engineer-achieve-8mhb)
- Life360 has dedicated "Location Engine" teams for Android and iOS that build "on-device mobile location infrastructure for tens of millions of devices." Its platform handles "billions of location updates daily" and feeds crash detection and driving reports. — [Life360 Senior Android Engineer, Location Engine](https://androiddev.careers/senior-android-engineer-location-engine-at-life360-1760); [Life360 Senior iOS Engineer II, Location Engine](https://www.builtinaustin.com/job/senior-ios-engineer-ii-location-engine/8408706); [Life360 platform role](https://startup.jobs/senior-software-engineer-ii-ai-native-location-platform-life360-8274539)
- On Android, Life360 reportedly uses the Fused Location Provider and sends updates every 30 s to 2 min by default. This is a secondary source of lower reliability. — [ExpertBeacon](https://expertbeacon.com/harnessing-the-power-of-the-life360-api-an-insiders-guide-for-developers/)
- No public source was found for the tech stacks of Calimoto, REVER or RaceChrono (see Gaps). — [search result summary, craft.co / screensdesign](https://craft.co/calimoto)

**Cross-platform framework status (2026)**
- Expo SDK 55 ships React Native 0.83 and React 19.2. It dropped the Legacy Architecture: the New Architecture is the only option and the `newArchEnabled` flag is gone. SDK 54 was the last SDK with legacy support. — [Expo SDK 55 changelog](https://expo.dev/changelog/sdk-55); [Expo upgrade guide](https://expo.dev/blog/upgrading-to-sdk-55)
- Expo docs already list SDK versions v57 and v58 (map-view pages), which suggests SDK 57/58 are current in late 2026. — [Expo docs v58 map-view](https://docs.expo.dev/versions/v58.0.0/sdk/map-view.md)
- JetBrains declared Compose Multiplatform for iOS Stable and production-ready in version 1.8.0 (May 2025). — [JetBrains Kotlin blog](https://blog.jetbrains.com/kotlin/2025/05/compose-multiplatform-1-8-0-released-compose-multiplatform-for-ios-is-stable-and-production-ready/)
- Transistorsoft's react-native-background-geolocation (also sold for Flutter and native) is a mature commercial background-location SDK. It uses the motion APIs to switch GPS off when the phone is stationary. It supports Expo, and Android release builds need a paid licence. — [npm/yarn package page](https://classic.yarnpkg.com/en/package/react-native-background-geolocation); [Flutter version](https://github.com/transistorsoft/flutter_background_geolocation)

**Android foreground service (FGS) rules**
- Since Android 14 (API 34), every FGS must declare a type and the matching permission, otherwise the system throws `SecurityException`. — [Android FGS changes](https://developer.android.com/develop/background-work/services/fgs/changes)
- `location` type: needs `FOREGROUND_SERVICE_LOCATION`, location services switched on, and coarse or fine location granted. Location permissions are "while-in-use", so "you cannot create a location foreground service while your app is in the background, unless you've been granted the ACCESS_BACKGROUND_LOCATION runtime permission." — [Android FGS types required](https://developer.android.com/about/versions/14/changes/fgs-types-required)
- `connectedDevice` type (for the BLE OBD dongle): needs `FOREGROUND_SERVICE_CONNECTED_DEVICE` plus a granted `BLUETOOTH_CONNECT`, `BLUETOOTH_SCAN` or similar permission. — [Android FGS types required](https://developer.android.com/about/versions/14/changes/fgs-types-required)
- Apps targeting Android 12+ cannot start an FGS from the background except in listed cases. Exemptions include a high-priority FCM message ("the system can downgrade high-priority messages"), user interaction with a notification or widget, exact alarms, geofence or activity-recognition transition events, Companion Device Manager, and the user disabling battery optimizations. A while-in-use FGS (location) must be started "while your app has a visible activity" unless it is started from a notification, a widget and similar paths. — [Android background start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)
- Android 15 (API 35) changes: a timeout for `dataSync` and the new `mediaProcessing` types; `BOOT_COMPLETED` receivers can no longer launch certain FGS types; the `SYSTEM_ALERT_WINDOW` exemption now requires a visible overlay window. — [Android FGS changes](https://developer.android.com/develop/background-work/services/fgs/changes)
- Android 16 (API 36) changes: "Jobs that are executing concurrently with a foreground service will adhere to the job runtime quota". Jobs started while the app is visible also get the quota once it goes invisible. This affects WorkManager, JobScheduler and DownloadManager. Google recommends user-initiated data-transfer jobs for user-triggered uploads. Android 16 also adds a Bluetooth "bond loss" system dialog when a bonded device fails to authenticate. — [Android 16 behavior changes (all apps)](https://developer.android.com/about/versions/16/behavior-changes-all)
- Sensors in the background: since Android 9, continuous-mode sensors (accelerometer, gyroscope) "don't receive events" in the background. Google advises reading them "in the foreground or as part of a foreground service." — [Android sensors overview](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview)
- Sensor rate cap: for apps targeting Android 12+, `registerListener()` is limited to 200 Hz and `SensorDirectChannel` to about 50 Hz unless the app declares `HIGH_SAMPLING_RATE_SENSORS`. If the user turns off the microphone toggle, sensors are always rate-limited. — [Android sensors overview](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview)

**Google Play background-location policy**
- Apps that use background location must pass the Play Console permission-declaration process (declaration form, demo video, prominent in-app disclosure, privacy policy). Without approval, updates can be blocked or the app removed. — (snippet) [Play Console Help 9799150](https://support.google.com/googleplay/android-developer/answer/9799150?hl=en)
- **Recent change:** the April 2026 Play policy update makes the "location button" the recommended minimum scope for precise location, effective **October 28, 2026**. — (snippet) [Play Console Help 16909972](https://support.google.com/googleplay/android-developer/answer/16909972?hl=bn)

**iOS**
- CoreMotion device-motion updates stop within seconds of the app going to the background unless a Core Location session is running. With location updates running and `allowsBackgroundLocationUpdates = true`, a developer measured about 99.5% of expected device-motion callbacks in the background, against 0.16% without location. — [Apple Developer Forums thread 841001](https://developer.apple.com/forums/thread/841001)
- Core Bluetooth (central role) fires callbacks in the background. After the system terminates the app, state restoration can relaunch it for peripheral discovery, connection, and notifications or indications on subscribed characteristics. It does not relaunch the app after the user swipes it away. — [Apple Core Bluetooth background processing](https://developer.apple.com/library/archive/documentation/NetworkingInternetWeb/Conceptual/CoreBluetooth_concepts/CoreBluetoothBackgroundProcessingForIOSApps/PerformingTasksWhileYourAppIsInTheBackground.html); [Punch Through](https://punchthrough.com/leveraging-background-bluetooth-for-a-great-user-experience/)

**OEM battery killers (very important for India: Xiaomi, Oppo, Vivo, Realme)**
- Xiaomi, Huawei, Samsung, Oppo and Vivo add their own battery managers. Users must set battery saver to "No restrictions" and enable "Autostart" (Xiaomi), or pin the app, allow it in the startup manager and turn off optimizations (Oppo). Standard Android battery-optimization exemptions "do not override manufacturer-specific battery savers." — [dontkillmyapp.com/oppo](https://DontKillMyApp.com/oppo); [Biolovision OEM guide](https://help.biolovision.net/Keep_Background_Services_Alive_on_Android_(by_Brand)); [react-native-background-guardian OEM notes](https://www.mintlify.com/ivangonzalezg/react-native-background-guardian/concepts/oem-restrictions)

### Inferences
- **Recommended pattern: a native recording engine with a cross-platform UI.**
  - Android: a Kotlin `foregroundServiceType="location|connectedDevice"` service that owns FusedLocation or raw GNSS, `SensorManager` at 100–200 Hz, the BLE GATT client, a ring buffer, and an on-device SQLite/Room write-ahead log.
  - iOS: a Swift `CLLocationManager` (with `allowsBackgroundLocationUpdates`, `activityType = .automotiveNavigation` or `.otherNavigation`) plus `CMMotionManager` plus `CBCentralManager` with restoration identifiers.
  - Expose the engine to the UI as an Expo Module or TurboModule (RN) or as a platform channel or FFI (Flutter).
  - Put the fusion and lean, crash and corner math in one shared, deterministic library so both platforms and the offline replay tests produce the same numbers. Options are a Kotlin Multiplatform module, Rust, or C++.
- **React Native + Expo vs Flutter vs KMP.**
  - RN/Expo gives the fastest UI iteration, EAS Build/Update OTA, a large hiring pool in India, and good Google Maps support.
  - Flutter has slightly more stable BLE plugins (Section 6) but the same native-engine requirement.
  - KMP + Compose Multiplatform lets the algorithm core and the Android engine share Kotlin. It is a strong option if the team is Android-first, at the cost of a smaller iOS-side ecosystem.
  - Fully native (the Strava and Life360 model) gives the best control but costs two UI codebases.
  - For a small India-focused startup, RN/Expo UI with a native engine plus a shared KMP or C++ algorithm core is the best balance. This is a judgement, not a sourced benchmark.
- Start the ride FGS from a visible activity ("Start Ride" button), or from a notification action or geofence or activity-recognition transition for auto-start. Starting a location FGS from a background trigger without `ACCESS_BACKGROUND_LOCATION` will throw on Android 14+.
- Do not depend on WorkManager or JobScheduler running alongside the FGS for live uploads on Android 16+. Upload from inside the FGS process (a socket owned by the service), and use user-initiated data-transfer jobs for large post-ride uploads.
- iOS: start Core Location first, then CoreMotion. Requesting "When In Use" plus `allowsBackgroundLocationUpdates` is enough for a user-initiated ride. "Always" is only needed for auto-detect ride start.
- Build an OEM onboarding flow (deep links to Autostart and battery settings per brand), and record kill events in telemetry so their impact is measurable.

### Gaps
- Tech stacks of Calimoto, REVER and RaceChrono could not be confirmed from public sources. RaceChrono's UI suggests a native Android app, but this is unverified.
- The exact `dataSync` timeout value (believed to be 6 h per 24 h on Android 15) was not confirmed, because the timeout-behavior page was not fetched.
- The full text of the April 2026 Play location-button policy was not readable (support.google.com blocked). Whether it affects background-location apps beyond the "precise location minimum scope" wording is unknown.
- No Android 17 FGS changes were found in sources fetched this session.

---

## 2. Sensor fusion and algorithms (GPS rate, raw GNSS, FLP vs GPS, Kalman/EKF, lean angle, crash detection, orientation-independence)

### Takeaway
Use GNSS Doppler speed (`Location.getSpeed()` from the GPS/fused provider in high-accuracy mode, typically 1 Hz) as the low-rate truth. Fuse it with a 100–200 Hz gyro and accelerometer in an EKF or complementary filter. Compute lean as atan(v·ω_yaw/g) using the gyro rotated into a gravity-aligned frame. That formula is the basis of commercial motorcycle IMU patents and needs no knowledge of how the phone is mounted, which makes it suitable for a phone in a pocket. Crash detection should combine a high-g impact, a large rotation, an abrupt GNSS speed drop and post-event stillness, with a cancel countdown, as Apple and Google do.

### Cited Findings
- **Lean-angle physics.** Bosch and other motorcycle roll-angle patents give roll from yaw rate and speed: sin λ ≈ v·ψ̇/g, and tan λ = v·ψ̇/g in the road-aligned frame. — [US Patent 8155798](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8155798); [US Patent 11414089](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11414089); [US9914461B2](https://patents.google.com/patent/US9914461)
- An arXiv paper, "High-Performance Motorbike Lean Angle Estimation", proposes a lean estimator that uses two accelerometers and a gyroscope and does not need a speed signal (useful under hard acceleration or braking). It was validated on a sport bike at Imola. — [arXiv 2302.06265](https://arxiv.org/pdf/2302.06265)
- TU Darmstadt / IFZ, International Motorcycle Conference 2020, "Towards Safer Rides: Measuring Motorcycle Dynamics with Smartphones". It estimates lean from smartphone IMUs by first finding the rotation between the phone and motorcycle frames, then transforming the inertial data and computing roll. — [IFZ IMC2020 paper](https://www.ifz.de/IMC/Session8/IMC2020-Session8-IFZ_2020_TUD_Paper_Smartphones_MotorcycleDynamics.pdf) (PDF blocked; summary from search snippet)
- A Journal of Navigation paper studies how roll angle affects motorcycle navigation systems and how to estimate it. — [Cambridge Journal of Navigation](https://core-cms.cambridgecore.org/core/journals/journal-of-navigation/article/on-navigation-systems-for-motorcycles-the-influence-and-estimation-of-roll-angle/3FB34F190C97C3B3D0DE6E5DC4E40473)
- A commercial iOS app, TrueLean, markets "gyroscope attitude fused with cornering physics" for lean through transitions and steady cornering. This confirms the approach is used commercially. — [TrueLean App Store](https://apps.apple.com/us/app/truelean/id6781489594)
- **Dual-frequency GNSS.** L1+L5 phones (Pixel 4 onward, many Snapdragon and MediaTek SoCs) improve urban accuracy. A TU Wien study of the Pixel 5 recorded dual-frequency GPS, Galileo and QZSS and reached sub-0.5 m with long observations using raw measurements. — [Android Police](https://www.androidpolice.com/2019/10/18/pixel-4-dual-band-gps/); [TU Wien, Weigert 2021](https://repositum.tuwien.at/bitstream/20.500.12708/18820/3/Weigert-2021-Positioning%20Performance%20Evaluation%20of%20a%20Dual%20Frequency%20Multi...-vor.pdf)
- **FLP vs Core Location.** NIST tested Android FLP and iOS Core Location under ISO/IEC 18305. FLP had better overall accuracy, but Core Location delivered location at a faster rate, and FLP sometimes omitted elevation. — [NIST publication](https://www.nist.gov/publications/indoor-localization-accuracy-major-smartphone-location-apps)
- **Update rate.** The HERE SDK, for example, lets "HD" GNSS mode request 1–10 Hz (1000–100 ms) where the chipset supports it. This implies above 1 Hz is device-dependent. — [HERE SDK NotificationOptions](https://docs.here.com/here-sdk/page/sdk-for-android-explore-api-reference-latestnotificationoptions)
- **NavIC status (recent change).**
  - NVS-02 (launched 29 Jan 2025) failed orbit-raising because of a pyro-valve and connector fault.
  - On 13 Mar 2026, ISRO said IRNSS-1F's atomic clock had stopped. NavIC is "below optimal", with only about three fully working navigation satellites (it needs at least four).
  - The government plans to launch NVS-03/04/05 by end-2026.
  - — [GPS World](https://www.gpsworld.com/indias-navic-constellation-in-jeopardy-as-majority-of-satellites-become-defunct/); [ETV Bharat](https://www.etvbharat.com/en/technology/indias-navigation-satellite-system-navic-goes-offline-amid-critical-satellite-loss-enn26031403113/)
- NavIC L1 support was pushed into Qualcomm and MediaTek chipsets to meet India's NavIC-in-phones goal. MediaTek said all its 5G chipsets would support NavIC. — [MySmartPrice](https://www.mysmartprice.com/gear/qualcomm-l1-support-navic-why-is-it-important/); [GPS World](https://www.gpsworld.com/india-mandates-navic-support-for-smartphones-no-timeline-yet/); [The Wire Science](https://science.thewire.in/aerospace/isro-navic-smartphone-chipsets/)
- **Apple Crash Detection** (iPhone 14 / Watch S8, 2022) uses:
  - a high-g accelerometer up to 256 g, the gyroscope, the barometer (cabin pressure from airbags), the microphone (sound level) and GPS (speed change);
  - training on over 1M hours of driving and crash data;
  - a 10 s countdown before contacting emergency services.
  - False positives have been reported on roller coasters.
  - — [TechCrunch](https://techcrunch.com/2022/09/07/apple-watch-series-8-has-new-sensors-that-can-detect-when-youre-in-a-car-crash); [CarAdvice](https://www.caradvice.com.au/news/apple-watch-iphone-14-detects-car-crashes/); [Benzinga, roller coaster](https://drupal-cloudfront.benzinga.com/news/22/10/29210584/a-window-into-why-iphone-14-crash-detection-feature-got-activated-during-a-roller-coaster-ride)
- **Pixel Car Crash Detection** uses AI in Activity Recognition trained on real and simulated crashes, with accelerometer, GPS and microphone inputs. Speed at the moment of the crash is a key inferred feature. It distinguishes crashes from bumps and swerves and runs a 60 s countdown. — [Google Store: Car Crash Detection](https://store.google.com/magazine/car-crash-detection); [9to5Google](https://9to5google.com/2022/09/07/google-pixel-car-crash-detection/)
- **Fall-detection literature.** Most smartphone systems use threshold-based algorithms, ML, or a hybrid, on accelerometer magnitude plus gyroscope or heading change. Apple's fall-detection patents describe gating the gyro on accelerometer "non-quiescence" and confirming via quiescence afterwards. — [Univ. Patras paper](https://www.ece.upatras.gr/skodras/data/uploads/pubs/ans-c109.pdf); [USPTO 11282361 "Detecting falls using a mobile device"](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11282361)

### Inferences
- **Speed.** GNSS Doppler speed is far more accurate than differentiating positions, and is what `Location.getSpeed()` returns when GNSS is the source. Use the fused provider at PRIORITY_HIGH_ACCURACY and 1 s intervals (or request 0–200 ms and accept what the chipset gives). Log `GnssMeasurement`/`GnssStatus` for diagnostics only. Raw-measurement PPP or RTK is overkill for v1 and drains the battery. Integrate the gravity-removed forward acceleration between fixes to get 10–50 Hz speed and to bridge tunnels and urban canyons.
- **Orientation independence.**
  1. Estimate gravity with a low-pass filter or the OS game-rotation-vector / CMAttitude.
  2. Project the gyro vector onto the gravity axis to get yaw rate, regardless of phone orientation.
  3. Estimate the forward axis by PCA of horizontal acceleration during straight-line acceleration and braking, or by aligning with the GNSS course-over-ground derivative.
  4. lean = atan(v·ω_z/g) during cornering; braking and acceleration g = the forward-axis component.
  - In a pocket, the rider's body leans with the bike, so the gravity-axis yaw rate still tracks the bike's yaw. Thigh movement adds noise, so filter at about 2–5 Hz.
- An EKF state of [v, a_long, yaw_rate_bias, lean] with GNSS speed and course as measurements is a reasonable design. A complementary filter is simpler and probably enough to start with.
- **Crash detection v1.** A rule-based state machine:
  1. Trigger on |a| above about 4–6 g, or a rotation rate spike, at speed above about 15 km/h.
  2. Confirm with a GNSS speed drop to about 0 within a few seconds and an orientation change (bike or body on its side).
  3. Confirm with stillness for 10–30 s.
  4. Run an audible countdown and send an SMS or push to the group and emergency contacts.
  - Tune thresholds and the later ML model on recorded traces, including pothole and speed-breaker false-positive sets, which matter for Indian roads.
- Treat NavIC as a bonus constellation, not a dependency, given the 2025–26 satellite failures.

### Gaps
- No peer-reviewed accuracy numbers (RMS lean error vs a reference IMU) for pocket-placed phones were retrieved. The IFZ PDF was blocked. Pocket vs mount accuracy must be validated in-house.
- No primary-source table of maximum GNSS output rates per chipset was found. 1 Hz is the common Android default from general knowledge. Some Qualcomm and Broadcom phones deliver 5–10 Hz, but this is unverified here.
- No published motorcycle-specific smartphone crash dataset was found in this session.

---

## 3. Realtime backend for group tracking (Supabase, Firebase, Ably/Pusher, custom WebSockets, MQTT)

### Takeaway
For many concurrent riders at sub-second to few-second updates, build on a protocol designed for flaky mobile links. MQTT 5 on EMQX (QoS 1, persistent sessions, MQTT-over-QUIC) or a custom Elixir/Phoenix Channels or Go WebSocket service, both hosted in Mumbai, best fits cost and control. Supabase Realtime (available in Mumbai) and Ably are good for a fast MVP. Their per-message or per-connection pricing and quotas grow quickly with fan-out.

### Cited Findings
- **Supabase Realtime.**
  - Supabase's own k6 benchmark: broadcast over WebSockets with 32,000 concurrent users and 64,000 channel joins reached 224,000 msgs/s, with median latency 6 ms and p95 28 ms, on 2–6 node AWS clusters. — [Supabase Realtime benchmarks](https://supabase.com/docs/guides/realtime/benchmarks)
  - Pro plan defaults: 500 concurrent connections and 500 messages/s, raisable on request. — (snippet) [Supabase Realtime quotas](https://supabase.com/docs/guides/realtime/quotas)
  - Supabase offers an AWS Mumbai region (ap-south-1). — [Supabase regions](https://supabase.com/docs/guides/platform/regions)
- **Ably.**
  - $2.50 per million messages, falling to $0.50 at volume. Connection-minutes cost $1.00 per million, falling to $0.20.
  - Billing counts deliveries, so one publish to 10 subscribers is 11 messages.
  - Plans: Free (6M msgs, 200 connections), Standard $29/mo (up to 10k connections), Pro $399/mo (up to 50k).
  - — [Ably pricing docs](https://ably.com/docs/pricing); [BudgetForge Ably 2026](https://www.budgetforge.dev/tools/ably-pricing-2026)
- **EMQX.**
  - Vendor claims: up to 100M concurrent connections per cluster, 1M msgs/s, and deployments for 25M+ vehicles (Geely telematics).
  - Uses MQTT heartbeat, QoS and session persistence to buffer messages for offline clients, and supports MQTT over QUIC "to optimize data transmission over unstable mobile networks".
  - These are vendor marketing numbers.
  - — [EMQX fleet telematics](https://www.emqx.com/en/solutions/fleet-telematics); [EMQX Geely case study](https://www.emqx.com/en/customers/geely); [Upstash/EMQX](https://upstash.com/blog/kafka-emqx)
- **Phoenix Channels.** The Phoenix team held 2 million WebSocket connections in a single room on one machine (Rackspace 40-core / 128 GB OnMetal) in 2015. — [Phoenix blog](https://phoenixframework.org/blog/the-road-to-2-million-websocket-connections)
- **India cloud regions.** GCP has Mumbai (asia-south1) and Delhi (asia-south2). GCP said the Mumbai region cut latency by 20–90% compared with Singapore for Indian users. AWS has Mumbai (ap-south-1, since 2016). — [Google Cloud blog](https://cloud.google.com/blog/products/gcp/gcp-arrives-in-india-with-launch-of-mumbai-region); [DatacenterDynamics](https://www.datacenterdynamics.com/en/news/google-cloud-launches-indian-region/)
- **Uber H3** puts locations into hexagonal cells (64-bit IDs) and looks up "nearby" by checking the k-ring of neighbouring cells. Live locations are held in an in-memory store such as Redis. — [Uber H3 blog](https://www.uber.com/en-MX/blog/h3/); [Singhajit on Uber nearby drivers](https://singhajit.com/how-uber-finds-nearby-drivers-1-million-requests-per-second/)

### Inferences
- **Worked cost example (Ably), my arithmetic.** A 10-rider group with each rider publishing at 1 Hz produces about 110 billable messages/s (10 publishes plus 100 deliveries). That is about 396k per hour, or about 1.2M for a 3-hour ride, so about $3 per group-ride at list price. 1,000 simultaneous group rides would cost about $3k per ride-window. At 2–3 s intervals cost falls 2–3×. Managed pub/sub costs grow with fan-out.
- **Supabase.** The default Pro quota (500 connections) would need an enterprise-level increase for "many concurrent riders". It is fine for MVP and beta, and keeps auth, Postgres/PostGIS and realtime in one Mumbai project.
- **Firebase RTDB/Firestore.** Workable for MVP with good offline SDKs. RTDB is billed per GB downloaded, and fan-out of location updates is costly at scale. See Gaps for India-region availability.
- **Recommended production design.**
  - Riders publish compact binary location frames (protobuf/CBOR, about 30–60 bytes) to `group/{id}/loc` over MQTT 5 (EMQX self-hosted on GKE/EKS in Mumbai, or EMQX Cloud) or over a Phoenix Channel.
  - Server-side processing (Elixir process per group, or a Go consumer) computes stop and distance alerts and leader/sweep gaps, so phones that are backgrounded or out of signal do not need to.
  - Adaptive rate: about 1 Hz while moving in a group, 0.2 Hz when stopped, about 3–5 s when far from others.
  - Offline handling: the client stores frames in a local SQLite queue and uploads the gap in a batch on reconnect. Live channels only carry the latest position, while history goes to the time-series store.
- **Choice between options.** Phoenix/Elixir gives presence (`Phoenix.Presence`), per-group processes for alert logic, and very high connection density. MQTT gives the best behaviour on flaky networks and standard client libraries (HiveMQ, Eclipse Paho, mqtt.js). Go WebSockets are fine but need you to build presence, resumption and fan-out yourself.

### Gaps
- Firebase RTDB region list could not be verified (firebase.google.com blocked). From prior knowledge RTDB is available in us-central1, europe-west1 and asia-southeast1 (Singapore), with no India region, while Firestore does support asia-south1/asia-south2. This needs verification.
- No independent (non-vendor) latency benchmark comparing EMQX, Phoenix and Ably from India was found.
- Pusher Channels pricing was not retrieved.
- Whether AWS ap-south-2 (Hyderabad) is supported by Supabase was not shown in the region list. Only ap-south-1 appeared.

---

## 4. Data storage (PostGIS, TimescaleDB, object storage, leaderboards, geospatial queries)

### Takeaway
Use Postgres with PostGIS for users, groups, routes, segments and geospatial queries. Add TimescaleDB (now TigerData / Tiger Cloud) hypertables with native compression for high-rate ride telemetry summaries. Put raw sensor files (compressed protobuf or Parquet per ride) in object storage (S3 Mumbai or GCS asia-south1). Use Redis for live state: latest location per rider, H3 or GEO sets for proximity, and sorted sets for leaderboards.

### Cited Findings
- TimescaleDB compresses hypertable chunks from rows to columns on a built-in job scheduler, cutting storage and speeding up queries. Compressed hypertables support schema changes (add or drop columns from 2.6). The product docs are now under the TigerData / Tiger Cloud brand. — [TigerData compression docs](https://docs.tigerdata.com/use-timescale/latest/compression); [Timescale modify-schema docs](https://docs.timescale.com/use-timescale/latest/compression/modify-a-schema)
- Ride-hailing systems keep live location in memory (Redis) for fast geospatial lookups and index by H3 cells. — [Singhajit on Uber](https://singhajit.com/how-uber-finds-nearby-drivers-1-million-requests-per-second/); [Uber H3 blog](https://www.uber.com/en-MX/blog/h3/)

### Inferences
- **Telemetry volume.** 200 Hz IMU across 6 axes is about 4.8 KB/s raw, or 17 MB/hr. Do not stream that live. Keep raw IMU on device, upload a compressed ride file (zstd protobuf, about 3–5 MB/hr) to object storage after the ride, and send 1 Hz derived samples (speed, lean, g, position) to TimescaleDB. 1 Hz is 3,600 rows/hr per rider, which Timescale with compression handles easily.
- **Leaderboards.** Use Redis sorted sets (`ZADD`/`ZREVRANGE`/`ZRANK`) per segment, period and city, with Postgres as the source of truth. Recompute with nightly jobs, and update immediately on ride upload.
- **Distance from group.**
  - Live: compute in the realtime service in memory (haversine to the group centroid or to the leader). This is O(n) for a small n per group.
  - Historical or analytic: PostGIS `ST_DWithin` on geography columns.
  - Discovery features such as "riders near me": H3 res 7–8 cells in Redis.
- **Managed Postgres in Mumbai.** Options are Supabase (ap-south-1), AWS RDS/Aurora ap-south-1, Google Cloud SQL / AlloyDB asia-south1, or Tiger Cloud. Tiger Cloud's India region availability was not verified.

### Gaps
- No source confirming Tiger Cloud (Timescale) availability in an India region.
- No published benchmark for PostGIS plus Timescale combined in a motorcycle or fitness context.
- Whether Supabase supports the TimescaleDB extension on new Postgres 17 projects was not verified (it was reported as deprecated on newer Supabase Postgres versions, unconfirmed here).

---

## 5. Push notifications and voice alerts

### Takeaway
FCM (Android) and APNs (iOS, via FCM or directly) work for out-of-app alerts. During a ride, though, the app is already running a foreground service and an open socket, so in-ride alerts (stop, distance, crash) should go over the realtime channel. The app then shows a local notification and speaks a TTS prompt with audio ducking. High-priority FCM should only be used for user-visible notifications, or Android will deprioritize it.

### Cited Findings
- FCM high-priority messages must lead to user-facing notifications. If FCM sees a pattern where they don't, messages "may be deprioritized to normal priority". The decision uses 7 days of behaviour per app instance. — [Firebase: Set and manage Android message priority](https://firebase.google.cn/docs/cloud-messaging/android-message-priority?hl=en)
- App Standby buckets cap high-priority messages. For example, an app in the "rare" bucket can wake the device from Doze only about 5 times a day, after which messages are downgraded and delayed. — [WebEngage deliverability docs](https://docs.webengage.com/docs/understanding-reachability-and-deliverability); [Android Developers Blog](https://android-developers.googleblog.com/2018/12/notifications-from-twitter-app.html?hl=fr)
- A high-priority FCM message is an allowed exemption for starting an FGS from the background, but the system can downgrade it. — [Android background start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)

### Inferences
- Use a separate high-importance Android notification channel for crash and SOS alerts. Make crash alerts user-visible (full-screen intent where policy allows) so they stay high priority.
- **TTS with ducking.**
  - Android: `TextToSpeech` with `AudioAttributes(USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)` and `AudioFocusRequest(AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)`, so YouTube or music ducks rather than pauses.
  - iOS: `AVSpeechSynthesizer` with `AVAudioSession` category `.playback`, mode `.voicePrompt`, and options `.duckOthers` plus `.interruptSpokenAudioAndMixWithOthers`.
  - This must live in the native engine so it works when the JS/Dart runtime is suspended.
  - These API names come from general platform knowledge and were not re-fetched this session.
- For India, consider an SMS fallback (for example via MSG91 or Twilio) for crash alerts to emergency contacts who don't have the app.

### Gaps
- Current Android full-screen-intent policy (restricted on Android 14+ to calling and alarm apps) and how it applies to crash alerts was not verified this session.
- No India-specific FCM delivery-rate data was found.

---

## 6. OBD over BLE (adapters, libraries, K-line)

### Takeaway
iOS only supports BLE (GATT) dongles, not Bluetooth Classic SPP, without MFi. So target BLE adapters, and prefer STN-chip devices (OBDLink CX/MX+) for speed and protocol coverage, including ISO 14230 KWP2000 K-line. Cheap ELM327 clones vary widely. Indian two-wheelers have had OBD since BS6 (OBD-I in 2020, OBD-II / BS6-2 thresholds from April 2023, OBD-2B from 2025), but often with brand-specific connectors. Implement the ELM/ST command layer natively in the engine.

### Cited Findings
- **RaceChrono's adapter guidance.**
  - On iOS you need the OBDLink MX+ ("the others will not work"); it gives up to 50 Hz on modern cars.
  - On Android, OBDLink LX/MX/MX+ also give up to 50 Hz.
  - OBDLink CX is a cheaper BLE option, but slower and with narrower vehicle coverage.
  - Carista gives 10–15 Hz.
  - — [RaceChrono FAQ: Which OBD-II adapter should I buy?](https://racechrono.com/article/faq/which-obd-ii-adapter-should-i-buy)
- **STN1110 vs ELM327.**
  - The STN1110 implements the full ELM327 command set and supports ISO 14230-4 (KWP2000), ISO 15765-4 (CAN), ISO 9141-2 and J1850.
  - It runs a 16-bit PIC24 at 40 MIPS with 128 KB Flash and 8 KB RAM, against the 8-bit PIC18 at 4 MIPS in the ELM327 v1.4.
  - The STN2120 offers 70 MIPS, 32 KB RAM and 256 KB Flash.
  - — [OBD Solutions STN1110](https://www.obdsol.com/solutions/chips/stn1110/); [ScanTool STN1110](https://www.scantool.net/stn1110/); [OBD Solutions chips](https://www.obdsol.com/solutions/chips/)
- **Indian two-wheeler OBD.** BS6 Phase 2 adds OBD-2 and RDE requirements. BS6-1 OBD thresholds applied from 1 Apr 2020, and BS6-2 OBD from 1 Apr 2023. OBD-2B models (for example Suzuki Avenis and Burgman) have now launched. — [TVS Motor blog](https://www.tvsmotor.com/media/blog/bs6-phase-2-rde-and-obd-2-compliance-explained); [Autocar India](https://www.autocarindia.com/auto-features-amp/bs6-phase-ii-emissions-regulations-explained-427790); [AutoGuide India](https://www.autoguideindia.com/auto-makers/new-launches/suzuki-india-introduces-obd-2b-compliant-avenis-and-burgman-scooters/)
- **React Native BLE.** react-native-ble-plx v3.x is "the de facto BLE client" for RN in 2026, supports the New Architecture, and ships an Expo config plugin (development build required, not Expo Go). react-native-ble-manager supports the New Architecture on RN 0.76+. — [React Native Relay 2026 tutorial](https://reactnativerelay.com/article/react-native-ble-plx-expo-tutorial-2026); [vp0 blog](https://vp0.com/blogs/expo-vs-bare-react-native-bluetooth-ble)
- **Flutter BLE.** flutter_blue_plus is the pragmatic default (maturity, community). flutter_reactive_ble is a stream-based alternative. Flutter BLE plugins are "generally considered more stable than their React Native counterparts". — [freeCodeCamp Flutter BLE handbook](https://www.freecodecamp.org/news/bluetooth-low-energy-in-flutter-a-handbook-for-devs/); [Novel Bits](https://novelbits.io/native-vs-cross-platform-bluetooth-low-energy-mobile-app-platforms/)
- Android 16 adds a system dialog and disconnects when a bonded BLE device fails to authenticate on reconnect. — [Android 16 behavior changes](https://developer.android.com/about/versions/16/behavior-changes-all)

### Inferences
- Because the OBD link has to survive backgrounding with the phone in a pocket, implement the GATT client and the ELM/ST polling loop inside the native engine (Android `connectedDevice` FGS; iOS `bluetooth-central` background mode with state restoration). Do not run it through a JS or Dart BLE plugin. Plugins are fine for scanning and pairing UI.
- Indian bikes often use brand-specific diagnostic connectors (for example 4- or 6-pin on Bajaj, TVS, Hero, Royal Enfield). Many are K-line KWP2000 with fast init (`ATSP5`), while newer models use CAN. Plan for:
  - a supported-adapter list (STN-based BLE preferred);
  - per-brand cable guidance;
  - a PID discovery routine with mode 01 fallbacks.
  - This is unverified for specific brands; see Gaps.
- Expect K-line polling rates to be much lower than CAN, roughly a few Hz. Treat OBD as an enrichment layer (RPM, gear inference, coolant temp, throttle), not as the speed source.

### Gaps
- No authoritative per-brand mapping (Bajaj, TVS, Hero, Honda, Royal Enfield, KTM) of connector pinout and protocol was found.
- Whether specific BLE STN adapters (OBDLink CX) reliably fast-init K-line on Indian two-wheelers is unverified.
- The behaviour of ELM327 BLE clones on K-line (fast-init timing faults are a common complaint) was not documented in sources retrieved here.

---

## 7. Maps (Google Maps SDK, Navigation SDK, Routes API, wrappers)

### Takeaway
The Google Maps SDK for Android and iOS is unlimited and free for native mobile dynamic maps, which suits a live group map. Paid usage comes from web or JS maps, Routes, Places, Navigation SDK and Street View. On React Native, react-native-maps (Google provider) supports the New Architecture. expo-maps (SwiftUI and Jetpack Compose) is an alternative when iOS 17+ is acceptable.

### Cited Findings
- Maps SDK for Android uses the SKUs Mobile Native Dynamic Maps, Dynamic Maps and Dynamic Street View. Maps SDK usage "is unlimited and free for native Android and iOS maps". Only Street View is metered. — [Google Maps Android SDK usage and billing](https://developers.google.cn/maps/documentation/android-sdk/usage-and-billing?hl=en); [Google Maps iOS SDK usage and billing](https://developers.google.com/maps/documentation/ios-sdk/usage-and-billing?hl=zh-TW)
- react-native-maps 1.26.20+ is compatible with Expo SDK 54/55, RN 0.81.1+ and the New Architecture. expo-maps is Expo's own maps library (SwiftUI and Jetpack Compose) and requires iOS 17+ for its iOS support. — [React Native Relay maps guide](https://reactnativerelay.com/article/react-native-maps-expo-google-maps-markers-clustering-directions); [Expo blog, New Architecture](https://expo.dev/blog/out-with-the-old-in-with-the-new-architecture)
- Google Maps Platform moved from a $200 monthly credit to per-SKU free usage caps in March 2025. Some sources still cite the $200 credit, so pricing needs to be checked on the current page. — [Google Maps pricing (old)](https://developers.google.com/maps/billing-and-pricing/pricing-old?hl=es-419); [nicolalazzari.ai 2026 guide](https://nicolalazzari.ai/articles/understanding-google-maps-apis-a-comprehensive-guide-to-uses-and-costs)

### Inferences
- **Live group map.** Use native map markers updated at 1 Hz, interpolated with animation on the client. On React Native, update marker coordinates through native-driven animations or a native map module rather than re-rendering React components every second, to avoid jank.
- **Route planning and ETA to regroup points.** Use the Routes API (paid per request). Cache routes, and compute "distance behind leader" from GPS on the server rather than calling the Routes API.
- Turn-by-turn in-app needs the Navigation SDK, which is a separately priced and contracted product. For v1, consider deep-linking to Google Maps navigation instead.
- Flutter's `google_maps_flutter` is first-party (Flutter team). The KMP route needs per-platform map views (Android Maps Compose plus the iOS Maps SDK).

### Gaps
- The current Navigation SDK pricing for India and the 2026 per-SKU free caps were not retrieved from the live pricing page.
- No 2026 quality comparison of react-native-maps vs expo-maps vs google_maps_flutter at high marker update rates was found.

---

## 8. Observability, crash reporting, analytics, CI/CD, sensor-trace replay testing

### Takeaway
Use Sentry or Firebase Crashlytics for native and JS crashes, plus OpenTelemetry-compatible backend tracing (Grafana stack or managed). Use EAS Build/Submit/Update for an Expo app, Fastlane for native or KMP. The most important testing investment is a deterministic replay harness: recorded raw GNSS, IMU and OBD traces run through the shared algorithm core in CI.

### Cited Findings
- Expo's development builds are required for native BLE and maps modules (Expo Go cannot load them). Expo publishes upgrade and changelog guidance per SDK, used with EAS. — [React Native Relay BLE tutorial](https://reactnativerelay.com/article/react-native-ble-plx-expo-tutorial-2026); [Expo SDK 55 changelog](https://expo.dev/changelog/sdk-55)

### Inferences
- **Replay testing.** Record raw streams on-device with timestamps (SensorEvent.timestamp in elapsedRealtimeNanos; CMDeviceMotion timestamp; Location elapsedRealtimeNanos) in a versioned file format. Feed them through the shared KMP or C++ fusion library in unit tests and golden-file regression tests. Android's `LocationManager` test providers and Xcode GPX simulation cover only location, not IMU, which is why a custom harness is needed.
- **Field validation.** Collect reference rides with a mounted phone or a dedicated IMU and GNSS logger (for example a RaceBox-class 25 Hz GNSS) to get ground-truth lean and speed.
- **Observability KPIs** specific to this app: FGS survival rate by OEM and OS version, GPS fix gaps, sensor-event gap histogram, battery per hour, reconnect counts, and offline-buffer sizes.
- **Analytics.** PostHog (self-hostable, can run in India) or Firebase Analytics.
- **CI.** GitHub Actions plus EAS, or Fastlane for store submission.

### Gaps
- No vendor sources on Sentry, Crashlytics or PostHog were fetched this session. The recommendations above come from general industry practice.
- No public engineering blog from Strava or Life360 on sensor-trace replay testing was found.
