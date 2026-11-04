# Ride Buddy — Project Status & Handoff

> **Single source of truth for "where are we".** Any person or Claude session picking this project up
> should read this file first, then `docs/ARCHITECTURE.md` and `docs/CONTRACTS.md`.
> Keep it updated at the end of every work session (see "How to update this file" at the bottom).

**Last updated:** 2026-11-04 — **First field test done** (2 pocket rides, Hero Passion Pro, POCO X5 Pro): recording continuous (199.5 Hz,
0 gaps, 0 restarts), replay equals the phone exactly, distance/speed/braking/lateral g agree with raw GNSS (`docs/research/field-test-1.md`).
Fixed from it: thigh pocket misdetected as MOUNTED on a vibrating single (overconfident labels), lean hidden below 22 km/h in city corners,
"Change bike" not recomputing bike lean, Passion Pro + 8 commuters added to the catalog. Core 0.3.2 / contracts v1.9.3. APK **0.2.10** published (commit e5f45cb, all five workflows green). Next:
founder re-checks (select Passion Pro, Change bike on the two rides), trip-meter distance check, a ride with a firm stop and a mounted ride.
**Working branch:** `claude/lucid-pasteur-2ybaz7` (continues `claude/eager-ride-r298wf`; repo `DeV-Parekh/Ride-Buddy`, private).
Any `claude/**` branch and `main` trigger CI.
**Founder:** GitHub `DeV-Parekh` — rides a Royal Enfield Guerrilla 450 (2026), phone POCO X5 Pro 5G (Xiaomi HyperOS), Windows 11 laptop

---

## 1. What we are building (vision in one page)

An India-first **motorcycle ride-analytics + group-ride app** that works on **any bike**, with the phone usually
in the rider's **pocket**, running in the **background** (rider can use YouTube/music).

| Feature area | What it does |
|---|---|
| Live ride | Speed, lean angle (L/R), braking/accel g, lateral g, distance, ride time, corner state — each metric with an honest **confidence** label |
| Ride summary & history | Max/avg/moving-avg speed, elevation gain, corners (entry/apex/exit speed, lean, braking-in-corner), braking & acceleration events, smoothness, consistency, fatigue |
| **Bike Riding Analysis** (replaces leaderboards) | A personal **riding-style profile / style card** per rider ("Smooth Cruiser", "Late Hard Braker"…), personal insights & coaching, progress **vs your own past rides only**. Group rides show each rider's style card side by side ("smoothest braking", "most consistent corners") — **never rankings, never speed glorification** |
| Group rides | Live map of all riders (1 Hz), "request stop" alerts to everyone, alert when a rider drifts beyond a threshold distance, offline/last-seen, regroup points, shared group analysis, voice alerts |
| Safety | Crash detection + SOS to group & emergency contacts |
| **Bike Health** (OBD-II) | Via a BLE OBD adapter + brand cable: RPM, gear (computed), coolant & intake air temp, throttle, load, MAP/MAF, O2, fuel trims, battery voltage, fault codes in plain language, health trends, **shareable garage report**. Built now, **feature-flagged off** until tested on the founder's Guerrilla 450 |
| Trip planning | Planned routes and stops (later) |

**Business direction (from research, see `reports/`):** positioning "the ride coach in your pocket, for any bike,
with your crew built in". Safety free; Pro tier for analysis/coaching. Later: own hardware (Ride Buddy Plug OBD
dongle with per-brand cables + deep sleep; Ride Buddy Box with IMU + 10–25 Hz GNSS; handlebar SOS/stop button;
mechanic edition), B2B (rental/tour fleets, delivery fleets, insurers, OEMs).

## 2. Founder decisions & preferences (do not re-litigate)

1. **Quality first.** Use the best technology; never downgrade the architecture to fit a free tier — instead find
   a provider whose free tier fits the best design, or state the paid cost clearly.
2. **Research → build → test → audit → fix for every small step.** Each piece is researched first (best method, with
   sources), then built with tests, then adversarially audited, then fixed and re-tested.
3. **No leaderboards / no speed rankings.** Call it "Bike Riding Analysis".
4. **Pocket is the default placement**; mounted is optional. Metrics must work in a pocket with honest confidence.
5. **Any bike in India** for phone analytics; OBD for bikes with ECUs (OBD-II mandatory on new Indian two-wheelers
   since 1 Apr 2023; brand-specific connectors).
6. **No GPS logger purchase** (no RaceBox). Accuracy is established by research-backed algorithms, simulated rides
   with ground truth, debug raw recordings from real rides, two-phone comparisons and physics cross-checks.
7. **Distribution for v1:** APK shared directly to 10–15 rider friends (no Play Store yet). Android first; iOS later.
8. **Engine data (OBD):** code built now, real-bike testing later (not in the first test version).
9. All dashboards/analysis live **inside the app**; a web dashboard is only an optional extra later.
10. App name "Ride Buddy", Android application id `com.ridebuddy.app` (changeable).

## 3. Architecture (summary — details in `docs/ARCHITECTURE.md`)

| Layer | Technology | Where |
|---|---|---|
| App UI | React Native + Expo (New Architecture), TypeScript | `/app` |
| Recording engine | Native Kotlin foreground service (location + connectedDevice), GNSS 1 Hz + IMU up to 200 Hz, BLE OBD client — local Expo Module | `/app/modules/ride-engine` |
| Ride maths | Kotlin Multiplatform library (commonMain pure Kotlin; jvm target now, iOS targets later) | `/core` |
| Live group rides | Cloudflare Workers + SQLite Durable Objects (one per group ride), Hibernatable WebSockets, server-side alert logic, R2 presign, FCM push | `/backend/worker` |
| Database | Supabase Postgres + PostGIS (Mumbai), RLS, Supabase Auth (Google sign-in, ES256 JWT verified by Worker via JWKS) | `/backend/db` |
| Raw ride files | `.rbr` v1 (delta + zig-zag varint + DEFLATE) uploaded to Cloudflare R2 | contract in `docs/CONTRACTS.md` §6 |
| Push / Maps / CI / crash reports | FCM HTTP v1 / Google Maps SDK / GitHub Actions / Sentry | — |

Why not Supabase Realtime: it bills every received message (15 riders at 1 Hz ≈ 3.2 M messages per 4 h ride vs 2 M/month free).
Durable Objects bill incoming WS messages 20:1 and outgoing free → ~10.8 k requests per 15-rider 4 h ride (free: 100 k/day).
These technologies are also the right choice at full budget — scaling means upgrading plans, not rebuilding
(see the conversation summary in `reports/` and ARCHITECTURE §4).

## 4. Status by phase

| Phase | Scope | Status |
|---|---|---|
| 0 | Market, competitor, monetization & tech research | ✅ Done — `reports/Ride Buddy market and tech analysis.md`, notes in `research_notes/` |
| **1** | `/core` engine, `/backend/worker`, `/backend/db`, architecture + contracts | ✅ Done (all tests green locally; nothing deployed) — see §5 |
| 2 | Android ride-engine + Expo app shell + GitHub Actions APK build | 🔄 Built, audited and fixed, on-device features added; phone test not done — see §5b |
| 3 | Group ride UI, crash/SOS flow, analysis screens (style card, corners, progress, group style cards) | ⏳ |
| 4 | OBD Bike Health UI, DTC explanations, trends, garage report; enable flag after real-bike validation | ⏳ |
| Later | iOS engine (Swift + KMP iOS targets), trip planning, Pro tier, hardware | ⏳ |

Exit criteria per phase are in ARCHITECTURE §9.

## 5. Phase 1 detail — what is done

| Module | State | Tests | Notes |
|---|---|---|---|
| `docs/ARCHITECTURE.md`, `docs/CONTRACTS.md` | ✅ Done | — | Contracts v1: units/frames, sensor inputs, MeasuredValue + confidence rules, LiveMetrics, RideSummary, Corner, RidingStyleProfile, group style cards (no rankings), `.rbr` file format, live WebSocket protocol v1, Worker HTTP API, auth, DB entities, feature flags |
| `docs/research/*.md` | ✅ Done | — | One research note per module with sources (core algorithms, worker/DO practices, db/RLS/DPDP) |
| `/backend/worker` | ✅ Built, audited, fixed | `npm run check`: 160 unit + 98 workerd tests | Audit: 14 findings, all fixed with regression tests. Notable: drift-alert flip-flop redesigned (main group = largest non-drifted component, frozen timers), consent/age gate on create/join, DPDP erasure redaction of live event logs, archives exclude positions |
| `/backend/db` | ✅ Built, audited, fixed | `backend/db/harness/run-tests.sh`: 373 pgTAP tests in 14 files | 8 migrations. Audit: 15 findings fixed. Notable: invite-only sign-up allowlist, per-rider daily quotas & storage caps (free-tier protection), strict validation of style-card payloads, RLS on all tables, DPDP consent + erasure |
| `/core` | ✅ Built, audited, fixed | `cd core && ./gradlew check`: 147 tests in 38 classes | Includes RideProcessor (live), RideAnalyzer (post-ride), ESKF attitude, forward-axis & placement detection, kinematic lean φ = atan(v·ω/g) + mounted attitude lean, speed filter, corners, braking patterns, fatigue, style profile & insights, crash detector, route simplifier, `.rbr` writer/reader/replay, deterministic ride simulator. Audit fixes: pocket corner-lean bias, crash countdown cancel on resumed riding, NaN GNSS sanitising, pause accounting, future-timestamp rejection, confidence caps, `.rbr` reader allocation bounds, fatigue significance. All accuracy figures are from simulation |
| Integration check | ✅ Done | Core `CrossModuleFixtureTest` + DB `160_core_fixture` | Real core output (`docs/fixtures/core-payloads.v1.json`: pocket, mounted, no-corner and no-GNSS rides + rolling profiles) passes `submit_ride`, `upsert_style_profile`, group cards, personal stats. Fixed: Worker now checks `raw_upload` consent before presigning; style-card `leanP95Rad` bound aligned to π/2; stale ARCHITECTURE budget/testing text; CONTRACTS v1.6 |
| CI workflows | ✅ Built 2026-10-12 (Phase 2) | actionlint + zizmor clean | See §5b |
| `/app` | 🔄 Phase 2 | `npm run check` green | See §5b |

## 5b. ▶️ RESUME HERE — Phase 2 state (2026-10-12)

### What happened
- 2026-10-05: Phase 2 paused mid-build (credits). **Lost code:** `app/.gitignore` had an unanchored `android/` rule that also matched
  `app/modules/ride-engine/android/`, so the engine's Kotlin sources were never committed and were lost with that container.
- 2026-10-12 (new Claude account/session): ignore rule anchored (`/android/`, `/ios/`), the whole engine **rebuilt** from the plan, research
  and the surviving tests/TS/plugin; app lint fixed; CI, signing key and docs built. Details: `docs/research/engine.md` §12.4.

### Status

| Step | Status | Evidence (commands run in the cloud session) |
|---|---|---|
| Phase 2 plan + research | ✅ | `docs/PHASE2_PLAN.md`, `docs/research/{phase2-architect,engine,app,ci}.md` |
| Core | ✅ | `cd core && ./gradlew check` → 153 tests, 0 failures |
| Engine (`app/modules/ride-engine`) | ✅ built, ⏳ not audited | `gradle -p app/modules/ride-engine/verify check` → 31 JUnit tests pass (simulated 35-min ride with rollover and a killed + recovered ride both **equal their replay**; logic, session, OBD transcripts); Android code typechecks against API 35, Expo module against stubs, no warnings; API-29 report reviewed. TS wrapper/schemas/plugin tests pass in Jest |
| App (`app/`) | ✅ checks green, ⏳ not audited | `npm run typecheck`, `npm run lint`, `npx jest --ci` → 15 suites, 126 tests pass. A real `npx expo prebuild` applies the engine plugin (core repo, `:engine` guard, largeHeap) and the signing plugin; autolinking finds `:ride-engine` |
| CI | ✅ all six workflows green on GitHub | `.github/workflows/{core,engine,worker,db,app-js,android}.yml`; actionlint + zizmor clean. Internal test key in `app/credentials/` (TEST-ONLY), `app/plugins/withInternalSigning.js` (+ Jest). Docs: `docs/BUILD.md`, `docs/INSTALL_ANDROID.md` |
| Gradle Android build, APK | ✅ green on GitHub Actions (run 38233464088) | `:ride-engine:testReleaseUnitTest` passes in the real AGP build; release APK signed with the internal key (apksigner SHA-256 checked), `com.ridebuddy.app` versionCode 103, **111 MB** (arm64-v8a + armeabi-v7a), build job ≈ 39 min. Published as `internal-latest` → `RideBuddy-internal.apk` |
| CI findings fixed | ✅ | (1) **Pause crashed below Android 15**: core bound `ArrayList.addLast` to the JDK 21 API → core and engine now compile with `-Xjdk-release=17`. (2) Runner **out of disk** in the native build → free-disk step, no local build cache |
| Audit + fix (engine, app) | ✅ 2026-11-03 | Engine: 20 findings (2 H, 8 M), 8 fixed incl. locale-dependent segment names (recovery saw an empty ride on Marathi/Bengali/Arabic phones) and uncaught exceptions killing `:engine` mid-ride; E8–E10 deferred to field data (`docs/research/audit-engine.md`). App: 16 findings, 8 fixed incl. no error boundaries, Garage re-rendering every tick under the live screen (25 → 5 renders per 5 s), needle easing pulsing at 5 Hz, stop waiting for the profile recompute (`docs/research/audit-app.md`). CI audit not done |
| On-device features (2026-11-03) | ✅ built, ⏳ phone | Research `docs/research/features.md`. Core 0.3.1 / contracts v1.9.2: `summary.light`, `summary.climbs`, local corner traces, `compareSameRoad` (0 false changes over 160 simulated seed pairs; a 10 % slower corner detected), braking-peak and mount-reference sd made honest. App: fuel log + km/l with ±, odometer calibration, maintenance + document reminders (expo-notifications), journal (notes/tags/photos) + privacy-trimmed share card, day/night + climbs cards, Skia corner replay + g-g plot, same-road screen (`matched_runs` off). Migrations 2 and 3. Commands: `cd core && ./gradlew check` → 189 tests, 0 failures; `gradle -p app/modules/ride-engine/verify check` (with the core-repo init script) → 40 tests pass; `cd app && npm run typecheck && npm run lint && npx jest --ci` → 30 suites, 271 tests pass; `backend/db/harness/run-tests.sh` → 373 tests pass |
| On a phone | ⏳ Not started | Field protocol PHASE2_PLAN §5.2 |
| Accuracy of every displayed number | ✅ audited and fixed, ⏳ field check | Audits: `docs/research/audit-displayed-numbers.md` (app: H1–H4, M1–M14, most L fixed), `docs/research/audit-core-accuracy.md` (core: H1–H6, M2, M3, M8 fixed, each with a failing-then-passing scenario test in `core/src/commonTest/.../scenario/AdverseConditionsTest.kt`). Deferred and documented there: M4 urban-canyon Doppler bias, M5 cross-check windows, M6 placement cap on speed/distance (contract wording), M7 cornering smoothness speed-normalisation (UI keeps "early estimate" wording), M9 jacket-pocket jerk noise, M10 untested adverse inputs. Commands: `cd core && ./gradlew jvmTest` → 164 tests, 0 failures; `gradle -p app/modules/ride-engine/verify check` → 32 tests, 0 failures; `cd app && npm run typecheck && npm run lint && npx jest` → 19 suites, 167 tests pass |
| Bike (chassis) lean | ✅ core + contract v1.8 + engine + app, ⏳ field check | Research `docs/research/bike-lean.md`: φ_bike = φ_eff + tyre-width correction, k from the bike's stock tyres (catalog of 62 bikes with sizes) and class CoM height; MEASURED on a rigid mount, ESTIMATED (≤ medium, with ±) otherwise. The app leads with bike lean (live dial, summary, corners, analysis), shows effective lean beside it, and falls back to effective lean for older results. Lean records stay ranked by effective lean (comparable across bikes). Tests: `core/.../scenario/BikeLeanTest.kt`, engine `bikeGeometryRoundTripsAndIsLenient`, app `analysis.test.ts`/`bikeCatalog.test.ts`/`rideService.test.ts`. **Before any public launch: patent freedom-to-operate check** on the estimated-bike-lean method |
| UI redesign | ✅ Built (round 5) and in APK **0.2.6** (`internal-latest` → `RideBuddy-internal.apk`, commit 46c6e0b, CI run 38263511226 green, 40m50s), ⏳ not seen on a phone | `docs/design/README.md`. Rider-selectable themes (Settings → Theme, 5 themes, instant, persisted) and Titillium Web + Michroma fonts are in `app/`; `npm run typecheck`, `npm run lint`, `npx jest --ci` → 16 suites, 143 tests pass; `npx expo prebuild` embeds both fonts. Screens rebuilt: Garage/Journal/Atlas/Rider tabs, TFT riding screen with phase strip, ride-complete reveal, rolling drums, Atlas fog; `npm run typecheck`, `npm run lint`, `npx jest --ci` → 18 suites, 150 tests pass. Details: `docs/design/README.md` |

### To resume (any Claude session/account)
1. Read `CLAUDE.md`, this file, `docs/PHASE2_PLAN.md`, `docs/BUILD.md`.
2. Check the GitHub Actions runs of the newest commit (`gh run list -R DeV-Parekh/Ride-Buddy` works in the session; job logs via the GitHub
   MCP `get_job_logs`, or `gh api …/check-runs/<job>/annotations` when a runner died). Keep `android.yml` green.
3. Engine/app audit done (2026-11-03); CI audit still open. Deferred items: audit-engine E8–E10, audit-app P7–P9/U1/U2/U4.
4. Founder installs the APK and follows `docs/FIELD_TEST.md` (F0 self-check, F1 pocket ride); developer replays the bundles, checks `sensor_health` lines, distance vs trip meter, braking/lean vs physics, Hermes stop-path and same-road timings.
5. UI redesign is built: founder installs the new APK and reports what feels off (layout on the POCO X5 Pro, animation feel, theme colours).
6. **Lean field check** (needs a second phone or a known roundabout): ride the same roundabout at a steady speed with one phone mounted
   (MEASURED bike lean) and one in a pocket (ESTIMATED); the pocket value should sit inside its ±. Share both debug bundles.
7. Deferred accuracy items (M4–M10 in `docs/research/audit-core-accuracy.md`) after field data.
8. Update this file (§4, §5, §5b, §6, §10) and commit.

Cloud-session notes: Maven Central sometimes answers HTTP 429 to this environment's IP; a container-only Gradle init script
(`~/.gradle/init.d/`) that prefers Google's Maven Central mirror (`maven-central.storage-download.googleapis.com/maven2/`) fixes it. System
Gradle 8.14 is at `/opt/gradle`.

## 6. Next steps (in order)

1. Phase 1 is done. Open items carried into later phases: Worker re-check of `group_ride_eligibility` on WebSocket connect (consent withdrawn mid-ride); a `group_rides` column for `offlineAlertAfterS`; core calibration of provisional constants on recorded rides.
2. **Phase 2:**
   - GitHub Actions: core tests, worker tests, db tests, Android APK build (Expo prebuild + Gradle; fixed internal-test signing key so updates install over each other); APK as a downloadable artifact / release.
   - Android `ride-engine` Expo Module (Kotlin): foreground service, SensorHub (GNSS + IMU 200 Hz), `.rbr` recorder, `/core` integration, live metrics to JS, HyperOS/MIUI battery-killer onboarding, debug raw-recording export.
   - Expo app shell: onboarding & permissions & consent, Google sign-in, live ride dashboard, ride summary + Bike Riding Analysis, history, settings.
   - Test on the founder's POCO X5 Pro: 3 h pocket ride without gaps.
3. Phase 3, 4 as in §4.

## 7. What the founder needs to provide (and when)

| When | Item | How (never paste secrets into chat) |
|---|---|---|
| Phase 2 | Google Maps API key | Google Cloud project → Maps SDK for Android → key restricted to `com.ridebuddy.app` + signing SHA-1 → GitHub repo secret `GOOGLE_MAPS_API_KEY` |
| Phase 2 (optional) | Allow `dl.google.com` in the Claude cloud environment's network settings | Lets Android builds/compiles run inside the Claude session; otherwise builds run on GitHub Actions |
| Phase 3 | Cloudflare account + API token | GitHub secret `CLOUDFLARE_API_TOKEN` (+ account id) |
| Phase 3 | Supabase project (Mumbai) | GitHub secrets for project ref / DB password / access token |
| Phase 3 | Firebase project (FCM) | `google-services.json` via GitHub secret; service account for Worker as Cloudflare secret |
| Ongoing | Test rides + debug recordings from the Guerrilla 450 | Export from app, share with the developer |
| Before public launch | Patent freedom-to-operate check for estimated bike lean (and lean features generally) | Patent attorney; nothing needed for the internal test APK |

## 8. Environment notes (Claude cloud session)

- JDK 21, Gradle 8.14.3 (`/opt/gradle`), Node 22 + pnpm, PostgreSQL 16 binaries in `/usr/lib/postgresql/16/bin`.
- Reachable: Maven Central, Google Maven, Gradle Plugin Portal, npm. **Blocked:** `dl.google.com` (no Android SDK),
  `api.cloudflare.com`, `supabase.com`, `api.expo.dev` → no deploys from the session; deploys go through GitHub Actions with repo secrets.
- Containers can restart: commit and push work-in-progress often.
- GitHub Actions on this private repo: 2,000 free minutes/month.

## 9. How work is organised (so another Claude account can continue)

- The coordinating session plans each phase, then runs sub-agents per module with the loop
  **research → build (+tests) → adversarial audit → fix (+regression tests) → integration check**, then commits.
- Ownership rule: each module's agent edits only its own directory and its `docs/research/<module>.md`.
  Contract changes go into `docs/CONTRACTS.md` (versioned, changelog) and must be reported.
- Never fabricate test results; report the exact commands and real outcomes.
- Test commands:
  - Core: `cd core && ./gradlew check`
  - Worker: `cd backend/worker && pnpm install && pnpm test`
  - DB: `backend/db/harness/run-tests.sh`

## 10. Change log

| Date | Change |
|---|---|
| 2026-11-04 | Built behind flags: braking practice drills (core `BrakingDrill`, ECE R78 mean fully developed decel, 40 km/h cap), break reminder (time rule) + background voice prompts (engine TTS, duck/notification fallback), crash alarm + solo SOS by SMS (30 s countdown, full-screen alarm, consent (d), `crash_detection` off), OBD Bike Health screens (BLE pairing, live PIDs, gear learnt per bike, 3,705 generic DTC texts CC0, trends; `obd_bike_health` off). Contracts v1.11–v1.12. Core 205, engine 65, app 317, DB 373 tests green. APK 0.2.11 published (d701e29). Founder creating Supabase/Firebase/Cloudflare accounts for Phase 3. |
| 2026-11-04 | Field test 1 analysed (`docs/research/field-test-1.md`). Core 0.3.2: rigidity-based mount detection (vibration no longer votes), declaration kept through pocketing, steady-straight orientation references, lean from 3 m/s with roll-acceleration and steering sd terms, corner lean judged at its measured speed. Change bike re-analyses with the new tyres. Catalog +9 bikes. Core 197, engine 42, app 276, DB 373 tests green. |
| 2026-11-03 | Feature research; engine + app adversarial audits with fixes; on-device features (fuel/mileage, reminders, journal/share, day-night, climbs, corner replay + g-g, same road); core 0.3.1 honesty fixes (early-ride braking peaks, mount reference sd). All local suites green (core 189, engine 40, app 271, DB 373). `docs/FIELD_TEST.md` for the morning ride. APK 0.2.9 published (CI run 41724233743 green). |
| 2026-10-05 | Research report, architecture & contracts, Phase 1 modules built and audited (worker, db done; core finishing). This status file created. |
| 2026-10-05 | Core audit fixes finished. Integration review: cross-module fixture (core → DB RPCs), Worker raw-upload consent gate, contracts v1.6, ARCHITECTURE budget/testing refreshed. Phase 1 done. |
| 2026-10-05 | Phase 2 started: plan + research done, engine ~80 % and app ~60 % built, CI not started. **Paused** (credits). Core tests re-verified green at pause. See §5b. |
| 2026-10-12 | Founder: "every number we show must be reliable and correct". Audited every displayed number (app and core) and fixed all high findings with reproducing tests (GNSS gaps, bad first fix, stop-and-go, GNSS-only elevation, phone under-reading hard braking, lean from a bag, records and totals never a confident 0). Added bike (chassis) lean end to end (contracts v1.8, core 0.2.0, engine `StartRideOptions.bike`, tyre data for all 62 catalog bikes). Core 164, engine 32, app 167 tests green. Published as **APK 0.2.8** (versionCode 108, commit cf3c80a, CI run 38292965884 green in 39m43s; core/db/engine/app-js workflows green). |
| 2026-10-12 | First APK: all six workflows green; fixed a pause crash on Android < 15 (JDK 21 API in core) and runner disk exhaustion. `internal-latest` 0.2.3 published (111 MB, ≈ 39 min build ≈ 40 of the 2,000 free minutes/month). |
| 2026-10-12 | APK 0.2.7: the idle lean dial now says why (lean is speed × turn rate, shown from 15 km/h with GPS; phone tilt is never used). Founder asked for real bike lean: proposal (bike lean as hero, ≈ in pocket via tyre-width correction, core + CONTRACTS change, feature-flagged, patent FTO before public launch) awaits the founder's go-ahead. |
| 2026-10-12 | APK 0.2.6 published with the round-5 redesign and rider-selectable themes (all workflows green). |
| 2026-10-12 | Screens rebuilt to round 5: Garage/Journal/Atlas/Rider, TFT riding dial + phase strip, ride-complete reveal, odometer drums, Atlas fog of war, theme pick in onboarding and on Rider; reduce-motion respected. 150 Jest tests green. |
| 2026-10-12 | Round 5 approved. Rider-selectable app themes (Ignition, Redline, Nitro, Monsoon, Ladakh Day) with a Settings → Theme picker, contrast-tested; fonts switched to Titillium Web + Michroma. |
| 2026-10-12 | UI redesign rounds 1–5 (`docs/design/`): Mechanical fonts chosen, fixed-cell layout rule, expert-led structure (Garage/Journal/Atlas/Rider), round 5 prototype with five themes and energetic motion. Awaiting founder approval before app implementation. |
| 2026-10-12 | Resumed on `claude/lucid-pasteur-2ybaz7`. Found the engine Kotlin sources were never committed (gitignore) → rule fixed, engine rebuilt and tested (31 JVM tests, Android/Expo typecheck). App lint fixed (126 Jest tests green). CI workflows, internal signing key + plugin, BUILD/INSTALL docs added and pushed. |

---

### How to update this file
At the end of every work session: update "Last updated", the phase table (§4), module table (§5), next steps (§6),
anything new the founder must provide (§7), and add a change-log line (§10). Commit it with the work.
