# Ride Buddy — Project Status & Handoff

> **Single source of truth for "where are we".** Any person or Claude session picking this project up
> should read this file first, then `docs/ARCHITECTURE.md` and `docs/CONTRACTS.md`.
> Keep it updated at the end of every work session (see "How to update this file" at the bottom).

**Last updated:** 2026-10-05 — Phase 1 complete. **Phase 2 PAUSED mid-build** (founder's free credits ran out) — see §5b "Resume here"
**Working branch:** `claude/eager-ride-r298wf` (repo `DeV-Parekh/Ride-Buddy`, private)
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
| 2 | Android ride-engine + Expo app shell + GitHub Actions APK build | ⏸️ **Paused mid-build** — see §5b |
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
| CI workflows | ⏸️ Phase 2 — researched, not built | — | Research done (`docs/research/ci.md`); `.github/workflows/` still only a README |
| `/app` | ⏸️ Phase 2 — partially built | — | See §5b |

## 5b. ⏸️ RESUME HERE — Phase 2 state when paused (2026-10-05)

Phase 2 was stopped on purpose (credits running out). All files written so far are committed on branch
`claude/eager-ride-r298wf`. **Nothing in Phase 2 has been audited, CI-built or run on a phone yet.**
`cd core && ./gradlew check` was re-run at pause time: **passes** (core additions from Phase 2 are tested).

Phase 2 process per workstream: plan → research → build → audit → fix → CI integration (push, run GitHub Actions, iterate until APK is green).

| Step | Status | Output |
|---|---|---|
| Phase 2 plan | ✅ Done | `docs/PHASE2_PLAN.md` (engine ⇄ JS API contract, app structure, SQLite model, design rules, CI plan, field-test protocol), `docs/research/phase2-architect.md` |
| Research: engine / app / CI | ✅ Done | `docs/research/engine.md`, `docs/research/app.md`, `docs/research/ci.md` |
| Core additions for Android | ✅ Done | Publishable jar (JVM 17), streaming `RbrReplay.restore`, `WireJson` + tests, CONTRACTS v1.7 |
| **Build: engine** (`app/modules/ride-engine`) | 🔄 ~80 % | ✅ pure-Kotlin logic + OBD protocol layer + JVM tests; ✅ Android code (foreground service, sensors, session, IPC, power/battery helpers, export, BLE, Expo module); ✅ `verify/` Gradle project (compiles pure code, typechecks Android code against Robolectric android-all). 🔄 **In progress:** TypeScript API, zod contract schemas, wrapper, JS mock, config plugin + JS tests. ⏳ **Not started:** docs (engine README, PHASE2_PLAN amendments) + final check run |
| **Build: app** (`app/`) | 🔄 ~60 % | ✅ config (`app.config.ts`, package.json, TS/ESLint/Jest) + design system + formatters; ✅ data layer (SQLite + migrations, repositories, settings, flags, consent); ✅ engine bridge, live store, service seams. 🔄 **In progress:** screens (onboarding, home, live ride, summary, Bike Riding Analysis, history, progress, settings) — partially written in `app/src`. ⏳ **Not started:** typecheck/lint/jest pass + app README |
| **Build: CI** | ⏳ Not started | Needs `ci.yml`, `android-apk.yml`, internal-test keystore in `app/credentials/`, `docs/BUILD.md` (spec in PHASE2_PLAN + research/ci.md) |
| Audit + fix (engine, app, CI) | ⏳ Not started | — |
| CI integration (APK green on GitHub Actions) | ⏳ Not started | — |

**To resume (any Claude session/account):**
1. Read `CLAUDE.md`, this file, `docs/PHASE2_PLAN.md`, and `docs/research/{engine,app,ci}.md`.
2. Engine: finish the TS API / zod schemas / mock / config plugin + JS tests, then docs; run the `verify/` project and JVM tests.
3. App: review existing screens in `app/src`, finish the remaining ones, then `npm install && npm run typecheck && npm run lint && npm test` in `app/` until green.
4. CI: build the workflows + keystore + `docs/BUILD.md` per PHASE2_PLAN.
5. Adversarial audit of engine, app and CI → fix → regression tests.
6. Push, watch GitHub Actions, fix until the APK job is green; publish the APK as a GitHub pre-release.
7. Update this file (§4, §5, §5b, §6, §10) and commit.

The coordinating session used a multi-agent workflow (one agent per step above, same prompts as described in §9).
Re-running it is optional — the steps can also be done one at a time in a normal session.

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
| 2026-10-05 | Research report, architecture & contracts, Phase 1 modules built and audited (worker, db done; core finishing). This status file created. |
| 2026-10-05 | Core audit fixes finished. Integration review: cross-module fixture (core → DB RPCs), Worker raw-upload consent gate, contracts v1.6, ARCHITECTURE budget/testing refreshed. Phase 1 done. |
| 2026-10-05 | Phase 2 started: plan + research done, engine ~80 % and app ~60 % built, CI not started. **Paused** (credits). Core tests re-verified green at pause. See §5b. |

---

### How to update this file
At the end of every work session: update "Last updated", the phase table (§4), module table (§5), next steps (§6),
anything new the founder must provide (§7), and add a change-log line (§10). Commit it with the work.
