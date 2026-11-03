# Audit: app performance, displayed values and robustness (before the first real ride)

Date: 2026-11-03 · Scope: `app/src`, `app/app.config.ts`, `app/plugins/` on branch `claude/lucid-pasteur-2ybaz7` · Target phone: POCO X5 Pro
(HyperOS, Snapdragon 778G, 120 Hz) · Founder bar: every number correct, the riding screen smooth and real-time.
Not changed: `app/modules/ride-engine/**` (another agent owns it now), `core/`, other docs.

Method: read the live path end to end (engine `onLiveMetrics` JSON → `createRideEngine` zod decode → `EngineBridge.subscribeLive` →
zustand `liveStore.setLive` → `useLive` selectors / `useLiveSharedValue` → Reanimated shared values → Skia dial and g-ball), the stop →
summary path, the Journal/Atlas/Rider data paths, every route's crash surface, and re-checked the still-open items of
`docs/research/audit-displayed-numbers.md` plus the bike-lean UI added after it.

**Important context found during the audit:** `app.config.ts` sets `experiments.reactCompiler: true`, so the APK is built with the React
Compiler, but Jest was not (babel-preset-expo enables the compiler only when the bundler caller says `supportsReactCompiler`). Render counts
from the normal Jest projects therefore overstate what the phone does. A new Jest project **`perf`** (`src/test/compilerTransformer.js`,
`jest.config.js`) compiles the app's own sources with the compiler exactly as Metro does, and a guard test checks the compiler output is
really present. All render counts below are from that project unless marked "compiler off". (Compiler bail-outs seen: `LeanArc` is not
compiled because of an `eslint-disable react-hooks` comment — harmless, its parent memoises it.)

## Measurements

Scenario (`src/features/__tests__/livePerf.perf.test.tsx`): Garage (Home) mounted in a stack with the live screen pushed on top, as in the
app; 25 ticks = 5 s at 5 Hz of steady riding (clock advancing, speed/lean/g jitter below display resolution, a new `gnss` object each tick).

| Build | `Text` renders / 25 ticks | Garage commits | Live-screen commits | Gauge components re-rendered |
|---|---|---|---|---|
| Before, compiler on (= APK 0.2.8) | 111 | 25 (every tick) | 25 | 0 |
| Before, compiler off (Jest default) | 1,125 | 25 | 25 | LeanArc + GBall every tick (125 hook calls) |
| **After, compiler on** | **19** | **5** (the clock, once a second) | **5** | 0 |
| After, compiler off | 62 | 5 | 5 | 3 hook calls in 25 ticks |

Other measurements (labelled):

- `Intl.DateTimeFormat` per call vs cached, 900 `localParts` calls (≈ 300 Journal rows × 3): 65–91 ms vs 9–12 ms on **Node 22 / V8**
  (`/tmp` scratch benchmark). Hermes was not measured; its `Intl` is at least as costly per construction, so the ratio is a lower bound
  (code-reading estimate).
- Rolling-profile aggregate input: one RIDE profile is 1.7 KB (fixture); 300 rides → 0.59 MB JSON, 1.6 ms to stringify on V8. The JS cost is
  small; the native aggregate over all profiles is not measurable here (no device), so P4's benefit is stated as robustness plus one native
  round trip removed from the stop → summary path, not as a measured time.
- Needle tween: verified in the perf test that all 125 gauge updates use `Easing.linear` (was the `withTiming` default ease-in-out).

## Findings

Severity: **H** = wrong/misleading number or a crash/hang on a likely path; **M** = visible jank, latency or robustness gap on a plausible
path; **L** = minor/edge. Evidence line numbers are after the fixes.

| ID | Sev | Evidence (file:line) | Scenario | Fix / deferred |
|---|---|---|---|---|
| R1 | H | `src/app/**` (no route exported `ErrorBoundary`); now `src/features/boot/RouteErrorBoundary.tsx`, every route file, `src/app/_layout.tsx:22` | Any render exception (e.g. a stored ride from an older/damaged build missing a block, a future contract drift) unmounts the whole tree; in a release build an uncaught JS error closes the app — mid-ride the rider loses the screen and must reopen it. | **Fixed.** Each route exports an expo-router `ErrorBoundary`: "This screen could not be shown — your rides are safe, a recording keeps recording", Try again, Go to the Garage; error sent to Sentry only when consented (`services/reportError.ts`). Root layout has a self-contained fallback. Tests: `robustness.test.tsx` (a summary row with `dataQuality` removed shows the fallback instead of throwing; every route file exports a boundary). |
| P1 | M | `src/features/home/HomeScreen.tsx:41` (was `useLiveStore((s) => s.live)` in `HomeScreen`) | The Garage stays mounted under the live screen. It subscribed to the whole `live` object, so the Garage re-rendered on **every** 5 Hz tick for the whole ride, while hidden (25/25 commits, 50 extra `Text` renders per 5 s with the compiler). | **Fixed.** `RecordingBanner` is the only part that reads live data and selects the drawn strings (clock, distance text) → commits once a second, rest of the Garage never. Test: `livePerf.perf.test.tsx` (`commit:home` ≤ 5, `BikeArt` 0). |
| P2 | M | `src/features/live/LiveRideScreen.tsx:322–515` (StatusRow, SpeedBlock, LeanBlock, GBlock, HealthBlock) | Selectors returned raw floats and the `gnss` object, so every tick re-rendered every block even when nothing visible changed (clock shows seconds, lean whole degrees, g two decimals). | **Fixed.** Selectors return the formatted text that is drawn; a tick re-renders a block only when its pixels change. 111 → 19 `Text` renders / 5 s (compiler on), 1,125 → 62 (compiler off). Same output; existing live-screen tests unchanged and green. |
| P3 | M | `src/features/live/useLiveValue.ts:13` | Gauges (lean needle, wedge, max triangles, g-ball) tweened with `withTiming`'s default ease-in-out (180 ms) at 5 Hz: the needle decelerates to a stop at each sample and re-accelerates — a visible 5 Hz pulse instead of smooth motion, worst on a 120 Hz panel. Animation itself correctly runs on the UI thread (shared value set from a zustand subscription, no React render). | **Fixed.** `GAUGE_TWEEN = { duration: 180, easing: Easing.linear }`: steady motion toward each sample, still < one tick (200 ms) of added lag. Test asserts every gauge update uses linear easing. |
| P4 | M | `src/services/rideService.ts:74,152` | Stop → summary awaited `recomputeRolling()` (read every RIDE profile + native aggregate) **before** the ack and navigation. It grows with ride count, and if the aggregate threw, `stopRide` rejected after the ride was already saved: "Could not finish the ride", no ack, the result re-saved and failing on every drain. | **Fixed.** Save → ack → navigate; the rolling recompute runs after, serialised in one queue (delete/re-analyse/daily refresh use the same queue, so no stale-profile race), failures are logged, not thrown. New `rollingIdle()`. Tests: failing aggregate still acks and resolves `stopRide`; ack precedes the aggregate. |
| P5 | M | `src/format/time.ts:58` | `localParts` built a new `Intl.DateTimeFormat` on every call; the Journal formats each row's date ~3× per render, `getTrends` once per ride. With hundreds of rides this is tens of ms of JS per render (see measurement). | **Fixed.** One formatter per zone (bounded cache; a rejected zone is remembered and falls back to the device zone). Test: one construction for 302 calls, correct PST/PDT answers across the DST switch. |
| R2 | M | `src/features/live/LiveRideScreen.tsx:162`; `src/engine/liveStore.ts` `setActiveRide` | When the engine ends the ride itself (low storage, engine error) or a stop's save fails after the engine already stopped, the live screen said only "No ride in progress — start a ride from the Garage" and dropped the error; the store's `lastFinishedRideId` was never used. | **Fixed.** "The ride has ended — the recording stopped and the ride was saved" + Open the ride summary; a failed stop's error stays visible. A new active ride clears the notice. Tests in `robustness.test.tsx`. |
| R3 | L | `src/analysis/dataQuality.ts:158` | A warning code from a newer engine (release builds pass unknown values through) rendered an empty banner. | **Fixed.** Falls back to "Recording warning: <code in words>". Test. |
| P6 | L | `src/features/history/HistoryScreen.tsx`, `RideCard.tsx` | `groupByMonth` and `decodePolyline` run in render. | **No change needed**: with the compiler (APK) both are memoised (verified the compiled output caches them); FlashList v2 virtualises, keyset pages of 30, `rides_started_at` partial index covers the query. |
| P7 | L | `src/features/atlas/AtlasScreen.tsx:54`, `src/data/hooks.ts` `useAtlasRoutes` | Atlas decodes up to 1,000 polylines and builds the fog on the JS thread in one `useMemo` on first open. | **Deferred** (not on the riding path; code-reading estimate only, needs a profile with real ride counts). Option: cache per ride count, or compute in chunks. |
| P8 | L | `app/modules/ride-engine/src/createRideEngine.ts:105,175` | Every live tick and the stop result are zod-validated in release (`warn` mode). Per tick this is small; for a long ride the full `RideResult` (corners ~1.2 KB each) is parsed and validated on the JS thread during stop. | **Deferred — engine-owned file.** Suggest `warn` → validate a sample of live ticks and validate results off the critical path. |
| P9 | L | `src/features/boot/RootNavigator.tsx`, `src/features/boot/boot.ts` | Cold start reads settings twice (boot, then `useSettings` before the splash hides). | **Deferred**: a few ms of SQLite (code-reading estimate); not worth a change the night before the ride. |
| U1 | L | `src/analysis/live.ts:72` | Sunlight `auto` switches at brightness ≥ 0.9, but with auto-brightness on, Android often reports the user's slider value, not the auto level, so `auto` may never switch. Default is `off` and the manual toggle works. | **Deferred** (needs on-phone check / light sensor). Founder: use the Sunlight toggle on the riding screen. |
| U2 | L | `src/features/live/LiveRideScreen.tsx:416` | With an estimated bike lean, the one-line note ("bike lean, estimated ±3° · effective 25° · medium") can be cut with "…" on a narrow screen, hiding the confidence word (the number itself carries "≈" for medium). | **Deferred** — layout/design change; check on the phone first. |
| U3 | L | system | HyperOS may run third-party apps at 60 Hz unless the display is set to 120 Hz/"custom" for the app. | **Not code.** Founder: Settings → Display → Refresh rate → 120 Hz. |
| U4 | L | `src/features/live/LiveRideScreen.tsx` SpeedBlock | A speed with a value but `null` confidence is muted without the word "rough". The engine always sends a confidence with a value (contract §3), so not reachable from a conforming engine. | Deferred, documented. |

### Re-check of `audit-displayed-numbers.md`

H1–H4 and M1–M14: present in code and covered by their tests (spot-checked M1/M2 Garage and Atlas `displayMeasured`, M10 title, M11 row
"(rough)", M12 lean-usage labels, M13 live distance "rough estimate", M14 live g confidence). L1–L7, L9–L15: fixed in code
(`formatDistance` round-first, `formatSdDistance`, fatigue `formatNumber`/`formatDurationWords`, bar ticks, self-test `Math.floor`,
`WARN_FREE_BYTES` + 1000-based bytes, `formatNumber` counts, `formatRadius` corner length, lean-confidence glyph, unknown route band, 0.05 s
gap rule, corner-detail `formatSd`, licence "≈"). **Still open: L8** (Garage week uses the device zone; trend buckets use each ride's zone —
only differs for a ride recorded in another time zone near Sunday/Monday midnight). Bike-lean UI: live dial and numbers use the same
selector (`liveLeanView`), max L/R are magnitudes per CONTRACTS §4, summary/corners fall back to effective lean for older results, records
stay ranked by effective lean — no defect found.

Verified OK on the live path: the dial/needle/g-ball are driven by shared values from a zustand subscription (no React render per tick) and
animate on the UI thread; the live subscription is ref-counted, released on blur and on background, and re-made on foreground; keep-awake
only while focused; the brightness poll (10 s) only in `auto` and only while focused; no other timers run during a ride; late ticks from an
ended ride are dropped (`liveStore.setLive`).

## Commands and results (run in `app/`)

| Command | Result |
|---|---|
| Baseline before changes: `npm run typecheck && npm run lint && npx jest --ci` | exit 0 · 19 suites, 167 tests passed |
| `npx jest --ci --selectProjects perf` before the fixes | 1 failed: `{"Text":111,"commit:home":25,"commit:live":25}` |
| `npx jest --ci --selectProjects ui --testPathIgnorePatterns /node_modules/ -- src/features/__tests__/livePerf.perf.test.tsx` (compiler off) | before: `{"Text":1125,"BikeArt":25,"gaugeHook":125,…}`; after: `{"Text":62,"commit:home":5,"commit:live":5,"gaugeHook":3}` |
| After: `npm run typecheck` | exit 0 |
| After: `npm run lint` | exit 0 |
| After: `npx jest --ci` | exit 0 · **21 suites, 178 tests passed** (perf: `{"Text":19,"commit:home":5,"commit:live":5}`) |

## Files changed

`app/src/features/live/LiveRideScreen.tsx`, `app/src/features/live/useLiveValue.ts`, `app/src/features/home/HomeScreen.tsx`,
`app/src/services/rideService.ts`, `app/src/services/rideService.test.ts`, `app/src/services/sentry.ts`, `app/src/services/reportError.ts` (new),
`app/src/format/time.ts`, `app/src/format/format.test.ts`, `app/src/analysis/dataQuality.ts`, `app/src/engine/liveStore.ts`,
`app/src/features/boot/RouteErrorBoundary.tsx` (new), every route file under `app/src/app/` (one `ErrorBoundary` re-export line each),
`app/src/features/__tests__/livePerf.perf.test.tsx` (new), `app/src/features/__tests__/robustness.test.tsx` (new),
`app/src/test/compilerTransformer.js` (new), `app/jest.config.js` (adds the `perf` project; the `ui` project ignores `*.perf.test.tsx`).
