# App workstream research (Expo app, `/app` excluding `modules/ride-engine` internals)

Date: 2026-10-05. Author: app researcher. Reads with `docs/PHASE2_PLAN.md`, which stays binding. This note checks the plan's app choices against
current packages and docs, gives concrete versions and configs, and proposes a few deltas (§10) for the architect to accept or reject.

## 0. Method and what was actually verified

- **npm registry (reachable):** `npm view` / `npm pack` on every package below; tarballs unpacked and read (`bundledNativeModules.json`,
  `.d.ts` APIs, config plugins, peer ranges).
- **Expo docs:** `docs.expo.dev` is blocked by the proxy, but the docs **source** is readable at
  `raw.githubusercontent.com/expo/expo/main/docs/pages/...`. Those files were read directly (the links below point to the rendered pages).
- **Android docs:** `developer.android.com` was readable through WebFetch. `developers.google.com`, `dontkillmyapp.com`, `mdpi.com`,
  `beeline.co`, `docs.sentry.io`, `zustand.docs.pmnd.rs` and the manufacturer sites are blocked. Facts from those are **search snippets** and are
  marked as such.
- **Spike (run in the scratchpad, not committed):** an SDK 57 project with the proposed dependency set. Commands and results:
  - `npm install`. With the pins in §1 there were no `ERESOLVE` warnings. Without the `react-dom` and `test-renderer` pins, npm overrides
    peers (see §8, P1–P2).
  - `npx tsc --noEmit` (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) → exit 0.
  - `npx eslint . --max-warnings 0` (eslint-config-expo flat + typescript-eslint `strictTypeChecked`) → exit 0 after the config in §2.3.
  - `npx jest`: 5 tests in 4 suites passed (14 s cold, 2.9 s cached). The suites covered:
    - a zustand-driven component;
    - a better-sqlite3 migration using a generated `json_extract` column;
    - a victory-native `CartesianChart` + `Line` under the Skia jest env;
    - `react-native-maps` (mocked);
    - expo-router `renderRouter` with `Stack.Protected` for the onboarding gate.
  - `npx expo config` and `npx expo prebuild --platform android --no-install`, with and without `GOOGLE_MAPS_API_KEY`. The manifest gets
    `com.google.android.geo.API_KEY` only when the key is set. `versionCode` follows `RB_VERSION_CODE`. Gradle wrapper 9.3.1,
    `android.minSdkVersion=29`.
  - ESLint 10.12.0 was also tried. It crashes (`react/display-name: contextOrFilename.getFilename is not a function`), so ESLint stays on 9.
- **Not verified (no Android SDK here):** Gradle build, on-device rendering, Maps tiles, haptics, keep-awake, HyperOS behaviour. These are in
  the validation plan (§11).

## 1. Recommended versions (SDK 57; install with `npx expo install` where it applies)

| Package | Version | Why / evidence |
|---|---|---|
| `expo` | `~57.0.26` | npm `latest` = 57.0.26 (2026-09-29). **SDK 58 is in beta**: `expo@58.0.3` sits on the `next` tag and its `bundledNativeModules.json` pins `react-native 0.88.0-rc.3`. Stay on 57 and plan the move to 58 once it is `latest` and RN 0.88 is stable |
| `react` / `react-dom` / `react-native` | `19.2.3` / `19.2.3` / `0.86.3` | SDK 57 pins. **Pin `react-dom` explicitly**, as the SDK 57 default template does (P1) |
| `expo-router` | `~57.0.24` | `src/app` convention. `Stack.Protected` exists. JS tabs come from `expo-router/js-tabs`, because the root `Tabs` export is deprecated |
| `expo-sqlite` | `~57.0.3` | Async API, `withExclusiveTransactionAsync`, bundled SQLite 3.49/3.50. Generated columns need ≥ 3.31 |
| `expo-haptics` / `expo-keep-awake` / `expo-font` / `expo-system-ui` / `expo-constants` / `expo-application` / `expo-linking` / `expo-splash-screen` / `expo-status-bar` / `expo-build-properties` / `expo-file-system` / `expo-sharing` / `expo-screen-orientation` | SDK 57 tilde pins (`~57.0.x`) | `expo-system-ui` is required for `userInterfaceStyle` on Android (prebuild warns without it) |
| `react-native-reanimated` / `react-native-worklets` | `4.5.1` / `0.10.1` | SDK pins. UI-thread gauge animation |
| `react-native-gesture-handler` / `react-native-screens` / `react-native-safe-area-context` | `~2.32.0` / `~4.26.0` / `~5.7.0` | SDK pins. Edge-to-edge is always on (targetSdk 36) → use insets everywhere |
| `@shopify/react-native-skia` | `2.6.2` | SDK pin. Charts, the live lean arc, and the route fallback drawing |
| `victory-native` | `42.0.1` | Peers: Skia `>=2.6 <3`, Reanimated `>=3.19.1`, RNGH `>=2` → matches. Released 2026-08-31 |
| `react-native-maps` | `1.27.2` | SDK pin, Fabric-capable (≥ 1.26.1). Its config plugin writes or removes the manifest key (verified in source and by prebuild) |
| `@shopify/flash-list` | `2.0.2` (SDK pin; npm latest 2.3.3) | History list. Use the SDK pin |
| `zustand` | `5.0.15` | Live/engine state, with transient subscriptions |
| `@tanstack/react-query` | `5.104.1` | Repository reads and invalidation. **`networkMode: 'always'`** (P6) |
| `zod` | `4.6.5` | Validates engine JSON in dev/tests, and the `docs/fixtures/core-payloads.v1.json` contract tests |
| `@sentry/react-native` | `~7.11.0` (SDK pin; npm latest 8.29.0) | Optional crash reporting. 8.x belongs to SDK 58 → do not jump |
| Fonts | Titillium Web static TTFs (400/600/700) + Michroma 400, embedded with the `expo-font` config plugin (design round 2, replaced Inter 2026-10-12) | Titillium Web digits share one advance width (checked with fontTools: 560 units for 0–9), so numbers never shift the layout; Michroma digits do not, so Michroma is for labels only. Skia charts use the Titillium SemiBold TTF via `useFont` |
| `typescript` | `~6.0.3` | The SDK 57 template uses it. **Not TS 7** (published today as 7.0.2): `typescript-eslint` 8.71 supports `>=4.8.4 <6.1.0` |
| `eslint` / `eslint-config-expo` / `typescript-eslint` | `9.39.5` / `~57.0.2` / `8.71.0` | eslint-config-expo's `eslint-plugin-import` and `eslint-plugin-react` peer ranges stop at ESLint 9, and ESLint 10 crashed in the spike. npm marks 9.39.5 "no longer supported", which is accepted until the expo config supports 10 |
| `jest` / `@types/jest` / `jest-expo` / `@react-native/jest-preset` | `~29.7.0` / `29.5.14` / `~57.0.5` / `0.86.3` | jest-expo 57 depends on jest 29 and has a peer dependency on `@react-native/jest-preset ^0.86.3` |
| `@testing-library/react-native` / `test-renderer` | `14.0.1` / `~1.2.0` | RNTL 14 uses `test-renderer` (no deprecated `react-test-renderer`). **1.3.0 pulls `react-reconciler 0.34`, which needs React 19.3** → pin 1.2.x (P2). `render` is async in v14 |
| `better-sqlite3` / `@types/better-sqlite3` | `13.0.3` / `9.6.0` | Node ≥ 22 (CI uses 22). Built and ran here, with SQLite 3.53.4 |

Not used: `expo-location`, `expo-notifications`, `expo-task-manager`, `expo-sensors` (the engine owns these, plan D8); `expo-updates`/EAS
(`api.expo.dev` is blocked, and an OTA update could ship JS that doesn't match the native engine); `expo-maps` (alpha, §6.3).

## 2. Project structure and tooling

### 2.1 Layout (matches plan §2.1; SDK 55+ templates already use `src/`)

```
app/
  app.config.ts  eslint.config.js  jest.config.js  jest.setup.ts  tsconfig.json  package.json  package-lock.json
  assets/fonts/TitilliumWeb-{Regular,SemiBold,Bold}.ttf, Michroma-Regular.ttf   assets/images/...
  src/app/            expo-router routes only (thin; screens compose features)
  src/features/       live/, summary/, analysis/, history/, progress/, onboarding/, battery/, settings/, bikes/
  src/engine/         EngineBridge.tsx, liveStore.ts, engineEvents.ts (consumes modules/ride-engine)
  src/data/           db.ts (Db interface), expoDb.ts, migrations/, repositories/, settings.ts, flags.ts, bikeCatalog.ts
  src/services/       index.ts composition root (LocalOnlyAuth, NoopSyncService), sentry.ts
  src/design/         tokens.ts, theme.tsx (dark / sunlight), typography.ts, components/ (Button, HoldButton, StatRow, ConfidenceValue, ...)
  src/format/         units, durations, lean, g, confidence labels (pure; most unit tests live here)
  src/test/           betterSqliteDb.ts, fakeRideEngine.ts, fixtures loader
```

Routes import from `src/features/*`, never the reverse. Only `src/data` touches SQLite. Only `src/engine` touches the native module.

### 2.2 `tsconfig.json`

```json
{ "extends": "expo/tsconfig.base",
  "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true, "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true, "noFallthroughCasesInSwitch": true, "types": ["jest"], "paths": { "@/*": ["./src/*"] } },
  "include": ["**/*.ts", "**/*.tsx", ".expo/types/**/*.ts", "expo-env.d.ts"] }
```

`exactOptionalPropertyTypes` passed in the spike. If it causes friction with third-party types, drop it; keep the other flags.

### 2.3 `eslint.config.js` (flat; passed in the spike)

```js
const { defineConfig, globalIgnores } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');
const tseslint = require('typescript-eslint');
const globals = require('globals');
module.exports = defineConfig([
  globalIgnores(['dist/*', 'android/*', 'ios/*', '.expo/*', 'coverage/*', 'modules/ride-engine/android/*']),
  expoConfig,
  { files: ['*.config.js', '*.config.ts', 'jest.setup.ts'], languageOptions: { globals: globals.node } },
  { files: ['**/*.{ts,tsx}'], extends: [tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: __dirname } } },
  { files: ['jest.setup.ts', '**/*.test.{ts,tsx}', 'src/test/**'],
    rules: { '@typescript-eslint/no-require-imports': 'off', '@typescript-eslint/no-unsafe-return': 'off', 'import/first': 'off' } },
]);
```

React Compiler lint rules ship with `eslint-config-expo` from SDK 55. The template enables `experiments.reactCompiler: true`, and this app keeps it.

### 2.4 `jest.config.js` (passed in the spike)

```js
const tip = ['node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|@sentry/react-native|react-native-svg|victory-native|@shopify/react-native-skia|d3-.*|internmap|standard-navigation)'];
module.exports = { projects: [
  { displayName: 'ui', preset: 'jest-expo', testMatch: ['<rootDir>/src/**/*.test.tsx'], transformIgnorePatterns: tip,
    setupFiles: ['@shopify/react-native-skia/jestSetup.js', 'react-native-gesture-handler/jestSetup.js', '<rootDir>/jest.setup.ts'] },
  { displayName: 'data', preset: 'jest-expo', testEnvironment: 'node', testMatch: ['<rootDir>/src/**/*.test.ts'] },
] };
// jest.setup.ts
jest.mock('react-native-worklets', () => require('react-native-worklets/lib/module/mock'));
jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));
```

- Chart tests add the docblock `@jest-environment @shopify/react-native-skia/jestEnv.js` (it loads CanvasKit WASM). Only those files pay the cost.
- `react-native-maps` is always `jest.mock`ed. Its import throws in Jest (`TurboModuleRegistry ... 'RNMapsAirModule' could not be found`).
- Use preset `jest-expo`, **not** `jest-expo/android`. The platform preset drops jest-expo's automatic Babel option resolution, and with no
  `babel.config.js` (SDK 54+ default) it fails on Flow syntax in `@react-native/jest-preset/jest/setup.js`.
- `.ts` tests (formatters, repositories, migrations, the engine wrapper with a fake module) run in the `data` project with `testEnvironment: node`.
- CI caches `~/.cache/jest` or sets `cacheDirectory`. The cold run is about 5× slower.

### 2.5 `app.config.ts` essentials (verified with `expo config` / `prebuild`)

- `name 'Ride Buddy'`, `slug 'ride-buddy'`, `scheme 'ridebuddy'`, `android.package 'com.ridebuddy.app'`, `userInterfaceStyle 'dark'`, `orientation 'portrait'`.
- Version: `version = RB_VERSION_NAME ?? '0.2.0-dev'`, `android.versionCode = RB_VERSION_CODE ?? 1`.
- `android.allowBackup false`. `android.blockedPermissions`: `RECORD_AUDIO`, `SYSTEM_ALERT_WINDOW`, `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`.
  The default prebuild adds the two storage permissions (maxSdk 32), plus `INTERNET` and `VIBRATE`, which stay.
- `plugins`:
  - `expo-router`, `expo-sqlite`;
  - `expo-font` with the Inter TTFs;
  - `expo-build-properties` (`android.minSdkVersion 29`, `kotlinVersion '2.2.21'` per plan);
  - `./modules/ride-engine/plugin` and `./plugins/withInternalSigning`;
  - `react-native-maps` **only if** the key is non-empty;
  - `@sentry/react-native/expo` **only if** `SENTRY_DSN` is non-empty.
- `extra`: `mapsEnabled`, `sentryDsn` (a DSN is a public client key by design), `buildSha`, `channel`.
- `experiments`: `typedRoutes: true`, `reactCompiler: true`.
- The live screen may unlock landscape with `expo-screen-orientation` (mounted riders). Every other screen stays portrait.

## 3. State management and data

### 3.1 Decision: zustand for engine/live state + TanStack Query over repositories + SQLite as the only source of truth (agrees with plan D14)

- **zustand** (`src/engine/liveStore.ts`):
  - slices `engineState`, `activeRide`, `live` (the latest parsed `LiveMetrics`), `warnings` (raised set) and `unfinished`;
  - written only by `EngineBridge`;
  - read by components through narrow selectors (`useLive(s => s.live?.speedMps)`), with `useShallow` for multi-field picks.
- **TanStack Query**:
  - `queryFn`s call repositories. `QueryClient` defaults: `networkMode: 'always'`, `staleTime: Infinity`, `gcTime: 10 min`, `retry: 0`
    for queries; `retry: 0` for mutations.
  - Invalidation keys: `['rides']`, `['ride', id]`, `['stats', range]`, `['profiles']`, `['bikes']`, `['settings']`, `['flags']`.
    `saveRideResult` invalidates `rides`, `stats` and `profiles`.
  - No query persistence: SQLite already is the cache. In Phase 3 the same hooks gain remote `queryFn`s, and only then do `onlineManager`
    (NetInfo) and the default `online` mode come in.
- **Not used:**
  - Redux Toolkit / RTK Query — more ceremony, no benefit for one local rider.
  - Jotai — fine, but zustand's out-of-React `getState/subscribe` is what EngineBridge and the Reanimated feeds need.
  - MMKV — settings live in SQLite (one store, one export/delete path, DPDP wipe in one place).
  - Drizzle ORM — see §9.

### 3.2 expo-sqlite usage rules

- Open one connection: `openDatabaseAsync('ridebuddy.db')`. Run the migrations before rendering: `SQLiteProvider` `onInit` + `useSuspense`, or
  a `DbProvider` that awaits `migrate()` behind the splash screen.
- First statements: `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`. The Expo docs recommend WAL.
- Migrations:
  - an ordered array `{ version, up(db) }`, checked against `PRAGMA user_version`;
  - each migration plus its `user_version` bump runs in **`withExclusiveTransactionAsync`**. Plain `withTransactionAsync` can interleave other
    async queries into the transaction (documented in the expo-sqlite docs and `.d.ts`);
  - never edit a shipped migration — add a new one;
  - test fresh install and the upgrade path from every earlier version on better-sqlite3 (the plan's `Db` interface).
- `saveRideResult`, deleting a ride, "delete all data", and the rolling profile upsert all go through `Db.tx` → `withExclusiveTransactionAsync`.
- Bind parameters (`runAsync(sql, params)`). Never interpolate values into SQL. JSON columns hold the verbatim engine strings. Parse them
  once in the repository, and zod-validate in `__DEV__` and tests.
- History uses keyset pagination on `started_at` (the plan's index). Do not `SELECT summary` for list rows: select the generated columns plus
  `title` and `bike_id` only. A 3-hour ride's `summary` and `extras` are tens of kB.
- The better-sqlite3 adapter (tests) and the expo-sqlite adapter (app) both implement the plan's `Db` interface, so every repository and
  migration test runs against real SQLite.

### 3.3 Keeping JS responsive at 4–10 Hz events

The data path is: the engine emits ≤ 5 Hz (plan) → the wrapper parses the JSON string → the store updates → the UI reads.

1. Subscribe to `onLiveMetrics` only while `ride/live` or the Home "ride in progress" banner is focused (`useFocusEffect`), and drop the
   subscription on `AppState` `background`. Expo's `OnStartObserving/OnStopObserving` then sets the native rate to 0.
2. EngineBridge writes `liveStore.setState({ live })` outside React. Each text component selects one primitive, so a 5 Hz update re-renders
   only those few nodes. React Compiler handles memoisation, so do not hand-write `useMemo`/`useCallback` for this.
3. Gauges (lean needle, g-ball) are fed **transiently**. A `useEffect` does `liveStore.subscribe(...)` and calls `sharedValue.set(withTiming(v, {duration: 180}))`
   (zustand "transient updates"). The animation interpolates on the UI thread between 5 Hz samples, and React does not re-render for the gauges.
   Use the Reanimated `get()/set()` API, which exists on `SharedValue` in 4.5. That it is preferred under React Compiler is an inference, not
   verified in the docs.
4. No SQLite writes, no `console.log` of payloads, and no navigation state changes per tick. Warnings only change the store on edges, and the
   engine already debounces them to ≥ 30 s per code.
5. Skip `expo`'s `useEvent` for live metrics: it re-renders its host component on every event. It is fine for `onRideState`.
6. Budget: the JSON parse plus the store update is well under 1 ms per tick for ~2 kB (estimate). Measure on the POCO with the RN perf monitor
   (`adb shell dumpsys gfxinfo com.ridebuddy.app` in a developer build): 0 janky frames attributable to ticks over 60 s.

## 4. Maps

- **Library:** `react-native-maps 1.27.2` with `provider={PROVIDER_GOOGLE}`. It is Fabric-capable from 1.26.1. Under SDK 55+ there is no legacy
  architecture fallback, so do not go below 1.26.1.
- **Key injection:** add `['react-native-maps', { androidGoogleMapsApiKey: key }]` only when `GOOGLE_MAPS_API_KEY` is set. The plugin also
  *removes* the meta-data when the prop is absent (source and prebuild verified). The Maps SDK throws at `MapView` mount without a key (plan D13),
  so `RouteView` must check `Constants.expoConfig.extra.mapsEnabled` and **lazy-require** a `GoogleRouteMap` component. That keeps the
  maps module out of the key-less code path and out of unrelated Jest suites.
- **The key is not secret once shipped:** manifest meta-data is readable from any APK. Protect it in Google Cloud: Android-app restriction
  (package `com.ridebuddy.app` + internal keystore SHA-1) and the API restricted to Maps SDK for Android. Map loads under Mobile Native Dynamic
  Maps are free and unlimited (snippet: Google usage-and-billing page). A billing account is still needed to create the key.
- **Route data:** `extras.route` holds ≤ 2000 points (Douglas–Peucker 5 m), or decode `summary.route.polyline` (precision 5) with an
  in-repo decoder of about 30 lines (unit-tested) instead of a dependency.
- **Colouring:**
  - `Polyline` supports per-vertex `strokeColors` on Android via `StyleSpan` gradients (source checked, Fabric `PolylineManager.setStrokeColors`).
    The array length must equal the coordinates length.
  - **Gap:** `RideExtras.route` is only `List<LatLon>` (core `RideResult.kt`). There is **no per-point speed, lean or time**, so a route
    coloured by lean/speed and a speed/lean timeline **cannot be built from the Phase 2 RideResult**.
  - Phase 2 without core changes: plain route + start/end markers + **corner apex markers** (corners have apex `lat/lon`, `maxLeanRad`,
    `direction`, and the braking pattern), coloured by lean band, with L/R shown by marker side and glyph.
  - Proposed delta D-A (§10): a small additive core field so the route and timeline can be coloured later.
- **Styling:**
  - dark `customMapStyle` JSON for dark mode; the standard style in sunlight mode;
  - `googleRenderer="LATEST"`, `toolbarEnabled={false}`;
  - `liteMode` for the static thumbnail on Home/summary cards (a bitmap, cheap in lists);
  - `mapPadding` from safe-area insets.
- **Fallback without a key:** a Skia `Path` with an equirectangular projection at the mean latitude, fitted to the bbox, with start/end dots
  and apex dots, and the caption "Map preview unavailable in this build" (plan §2.6). It shares the projection helper with tests.
- **Rejected:** `expo-maps` — marked **alpha** with "frequent breaking changes" in the SDK 57 docs. Mapbox — a different key/billing setup
  plus an extra native SDK, for no gain over Google here.

## 5. Charts

- **victory-native 42 (Skia)** for cartesian charts (`CartesianChart` with `Line`, `Bar`, `Scatter`, `Area`, `StackedBar`) and
  **raw Skia** for the custom gauges (lean arc, g-ball) and the route fallback. Axis labels need `useFont(require('Inter-SemiBold.ttf'), 12)`.
- Charts with today's data (all from `RideResult`):
  - **Lean histogram:** `extras.leanHistogramLeftS/RightS` (5° bins) → mirrored horizontal bars, L left / R right, moving-time share.
  - **Corner chart:** apex lean per corner vs `apex.offsetS` (L below / R above zero). Marker shape = braking pattern. ~150 points for a
    3-hour ride.
  - **Braking/acceleration events timeline:** `extras.brakingEvents/accelerationEvents` (offset vs peak g, `inCorner` styling).
  - **Braking-timing stacked bar, trait bars, weekly progress bars, trait trend lines** (from the RIDE profiles in SQLite).
  - **Speed/lean over time:** needs delta D-A. Until then, the corner chart is the timeline.
- **Performance:** Skia draws on the GPU. Every chart above stays under ~2000 primitives. Do not animate charts on mount in the summary
  (lower-end GPUs and a long screen). Use `FlashList` only for the long corner list; charts go in a `ScrollView` with fixed heights.
- **Rejected:**
  - `react-native-gifted-charts` (1.4.81, maintained, but SVG via react-native-svg: one native view per element, slower for scatter/long
    series);
  - `@wuba/react-native-echarts` (heavy, chart-config DSL, Skia/SVG backends but large bundle);
  - `react-native-chart-kit` (limited chart types);
  - `react-native-wagmi-charts` (finance line charts only).

## 6. UX for riders: principles and evidence

1. **No interaction while moving.**
   - NHTSA visual-manual guidelines cap single glances at 2 s and total eyes-off-road at 12 s per task (snippet of the NHTSA guideline
     documents). The live screen is therefore *read-only at a glance*: three hero items at most (speed; lean arc; ride time/distance).
   - No scrolling, no dialogs, no text paragraphs. Warnings appear as one banner line. Nothing the rider must do while moving.
2. **Pocket is the default** (founder decision 4), and the screen is usually off.
   - The live screen is mostly seen at stops, so it opens with *recording health* (REC dot, GPS state, time, distance) and keeps the
     dashboard below it.
   - **Pocket safety:**
     - keep-awake defaults **off** for BODY/BAG placement (delta D-B);
     - every control on the live screen is **hold-to-act**: Pause 0.8 s, Stop 1.5 s;
     - the notification has Pause/Resume and Open, never Stop (plan §1.7).
3. **Gloves and sunlight.**
   - Touch targets: Material's minimum is 48 dp (~9 mm). Ride controls use ≥ 64 dp with ≥ 12 dp gaps (plan §3.2). Garmin's zumo XT2 pairs a
     ~1000-nit glove-friendly screen with large targets (snippet).
   - **Polarity:** studies at 3000–15000 lx found dark-text-on-light (positive polarity) more legible for glance reading than light-on-dark
     (snippet, MDPI *Applied Sciences* 11(18):8679 and related). The plan's sunlight mode is pure black/white. Delta D-C proposes testing a
     **light** sunlight variant in the F1 ride.
4. **Speed is not glorified.** Strava, Calimoto and REVER all headline max speed in summaries (snippets). Ride Buddy deliberately does not:
   plan §3.4 rule 1 binds.
5. **Haptics are for at-screen confirmation only.** Android's haptics principles: "less is more", avoid buzzy/long vibrations, prefer clear
   predefined effects. A phone in a pocket on a vibrating motorcycle will not convey haptics, so ride warnings rely on visuals plus the
   `ride_alerts` notification channel.
   - Use `Haptics.performAndroidHapticsAsync(AndroidHaptics.Confirm|Reject|Long_Press|Segment_Tick)`, which exists in expo-haptics 57, for
     start / hold-progress ticks / stop confirmed / errors.
   - Fall back to `impactAsync`.
   - Gate all of it behind the `haptics` setting.
6. **Accessibility.**
   - Every live number has an `accessibilityLabel` with unit and confidence ("Speed 64 kilometres per hour, high confidence").
   - **No live region** on 5 Hz values (TalkBack would chatter).
   - Android 14 allows 200 % non-linear font scaling: hero numbers use `maxFontSizeMultiplier ≈ 1.2`, labels and body text scale fully, and
     layouts are tested at 200 %.
   - Colour is never the only cue (L/R letters + position; confidence glyph + word).
   - Contrast: plan §3.2 tokens (all ≥ 4.5:1).
7. **Edge-to-edge** is enforced for apps targeting Android 16 (API 36) with no opt-out. Every screen uses `react-native-safe-area-context`
   insets. Predictive back is off in the generated manifest (`enableOnBackInvokedCallback="false"`). Leave it off in Phase 2. "Back" from
   `ride/live` returns to Home, and the ride continues.
8. **Competitors (for reference only):**
   - Strava's record screen shows stats and the map together, with big Start/Pause/Finish controls (snippet: BikeRadar).
   - REVER tracks with the phone in a jacket pocket and auto-pauses (snippet: Ultimate Motorcycling).
   - Cardo Ride uses a clean, high-contrast UI aimed at bike displays (snippet).
   - Calimoto shows lean/acceleration after each trip, plus monthly/yearly lean maxima (snippet) — this app avoids the "highest lean"
     trophy framing.

## 7. Screen-by-screen UX spec (Phase 2)

Conventions:
- Dark tokens from plan §3.2.
- `HoldButton` = a press-and-hold with a ring progress, haptic ticks every 25 %, and cancel on release.
- `ConfidenceValue` renders a MeasuredValue per plan §3.4 rule 2.
- All copy is plain English, en-IN number grouping, metric by default.

### 7.1 Onboarding (`(onboarding)/*`; gate via `Stack.Protected guard={onboarded}`; resumable, each step persisted)

1. **welcome**:
   - title "Your ride coach in your pocket";
   - three icon rows: records rides with your phone in your pocket · analyses your riding style (no leaderboards) · everything stays on this
     phone;
   - CTA "Get started".
2. **consent**:
   - the notice text versioned per plan §2.4, in a scroll box, with its sha256 computed from the exact string;
   - a required checkbox "Record rides I start and store them on this phone";
   - the optional `crash_reporting` toggle, shown only if the build has a DSN, default off;
   - the 18+ declaration checkbox;
   - CTA disabled until the required items are ticked;
   - a link "What we store", which opens a sheet (sensors, GPS during rides you start, nothing sent, delete any time).
3. **bike** (skippable):
   - search field + a catalog list grouped by make, plus "Other (type it)";
   - then an optional year (stepper) and nickname.
   - Catalog seed (`bikeCatalog.ts`, UI-only, editable later, verify spellings before release):
     - Royal Enfield Guerrilla 450, Himalayan 450, Scram 440, Hunter 350, Classic 350, Bullet 350, Meteor 350, Goan Classic 350, Interceptor 650,
       Continental GT 650, Super Meteor 650, Shotgun 650, Bear 650, Classic 650;
     - Hero Splendor+, HF Deluxe, Glamour, Xtreme 125R, Xtreme 160R 4V, Xpulse 200 4V, Mavrick 440, Karizma XMR;
     - Honda Shine 100/125, SP 125, Unicorn, Hornet 2.0, CB350 H'ness, CB350RS, Activa;
     - Bajaj Platina, Pulsar 125/N160/NS200/N250/RS200, Dominar 400, Avenger;
     - TVS Raider 125, Apache RTR 160 4V / 200 4V / RTR 310 / RR 310, Ronin, Jupiter, Ntorq 125;
     - Yamaha FZ-S, MT-15, R15;
     - Suzuki Gixxer, V-Strom SX, Access 125;
     - KTM 200/250/390 Duke, RC 390, 390 Adventure;
     - Triumph Speed 400, Scrambler 400 X; Harley-Davidson X440; Jawa 42; Yezdi Adventure.
   - The first bike becomes the default.
4. **placement**: four 64 dp cards with illustrations:
   - Trouser pocket → `BODY`;
   - Jacket pocket → `BODY`;
   - Backpack / tank bag → `BAG`;
   - Mounted on bike → `MOUNTED`, plus a "handlebar / tank" sub-choice.
   - Note: "Pocket works best when the phone is snug, not loose."
5. **permissions** (one rationale card per permission, then the system dialog; see §8.1 for the flows):
   - Location: "Precise location, *While using the app*". It explains that recording keeps GPS while the screen is off because you start
     it, and that "Only this time" works but a ride interrupted by the system cannot reconnect GPS.
   - Notifications: "See ride status and get alerted if recording is interrupted".
   - Status chips: Granted ✓ / Approximate only ⚠ / Denied ✕ / Blocked → "Open settings".
6. **battery**: the ROM-specific guide (§8.2) with the self-check. "Skip for now" is allowed but leaves a persistent Home card
   "Recording reliability: not checked".
7. **ready**: summary checklist (consent ✓, location ✓, notifications ✓/⚠, battery ✓/⚠) → "Go to Home".

### 7.2 Home (`(tabs)/index`)

- The top shows a full-width **Start ride** button (72 dp, accent). If recording, it becomes a **ride-in-progress banner** (REC dot, time,
  distance) that taps through to `ride/live`.
- Readiness row (chips): GPS on/off · battery optimisation ✓/⚠ · storage. A ⚠ chip opens its fix.
- Last ride card:
  - date, title or auto-title ("Morning ride · 64 km");
  - route thumbnail (lite map or Skia);
  - distance, moving time, corners;
  - style title or "forming";
  - data-quality glyph;
  - tap → summary.
- "This week" quick stats: rides, distance, moving time, corners. Distance follows the MeasuredValue rules; there are no speed stats.
- Cards for: unfinished ride (→ `ride/recover`), battery guide not done, last ride interrupted ("recording was interrupted for 4 min — check
  battery settings").

### 7.3 Pre-ride sheet (`ride/start`, modal)

- Bike (default preselected, change inline).
- Placement (defaults from settings; segmented control).
- Checks with live status: precise location, GPS provider on, notifications, battery unrestricted, free storage, power-save off. Blocking
  failures disable Start with a fix button. Non-blocking ones show ⚠.
- **Start** = `HoldButton` 0.6 s (prevents accidental starts) → `startRide` → navigate to `ride/live`.
- It must be called while visible: the sheet is visible by construction. Map the `FGS_START_NOT_ALLOWED` / `PERMISSION_DENIED` /
  `LOCATION_DISABLED` / `STORAGE_LOW` codes to inline errors.

### 7.4 Live ride (`ride/live`)

- Layout per plan §3.3, with two adjustments:
  - (a) **pocket layout** (placement BODY/BAG): the status row and a large "Recording" health block (time 64 sp, distance 64 sp, GPS state
    word) come first, and the speed/lean dashboard sits below;
  - (b) **mounted layout**: speed hero 112 sp, lean arc, g-ball, time/distance.
- Physical sizes on the POCO X5 Pro, assuming ~2.75 px/dp (estimate): a 112 sp numeral ≈ 18 mm font size, 64 sp ≈ 10 mm, 40 sp ≈ 6 mm.
  The minimum on this screen is 24 sp.
- Value rules:
  - lean shows "—" below core's low-speed suppression;
  - the label under the arc is "effective lean (bike + rider)" for KINEMATIC and "bike lean" for ATTITUDE;
  - medium confidence → "≈" prefix; low → muted + "rough".
- Controls (bottom, thumb zone): `[Sunlight]` toggle, `[Keep screen on]` toggle, `HoldButton Pause/Resume` 0.8 s, `HoldButton STOP` 1.5 s.
  After Stop: "Analysing ride…" with progress → summary.
- Warnings: one banner row under the status row, most severe first, never covering speed. Tapping it (when stopped) opens the detail.
- Keep-awake: `useKeepAwake` only while focused **and** the toggle is on (default on for MOUNTED, off for BODY/BAG).
- Orientation: allow landscape here only (two-column layout).

### 7.5 Recover (`ride/recover`, opened from the notification deep link or Home)

- Shows: when it started, recorded duration, the reason in plain words.
- Actions:
  - **Resume** (if `canResume`, HoldButton);
  - **Finish & analyse** (primary when `canResume` is false);
  - **Discard** (two-step: confirm sheet + hold).

### 7.6 Ride summary (`ride/[rideId]/index`)

Top to bottom:
1. Title (editable) + date/time in the ride's timezone, bike, placement.
2. Route (map or Skia) → full-screen map.
3. **Key stats grid** (2 columns, `ConfidenceValue`): distance, moving time, elapsed time, corners (L/R), elevation gain, max lean L / max lean
   R (effective lean label), braking events (hard-braking as a safety note).
4. **Data quality card** (always shown; plan rule 8): overall confidence, placement shares, sensor rates, GNSS gaps, service restarts,
   notes as sentences.
5. Full stats table (collapsed), which contains max/avg/moving-avg speed as **ordinary rows**.
6. CTA "Bike Riding Analysis" → `analysis`.
7. Overflow ⋯ menu: rename, change bike, re-analyse (`reanalyzeRide`), export debug bundle (disclosure text), delete (two-step).
- No share-image of speed. No rankings.

### 7.7 Bike Riding Analysis (`ride/[rideId]/analysis`)

- **Style card** (title from the bands-only table, or "Your style is forming — ride more"):
  - five trait rows (band pill + own score + confidence; "early estimate" when basisCount < 8);
  - the braking-timing stacked bar;
  - lean usage (p50/p95, L/R balance).
- Then:
  - the lean histogram;
  - the corners chart preview → `corners`;
  - the braking & acceleration events timeline;
  - the smoothness/consistency trait bars;
  - the fatigue card (only when `fatigue.evaluated`; first third vs last third, onset time);
  - **Insights** (InsightKey → copy, each with a confidence chip; "vs your baseline" only against own past).
- Copy coverage: all 18 `InsightKey`s in `core/.../model/StyleProfile.kt` (test reads the enum, plan §2.8).

### 7.8 Corners (`ride/[rideId]/corners`, `corner/[index]`)

- The chart on top. Below it, a chronological `FlashList`. Sort options: time / heading change / lean, **never speed**.
- Corner detail:
  - mini-map around the corner (if maps are enabled) or a Skia mini-path;
  - entry/apex/exit table (speed, lean, confidence);
  - radius;
  - the braking pattern in plain words ("You finished braking before turning in");
  - the smoothness score with band.

### 7.9 History (`(tabs)/history`)

- `FlashList` of rides, newest first, grouped by month, keyset-paginated.
- Each row: route thumbnail (Skia, cheap), title, date, distance, moving time, corners, confidence glyph.
- Filter by bike. Self-test rides are hidden unless "Show test rides" is on.
- Empty state: "Your rides will appear here — start your first ride from Home."

### 7.10 Progress (`(tabs)/progress`)

- Range selector: 4 weeks / 3 months / all.
- Weekly bars: distance, moving time, corners.
- Trait trend lines from RIDE profiles: ≥ medium = filled point, low = hollow.
- Rolling-30-day profile vs the previous 30 days ("smoother braking than your last month").
- Personal records limited to non-speed items, with confidence (max lean L/R as medium+ only, longest ride).
- Self-tests excluded. No speed aggregates.

### 7.11 Settings (`(tabs)/settings` + sub-screens per plan §2.1)

- **Units:** metric/imperial.
- **Placement default + mount type.**
- **Bikes:** list, add, edit, default.
- **Recording reliability:** battery guide, self-check, background-location opt-in with an explanation; Android 11+ sends the user to the
  settings page labelled e.g. "Allow all the time".
- **Display:** sunlight mode (auto/on/off), haptics, keep screen on (by placement), live rate.
- **Privacy:** consents with history and withdraw; **Export my data** (one JSON file written with `expo-file-system` and shared via
  `expo-sharing`; raw files go through the engine's debug bundle); **Delete all data** (type "DELETE" + hold).
- **Debug:** raw recordings list with sizes, export debug bundle + notes, diagnostics log viewer, storage cap.
- **Feature flags:** read-only list. In developer mode, a local override for `obd_bike_health` only. `crash_detection` and Bike Health show
  "Coming soon".
- **About:**
  - `nativeApplicationVersion` (versionName) + `nativeBuildVersion` (versionCode) + build sha;
  - engine/core versions (`getCapabilities`);
  - maps on/off, Sentry on/off;
  - "Internal test build — not from Play Store";
  - licences.
- **Developer mode** unlocks after 7 taps on the version.

### 7.12 Self-test (`self-test`)

1. Step 1: "Lock your phone and leave it on a table for 3 minutes".
2. Step 2: the countdown runs (`selfTest: true` ride).
3. Step 3: the result card shows pass/fail per check (accel/gyro ≥ 190 Hz, IMU gaps < 0.5 s, restarts 0, GNSS fix seen if outdoors) and a
   "What to change" link per failure.
4. The ride is deleted unless kept.

## 8. Android permissions and battery guidance

### 8.1 Permission flows (the engine performs the requests per plan D8; this is the UX)

- **Location:**
  - On Android 12+ the user can grant approximate only, and then "your app only has access to approximate location, regardless of which
    location permissions your app declares". The app must request FINE+COARSE together. If only COARSE comes back, show "Precise
    location needed for speed and lean" with a re-request, which Android shows as an upgrade-to-precise dialog, or a settings fallback.
  - Android 11+: denying twice means "don't ask again" → `blocked` → only `openAppSettings`.
  - "Only this time": access continues while a foreground service started from a visible activity runs, but it ends when the service
    stops. That breaks the sticky-restart recovery path → the rationale recommends "While using the app".
  - Background location: a FGS of type location started while visible keeps access when the screen turns off. Background location
    (Android 11+) can only be granted on a settings page ("Allow all the time"); show the educational UI first, with the label from
    `getBackgroundPermissionOptionLabel()`. Plan D9 keeps it out of onboarding: correct.
- **Notifications** (Android 13+, `POST_NOTIFICATIONS`): ask in context with a clear purpose. If denied, the FGS still runs and its
  notice shows only in the Task Manager, not the drawer. The app warns that "recording interrupted — tap to resume" alerts will not be seen.
- **FGS start:** while-in-use FGS types (location) must be started while an activity is visible. A tap on a notification is an
  exemption, which matters for the "Tap to resume" path.

### 8.2 Battery-optimisation guide (HyperOS first)

- Snippets (dontkillmyapp/sportstracklive/drivequant) agree on three HyperOS steps:
  1. **Autostart on**;
  2. **Battery saver → No restrictions**;
  3. **Lock the app in Recents** (swipe down on the card → padlock).
- Each step is a card with an illustration, an **Open setting** button (`openPowerSettings`, fallback app details) and either an
  auto-detected status or a manual "Done" tick.
- Show `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` as a system dialog. Google Play policy restricts this permission to apps whose core function
  is affected. That is defensible for a ride recorder and irrelevant for sideloading, but re-check it before any Play release.
- Treat **`isBackgroundRestricted()` = true as blocking.** In the "Restricted" state (Android 9+) apps "can't launch foreground services"
  and existing ones "are removed from the foreground". The pre-ride check refuses Start with a fix button.
- The self-check result is the ground truth (plan §6.2): `isIgnoringBatteryOptimizations` may not reflect HyperOS "No restrictions".
- Re-surface the guide when:
  - a ride had `serviceRestarts > 0` or `killed_and_recovered`;
  - the self-check failed;
  - the ROM version changed since the last check (`getCapabilities().rom.version`).

## 9. Sentry, versioning and alternatives rejected

**Sentry (optional):**
- Install `@sentry/react-native ~7.11.0` (SDK 57 pin) always, so the code compiles.
- Add the `@sentry/react-native/expo` plugin **only when `SENTRY_DSN` is set**. Its Android part applies `sentry.gradle`, which uploads
  source maps unless `SENTRY_DISABLE_AUTO_UPLOAD=true` (checked in `sentry.gradle`). CI sets that flag (plan §4.2), because there is no
  auth token.
- The Android SDK's manifest sets `io.sentry.auto-init=false`, so nothing reports until JS calls `Sentry.init`. Call it only when the DSN
  is present **and** the `crash_reporting` consent is granted, with:
  - `sendDefaultPii: false`;
  - `tracesSampleRate: 0`;
  - no replay, `attachScreenshot: false`;
  - `beforeSend`/`beforeBreadcrumb` that strip anything matching coordinates and drop console breadcrumbs.
- Limits:
  - stack traces are minified until an optional `SENTRY_AUTH_TOKEN` secret enables upload;
  - the `:engine` process is **not** covered by JS-initialised Sentry (engine team's call).

**Versioning:**
- `versionCode = 100 + run_number`, `versionName = 0.2.<run>` from env (plan §4.2). Android blocks installing a lower `versionCode` and
  allows an update only when the signing certificates match, which is why the fixed internal key is needed.
- `versionName` is the only user-visible value. The About screen shows both.
- No in-app update checker: the repo is private, so release assets need auth. Friends get the APK from the founder (plan §4.5).

**Alternatives rejected:**
- **Drizzle ORM + drizzle-kit:** the schema uses generated JSON columns and partial unique indexes, and migrations must run identically on
  better-sqlite3 in Jest. Hand-written SQL migrations are shorter and easier to test, and Drizzle's Expo migrations need bundling `.sql`
  files through Babel/Metro.
- **WatermelonDB:** a sync engine is overkill for Phase 2, and its own adapter and schema duplicate the contract.
- **`expo-sqlite` `useLiveQuery`-style change listeners:** not needed with explicit Query invalidation.
- **NativeTabs** (`expo-router/unstable-native-tabs`): unstable in SDK 54–57 (stable path `expo-router/native-tabs` only from SDK 58),
  with limited control over size and colour. Use `Tabs` from `expo-router/js-tabs` with a custom 64 dp tab bar.
- **Expo Go / EAS Build / expo-updates:** `api.expo.dev` is blocked, builds run on GitHub Actions, and OTA risks JS/native mismatch with the
  engine.
- **expo-location / expo-notifications for permissions:** plan D8 (the engine owns them).
- **Other charts / maps:** §4, §5.

## 10. Proposed deltas to PHASE2_PLAN (for the architect; nothing here overrides the plan until accepted)

| ID | Proposal | Reason |
|---|---|---|
| D-A | Additive core field `RideExtras.track: List<TrackPoint>`, where `TrackPoint` = `{offsetS, lat?, lon?, speedMps?, leanRad?, longAccelMps2?}` bucketed at 5 s (≈ 2160 points / 3 h, ~120 kB JSON); engine-team owned, CONTRACTS changelog | Without it there is no lean/speed-coloured route and no speed/lean timeline (§4). Phase 2 ships with corner markers + corner chart until it lands |
| D-B | `keepScreenOnDuringRide` default **by placement** (MOUNTED on, BODY/BAG off), and the live-screen Pause becomes a hold button | A screen kept on in a pocket drains battery and invites pocket touches on Pause (plan §3.3 shows a tap Pause) |
| D-C | Sunlight mode gets two token sets: "Sun-dark" (plan's black/white) and "Sun-light" (positive polarity: `#FFFFFF` bg, `#000000` text, darkened accent/lean colours ≥ 7:1); A/B in field test F1; default picked from the result | Legibility evidence favours positive polarity in bright light (§6.3) |
| D-D | Pin `react-dom 19.2.3`, `test-renderer ~1.2.0`, `typescript ~6.0.3`, `eslint 9.39.x`, Jest preset `jest-expo` (not `/android`) | Verified failures/overrides otherwise (§1, §2.4, P1–P5) |
| D-E | Home readiness chip + pre-ride block when `backgroundRestricted` | The Android "Restricted" state removes FGS (§8.2) |

## 11. Validation plan

| Step | Where | Pass |
|---|---|---|
| V1 dependency set installs cleanly | CI `npm ci` | No `ERESOLVE` output; `npx expo install --check` when api.expo.dev is reachable (CI runners) reports no mismatches |
| V2 static checks | `npm run check` locally + `app-js.yml` | tsc 0 errors, ESLint 0 warnings |
| V3 unit tests | Jest | Plan §2.8 list, plus: polyline decoder (round-trip against core's encoded fixture), Skia route projection, QueryClient defaults (`networkMode 'always'`), the liveStore transient feed (one subscriber call per tick), onboarding gate via `renderRouter` + `Stack.Protected`, the keep-awake decision by placement, sunlight token contrast ≥ 4.5:1 (computed in the test from tokens), every InsightKey has copy |
| V4 prebuild matrix | CI | `expo prebuild` with and without `GOOGLE_MAPS_API_KEY`/`SENTRY_DSN`: manifest has the key only when set; no `sentry.gradle` without a DSN; blocked permissions absent; `versionCode` = env |
| V5 APK smoke on the POCO (founder, 10 min) | Phone | Cold start < 3 s to Home; onboarding completes; key-less build shows the Skia route and never crashes on a summary; maps build shows tiles; haptics felt on Start/Stop; keep-awake holds on the live screen when the toggle is on; TalkBack reads speed with unit and confidence; 200 % font size has no clipped hero numbers |
| V6 live-screen performance | Phone, developer build | 60 s at 5 Hz: no dropped-frame burst from ticks (`dumpsys gfxinfo`); JS thread idle > 80 % in the perf monitor |
| V7 sunlight A/B (D-C) | Field test F1 | Founder rates both variants at noon at arm's length; record which numbers he could read in < 1 s |
| V8 history at scale | Jest + phone | 500 synthetic rides: first page < 100 ms on device, list scrolls without blanking |

## 12. Pitfalls (verified unless marked)

- **P1** `expo` has `react-dom` as an optional peer. Unpinned, npm resolves react-dom 19.3.0 (React ^19.3) and `npm ci` then fails `ERESOLVE`.
- **P2** `test-renderer@1.3.0` → `react-reconciler@0.34` needs React 19.3 → peer override warning. Pin `~1.2.0`.
- **P3** `typescript@7` is `latest` on npm today, but typescript-eslint 8.71 requires `<6.1.0`.
- **P4** ESLint 10 crashes with eslint-config-expo 57 (eslint-plugin-react API). Pin 9.39.x. `eslint.config.js` needs Node globals for `__dirname`.
- **P5** `jest-expo/android` without a `babel.config.js` fails to transform `@react-native/jest-preset` setup. Use `jest-expo`. The Skia, d3,
  victory-native and `standard-navigation` packages need `transformIgnorePatterns`, plus mocks for worklets, Reanimated and Gesture Handler.
- **P6** TanStack Query's default `networkMode: 'online'` can pause queries when offline. Local repositories must use `'always'`.
- **P7** `withTransactionAsync` is not isolated from concurrent async queries. Use `withExclusiveTransactionAsync` for migrations and multi-row saves.
- **P8** Importing `react-native-maps` in Jest throws, and mounting `MapView` on device without a key crashes (plan D13). Lazy-require behind `mapsEnabled`.
- **P9** The maps API key is visible in the APK manifest. Rely on Google Cloud restrictions, not secrecy.
- **P10** `RideExtras.route` has no time/speed/lean per point (§4, D-A).
- **P11** Hermes `Intl` supports a subset of ECMA-402 (snippet, Hermes docs). Format dates with the ride's `timezone`, but unit-test the
  formatters against fixed outputs and check on device in V5. Fall back to the device timezone if `timeZone` throws.
- **P12** Edge-to-edge is forced at targetSdk 36. Any screen without safe-area insets will draw under the system bars.
- **P13** One-time ("Only this time") location ends when the FGS stops, so recovery after process death cannot regain GPS.
- **P14** Notifications denied → the FGS still runs, but interruption alerts are invisible.
- **P15** A 5 Hz `useEvent` in a screen component re-renders the whole screen. Use store selectors and transient feeds (§3.3).
- **P16** `@sentry/react-native` 8.x is for SDK 58. Keep `~7.11.0` on SDK 57.
- **P17** Expo SDK 58 is on npm's `next` tag (RN 0.88 RC). Do not let `npx create-expo-app@latest` or `npm i expo@next` pull it in.

## 13. Sources

Expo docs below were read as source files from `raw.githubusercontent.com/expo/expo/main/docs/pages/...`. The links are the rendered pages,
which are blocked from this machine.

- npm registry (direct): `expo@57.0.26` `bundledNativeModules.json`; `expo@58.0.3` (tag `next`); `expo-template-default@57.0.28`
  (package.json, tsconfig, app.json, `src/app`); `eslint-config-expo@57.0.2`; `jest-expo@57.0.5`; `typescript-eslint@8.71.0`;
  `react-native-maps@1.27.2` (plugin + `MapPolyline.java`); `victory-native@42.0.1`; `expo-sqlite@57.0.3`; `expo-haptics@57.0.3`;
  `expo-keep-awake@57.0.2`; `expo-router@57.0.24`; `@sentry/react-native@7.11.0`; `test-renderer@1.2.0/1.3.0`; `better-sqlite3@13.0.3`.
- [Expo: Using ESLint and Prettier](https://docs.expo.dev/guides/using-eslint/) · [Unit testing with Jest](https://docs.expo.dev/develop/unit-testing/) ·
  [Top-level src directory](https://docs.expo.dev/router/reference/src-directory/) · [New Architecture](https://docs.expo.dev/guides/new-architecture/) ·
  [SQLite (v57)](https://docs.expo.dev/versions/v57.0.0/sdk/sqlite/) · [MapView (v57)](https://docs.expo.dev/versions/v57.0.0/sdk/map-view/) ·
  [expo-maps (v57, alpha)](https://docs.expo.dev/versions/v57.0.0/sdk/maps/) · [KeepAwake](https://docs.expo.dev/versions/v57.0.0/sdk/keep-awake/) ·
  [Using Sentry](https://docs.expo.dev/guides/using-sentry/) · [App versions](https://docs.expo.dev/build-reference/app-versions/) ·
  [React Compiler](https://docs.expo.dev/guides/react-compiler/) · [Permissions](https://docs.expo.dev/guides/permissions/) ·
  [Environment variables](https://docs.expo.dev/guides/environment-variables/) · [Native tabs](https://docs.expo.dev/router/advanced/native-tabs/) ·
  [Authentication / Stack.Protected](https://docs.expo.dev/router/advanced/authentication/) · [System bars](https://docs.expo.dev/develop/user-interface/system-bars/)
- [TanStack Query: Network mode](https://tanstack.com/query/latest/docs/framework/react/guides/network-mode) and
  [React Native](https://tanstack.com/query/latest/docs/framework/react/react-native) (read from the GitHub raw docs) ·
  [zustand README: transient updates](https://github.com/pmndrs/zustand#transient-updates-for-often-occurring-state-changes) (GitHub raw)
- Android (fetched): [Location permissions](https://developer.android.com/develop/sensors-and-location/location/permissions) ·
  [Background location](https://developer.android.com/develop/sensors-and-location/location/permissions/background) ·
  [Request runtime permissions (deny twice, one-time)](https://developer.android.com/training/permissions/requesting) ·
  [Notification permission](https://developer.android.com/develop/ui/views/notifications/notification-permission) ·
  [FGS background-start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start) ·
  [Android 16 behaviour changes (edge-to-edge, predictive back)](https://developer.android.com/about/versions/16/behavior-changes-16) ·
  [Android 14 features (200 % font scaling)](https://developer.android.com/about/versions/14/features) ·
  [Haptics principles](https://developer.android.com/develop/ui/views/haptics/haptics-principles) ·
  [Doze / battery-optimisation exemption policy](https://developer.android.com/training/monitoring-device-state/doze-standby) ·
  [Background optimisation / Restricted bucket](https://developer.android.com/topic/performance/background-optimization) ·
  [Versioning](https://developer.android.com/studio/publish/versioning) · [App signing](https://developer.android.com/studio/publish/app-signing)
- Snippet-only (site blocked or not fetched):
  - [Google Maps SDK usage & billing](https://developers.google.com/maps/documentation/android-sdk/usage-and-billing);
  - [dontkillmyapp: Xiaomi](https://dontkillmyapp.com/xiaomi), [SportsTrackLive: Xiaomi battery](https://docs.sportstracklive.com/android-battery-saving/xiaomi),
    [DriveQuant HyperOS 2.0 guide (PDF)](https://drivequant.com/hubfs/Tuto%20Smartphones%20-%20EN/Xiaomi/Xiaomi%20-%20HyperOS%202.0%20-%20EN.pdf);
  - [NHTSA visual-manual distraction guidelines](https://www.nhtsa.gov/sites/nhtsa.gov/files/strickland-distraction_guidelines_03122012.pdf);
  - [MDPI Appl. Sci. 11(18):8679 (polarity & ambient light)](https://www.mdpi.com/2076-3417/11/18/8679), [NN/g dark mode](https://www.nngroup.com/articles/dark-mode/);
  - [Google touch target size](https://support.google.com/accessibility/android/answer/7101858);
  - [Garmin zumo XT2 (retailer page)](https://www.cyclegear.com/accessories/garmin-zumo-xt2-motorcycle-gps);
  - [BikeRadar: Strava record redesign](https://www.bikeradar.com/news/strava-redesigned-record-feature);
  - [Ultimate Motorcycling: REVER review](https://ultimatemotorcycling.com/?p=186759), [Ultimate Motorcycling: Cardo Ride first look](https://ultimatemotorcycling.com/2026/04/27/cardo-ride-app-first-look-goodbye-riser/);
  - [Calimoto listing (appfollow)](https://appfollow.io/android/calimoto-motorcycle-gps/com.calimoto.calimoto?country=us);
  - [Hermes Intl support](https://github.com/facebook/hermes/issues/926).

## 14. A1 fuel, A2 maintenance/documents, A9 journal/share card (2026-11-03)

Implements `docs/research/features.md` §5 A1, A2, A9 in the app only (no recording-path or live-screen change; Garage cards are hidden
while a ride records, and reminder syncing skips while recording).

**Where:** Garage (Home) → two fixed tiles for the shown bike (Mileage, Care) + one banner when something is due →
`garage/[bikeId]/fuel` and `garage/[bikeId]/care`; Rider tab → "Documents & reminders" → `garage/documents`; ride summary →
Journal card → `ride/[rideId]/journal` and `ride/[rideId]/share`. Flags `fuel_log`, `garage_reminders`, `journal_share` (on).

**Maths (pure, `src/analysis/fuel.ts`, `maintenance.ts`, `journal.ts`; tests `garage.test.ts`, `journal.test.ts`):**
- Mileage spans run full fill → next full fill; partials add litres only. σ_rel = √((√2·0.25 L / L)² + (σ_D/D)²). Distance source
  with the smallest σ_rel: calibrated odometer (Δ·c, σ_c ⊕ readings), raw odometer (±3 % [estimate] ⊕ readings), or GNSS when the
  bike's recorded rides cover the span (ride ≥ medium, ≤ 1 km between rides, gap added with sd = gap/2, GNSS σ = max(core sd, 1 %)).
  Confidence high ≤ 2 %, medium ≤ 5 %, low ≤ 15 %, hidden above 15 %. One span is capped at medium; pooled "recent" (last 3) and
  "lifetime" can be high only with ≥ 3 spans and no raw-odometer span. Pooled fill error counts once per unbroken chain. Cost/km
  uses the same σ_rel; month spend is exact (rider prices).
- Reading sd: 0.1 km when a decimal was typed (trip meter), 0.3 km for whole km [estimate].
- Odometer calibration from rides with trip meter (or odometer) at start and end (ride Journal page): each ride ≥ 5 km, ≥ 2 rides,
  ≥ 50 km total, all within 2.5 σ of the pooled c; otherwise no number and the reason. c = ΣD_gnss/ΣΔ; shown as "odometer reads
  high/low by x % ± y %". Not presented as a speedometer error (speedometers over-read more, UN R39).
- Odometer estimate = latest rider reading (manual, fuel log, service log, ride ODOMETER reading) + Σ (D − 2σ) of rides since,
  × 1/(c + 2σ_c) when calibrated, else × 0.94 [estimate]: always shown as "at least N km".
- Due: km since done ≥ max(odometer lower bound − done-at km, GPS km since done) (both lower bounds → DUE is certain, "in at most N
  km" is an upper bound); time exact; SOON within 10 % (≥ 100 km / 7 days); "rain" tag + ≥ 150 km since lube → chain DUE. NOT_SET
  until the rider records the last service (never guessed).
- Defaults (`GENERIC_MAINTENANCE`) are generic and labelled with their basis; chain 500 km (Team-BHP/Autocar India practice in
  features.md §1.1), brake fluid 2 years (Harley-Davidson and Suzuki service manuals: [H-D brake fluid](https://serviceinfo.harley-davidson.com/sip/service/procedure/1807547410618958196/BLAISE/1191769/en_US?nid=27635),
  [Suzuki VL125 manual](https://www.manualslib.com/manual/804522/Suzuki-Vl125.html?page=28)); the rest are generic estimates.
  **No per-model manual intervals are shipped:** for the Guerrilla 450, Royal Enfield's own page (search snippet only; the site is
  blocked here) says oil + filter every 12 months; third-party pages conflict on distance (5,000 vs 10,000 km:
  [Bikewale](https://bikewale.com/royalenfield-bikes/guerrilla-450/specifications-features),
  [BikeReview AU](https://bikereview.com.au/staff-bikes-2025-bikereview-guerrilla-450-part-3-servicing/)). Founder: check the manual.
- Share card: no speed ever; distance/time/corners/style title/max bike lean; medium values "≈", ESTIMATED bike lean "≈ … est. ± x°",
  low values left off. Route: every point within 500 m straight-line of the start or the end removed (stricter than 500 m of path;
  splits a route that passes home), interpolated on the circle; < 200 m left → no route.

**Dependencies added:** `expo-notifications ~57.0.21` (local scheduled reminders; lazy-loaded, no push token; ids prefixed
`rb-reminder-` so the engine's FGS notification is untouched) and `expo-image-picker ~57.0.20` (gallery via the Android photo picker,
camera on request). Share PNG uses react-native-skia `makeImageFromView` (already installed) + expo-file-system + expo-sharing.
Manifest effects (library manifests): CAMERA, RECEIVE_BOOT_COMPLETED; firebase-messaging is linked by expo-notifications but unused
(no google-services.json; local notifications only). If the camera permission is unwanted, add
`['expo-image-picker', { cameraPermission: false }]` to `app.config.ts` and drop "Take photo".
`npx expo prebuild --platform android --no-install` (scratch copy) succeeds and autolinking resolves both modules; the Gradle APK
build was not run here (no Android SDK) — CI is the check.

## 15. v1.9 views: day/night (A8), climbs (A7), corner replay + g-g (A4), same road (A3) (2026-11-03)

App side of core 0.3.0 / CONTRACTS v1.9 (§5.1 `light`/`climbs`, §5.5 corner trace, §5.6 same road), following the
integrator's notes in `docs/research/engine.md` §13 and the presentation rules of PHASE2_PLAN §3.4.

**Types.** `src/engine/types.ts` re-exports the v1.9 types (`LightSummary`, `ClimbSummary`, `GradeSegment`, `CornerTrace`,
`AnalysisNote`, `SameRoad*`) type-only from the engine package's zod contracts, so they cannot drift; `RideSummary.light`/
`.climbs` are optional+nullable (absent from older cores); `RideExtras` carries `cornerTraces`, `cornerTracesTruncated`,
`analysisNotes`; `StoredRideExtras` is the extras without traces; `RideEngineApi.compareSameRoad(current, previous[])`.

**Storage (migration 3, `src/data/migrations/003_corner_traces.ts`).**
- `ride_corner_traces (ride_id → rides cascade, corner_index, schema_version, trace, sample_count, bytes, pruned_at,
  created_at)`, PK `(ride_id, corner_index)`: one row per corner, so the replay reads ≈ 2.4–4.8 KB for the corner on screen
  instead of the whole ride's ≤ 1.5 MB (engine.md §13.1: the traces were in `rides.extras` and came back with every
  `getRide`). The migration moves traces an older build may have stored in `rides.extras` and removes the key (tested).
- `saveRideResult` writes `rides.extras` without traces and replaces the ride's trace rows in the **same transaction**
  (a re-analysis replaces them; a failing save leaves the previous ones: tested). Rows are inserted 100 per statement.
- **Retention (chosen): newest 50 rides by start time keep traces, and the kept total stays ≤ 32 MB, newest first; the ride
  just saved or re-analysed always keeps its own** (so at most 51 for a moment). Why both: 50 × the 1.5 MB budget would be
  75 MB in the worst case; 32 MB ≈ 13 three-hour rides or ≈ 50 typical 1 h rides (≈ 0.4 MB each). A pruned corner keeps its
  row with `trace = NULL`, so the replay says "no longer kept — re-analyse to bring it back" rather than "not recorded".
  Runs inside every save; also `pruneCornerTraces()`.
- Delete ride: hard delete cascades; a synced tombstone deletes its traces explicitly (local-only data). Delete-all wipes the
  table. **Export lists traces as metadata only** (no samples; `EXPORT_NOTES` in the file and on the Privacy screen).
- `getCornerTrace(rideId, index)` → `ok | pruned | missing`; `getCornerTraces(rideId)` for tools. Only the replay reads it.

**Same road.** `rideService.compareSameRoad(rideId)`: `getSameRoadInputs` builds `{"summary":…,"corners":[…]}` **in SQL by
string concatenation of the stored JSON columns** (no `JSON.parse`/`stringify` in JS, engine.md §13), for the current ride
and for earlier own rides (`started_at <` current) whose route bbox overlaps the current bbox grown by 60 m (matching pairs
points within 30 m), self-checks and deleted rides excluded, newest first, `LIMIT 50`. Nothing is sent when no candidate
exists. It never runs on the stop path: the summary's `SameRoadCard` starts it after mount through react-query (cached
under `rides/sameRoad/<id>`, invalidated by any ride change), and the engine runs it on its background thread.

**Presentation (pure, unit-tested in `src/analysis/v19.test.ts`).**
- `analysis/light.ts`: day / civil twilight / night time + distance with ± and confidence (units per settings), share bar,
  transitions ("night from 3:06:40 into the ride, ± about 1 min"), unclassified time, "the Sun's position only — not street
  lighting". A measured 0 with sd 0 shows no "± 0 s". null → "Not available: no GPS position or GPS time"; absent → re-analyse.
- `analysis/climbs.ts`: per climb/descent length ±, signed height ±, mean and steepest grade ± in %-points, confidence;
  GNSS-only says "no barometer … never high confidence" and the thresholds in the rider's units; empty/truncated explained.
- `analysis/cornerTrace.ts`: replay model (time from entry, speed in units, bike lean labelled "≈ bike lean (est.)" with ±
  when ESTIMATED and effective lean drawn beside it, long/lat g, braking spans, entry/apex/exit, peak "acceleration used");
  SVG path builders that put **low-confidence segments in a separate faded, dashed path** and **break the line at missing
  data** (never interpolated); g-g scale (0.25 g steps, ≥ 0.5 g, ≤ 1.25 g; rings are scale marks, "not a grip limit").
- `analysis/sameRoad.ts`: HIGHER/LOWER named only where core flagged them, with "by 7 km/h (± 1 km/h)"; NO_CLEAR_CHANGE →
  "no clear change"; **NOT_COMPARABLE → "can't compare" + reason, never "no change"**; earlier runs newest first by date,
  corners in this ride's order, dates only (no clock times, no durations, no ranking words: tested on the engine fixture).
  Braking change only with core's `changed`; bike lean omitted when neither run has it.
- When `extras.analysisNotes` holds `LIGHT_FAILED` / `CLIMBS_FAILED` / `CORNER_TRACES_FAILED`, the section says the analysis
  wasn't available instead of drawing an empty section.

**Screens.** Summary: `SameRoadCard`, `LightCard`, `ClimbsCard` (`features/summary/RideFeatureCards.tsx`). Corner detail:
`ReplayCard` → `features/analysis/CornerReplay.tsx` (Skia: three time charts with braking shading and markers, g-g plot with
the peak marked, scrub + Replay button, readout). New route `ride/[rideId]/same-road` (`features/sameRoad/SameRoadScreen.tsx`).

**Smoothness (audit-app rules).** Paths are built once per trace and width (`useMemo`, memoised chart components). The
cursor is a Reanimated shared value moved by a Pan/Tap gesture on the UI thread and drawn through `useDerivedValue`; React
re-renders only when the rider lets go or the replay ends (readout). Perf test (`cornerReplay.perf.test.tsx`, React Compiler
on): mount builds 5 series paths + 1 g-g path; **60 scrub frames → 1 commit, 0 path rebuilds** (`{"readoutAt":1,"commit":1}`);
Replay → 1 commit.

**Flags** (`src/data/flags.ts`): `daylight_stats`, `climbs`, `corner_replay` default **on** for the internal APK,
`matched_runs` **off** (engine.md §13: a false "lower" on an unchanged simulated run; core's fix is CONTRACTS v1.9.1, which
landed during this work — `apexSpeedMps` is now the corner's slowest speed, so the app labels it "Lowest speed in the corner"
and the ratio "Lowest speed as % of entry" (no superlative that could read as a ranking); the committed engine fixture still holds the pre-fix reply, so app tests inject their
flagged change instead of relying on it). Turn it on after the engine fixture is regenerated and a two-run field check. All four are `RIDER_TOGGLES`: switchable on the
phone in Settings → Feature flags without developer mode (local override, survives restarts).

**Not verified here:** rendering and gesture feel on the POCO X5 Pro (Jest only); Hermes cost of the SQL string build +
JSI transfer for 50 long rides (expected a few MB; measure before turning `matched_runs` on).

Commands (in `app/`): `npm run typecheck` → exit 0; `npm run lint` → exit 0; `npx jest --ci` → 30 suites, 271 tests passed
(baseline before this work: 26 suites, 237 tests).

## 16. Crash alarm screens and Bike Health (flags `crash_detection`, `obd_bike_health`, 2026-11-04)

Both features stay **off by default**; Settings → Feature flags now lets the rider switch them on locally for testing
after an "experimental" warning dialog (`EXPERIMENTAL_TOGGLES` in `data/flags.ts`; remote values still never turn
`crash_detection` on). Switching sends `setFeatureFlags` to the engine at once; crash detection applies from the next ride.

### 16.1 Emergency & crash alarm (`features/crash/`, Settings → Emergency & crash alarm)

- Contacts (≤ 5, name + phone, validated exactly like the engine: optional `+`, 7–15 digits) and an optional rider name
  live in `app_meta` (`emergency_contacts_v1`): on this phone only, included in "Export my data", removed by "Delete all
  data" (which also clears the engine's copy). No migration was needed.
- Consent (d) of ARCHITECTURE §6 is a separate, append-only `consents` row (`crash_detection`) with its own notice
  (`SOS_NOTICE_VERSION`, SHA-256 of `SOS_NOTICE_TEXT`); withdrawing is as easy as giving. Only a consent for the current
  notice version reaches the engine (`consentGranted`), and the engine arms nothing without it.
- "What happens on this phone" is computed from the engine's `getCrashAlarmStatus` (SMS permission, telephony, full-screen
  permission, notification channel, alarm volume) and says plainly whether the SOS is sent automatically or the SMS app
  opens for someone to press Send (engine.md §15.3). Buttons open the SMS prompt (with the Android 13+ "Allow restricted
  settings" hint when it is refused), the full-screen-intent page and the alarm channel.
- "Test the alarm" runs the engine's full flow (30 s, sound, vibration, lock-screen activity) and ends with the SMS that
  *would* have been sent; nothing is sent. The engine refuses a test while a real alarm runs.

### 16.2 Bike Health (`features/obd/`, Settings → Bike Health)

- Pairing: Bluetooth permission (Android 12+ `BLUETOOTH_SCAN` with `neverForLocation` + `BLUETOOTH_CONNECT`, via
  `requestPermission('bluetooth')`; blocked → app settings), 8 s BLE scan filtered by adapter names, tap to connect
  (ELM init with K-line fallbacks can take ≈ 40 s). Errors are mapped to plain causes (Bluetooth off, no ECU answer: cable /
  ignition, timeout).
- Live data at 2 Hz from `obdGetLive` (also during a ride) shows **only the signals in the bike's Mode 01 bitmaps**, the
  rest listed as "Not supported by this bike"; stale values are "—". The riding screen gets one fixed line (RPM, coolant,
  ECU volts, MIL) only when `LiveMetrics.obd` is present (`ObdLiveStrip`), so nothing changes for riders without an
  adapter (the strip subscribes itself; the live-screen render budget is unchanged: `livePerf.perf.test` passes).
- Gear (`gear.ts`): k = rpm / road speed is constant per gear with the clutch engaged; steady samples (consecutive k
  within 3 %, ≥ 3 m/s, ≥ 1,000 rpm) feed a 1.5 % log-bin histogram, peaks ≥ 12 samples and ≥ 6 % apart are gears (largest
  k = 1st). No gear (null) when stopped, shifting, clutch in or unmatched (> 4 %). The number is the position among gears
  **seen so far** and the screen says "may be low until every gear has been used"; confidence `low` with < 4 learned
  gears, ≤ `medium` with GPS speed (≈ 1 s lag vs RPM), `high` only with the bike's speed PID, ≥ 4 gears and ≤ 2 % match.
  Learned ratios persist per bike in `app_meta`. Simulated 5-speed test: ratios within 2 %, gear 3 `high` with bike
  speed, `medium` with GPS, null between gears; with only 3rd/4th seen it honestly reports "2 of 2 seen, low".
- Fault codes (Mode 03 stored + Mode 07 pending, read-only, never cleared). Classification by SAE J2012 structure:
  P0/P2/P34–P3F, C0/B0/U0 generic; P1, P30–P33, C1/C2/B1/B2/U1/U2 **manufacturer code** ("ask your service centre");
  C3/B3/U3 reserved. Plain-language texts are bundled for the **3,705 generic P0xxx codes** from obdex
  (https://github.com/foerbsnavi/OBDex, data CC0-1.0, file `data/generic/P0xxx_enriched.yaml`, commit
  `1cfa1e1d1d17ad395791b5b3288bf9d3bc0bbdf4`, fetched 2026-11-04; each entry cites SAE J2012 and regulatory/OEM sources):
  title, first sentence(s) of the description (≤ ≈ 260 chars), up to 3 likely causes, limp-mode flag
  (`features/obd/data/dtcP0.json`, 1.5 MB, loaded on first use; rebuilt by `data/extract_dtc.py`). The screen notes that
  these texts are written for OBD-II vehicles in general (mostly cars). Each read is kept per bike in `app_meta` (≤ 30).
- Trends per bike use what each ride already stores (`RideSummary.obd`: coolant max, ECU-voltage min, codes seen) and
  compare the last ride only with **this bike's own** history (≥ 5 earlier rides; coolant ≥ 8 °C above its median; ECU
  voltage < 11.8 V), never with other bikes.

### 16.3 Tests

`features/crash/emergency.test.ts` (phone rules = engine's, app_meta export/wipe, consent version gating, withdrawal,
plain-fake no-op, honest checklist), `features/obd/obd.test.ts` (code families, P0 texts, gear learning, trend query and
notes), `features/__tests__/safetyScreens.test.tsx` (Emergency flow incl. test alarm, the warned experimental toggle,
Bike Health off state, scan → connect → only-supported values → codes with manufacturer marking, no clear call),
`modules/ride-engine/src/__tests__/safety.test.ts` (wrapper decode, event validation, rejections, unavailable engine).

## 17. Braking practice drills (A5) and breaks & voice prompts (A6) (flags `braking_drills`, `break_reminder`, `voice_prompts`, 2026-11-04)

### 17.1 Braking drill (`features/drills/`, Rider → Practice: braking drill → `/drills`)

Flow: **safety first** card (empty closed area, never a public road or traffic, full gear, dry level surface, room
around, squeeze don't grab, start at 20 km/h, stop if tired) with a "I am in an empty, safe place with full gear"
switch that must be on before Start → target 20/30/40 km/h → where the phone is (trouser, jacket, bag, mounted; the
jacket/bag note says timing is not shown) → Start records a self-check ride (`rideService.startRide({ selfTest: true })`)
and remembers it as the pending drill (`app_meta` `drill_pending`) → `/drills/braking` guides live from the 5 Hz metrics:
warm-up (≈ 1 min of riding first, so core learns the forward axis; GNSS-sourced stops are low, audit H7) → ready →
run-up → at speed → braking → stop counted (only after reaching the target, haptic) → hold to finish → the engine
measures the stops (`analyzeBrakingDrill`) → `/drills/<session>`.

**40 km/h cap, twice.** Live: two ticks (0.4 s) above 40 km/h + 0.3 m/s end the drill: stop, delete the recording, keep
nothing, explain why. In a pocket the screen is off and JS gets no live ticks, so the second guard is core:
`overSpeedCap` (any speed above the cap) → the session is discarded with a message. The safety copy says both.

**Result screen.** One cue first (most stops below 0.25 s build-up → "practise a progressive squeeze, about half a
second"; varied stops not within measurement noise → "same squeeze every time first"; consistent → "a little firmer next
session"). Consistency (from 3 stops; "very consistent" only when the spread is within the phone's own noise). Comparison
**only with the rider's own earlier sessions** from a similar speed (±5 km/h, newest five), on the MFDD (independent of
the start speed); a change is called only beyond 2 × the combined standard error, otherwise "no clear change". Per stop:
peak and average deceleration in g and m/s² with ≈/± and confidence, stopping distance (m with one decimal — the ride
formatter rounds to 10 m) from v₀, stop time, build-up (or why it is hidden). "Not counted" lists excluded stops with
reasons. "What the numbers mean": peak vs MFDD, distance from brake onset and **no reaction time**, and context:

| Context line | Source |
|---|---|
| Everyday stops ≈ 0.15–0.25 g; MSF 100 average braking ≈ 0.18 g; the founder's own firm stop 0.25 g | VTTI MSF 100 naturalistic study slides (figures read from search summaries of the slides; garbled text, treat as approximate); docs/research/field-test-1.md (2.45 m/s² max braking) |
| Planned hard braking, experienced riders with ABS: 6.24–7.71 m/s² (0.64–0.79 g) | Huertas-Leyva et al., "Does ABS ensure good performance in emergency braking for less skilled motorcyclists?", Accident Analysis & Prevention 2023 (pubmed 37348453) |
| Emergency stops without ABS ≈ 0.6–0.7 g on average, novices lower | Vavryn & Winkelbauer 2004 as reported by the IIHS 2011 review and secondary articles (0.67 g non-ABS average) |
| Commuter/scooter (catalog `leanClass`): drum or CBS brakes and narrow tyres → expect lower; compare with yourself | [estimate] from the bike class; the catalog has no brake data |

Never a target, never a ranking: the phone cannot measure grip.

**Storage.** Sessions are `app_meta` rows `drill_session:<id>` (JSON with the core result) — no migration (another
module is adding tables in parallel), and the data export and "Delete all data" cover `app_meta` already (test). The
recording stays a hidden self-check ride; deleting a session deletes it and its raw data. A drill stopped elsewhere (live
screen, app closed) is measured the next time `/drills` opens (`resumePending`).

### 17.2 Breaks & voice prompts (`features/voice/`, Settings → Breaks & voice prompts)

The rider's choices (`app_meta` `voice_prefs`: reminder on/off, 1–3 h, voice on/off, Spoken / Notification sound only,
summary off/15/30/60 min) combine with the flags into the engine settings (`effectiveVoiceSettings`: a flag that is off
wins). `VoiceSyncHost` (mounted beside `ReminderHost`) pushes them at start, after any `['flags']` invalidation (the
Feature-flags screen) and after a units change; a failure is harmless (the engine defaults are reminder on, voice off).
Copy: "This is a time rule … it does not measure tiredness"; the YouTube/pausing explanation and the "Notification
sound only" fallback; silent/DND/calls respected; nothing during hard braking or a corner; "Play a test prompt" shows
why a prompt was not spoken (silent mode, DND, call, focus refused, no TTS voice). Flags: `braking_drills` on,
`break_reminder` on (notification), `voice_prompts` **off** (founder switches it on to test); all three are rider
toggles in Settings → Feature flags.

### 17.3 Tests

`features/drills/drills.test.ts` (live machine: warm-up, run-up, counted stop, slow roll not counted, cap abort only
after 0.4 s; own-history comparison clear/no-clear/none and ±5 km/h; cue variants and no "reaction"; low-confidence reps
excluded; sourced context; start → finish saves and hides the ride; over-cap discards and deletes raw; abort; stopped
elsewhere measured later; > 40 km/h rejected; export/wipe include sessions; engine without the calls →
UNSUPPORTED_PLATFORM; prefs lenient parse, flags win, sync never throws), `features/drills/drillScreens.test.tsx`
(Start disabled until safe; live guidance, counted stop and the over-cap end with nothing kept; result screen g + m/s²,
first-session text, sources, jacket hides timing; breaks screen time-rule copy, voice gated by its flag, test outcome
text), `modules/ride-engine/src/__tests__/drillVoice.test.ts` (schema accepts the real core output fixture, options sent
as JSON, strict validation, rejections, voice round trip, unavailable engine).

Perf: the drill screen processes ticks in a zustand transient subscription and re-renders only on a phase or count
change; the current speed is its own selector component that returns the drawn string (audit-app P2).
