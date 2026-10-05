# Ride Buddy

Ride Buddy is an India-first motorcycle ride-analytics and group-ride app. It is built for Android first, with iOS to follow.

The app uses only the phone's sensors, so it works on any bike. That holds whether the phone is mounted or in a pocket. It records in the background for hours.

Every rider gets a personal **riding-style analysis**: smoothness, cornering, braking timing, consistency and fatigue, measured against their own history. Every metric carries an honest confidence level. There are no leaderboards and no speed rankings.

Group rides share a live map at 1 Hz. They also support stop requests, drift-from-group alerts, regroup points and SOS. Bike Health over an OBD-II BLE adapter is planned. It is built behind a feature flag that stays off until it has been tested on a real bike.

## Layout

| Path | What |
|---|---|
| `docs/ARCHITECTURE.md` | System design, data flow, budgets, privacy, testing, roadmap |
| `docs/CONTRACTS.md` | Shared contracts: units, schemas, raw file format, live protocol, HTTP API, DB entities |
| `docs/research/` | Research notes with sources |
| `docs/fixtures/` | Real core output (`core-payloads.v1.json`) shared by the core and DB tests |
| `core/` | Kotlin Multiplatform ride-dynamics library (pure-Kotlin commonMain) |
| `app/` | React Native + Expo app |
| `app/modules/ride-engine/` | Native Android recording engine (Kotlin foreground service), as a local Expo Module |
| `backend/worker/` | Cloudflare Worker + GroupRide Durable Object (TypeScript) |
| `backend/db/` | Supabase Postgres + PostGIS migrations, RLS and SQL tests |
| `.github/workflows/` | CI (tests, APK build) |

## Status

Phase 1 (core maths, live group-ride backend, database) is built, audited, fixed and integration-checked (2026-10-05). The contracts are at v1.6 (`docs/CONTRACTS.md` §13). Nothing has been deployed or run on a phone yet; Phase 2 (Android engine, app shell, CI) is next. See the roadmap in `docs/ARCHITECTURE.md` §9 and the handoff in `docs/PROJECT_STATUS.md`.

| Module | Tests (last full run, 2026-10-05) | Command |
|---|---|---|
| `core/` | 147 tests in 38 classes, all passing | `cd core && ./gradlew check` |
| `backend/worker/` | typecheck and lint clean; 160 unit + 98 workerd tests, all passing | `cd backend/worker && npm run check` |
| `backend/db/` | 373 pgTAP tests in 14 files, all passing on PostgreSQL 16.14 + PostGIS 3.4.2; seed and splinter lints pass | `backend/db/harness/run-tests.sh` |
| Cross-module | Real core output (`docs/fixtures/core-payloads.v1.json`) is shape-checked by core and replayed through `submit_ride`, `upsert_style_profile`, group style cards and personal stats by the DB suite `160_core_fixture` | part of the core and DB runs |

Every accuracy figure so far comes from simulated rides, not real ones. The first real-ride check is the Phase 2 exit test on the founder's POCO X5 Pro.
