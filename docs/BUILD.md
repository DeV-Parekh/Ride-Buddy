# Building Ride Buddy

## What CI runs (`.github/workflows/`)

| Workflow | Runs when these change (push to `main`/`claude/**`, PRs to `main`) | What |
|---|---|---|
| `core.yml` | `core/**`, `docs/fixtures/**` | `cd core && ./gradlew check` |
| `engine.yml` | `core/**`, `app/modules/ride-engine/{android,verify}/**` | core jar → `gradle -p app/modules/ride-engine/verify check` (engine JUnit tests, Android API 35 + Expo typecheck) and the API 29 report |
| `worker.yml` | `backend/worker/**` | `pnpm install --frozen-lockfile && pnpm run check` |
| `db.yml` | `backend/db/**`, `docs/fixtures/**` | `backend/db/harness/run-tests.sh` on PostgreSQL 16 and 17 |
| `app-js.yml` | `app/**` (not `*.md`) | `npm ci`, `npm run typecheck`, `npm run lint`, `npm test -- --ci` |
| `android.yml` | `app/**`, `core/**` (push only) | release APK → `internal-latest` pre-release (below) |

All workflows can also be started by hand (**Actions → workflow → Run workflow**) once they are on the default branch (`main`).
Put `[skip ci]` in a commit message to skip CI for a push (saves the 2,000 free minutes/month of a private repo; an APK build is ≈ 20 min).

## The APK build (`android.yml`)

1. JDK 17 (app) + 21 (core), Node 22, Gradle cache (basic provider, written on `main` and `claude/**`).
2. `cd core && ./gradlew publishAllPublicationsToEngineLocalRepository` → `core/build/engine-repo` (the engine depends on this jar).
3. `cd app && npm ci`; the NDK version React Native pins and CMake 3.22.1 are installed with `sdkmanager`.
4. `npx expo prebuild --platform android --clean --no-install` with `RB_VERSION_CODE = 100 + run number`, `RB_VERSION_NAME = 0.2.<run>`,
   `RB_BUILD_SHA`, `RB_CHANNEL=internal`, and the optional secrets `GOOGLE_MAPS_API_KEY` / `SENTRY_DSN` (empty = off).
   The config plugins `modules/ride-engine/plugin` (permissions, core repository, `:engine` process guard) and `plugins/withInternalSigning`
   (release signing) must both have run, or the job fails.
5. `./gradlew :ride-engine:testReleaseUnitTest` (fails if autolinking did not create `:ride-engine`).
6. `./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a`.
7. `apksigner`: the certificate SHA-256 must equal `app/credentials/internal-test.sha256`; `aapt2`: package `com.ridebuddy.app` and the versionCode.
8. Artifact (1 day) → release job: `internal-latest` pre-release gets `RideBuddy-internal.apk` (fixed name) and `RideBuddy-0.2.N-<sha7>.apk`
   (the last 5 kept). The release job refuses a versionCode lower than the published one.

## Building locally (developer machine with the Android SDK)

```sh
cd core && ./gradlew publishAllPublicationsToEngineLocalRepository && cd ..
cd app && npm ci
npx expo prebuild --platform android --clean --no-install
cd android && ./gradlew :app:assembleRelease          # signed with app/credentials (test key)
```

`npx expo run:android` builds and installs a debug build on a connected phone.

## Checks without an Android SDK (this is what Claude cloud sessions can run)

```sh
cd core && ./gradlew check
cd core && ./gradlew publishAllPublicationsToEngineLocalRepository && cd .. && gradle -p app/modules/ride-engine/verify check   # Gradle 8.14
cd app && npm run check
cd backend/worker && pnpm install && pnpm run check
backend/db/harness/run-tests.sh
```

## Secrets (all optional; never paste them in chat)

| Secret | Effect |
|---|---|
| `GOOGLE_MAPS_API_KEY` | Google map on the ride screens (else a drawn route sketch). Restrict it to Android apps, package `com.ridebuddy.app`, SHA-1 in `app/credentials/internal-test.sha1`, API "Maps SDK for Android" |
| `SENTRY_DSN` | crash reports (only after the rider opts in) |

Set them under **GitHub → Settings → Secrets and variables → Actions**.
