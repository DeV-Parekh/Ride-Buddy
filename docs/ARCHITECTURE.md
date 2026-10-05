# Ride Buddy — Architecture

Status: v1 baseline, 2026-10-05 (budget table and testing updated after the Phase 1 integration review). Owner: Architect. Companion document: [CONTRACTS.md](CONTRACTS.md). Where the two disagree, CONTRACTS.md wins for wire/data formats, and this file wins for responsibilities and boundaries.

Ride Buddy is an India-first motorcycle ride-analytics and group-ride app. It is Android first, with iOS later. It works on any bike, using only the phone's sensors. The phone is usually in the rider's pocket, in an unknown orientation that can change.

## 1. Product principles that shape the architecture

| Principle | Architectural consequence |
|---|---|
| Accuracy before shortcuts, with honest confidence | Every measured metric is a `MeasuredValue` that carries a value, a confidence (`high`/`medium`/`low`) and, where it can be estimated, a 1-sigma standard deviation (CONTRACTS §3). A metric that cannot be estimated is `null`. It is never a guess shown as fact. |
| Works on any bike, phone in a pocket | The maths does not assume any phone orientation. It estimates gravity and the mounting rotation online and prefers quantities that do not depend on orientation, such as the yaw rate about the gravity vertical and GNSS Doppler speed. Phone placement (`MOUNTED`/`BODY`/`BAG`/`UNKNOWN`) is detected and reported. |
| Background recording for hours | A native Kotlin foreground service (types `location` and `connectedDevice`) owns the sensors, the recorder and the live group-ride socket. JS may be suspended, and recording does not depend on it. |
| No speed glorification | There are no leaderboards and no rank fields in any API or table. Group comparisons are style cards in a neutral order (join order). Group cards never show speed metrics (CONTRACTS §5.4). |
| Free tier for a 10–15 rider beta at 1 Hz | One Durable Object per group ride. Incoming WS messages are billed 20:1. DO SQLite writes are rare (events plus throttled snapshots). Raw sensor data never goes through Postgres. |

## 2. System overview

```
                         PHONE (Android first)
 +-------------------------------------------------------------------------+
 |  Sensors: GNSS 1 Hz (Doppler speed) | accel/gyro <=200 Hz | baro | BLE OBD |
 |        |                                                                 |
 |        v                                                                 |
 |  ride-engine (Kotlin, foreground service; /app/modules/ride-engine)      |
 |   - SensorHub (timestamps in CLOCK_BOOTTIME ns)                          |
 |   - RawRecorder  -> .rbr segment files (CONTRACTS §6)                    |
 |   - core (KMP /core): orientation, placement, speed/distance, lean,      |
 |     g-forces, corners, braking, smoothness, consistency, fatigue,        |
 |     crash candidate detection                                            |
 |   - LiveGroupClient (OkHttp WebSocket, protocol v1, CONTRACTS §7)        |
 |   - ObdClient (BLE ELM327-compatible; feature flag, off)                 |
 |        |  events (LiveMetrics <=5 Hz, alerts, state)                     |
 |        v                                                                 |
 |  React Native + Expo UI (/app): live dash, maps, summaries, history,     |
 |  style cards, group map, settings, consent                               |
 +-----|------------------------|---------------------------|--------------+
       | supabase-js (JWT, RLS) | HTTPS presigned PUT       | WSS (JWT on upgrade)
       v                        v                           v
 +-------------------+   +--------------+   +----------------------------------+
 | Supabase (Mumbai) |   | Cloudflare R2|   | Cloudflare Worker (/backend/worker)
 | Postgres+PostGIS  |   | raw .rbr     |<--| - HTTP API v1 (CONTRACTS §8)     |
 | Auth (Google)     |   | segments     |   | - presigns R2 URLs               |
 | RLS everywhere    |<--+--------------+   | - GroupRide Durable Object       |
 | /backend/db       |   Worker writes      |   (one per ride, SQLite-backed,  |
 +-------------------+   group history ---->|   Hibernatable WebSockets)       |
          ^                                 | - FCM HTTP v1 push to members    |
          |   JWKS (ES256) verification     |   whose socket is down           |
          +---------------------------------+----------------------------------+
```

### 2.1 Data flow: a solo ride

1. The user taps Start. The JS UI calls `RideEngine.start()`. The native module starts the foreground service. A new `rideId` (UUIDv7) is generated on the device, so rides work fully offline.
2. SensorHub registers GNSS at 1 Hz, accel and gyro at 200 Hz (the Android 12+ cap without `HIGH_SAMPLING_RATE_SENSORS`), the barometer if present, and the game rotation vector. All samples carry `SensorEvent.timestamp` / `Location.getElapsedRealtimeNanos()`, which are both CLOCK_BOOTTIME.
3. RawRecorder appends every sample to the current `.rbr` segment. It flushes a chunk at least every 5 s, so at most 5 s of data is lost on process death. It starts a new segment every 30 min or 16 MiB.
4. The `core` RideProcessor consumes the same samples in timestamp order (CONTRACTS §2.4) and emits `LiveMetrics` at 10 Hz. The engine forwards them to JS at 5 Hz or less, and updates the ongoing notification at 1 Hz.
5. On Stop, `core` finalises the `RideSummary`, the `Corner[]` list and the per-ride `RidingStyleProfile`. The engine persists them locally (app SQLite) first.
6. Sync (WorkManager, network-constrained, retried with backoff):
   - a. The app calls the RPC `submit_ride(payload)` on Supabase with the user's JWT. It is idempotent on `rideId`.
   - b. If the user consented to raw upload: for each segment, `POST /v1/rides/{rideId}/raw-segments` gets a presigned PUT, then the app PUTs the file to R2. After the last segment it calls `POST /v1/rides/{rideId}/raw-segments/complete`.
7. The rolling `RidingStyleProfile` (the rider vs their own history) is recomputed on the device from local history and upserted. Postgres stores the result. It does not recompute it.

### 2.2 Data flow: a group ride (live path)

1. The leader calls `POST /v1/group-rides` and gets `groupRideId` plus a 6-character invite code. Members call `POST /v1/group-rides/join`.
2. Each member's ride-engine opens `wss://…/v1/group-rides/{id}/ws` with `Authorization: Bearer <Supabase JWT>` and subprotocol `ridebuddy.v1`. The Worker verifies the JWT and forwards the upgrade to the ride's Durable Object (`idFromName(groupRideId)`). The DO checks membership in its own SQLite and calls `ctx.acceptWebSocket(ws, [userId])`.
3. The client sends `pos` at 1 Hz while moving and every 5 s while stopped. The DO keeps the latest position per member in memory and in the socket attachment (`serializeAttachment`, 2 KiB or less). It broadcasts a coalesced `positions` frame at most once per second, and outgoing messages are free.
4. Server-side alert logic in the DO handles stop requests, drift from the group (single-linkage clustering with hysteresis), offline/last-seen, SOS/crash, and regroup points. It runs on incoming messages, plus a DO alarm every 10 s for timers. Alerts are durable events with a per-ride server sequence number (`sseq`) in DO SQLite. After a reconnect the client sends `lastSseq` in `hello` and receives `backlog` batches.
5. Members whose socket is down get important alerts (stop request, SOS, drift-of-self, ride ended) by FCM HTTP v1 high-priority data+notification messages. The DO knows their push token because each `hello` carries it.
6. When the ride ends, the Worker writes the group ride's history (members and alert events) to Supabase through the PostgREST API with the Supabase secret key. Each member's own ride is a normal solo ride with `groupRideId` set. The shared group analysis is a side-by-side set of style cards, read under RLS by co-members.

The native engine, not JS, owns the live socket. This is because JS timers and networking are throttled when the activity is backgrounded, and HyperOS is aggressive about it. The foreground service already holds a wake reason (location), so a socket inside it is the most reliable place to keep 1 Hz traffic and to raise alerts (notification and TTS) without the UI.

### 2.3 Crash detection and SOS (Phase 3)

`core` flags a crash candidate. Typical evidence is a high-g impact (peak specific force well above riding levels), then a speed collapse to roughly 0 confirmed by GNSS, then a lack of normal riding motion. The engine shows a full-screen countdown notification (30 s, cancellable) with an alarm sound. If it is not cancelled, it sends `sos` on the group socket (if any), an SMS/intent flow to the emergency contacts (with user consent), and an FCM fan-out. The feature flag `crash_detection` stays off until it is validated on real ride data, because false positives (a dropped phone, a pothole) erode trust.

### 2.4 Bike Health (Phase 4, flag `obd_bike_health`, off by default)

ObdClient talks to an ELM327-compatible BLE adapter. It discovers GATT, then sends AT init and Mode 01 PIDs, Mode 03 DTCs and Mode 09 VIN. Results stream into `.rbr` stream 8 and into `LiveMetrics.obd`. DTCs map to plain-language explanations from a bundled table. The code is built and unit-tested against a simulated ELM327 transcript. It stays off until it has been verified on the founder's Royal Enfield Guerrilla 450. Single-cylinder bikes often expose only a subset of PIDs, so every OBD field is nullable and reports `supportedPids`.

## 3. Directory layout

```
/README.md                     project intro, layout, status
/docs/ARCHITECTURE.md          this file
/docs/CONTRACTS.md             shared contracts (units, schemas, protocols, APIs)
/docs/research/                one research note per agent/topic, with sources
/core/                         Kotlin Multiplatform ride-dynamics library
  src/commonMain/              pure Kotlin only (no java.*), all maths
  src/commonTest/              unit + simulated-ride tests
  src/jvmMain|jvmTest/         JVM-only helpers (file IO for replay tests)
/app/                          React Native + Expo (New Architecture) app
  modules/ride-engine/         local Expo Module: Kotlin Android engine (+ Swift later)
/backend/worker/               Cloudflare Worker + GroupRide Durable Object (TypeScript)
/backend/db/                   Supabase SQL migrations, RLS policies, seed, SQL tests
/.github/workflows/            CI: core tests, worker tests, db tests, Android APK build
```

Ownership rule: each agent touches only its own directory, plus its note in `docs/research/`. A contract change is made in CONTRACTS.md (minimal, versioned, recorded in its changelog) and reported to the coordinator.

## 4. Technology choices

| Area | Choice | Rationale |
|---|---|---|
| UI | React Native + Expo SDK (New Architecture), TypeScript | One codebase for Android and iOS. Expo Modules give a clean native boundary. Fast iteration for UI. |
| Recording engine | Kotlin foreground service in a local Expo Module | Background work, sensors, BLE and sockets have to be native to survive hours in the background on aggressive OEM ROMs. |
| Ride maths | Kotlin Multiplatform `/core` (commonMain pure Kotlin) | One tested implementation shared by the Android engine and a future iOS engine. It runs on the JVM for fast tests and replay. |
| Live group rides | Cloudflare Workers + SQLite-backed Durable Objects, Hibernatable WebSockets | One stateful actor per ride gives authoritative ordering, server-side alerts and backlog replay. It is free at beta scale: incoming messages are billed 20:1 and outgoing messages are free. |
| Database | Supabase Postgres + PostGIS (ap-south-1, Mumbai), RLS | Managed Postgres in India, with geo types, row-level security and built-in Auth. |
| Auth | Supabase Auth, Google sign-in (native ID token → `signInWithIdToken`), asymmetric ES256 signing keys | The Worker verifies tokens offline through JWKS, with no shared secret. |
| Raw sensor storage | Cloudflare R2 through presigned PUT URLs | S3-compatible with zero egress cost. It keeps bulk data out of Postgres. |
| Push | FCM HTTP v1 (OAuth2 service-account JWT signed in the Worker with WebCrypto RS256) | The standard Android push path. It is only used when the live socket is down. |
| Maps | Google Maps SDK (react-native-maps, Google provider) | The best India coverage and the most familiar UX. |
| CI | GitHub Actions: Gradle (core), Vitest + workerd (worker), Postgres + pgTAP-style SQL tests (db), Expo prebuild + Gradle APK (app) | Free for public repos and modest private usage. |
| Crash reporting | Sentry (`@sentry/react-native` + Android NDK) | Native and JS crashes in one place. PII scrubbing is configured (§6). |
| Raw file compression | Delta + zig-zag varint columns + DEFLATE | DEFLATE is built into Android (`java.util.zip`), iOS (`Compression`/zlib), Node and Python. Delta-varint does most of the work. zstd is a possible v2 (CONTRACTS §6.8). |

## 5. Free-tier budgets (10–15 rider beta, 1 Hz)

Reference ride: 15 riders, 4 h moving and 1 h stopped, per group ride.

| Resource | Free allowance | Usage per reference ride | Headroom |
|---|---|---|---|
| DO requests (incoming WS messages ÷ 20, plus HTTP and alarms) | 100,000/day | pos: 15 × (14,400 + 720) ≈ 226,800 msgs → 11,340. Alarms: 1,800. Other: <500. Total ≈ 13.7k | about 7 group rides per day |
| DO duration | 13,000 GB-s/day | Billed only while a handler runs or the object is idle but not hibernatable (no timers in the DO): ≈ 226,800 messages × 0.5–2 ms × 128 MB ≈ 15–60 GB-s. A DO that holds a timer, or uses the standard (non-hibernatable) WebSocket API, would be billed for the whole ~5 h ≈ 2,250 GB-s | > 200 rides per day (estimate; verify on the dashboard after deploy) |
| DO SQLite rows written | 100,000/day | `setAlarm` 1,800 + position snapshots (1 per member per 120 s while it changes, amendment A4) ≈ 2,250 + ~300 events and members ≈ 4.4k | about 22 rides per day |
| DO SQLite rows read | 5,000,000/day | Negligible | — |
| Workers requests | 100,000/day | Upgrades + REST < 1,000 | — |
| R2 storage | 10 GB-month | ~8–10 MB per rider-hour → 150 rider-hours/month ≈ 1.5 GB/month | ~6 months at 90-day retention, steady state ≈ 4.5 GB |
| R2 Class A (writes) | 1M/month | 1 PUT per segment (30 min) | — |
| Supabase DB | 500 MB | Measured by `backend/db` (300_budget test): ≈ 85 KB per long ride (148 corners at ≈ 0.23 KB each, route, summary, style profile); per-rider caps in `submit_ride` (CONTRACTS §10 v1.4) | ~4,000 long rides before the 350 MB alert |
| Supabase egress | 5 GB | History lists and summaries only | — |

Budget rules that all components must keep:
- Never persist each `pos` to DO SQLite. Keep the latest position in memory and the attachment. Snapshot each member at most once per 120 s (CONTRACTS §7.5, amendment A4).
- Never use `setTimeout`/`setInterval` in the DO: a pending timer makes it non-hibernatable and turns ~40 GB-s of duration per ride into ~2,250 GB-s. Timers go through the DO alarm.
- The client sends `pos` at 1 Hz only while moving (speed ≥ 1.0 m/s, or moved more than 10 m since the last send). Otherwise it sends every 5 s.
- Keepalive uses the auto-response `"ping"`→`"pong"` frame, so it does not wake a hibernated DO and is not billed as a message the handler processes.
- Raw upload is per segment (≤16 MiB), Wi-Fi-preferred by default, with a 90-day R2 lifecycle rule unless the user pins a ride.

## 6. Security and privacy (DPDP Act 2023 and DPDP Rules 2025)

The DPDP Rules were notified on 14 Nov 2025. Most obligations apply 18 months after that, around May 2027. We design to them now.

- **Notice and consent.** An itemised, plain-language consent at onboarding, recorded in `consents` (purpose, version, timestamp). There are separate toggles for (a) ride recording and analytics, (b) live location sharing during group rides, (c) raw sensor upload, (d) crash detection and emergency-contact SMS, and (e) crash reporting (Sentry). Withdrawing consent is as easy as giving it.
- **Purpose limitation and minimisation.** Live location is shared only while the user is connected to an active group ride, and only with that ride's members. The DO deletes live positions 24 h after the ride ends, and its event log after it is archived. Raw high-rate data stays on the phone unless (c) is on.
- **Privacy zones.** Users can define home/work zones (default 200 m radius). Route geometry that is shared beyond the owner, including group analysis, is trimmed inside zones. Live group positions are not trimmed, because riders are together by design.
- **Age.** Users must be 18 or older (self-declared at sign-up). This avoids verifiable parental consent flows.
- **Rights.** The user can export their data (JSON plus raw files) and delete their account. `DELETE /v1/me` purges the R2 prefix and the Supabase user. Rows cascade.
- **Security.** RLS on every table, deny by default. The Worker holds secrets (Supabase secret key, R2 S3 keys, FCM service account) as Worker secrets. They never ship in the app. JWTs are verified against JWKS (ES256), with `iss`, `aud`, `exp` and `role` checked. All transport is TLS. Presigned URLs live 15 min or less and are scoped to one object key. Sentry has `sendDefaultPii=false`, and coordinates are scrubbed from breadcrumbs.
- **Residency.** Supabase is in ap-south-1 (Mumbai). R2 has no India jurisdiction option, so raw files are stored with the APAC location hint. DPDP allows cross-border transfer except to countries the government restricts. Document this in the privacy notice.
- **Breach.** Breach response runbook: notify the Data Protection Board and affected users without delay, with a detailed report within 72 h.

## 7. Testing strategy

- **Simulated rides (core).** A deterministic ride simulator in `core` tests generates ground-truth trajectories: straights, constant-radius corners, S-bends, braking and trail braking, stops, hills, potholes, and a crash impulse. It derives phone sensor streams through a chosen mounting rotation: fixed mount, pocket with sway and step changes, or bag. It adds realistic noise (accel white noise σ≈0.02 m/s², gyro bias drift, engine vibration 30–120 Hz, GNSS 1 Hz with 3–10 m position error and 0.2–0.5 m/s Doppler speed error, dropouts). Tests assert error bounds and confidence levels against the truth, for example: kinematic lean error ≤ 2° RMS in steady corners at high confidence, distance error ≤ 1% on clean GNSS, and corner entry/apex/exit timing within 0.5 s.
- **Replay.** Any `.rbr` file replays through `core` on the JVM (`ReplayRunner`) and produces exactly the `RideSummary` the device would. Golden-file regression tests store a summary next to a recorded ride. The founder's recorded rides become fixtures once captured.
- **Worker.** Vitest with `@cloudflare/vitest-plugin` (workerd, local DO + SQLite) plus plain unit tests. Tests cover the protocol state machine, auth (JWKS mock with locally generated ES256 keys), drift hysteresis, offline detection with a fake clock, backlog replay, rate limits and budget counters. No deploys happen from this machine.
- **DB.** `backend/db/harness/run-tests.sh` applies the migrations to a throwaway local PostgreSQL 16 with PostGIS 3.4 and pgTAP (both installed on the build machine, so nothing is skipped), runs the pgTAP suites with `pg_prove`, replays the seed on a fresh database and runs Supabase's splinter lints. The suites check RLS per role (owner, co-member, stranger, anon), the idempotency and validation of `submit_ride`, quotas, consent gates, privacy trimming, and cascades on account deletion.
- **Cross-module fixture.** Core's `CrossModuleFixtureTest` writes real core output (four simulated rides plus the two rolling profiles) to `docs/fixtures/core-payloads.v1.json`, and fails if the committed file no longer matches core's JSON shape. The DB suite `160_core_fixture` sends that file through `submit_ride`, `upsert_style_profile`, `get_group_style_cards` and `get_personal_stats`, so a field name, enum, unit or range mismatch between core and the database fails a test. After an intended core output change: `cd core && RB_UPDATE_FIXTURES=1 ./gradlew jvmTest --tests '*CrossModuleFixtureTest*'`, then re-run the DB harness.
- **App.** Jest unit tests for UI logic. Kotlin unit tests for the engine (Robolectric where needed). Field test checklist on the POCO X5 Pro (HyperOS): 3 h background ride with YouTube, screen off, battery-optimisation exemptions, and kill/restore.
- **Audit gate.** Each unit goes through research, build, test, then a self-audit of edge cases (no GNSS, tunnel, phone moved between pockets, sensor rate drop, clock jumps, reconnect storms) before it is handed off.

## 8. Feature flags

Flags resolve in this order: the remote value (Supabase `feature_flags`, readable by everyone, writable only by admin), then the compiled-in default. They are cached on the device and refreshed at app start.

| Flag | Default | Gate |
|---|---|---|
| `obd_bike_health` | **off** | Real-bike validation on the RE Guerrilla 450 |
| `crash_detection` | **off** | Validation on recorded rides plus drop tests, with a false-positive rate target below 1 per 100 h |
| `group_rides` | on | — |
| `raw_upload` | on (still needs user consent) | — |
| `style_insights` | on | — |
| `sentry` | on (still needs user consent) | — |

## 9. Roadmap

| Phase | Scope | Exit criteria |
|---|---|---|
| **1** | `/core` (JVM target): sensor model, orientation and gravity estimation, placement detection, speed/distance/elevation, kinematic + attitude lean, g-forces, jerk, corners, braking-in-corner, style metrics, fatigue drift, `.rbr` reader/writer, simulator, replay. `/backend/worker`: HTTP API, JWT, GroupRide DO with the full protocol v1, R2 presign, FCM sender. `/backend/db`: schema, RLS, `submit_ride`, tests. | All tests green locally, and contracts frozen at v1 |
| **2** | Android ride-engine (foreground service, SensorHub, recorder, core integration, live socket client), Expo app shell (auth, live dashboard, summary, history, consent, settings), GitHub Actions APK build | A 3 h pocket ride on the POCO X5 Pro is recorded without gaps, and the summary is plausible against the founder's ground truth |
| **3** | Group ride UI (live map, stop request, drift, regroup, offline), crash/SOS flow, analysis screens (style card, corners, progress, group style cards) | A group test ride with 3+ phones |
| **4** | OBD Bike Health UI, DTC explanations, trends, shareable garage report; flag turned on after real-bike validation | Verified on the Guerrilla 450 |
| Later | iOS engine (Swift + KMP iOS targets) | — |

## 10. Known risks and open questions

- **Lean in a pocket.** The rider's torso is not rigidly tied to the bike, because riders hang off or counter-lean. The primary pocket metric is therefore the kinematic lean, φ = atan(v·ω_z / g). This is the lean of the combined bike and rider centre of mass in a steady turn, and it does not depend on orientation. Attitude-based lean is used only when the phone is `MOUNTED`. The UI labels which method was used (CONTRACTS §3.3).
- **Elevation.** Many budget phones lack a barometer, and GNSS vertical error is about 1.5× horizontal. Elevation gain uses hysteresis filtering and reports low confidence without a barometer.
- **HyperOS background killing.** Onboarding has to guide the user through autostart, "no restrictions" battery mode and lock-in-recents. The engine detects a killed or restarted service (a gap in the segment) and records it in data quality.
- **R2 residency.** There is no India jurisdiction for R2. This is acceptable under DPDP, but it must be disclosed.
