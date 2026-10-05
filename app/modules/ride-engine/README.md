# ride-engine

Local Expo module: the Android ride recorder (PHASE2_PLAN §1, research in `docs/research/engine.md`).

- **Kotlin** (`android/`): a `location` foreground service in its own `:engine` process (`service/RideRecordingService`), sensors
  (`sensors/SensorHub`: GPS_PROVIDER 1 Hz, accel + gyro 200 Hz with 200 ms batching, game rotation, barometer), the ride session that feeds
  core's `RideProcessor` with the samples exactly as the `.rbr` stores them (`session/RideSession`), crash-safe segments + journal
  (`record/`), recovery by streaming replay (`session/RideRecovery`), warnings and gap/kill detection (`logic/`), battery-optimisation
  helpers (`power/`), debug export via the share sheet (`export/`), the OBD layer behind `obd_bike_health` (`obd/`, `obd/ble/`), and the Expo
  module (`RideEngineModule.kt`, a thin client over Messenger IPC in `ipc/`). Framework APIs only (no AndroidX).
- **TypeScript** (`src/`): the API types (`RideEngine.types.ts`), zod schemas of the core payloads (`contracts/`), the wrapper
  (`createRideEngine.ts`, exported instance `RideEngine`) and a fake native module + samples for tests (`mock/`).
- **Config plugin** (`plugin/index.js`): largeHeap, allowBackup=false, permissions, the core Maven repository in the root build.gradle,
  and the `:engine` process guard in MainApplication.

## Build prerequisite

The module depends on core as a prebuilt JVM 17 jar:

```sh
cd core && ./gradlew publishAllPublicationsToEngineLocalRepository   # → core/build/engine-repo
```

## Tests

| Command | What |
|---|---|
| `gradle -p app/modules/ride-engine/verify check` (Gradle 8.14, JDK 21) | compiles the Android-free code and runs its JUnit tests (logic, record, session with simulated rides, OBD transcripts), typechecks the Android code against android-all API 35 and the Expo module against stubs |
| `gradle -p app/modules/ride-engine/verify apiFloorReport` | lists what the Android code uses that API 29 does not have (each must be version-guarded) |
| `gradle -p app/modules/ride-engine/verify replay -Pdir=<folder>` | replays a ride folder or unzipped debug bundle (`NNNN.rbr` or `segments/`, `ride.json`, `result.json`) with the current core and says whether it matches the phone's result |
| `cd app && npx jest --selectProjects data --testPathPattern ride-engine` | TS wrapper, schemas against `docs/fixtures/core-payloads.v1.json` and the engine fixture, config plugin |
| CI: `./gradlew :ride-engine:testReleaseUnitTest` | the JUnit tests in `android/src/test` inside the real Android build |

`RB_UPDATE_FIXTURES=1 gradle -p app/modules/ride-engine/verify test --tests '*EngineFixtureTest*'` regenerates
`src/__tests__/fixtures/engine-payloads.json` after an intended core change.

## Files on the phone

`<filesDir>/ridebuddy/rides/<rideId>/` holds `ride.json` (journal), `NNNN.rbr`, `result.json`, `result.acked`, `engine.log`;
`<filesDir>/ridebuddy/engine/` holds `app-settings.json` (main process), `device-prior.json` and `diagnostics.log` (engine process).
