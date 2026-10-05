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
| `core/` | Kotlin Multiplatform ride-dynamics library (pure-Kotlin commonMain) |
| `app/` | React Native + Expo app |
| `app/modules/ride-engine/` | Native Android recording engine (Kotlin foreground service), as a local Expo Module |
| `backend/worker/` | Cloudflare Worker + GroupRide Durable Object (TypeScript) |
| `backend/db/` | Supabase Postgres + PostGIS migrations, RLS and SQL tests |
| `.github/workflows/` | CI (tests, APK build) |

## Status

Phase 1 (core maths, live group-ride backend, database) is in progress. The contracts are at v1. See the roadmap in `docs/ARCHITECTURE.md` §9.
