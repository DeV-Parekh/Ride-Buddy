# Core accuracy audit (2026-10-12)

Scope: every number `/core` shows a rider, live (`LiveMetrics`) and post-ride (`RideSummary`, `Corner`,
`RidingStyleProfile`), checked against physics, [CONTRACTS](../CONTRACTS.md) §2–§5 and the research basis
[core.md](core.md). This is a findings report only: no source file was changed.

Severity scale:
- **high**: a wrong value is likely to be shown to the rider, often with a confidence that hides it;
- **medium**: confidence overstated, a sanity bound missing, or the quantity untested in adverse conditions;
- **low**: a cosmetic or internal inconsistency.

---

## 0. Baseline and method

### 0.1 Test suite (baseline)

| Command | Result |
|---|---|
| `cd core && ./gradlew check` | `BUILD SUCCESSFUL in 2s`. Every task was `UP-TO-DATE` or `FROM-CACHE`, so no test ran. |
| `cd core && ./gradlew check --rerun-tasks` | `BUILD SUCCESSFUL in 2m 8s` |

The JUnit XML of the second run (`core/build/test-results/jvmTest/*.xml`) holds:
- **153 tests in 40 suites**;
- **0 failures, 0 errors, 0 skipped**;
- 110 s of test time.

The suite is green. Every finding below concerns conditions that the suite does not exercise.

### 0.2 Probe experiments

To test the hypotheses from code reading I copied `core/` into the session scratchpad. That copy is not in the
repository. I added three probe test classes that only print results (no assertions) and ran them with
`./gradlew jvmTest --tests '*Probe*Test*' -i`. They use the existing simulator unchanged (`SimHarness`, `RouteBuilder`,
`SimOptions`).

Each probe below has an ID used throughout the report and a sketch of its route in `RouteBuilder` terms. The raw
output is in the appendix (§6). Each probe ran with 1–3 seeds, so these are indications, not statistics.

| ID | Scenario (route sketch) |
|---|---|
| P1 | Flat 40 min straight at 15 m/s, no barometer. GNSS position σ 1.5–4 m (open sky) and 5–10 m (urban). |
| P2 | Highway: 900 s cruise at 25 m/s, then a hard brake (6 m/s², 0.3 s ramp, jerk 20 m/s³). |
| P3 | 60 s GNSS outage on a **straight at constant 20 m/s** (flyover, underpass, tunnel). MOUNTED with and without engine vibration (EV scooter), THIGH, JACKET. |
| P4 | Recording starts while already riding at 15 m/s: the first 30 s are dropped, then the first fix's Doppler speed gets +15 or +30 m/s. |
| P5 | Urban stop-and-go: 12 × (4 m/s, crawl at 1.2 m/s, stop 25 s). Doppler σ 0.4–0.7 m/s, position σ 5–10 m, multipath 3 %. |
| P6 | 25 potholes (3 g at the mount) and 6 speed breakers on a straight. |
| P7 | Twisty road (`Scenarios.twisty`, 30 corners) for all placements, comparing live with post-ride values. |
| P8 | Twisty road: onset jerk of braking events against the truth jerk. |
| P9 | City junctions: 20 × 90° turns of radius 6–15 m at 3.5–6.5 m/s. |
| P10 | Twisty road, BAG and JACKET: maxima against the truth. |
| P11 | Insights for BAG. A highway with 10 abrupt brakes (jerk 20 m/s³), MOUNTED against THIGH. |
| P12 | Engine-vibration aliasing (`halAntiAlias = false`), MOUNTED. |

---

## 1. Summary of findings

### 1.1 High: wrong values likely shown

| # | Finding | Where | Evidence |
|---|---|---|---|
| H1 | **The stillness ZUPT fires at constant speed whenever GNSS is missing.** The stillness test only asks that the gyro and horizontal specific force are calm and that no GNSS speed above 1 m/s arrived in the last 3 s. A rigid mount at constant speed is inertially indistinguishable from rest (Galilean invariance), so in a tunnel, under a flyover or in an urban-canyon dropout the speed is pinned to 0. The bike then goes STOPPED, distance stops accumulating, and the distance stays **HIGH**: gap variance and the chord fallback only apply to MOVING ticks. | `RidePipeline.kt:482-493` (stillness/ZUPT), `:610-625` (distance and gap variance only while MOVING), `RideAnalyzer.kt:440-471` (gap bridging skips non-MOVING ticks), `SpeedSmoother.kt:120` (offline ZUPT from the STILL flag) | P3, MOUNTED (with and without vibration): 92–93 % of tunnel ticks STILL; live speed 0 at 20 m/s (error −20 m/s); MOVING on only 12–13 % of ticks; **distance −34 % labelled HIGH**. THIGH/JACKET are unaffected (+2.6 … +3.2 %, MEDIUM/LOW) because body sway keeps the gyro busy. |
| H2 | **A bogus first Doppler speed initialises the speed filter and becomes the maximum speed.** `gnssUpdate` initialises from the first measurement without any gate. `GnssSanitizer` has no upper speed bound. The max-speed window (1 s at fresh GNSS) can be covered by one fix. | `SpeedFilter.kt:106-110`, `GnssSanitizer.kt:27`, `RidePipeline.kt:664`, `RideAnalyzer.kt:545-557`, `LiveExtremes.kt:48` | P4, MOUNTED, truth max 15 m/s. First fix +15 m/s: summary max **24.7 (MEDIUM)**, live max **29.9 (HIGH)**. First fix +30 m/s: summary **34.4 (MEDIUM)**, live **44.9 (HIGH)**. THIGH was unaffected in this seed. |
| H3 | **GNSS-only elevation gain is mostly noise on flat roads.** The altitude smoother assumes white noise (R = vAcc²), while the error is Gauss–Markov with τ ≈ 60 s. The dead-band is only max(3 m, median vAcc). The sd model is 0.15·gain + 5 m, so the sd grows with the spurious gain itself. This is the path the founder's phone takes: the POCO X5 Pro has no barometer. | `Elevation.kt:187` (dead-band), `:198-211` (GNSS-only result, sd), `:247-278` (white-noise smoother) | P1, flat 40 min, truth gain 0: open sky **141–181 m** (MEDIUM for 1 seed, LOW for 2), sd 27–33 m, so about 5σ off; urban **367–457 m** (LOW). P7, flat 13-min twisty ride: 49–76 m (MEDIUM/LOW). |
| H4 | **Braking and acceleration smoothness are computed from GNSS-only acceleration whenever the forward axis has decayed.** The axis regression forgets with τ = 30 s (pocket) or 300 s (mount) *whether or not the interval carried information*. After a few minutes of straight cruising the axis becomes invalid and the speed filter falls back to GNSS_ONLY. In that mode longAccel is a Singer state updated at 1 Hz, so onset jerk is under-read about 6×. The events still feed the trait, with no cap. | `ForwardAxisEstimator.kt:43-47, 53`, `PlacementParams.kt:29`, `RidePipeline.kt:432-436`, `StyleProfileBuilder.kt:96-117`, `LongitudinalEvents.kt:91-107` | P2: axis valid on 2–7 % of cruise ticks in a pocket (15–21 % mounted) and on 0 % in the 60 s before the brake. Onset jerk 2.5–3.7 m/s³ against the true 20. P11, same abrupt riding: **THIGH brakingSmoothness 86 EXCELLENT + `SMOOTH_BRAKING`**, while MOUNTED gives **9 DEVELOPING + `ABRUPT_BRAKING_ONSET`**. THIGH also detected only 7 of the 10 hard brakes. |
| H5 | **Urban stop-and-go: Doppler noise at standstill becomes phantom moving time and distance, at HIGH confidence.** Speed is a magnitude, so noise rectifies at standstill. Any fix above 1 m/s blocks the ZUPT for 3 s and can push the filter over the 1 m/s MOVING threshold. The distance sd is only 0.3 % of distance (plus gaps), and the average-speed sd ignores the moving-time error. | `RidePipeline.kt:482, 489`, `MotionTracker.kt:18-31`, `RideAnalyzer.kt:475, 558-567`, `RideProcessor.kt:268-275` | P5 urban, THIGH: **distance +1.6 / +3.9 % at HIGH** (sd 0.3 %); **moving time +16 … +28 %** (clean GNSS: +6 %, which is the contract's 3 s hold); **moving-average speed −13 … −19 % at HIGH** (sd 0.007 m/s). |
| H6 | **Backpack (BAG) lean feeds maxima, insights and the corner count with MEDIUM/HIGH confidence.** `leanMv` has no placement cap; only the style traits do. The lean-balance and braking-timing insights take their confidence from the corner count alone. | `RideAnalyzer.kt:392-399, 591-599`, `Insights.kt:39-52`, `StyleAggregator.kt:176-177` | P10/P11, BAG: max left lean **12.6° against a true 31.8° at MEDIUM** (sd 4.5°, 4.2σ); max right 20.9° against 31.3° (MEDIUM). **`LEAN_BALANCE_LEFT_LESS` at HIGH** (balance 0.57 on a symmetric road). `MID_CORNER_BRAKING_FREQUENT` at HIGH. 46 corners post-ride and 56 live against 36 true. |

| H7 | **(2026-11-03, fixed in core 0.3.0 / CONTRACTS v1.9.2.) Braking/acceleration peaks from GNSS-only longitudinal acceleration claimed IMU precision.** Before the forward axis is learnt (a ride's first 1–2 min, or after a placement change) a_long comes from the smoothed 1 Hz Doppler and cannot resolve a 1–2 s peak. Separately, every event peak carried only its per-tick sd (3–8 %) although the 3 Hz zero-phase low-pass and 0.2 s mean misread peaks by ≈ 12 % RMS. | `RideAnalyzer.brakingFor`, `sustainedPeak`, `eventStat` | twisty(61, 8), 4 placements × 4 seeds: GNSS-sourced corners read **1.42–1.45 m/s² for a true 2.70 at MEDIUM, sd 0.42–0.44 (−2.8…−3.0σ)**; a mounted trail-braking corner read 3.31–3.56 for 3.98 at **HIGH, sd 0.12 (−3.4…−5.4σ)**. **Fix:** an event with > 20 % GNSS-sourced ticks has an unresolved peak: LOW, sd + 50 % of the value, no jerks (style), trace samples `l`; every event peak (corner `maxDecelMps2`, ride `maxBrakingMps2`/`maxAccelMps2` inside an event) adds 10 % of its value. **After:** 6 seeds × 4 placements, 119 corner peaks: 100 % within 2 sd, worst 1.88σ; the two GNSS-sourced under-reads are LOW (−1.5σ); mounted peaks are MEDIUM (sd 0.35–0.43). |
| H8 | **(2026-11-03, fixed.) Mount reference sd 8× too small, and a mounted ride's "lean offset" in same-road comparisons.** The mount reference averages the filter's down vector over steady straights; its error is correlated over minutes, so the standard-error formula (0.17°) understated it. The 3.7° "offset" was not an ATTITUDE bias: a spurious placement change (MOUNTED → BODY → MOUNTED, 14 % BODY, with GNSS outliers) made the post-ride fall back to KINEMATIC (effective) lean, a few degrees below chassis lean, which was then compared with other rides' ATTITUDE lean. | `MountReference.sdRad` (`RidePipeline.kt`), `SameRoad.compareCorner` | 21 mounted seeds: reference error 0.2–1.3° (RMS 0.7°) against sd 0.17°; ATTITUDE lean RMS 0.70–1.11° against mean sd 0.89–1.04°. Seed 112: KINEMATIC, slope 0.889 against chassis lean. **Fix:** reference sd floor 0.012 rad (0.69°); effective lean is compared only between rides with the same lean method (bike lean always). **After:** reference error within 2 sd on 21/21 seeds; lean sd 1.11–1.17° (still HIGH ≤ 2°); seed 112's ESTIMATED bike lean within 2.5 sd of the chassis truth; ATTITUDE vs KINEMATIC rides flag no lean change. MEASURED bike lean equals attitude lean, so it inherits the sd. The spurious placement change itself remains (placement detector, field calibration). |

### 1.2 Medium: confidence overstated, bound missing or adverse case untested

| # | Finding | Where |
|---|---|---|
| M1 | **Lean methods are mixed.** A mount reports ATTITUDE (chassis roll), a pocket KINEMATIC (effective lean); the chassis value is 10–20 % larger (tyre width). Ride maxima, `leanUsage`, rolling profiles (`max` across rides) and group cards (lean p95 across riders, CONTRACTS §5.4) combine them without the method. P7: mounted max lean 31.8 / 39.0° against an effective truth of 27.7 / 32.5°; a pocket reads within about 2° of effective. | `RideAnalyzer.kt:329-343`, `StyleAggregator.kt:173-183`, `LeanUsage` (no method field) |
| M2 | **`leanUsage.p50/p95` are taken over every moving tick at ≥ 6 m/s, straights included.** p50 then reads the noise floor and depends on placement: 0.3–0.5° mounted, 1–2° pocket, 3–4° bag (P7). There is no confidence field, yet the group cards show p95. | `StyleProfileBuilder.kt:202-204`, `RideAnalyzer.kt:616-620` |
| M3 | **No plausibility bounds on maxima, and the sd of a maximum ignores selection bias.** Nothing rejects lean > 60°, lateral acceleration > 1.2 g or speed > a vehicle limit. P10: BAG max lateral acceleration 13.8 m/s² (1.4 g, LOW). JACKET 8.13 m/s² against a true 6.96 at MEDIUM with sd 0.36 (3.2σ high), because the maximum of a noisy series is biased upward. | `LiveExtremes.kt:42-52`, `RideAnalyzer.kt:550-557, 583-599, 636-646` |
| M4 | **A sustained Doppler bias (NLOS in urban canyons) is forced in** on every third fix with 4×R (`SpeedFilter.kt:120-128`). Only isolated spikes are tested (`GnssRobustnessTest.gnssSpeedSpikesDoNotBecomeMaxSpeed`). | `SpeedFilter.kt:120-128` |
| M5 | **The distance cross-check (`DISTANCE_SOURCE_DISAGREE`) never runs where it is needed.** It needs ≥ 240 s of continuous fixes (no gap > 3 s) at a mean ≥ 5 m/s, so it misses tunnels and stop-and-go, and the H1/H5 errors stay HIGH. | `RideAnalyzer.kt:507-530` |
| M6 | **Speed and distance ignore the placement cap.** CONTRACTS §3.2 lists "placement UNKNOWN or changed → at most medium" as a general cap. Core applies it only to IMU metrics (`cap(i, imu = false)`), although the speed prediction is IMU-driven. This needs a fix or a contract changelog entry. | `RideProcessor.kt:263-266`, `RideAnalyzer.kt:386-390`, `TickFlags.cap` (`RideTrace.kt:72-80`) |
| M7 | **Cornering smoothness depends on speed**, against the CONTRACTS §5.3 MUST: the RMS lateral jerk on the same road grows with v³. The README admits this (§5). | `RideAnalyzer.kt:696-699`, `Scoring.kt` |
| M8 | **Corner consistency gets HIGH from a corner count while its CVs come from classes of n ≥ 3.** A CV from 3 samples has about 50 % relative standard error (README §3.4 says so for fatigue). | `StyleProfileBuilder.kt:142-168` |
| M9 | **Jacket-pocket event jerk is noisy.** P8: onset jerk p10/p90 = 0.17–0.39× / 1.55–2.3× of truth; the median is fine. Per-event scores (fatigue strata) inherit this. | `LongitudinalEvents.kt:91-107` |
| M10 | **Untested adverse inputs:** potholes with a longitudinal impulse (the simulator's pothole is purely vertical), slow torso yaw or look-backs (slew < 40 m/s³, not caught by the body-yaw detector; ride max lean has no GNSS-course cross-check), engine-vibration aliasing (`halAntiAlias = false` is not in the suite; P12 shows mild degradation and no note, and `VIBRATION_ALIASING` is not implemented), handlebar-mount cap (`mountIsHandlebar` is not tested), and EV scooters with no engine vibration. | simulator: `RideSimulator.kt:430-451`; `RidePipeline.kt:516-531` |

### 1.3 Low

| # | Finding | Where |
|---|---|---|
| L1 | Live `longJerkMps3` is read from the committed state, about 1–2.5 s older than the other live values (which are head-predicted). | `RideProcessor.kt:332` |
| L2 | The head-predicted speed sd uses a lag share of 0.5 even in GNSS_ONLY mode, where the committed path uses 1.0. | `RidePipeline.kt:976` vs `:536` |
| L3 | The event peak uses a 0.25 s moving average (half window 2 ticks) and the summary peak a 0.25 s sliding min; the contract says 0.2 s. `hardBrakingEventCount` (from the MA) and `maxBrakingMps2` (from the sliding min) can disagree near 0.6 g. | `LongitudinalEvents.kt:47`, `RideAnalyzer.kt:636-646` |
| L4 | Live elevation gain/loss carry `sd = null` although post-ride has a model. | `RideProcessor.kt:322-323` |
| L5 | The confidence of the ride and corner max lean, and of the corner, comes from one tick (the window centre or the apex), not from the strictest cap in the window as README §3 states. | `RideAnalyzer.kt:597-598, 692, 821-822` |
| L6 | Creeping below 1 m/s after a stop is not counted as distance or moving time. This follows the contract hysteresis; record it as a known limitation. | `MotionTracker.kt:18-31` |
| L7 | H1 interacts with the crash detector: during a tunnel `crashSpeed` falls back to the ZUPT-collapsed v, so a strong pothole there satisfies more of the confirm rule. The flag is off. | `RidePipeline.kt:674-678` |

---

## 2. Per-quantity table

Verdict is **OK** or **issue**. The Tests column names what proves the accuracy target now and the adverse
conditions that are missing.

| Quantity | Method | Code | Verdict | Sev. | Tests / gaps |
|---|---|---|---|---|---|
| Speed, live | 1-D KF [v, b]. Prediction from IMU forward force h·x̂ (gravity-free because x̂ ⟂ d̂). Doppler update lag-compensated (z + ΔV = v + bτ), χ² gate 9, forced after 3 rejections. GNSS-only Singer model until the axis is valid. Head prediction over uncommitted IMU. sd ⊕ lag·a. Confidence = §3.2 rule ∩ GNSS-fresh cap. | `RidePipeline.kt:418-446, 533-537, 759-774, 917-1008`; `SpeedFilter.kt:66-158`; `RideProcessor.kt:261-266` | Physics and signs correct. Issues H1, H2, H5, M4, M6. | high | Twisty (clean GNSS, 4 placements, 3 seeds); 30/90 s tunnel (THIGH, corner inside); 5 isolated spikes; throttling. **Missing:** constant-speed outage on a mount or EV; first-fix glitch; Doppler at standstill; sustained NLOS bias. |
| Speed, post-ride | Offline re-run with the final lag (and the final axis on a rigid mount), then RTS. | `SpeedSmoother.kt:38-208`; `RideAnalyzer.kt:252-274, 386-390` | RTS algebra checked: C = P_f Fᵀ P_p⁻¹, chain breaks at mode switch and pause. Inherits H1/H2/H5 (same init and ZUPT rules). | high | Same as above. |
| Max speed | Sustained 1 s: the minimum over the window must exceed the maximum; eligible with an accepted fix ≤ 1.5 s old, sd ≤ 1, no mock. | `LiveExtremes.kt:15-78`; `RidePipeline.kt:664`; `RideAnalyzer.kt:542-557` | Issue H2. No vehicle-speed bound (M3). | high | Spike test only. **Missing:** first fix, start while moving, two consecutive bad fixes. |
| Avg / moving-avg speed | distance / elapsed and distance / moving time; sd = distance sd / time. | `RideProcessor.kt:272-275`; `RideAnalyzer.kt:558-567` | Issue H5: the moving-time error is not in the sd. | high | **No test of either value against truth.** |
| Distance | ∫v dt over MOVING ticks (trapezoid not used; rectangle at 20 Hz is fine). Across a GNSS gap: ∫v, or the chord when the gap is > 60 s or the mean sd > 1.5. sd = 0.3 %·D ⊕ Σ_gaps(Σσ_v dt). The device uses WGS84 M/N radii (`Wgs84.stepDistance`). | `RidePipeline.kt:610-625`; `RideAnalyzer.kt:433-483`; `RideProcessor.kt:267-271` | Issue H1: gap ticks that are not MOVING get no variance and no chord. Issues H5, M5. | high | Twisty ≤ 1 % HIGH; tunnels (THIGH); multipath. **Missing:** stop-and-go urban, mount in tunnel, crawl. |
| Moving / stopped / elapsed time | Hysteresis: STOPPED below 0.5 m/s for 3 s, MOVING at ≥ 1.0 m/s; walking detector. elapsed = moving + stopped. | `MotionTracker.kt:9-31`; `RidePipeline.kt:606-609`; `RideAnalyzer.kt:130-135` | Conforms to the contract. Wrong under H1/H5. | high | Only the identity elapsed = moving + stopped and pauses are tested. **No accuracy test against truth.** |
| Elevation gain/loss | GNSS-only: constant-velocity KF (R = vAcc²) and dead-band max(3 m, median vAcc). Baro: ISA, LPF τ = 1 s, regression of (baro − GNSS) on [1, t, v²], dead-band 1 m. The reference is locked to the first fix's MSL, otherwise ellipsoid, and never mixed. | `Elevation.kt:106-341` | GNSS-only: issue H3. Baro: OK (HIGH only after ≥ 120 baro samples). MSL/ellipsoid handling OK; a ride whose later fixes lose MSL simply skips them. | high | 3 seeds of ±8 % hills (open sky); baro; baro dynamic pressure. **Missing:** flat ride, urban vAcc, long ride, sd calibration. |
| Lean, live | KINEMATIC φ = atan(v·ψ̇/g₀) with ψ̇ = ω·d̂ − tan φ·(ω·ŷ_h), LPF 1.5 Hz, body-yaw hold, null below 4 m/s and LOW below 6 m/s. ATTITUDE for MOUNTED: atan2(d̂·ŷ₀, d̂·ẑ₀) against a learnt mount reference. sd = sensor ⊕ (0.5° + 3 %) ⊕ 0.15 s·φ̇. | `RidePipeline.kt:507-574, 590-603, 710-727`; `LeanModel.kt:17-54`; `RideProcessor.kt:277-285` | Sign (+right) and the frame are correct, and the coordinated-turn trap is handled. Issues H6 (bag), M1, M3, M10 (slow torso yaw). | med | Steady turn; twisty steady and all-moving; placement change; bag never HIGH. **Missing:** look-back on a straight, potholes, low-speed city turns (P9: OK). |
| Lean at corner entry, apex, exit | Entry/exit: the tick value. Apex: mean over the apex region (smoothed κ ≥ 0.8·κ_max), which removes selection bias. | `RideAnalyzer.kt:686-743, 782-804`; `CornerDetector.kt:140-153` | OK for mount and pocket (README §4.1 per-corner bias ≤ 1°). Bag: H6. | med | `perCornerValuesAreUnbiasedAndHonest`. |
| Max lean left/right (ride, corner) | Live: 0.5 s sustained min. Post-ride: 0.75 s sliding min of eligible ticks (sd ≤ 0.087, ≥ 6 m/s, no body yaw). Magnitudes ≥ 0. | `LiveExtremes.kt:57-63`; `RideAnalyzer.kt:572-599, 811-823` | OK on mount and pocket (P7: live and post-ride within about 1°). Issues H6, M1, M3, L5. | high (bag) | Steady turn ±2.5°. **Missing:** bag maxima, implausible values. |
| Lean usage p50/p95, L/R balance | Percentiles of \|lean\| over all eligible moving ticks; balance from the maxima (contract formula). | `StyleProfileBuilder.kt:202-211`; `RideAnalyzer.kt:604-620` | Issues M2, M1. Balance can be driven by a bad maximum (H6). | med | Formula only (`leanBalanceFollowsTheContractFormula`). |
| Lateral acceleration, live and max | a_lat = v·ψ̇ (orientation-free); max over a 0.25 s sustained window. | `RidePipeline.kt:562-563`; `RideAnalyzer.kt:148, 301-304` | Physics OK. Issue M3 (bias of maxima, no bound). | med | No test of maxima against truth. |
| Longitudinal acceleration, live | a_imu − b̂ (IMU mode) or Singer a (GNSS-only), LPF 3 Hz; sd ⊕ axis·a_lat ⊕ placement noise. | `RidePipeline.kt:575-581`; `RideAnalyzer.kt:257-267, 305-316` | OK with a valid axis (twisty RMS 0.11–0.40 m/s²). In GNSS-only mode it lags and its sd omits the lag × jerk term (H4). | high | `longitudinalAccelerationTracksTruth` (twisty only). **Missing:** highway. |
| Braking events, max braking/accel, hard count | Event: ≤ −1.0 for ≥ 0.3 s, boundaries at −0.3, merged when touching, peak = 0.25 s MA. Hard: ≥ 5.88. Summary maxima: 0.25 s sliding min. | `LongitudinalEvents.kt:42-89`; `RideAnalyzer.kt:141-151, 636-646` | Peaks OK (P2: 5.9–6.7 against 6.0). Issues L3, M10 (potholes). THIGH highway missed 3 of 10 hard brakes (H4). | med | Synthetic peak test; pattern classification. **Missing:** hard-brake count against truth, potholes with x-impulse. |
| Jerk, live | 0.2 s difference of the LPF longAccel. | `RidePipeline.kt:582-588`; `RideProcessor.kt:332` | L1 (stale). Not shown raw. | low | None. |
| Jerk, event onset/release | 0.6·peak / (t₈₀ − t₂₀) on the 3 Hz zero-phase signal. | `LongitudinalEvents.kt:91-122` | OK with a valid axis (P8 median ratio 0.94–1.05). Issues H4, M9. | high | Synthetic only. **No end-to-end jerk test.** |
| Corner detection | Seeds \|a_lat\| ≥ 1, \|ψ̇\| ≥ 0.05, v ≥ 3, held 0.3 s; end quiet 0.3 s or sign flip; merge < 0.5 s; refine at max(0.3, 10 % of peak); heading ≥ 0.35 rad. | `CornerDetector.kt:44-127`; `LiveTrackers.kt:18-105` | OK: twisty 108/108, junctions 19/20 (P9), live count equals post-ride. Bag adds 2–20 extra corners (H6). | med | Twisty, lane change, S-bend, double apex. **Missing:** roundabouts, U-turns, bag. |
| Corner radius | v̄/\|ψ̄̇\| over the apex region; sd ⊕ 2 % model; capped at 2000 m (LOW); confidence by sd/R ≤ 10 % / 25 %. | `RideAnalyzer.kt:826-848, 734-737` | OK (P9 RMS 3–7 %, max 20 %). | low | Twisty radius RMS ≤ 10 %. |
| Corner entry/apex/exit/min speed | `speedMv` at the tick. | `RideAnalyzer.kt:709, 729, 740, 744` | OK (apex RMS 0.09–0.21 m/s twisty, 0.2–0.37 m/s city). Inherits H1/H2. | low | Covered. |
| Braking timing shares | Pattern per corner (precedence MID > TRAIL > BEFORE > NONE, with the documented through-apex case); shares over all corners. | `BrakingPatterns.kt:144-164`; `StyleProfileBuilder.kt:191-199` | OK on mount and pocket (106–108/108). Bag: H6. Shares include low-speed corners and have no confidence. | med | Pattern test. **No test of shares against truth.** |
| Smoothness traits and bands | s(x) = 100/(1 + (x/x₅₀)²) on P50 jerk or lean rate; geometric means; basis-weighted overall; bands per §5.3. | `Scoring.kt`; `StyleProfileBuilder.kt:90-140` | Mapping and bands are correct. Issues H4, M7; the constants are provisional. | high | `smootherBrakingScoresHigher`, `cornerSmoothnessDoesNotDependOnSpeed` (synthetic), fatigue scenario. **Missing:** cross-placement consistency, highway. |
| Corner consistency | CV of entry speed and apex lean within classes (direction × radius bucket, n ≥ 3); weighted median. | `StyleProfileBuilder.kt:142-169` | Issue M8. | med | Indirect only. |
| Trait confidence | Basis rule ∩ cap reached by 75 % of the events ∩ placement (BAG LOW for lean-based, MEDIUM otherwise; UNKNOWN MEDIUM) ∩ mock. | `StyleProfileBuilder.kt:91-95, 175-189` | Correct to §3.2. Missing caps: GNSS-only events (H4), class-size for consistency (M8). | med | Cap tests exist. |
| Confidence rules and sd | §3.2 thresholds exactly (speed 0.3/1.0, distance 1/3 %, lean 2/5°, accel 0.3/0.8, elevation, scores 20/8); caps through `TickFlags.cap`. | `Measured.kt:50-90`; `RideTrace.kt:72-80` | Rules OK. Overstatement comes from the sd models (H1, H3, H5, M3) and the missing caps (H6, M6). | — | Lean and speed sd calibrated on the twisty road only. |
| `dataQuality.overallConfidence` | min(distance, moving-avg speed, max lean). | `RideAnalyzer.kt:178-182` | Inherits H1/H5: HIGH on a ride that lost a third of its distance. | med | — |

---

## 3. Fix proposals (code level)

### H1: ZUPT only on positive evidence of standing still

In `RidePipeline.runTick` (around `:482-493`):

```kotlin
val gnssSlowFresh = gnss.lastFix?.let { f -> (f.speedMps ?: 99.0) < 0.5 && endNs - f.tNs < 1_500_000_000L } == true
val gnssAbsent = lastSpeedAcceptNs == Long.MIN_VALUE || endNs - lastSpeedAcceptNs > 1_500_000_000L
// The IMU cannot tell constant velocity from rest: without GNSS, only a speed the filter already brought near zero
// (deceleration integrated) counts as still.
val stillNow = omega != null && gyroMagLpf.value < 0.05 && hMagLpf.value < 0.3 && !gnssRecentlyMoving &&
    (gnssSlowFresh || (gnssAbsent && max(0.0, speed.v) < 1.0))
```

- **Distance** (`:620-621`): accumulate `openGapSdM += vSd * dt` on every gap tick with `v > 0.5`, not only on
  MOVING ticks.
- **Gap bridging** (`RideAnalyzer.distance`, `:440-471`): measure the gap on GNSS_GAP ticks whether or not they
  are MOVING. Compare `∫v` with the chord, and when they disagree by more than 3σ, take the chord and add
  `DISTANCE_SOURCE_DISAGREE`.

### H2: no single-fix initialisation, a speed bound, and two-fix support for maxima

- `GnssSanitizer.sanitize`: `speedMps = f.speedMps?.takeIf { it.isFinite() && it in 0.0..MAX_PLAUSIBLE_SPEED_MPS }`
  with `MAX_PLAUSIBLE_SPEED_MPS = 70.0`. Make it configurable through `RideConfig`, since a commuter bike's limit is
  lower.
- `SpeedFilter.gnssUpdate`: keep the first fix as a *candidate*. Initialise only when a second fix agrees within
  `|Δv| ≤ 8 m/s²·Δt + 3σ`, or when a ZUPT has already initialised the filter.
- **Max speed** (`LiveExtremes.speed`, `RideAnalyzer.speedSummary`): require the sustained window to contain
  **≥ 2 accepted fixes** (track a per-tick "accepted-fix count" in the trace), or lengthen the window to 2 s.

### H3: GNSS-only elevation that does not count noise as climbing

In `Elevation.finish()` for the GNSS-only path:

1. **Estimate the real altitude noise.** Take σ_alt from the data, as the RMS of the residual of the raw altitude
   about a 120 s running median. Use dead-band = max(3 m, 2·σ_alt, median vAcc).
2. **Smooth over travelled distance, not time.** Resample the altitude every 50 m of travel, smooth over 200–300 m,
   and reject a climb whose implied grade exceeds 15 %.
3. **An honest sd.** Simulate the expected spurious gain from the dead-band and σ_alt with τ = 60 s, for example as a
   closed form or a seeded Monte-Carlo of 20 draws; use sd ≥ that value.
4. **Confidence.** Return LOW unless the gain is at least 3·sd. ARCHITECTURE already lists DEM correction as a later
   server-side step.

Until then the app should show GNSS-only gain as "approximate" or hide it (§5).

### H4: keep the forward axis valid when nothing new is learnt, and keep GNSS-only events out of jerk scores

- `ForwardAxisEstimator.addInterval`: make the forgetting directional or excitation-gated. For example:

  ```kotlin
  val excitation = (aLong * aLong + l.norm() * l.norm()) / (sigma * sigma)
  val lambda = exp(-intervalS / forgettingTauS * min(1.0, excitation / EXCITATION_REF))
  ```

  Information is then forgotten only when new information replaces it. A pocket shift is already handled by
  `PlacementChangeDetector`, which resets the regression.
- `RidePipeline`: when the axis drops invalid without a placement change, keep IMU_AIDED with the last x̂ and an
  inflated `axisSd`, instead of switching to GNSS_ONLY.
- `LongitudinalEvents` / `RideAnalyzer.eventStat`: an event with any tick lacking `AXIS_VALID` gets NaN onset and
  release jerk and is left out of the jerk P50s. Its `cap` is MEDIUM, and its peak confidence is at most MEDIUM.
- `longSd` in GNSS_ONLY mode: add `lag.uncertaintyS·|jerk|` and a 1 Hz sampling term (≈ |jerk|·0.5 s), so §3.2 maps
  it to MEDIUM or LOW.

### H5: low-speed Doppler and stop-and-go

- **Rectification-aware update** (`RidePipeline.speedUpdate`): when `z < 2·σ_z`, the measurement is a folded normal.
  Inflate R to `σ_z² + (0.8σ_z)²`, or update with `max(0, z − 0.8σ_z)`.
- **ZUPT** (`:482`): a fix only blocks stillness when `z > max(1.0, 2.5·speedAcc)`.
- **MotionTracker**: STOPPED → MOVING needs v ≥ 1 m/s for ≥ 2 s, or v ≥ 2 m/s at once.
- **Uncertainty.**
  - Add a low-speed distance term: Σ over ticks with v < 2σ_z of (σ_z·dt), correlated within a stop.
  - Add the moving-time uncertainty: number of stop/go transitions × 3 s.
  - Average-speed sd: `sd² = (sdD/T)² + (D·sdT/T²)²`.
  - Cap `movingAvgMps` at MEDIUM when more than 20 % of moving time is below 2 m/s.
- **Distance cross-check (M5):** use distance-based windows (2 km) with a mean speed ≥ 2 m/s, and allow gaps of up to
  10 s with chord bridging.

### H6: placement cap for lean and its derivatives

- `RideAnalyzer.leanMv`: `if (dominantPlacement() == Placement.BAG || tr.placementAt(i) == Placement.BAG) c = c.cap(Confidence.LOW)`.
  Do the same for `aLat` maxima and corner `confidence`. Live: the same cap in `RideProcessor.liveMetrics`
  (`leanCap`) and in `LiveExtremes` (`leanCap`).
- `InsightGenerator.forRide`: emit `LEAN_BALANCE_*` only when both `lean.maxLeftRad` and `lean.maxRightRad` are
  ≥ MEDIUM and the method is not mixed. Emit braking-timing insights only when the dominant placement is not BAG.
  `confidence = min(corner-count rule, lean confidence)`.
- `StyleAggregator.combineLean`: combine only rides whose lean maxima were ≥ MEDIUM, which requires carrying the
  confidence (see M1).

### Medium and low items

- **M1:** add `method` (and optionally `confidence`) to `LeanUsage` (CONTRACTS §5.3, additive, with a changelog
  entry). Compute `leanUsage` and group-card values from KINEMATIC lean for every placement: it is available for
  mounted rides too (`leanKin`). Show ATTITUDE only as a separately labelled "bike lean (mounted)".
- **M2:** take `leanUsage` p50/p95 over the ticks inside detected corners (entry..exit, \|a_lat\| ≥ 1 m/s²) and
  document the definition.
- **M3:** lean, lateral acceleration and speed bounds.
  - In `leanEligible` / `LiveExtremes`: `abs(lean) <= 60°`, `abs(aLat) <= 1.2·g₀`, `abs(longAccel) <= 1.3·g₀`,
    speed ≤ `RideConfig.maxPlausibleSpeedMps`. A value outside the bounds is ineligible and the tick is LOW.
  - For the sd of a maximum, add a selection term: sd_max = √(sd² + (sd·√(2 ln N_eff))²), with N_eff the number of
    independent windows, or about the number of corners.
- **M4:** keep a rejection streak per sign. When three consecutive rejections share a sign and no IMU evidence of a
  speed change exists (|ΔV_imu| < 1 m/s), raise R and keep rejecting for up to 10 s, instead of forcing.
- **M6:** apply the placement cap to speed and distance, or record the contract interpretation in CONTRACTS §13
  (it is currently only in the README).
- **M7:** normalise the cornering inputs per corner, for example lean-rate RMS × duration / peak lean and lateral
  jerk RMS / (v·κ_max·v/L), and re-fit x₅₀. The README already proposes this.
- **M8:** take `cornerConsistency.basisCount` from Σ(n_class − 1), and cap at MEDIUM unless some class has n ≥ 8.
- **L1–L5:** use `s.jerk` from the head prediction; use the mode-dependent lag share; use half-window
  `(0.1·hz).toInt()` with an odd window of 4 ticks or document 0.25 s; give live elevation an sd from `finish()`'s
  model; take the window `capOver` for maxima and corners.

---

## 4. Proposed new simulator tests

Each belongs in `core/src/commonTest/.../scenario/` and should run with ≥ 3 seeds and every relevant placement.

| Test | Route / options | Pass criteria |
|---|---|---|
| `constantSpeedOutageIsNotAStop` | `pullAway(20).straight(60).gnssOutage(60).straight(100)`; MOUNTED with and without `engineVibration` (EV), THIGH | No STILL tick inside the outage; live speed error ≤ 3 m/s; MOVING throughout; distance error ≤ 2 % **and** \|error\| ≤ 2·sd. |
| `recordingStartedWhileMovingWithBadFirstFix` | Drop the first 30 s; first fix +15 or +30 m/s; also two consecutive bad fixes | Live and post-ride max speed within 0.5 m/s of the truth, or not above MEDIUM. |
| `flatRideElevationIsNotNoise` | 40 min flat, GNSS position σ 1.5–4 m and 5–10 m, no baro | Gain ≤ max(10 m, 2·sd); confidence LOW when gain < 3·sd; sd covers the error in ≥ 90 % of seeds. |
| `highwayAbruptBrakingIsNotSmooth` | `pullAway(25)`, 10 × (straight 120 s, brake to 12 m/s at 6 m/s² with a 0.3 s ramp) | Axis valid on ≥ 90 % of moving ticks after warm-up; onset jerk within ±30 % of 20 m/s³; all 10 hard brakes found; brakingSmoothness band equal for MOUNTED, THIGH and JACKET. |
| `urbanStopAndGoKeepsTimeAndDistanceHonest` | 12 × (4 m/s, crawl 1.2 m/s, stop 25 s); Doppler σ 0.4–0.7, position σ 5–10 m, multipath 3 % | Moving time within the contract hysteresis + 5 %; distance \|error\| ≤ 2·sd; moving-average speed \|error\| ≤ 2·sd; nothing HIGH with a > 1 % error. |
| `sustainedDopplerBiasInUrbanCanyon` | Simulator extension: NLOS episodes of +1.5…3 m/s Doppler bias lasting 5–10 s, once a minute | Speed RMS ≤ 0.5 m/s; max speed does not leak; speed confidence ≤ MEDIUM during episodes. |
| `bagNeverProducesLeanInsightsOrConfidentMaxima` | Twisty, BAG, 3 seeds | Lean maxima LOW; no `LEAN_BALANCE_*` or braking-timing insight ≥ MEDIUM; corner count error reported or flagged. |
| `mountedAndPocketAgreeOnLeanUsage` | The same route for MOUNTED, THIGH and JACKET | `leanUsage.p95` within 3° across placements (after the M1 fix); the method is recorded. |
| `implausibleMaximaAreRejected` | Inject a 1 s gyro yaw burst of 0.8 rad/s on a straight at 25 m/s through `transform`; inject a 60 m/s fix | Max lean ≤ truth + 2·sd; max lateral acceleration ≤ 1.2 g; max speed unaffected. |
| `potholesWithLongitudinalImpulse` | Extend `roadShock` with an x component of −0.5…−2 g for 50 ms; 25 potholes at 15 m/s | No braking event without a truth braking; max braking/accel within 0.3 m/s² of the truth. |
| `slowLookBackOnAStraight` | Extend `RiderMotion` with a 60° torso yaw over 1.5 s (slew below the 40 m/s³ detector) | Ride max lean unchanged within 2°; no extra corner. |
| `aliasedEngineVibration` | `halAntiAlias = false`, rpm sweep through 6000 | Lean/speed bounds hold; `VIBRATION_ALIASING` note emitted once implemented. |
| `cityJunctionCorners` | P9 route (20 × 90°, R 6–15 m, 3.5–6.5 m/s) | ≥ 95 % found; radius RMS ≤ 10 %; lean null below 4 m/s and LOW at 4–6 m/s. |
| `movingTimeMatchesTruth` | Mixed ride with stops (the truth with the contract hysteresis applied) | Moving and stopped time within 2 s per stop. |
| `handlebarMountCapsLowSpeedLean` | MOUNTED, `mountIsHandlebar = true`, corners at 5–7 m/s | Lean ≤ MEDIUM below 8 m/s. |
| `sdCalibrationOverAdverseSuite` | All of the above | For speed, distance, elevation and maxima: \|error\| ≤ 2·sd in ≥ 90 % of samples. |

---

## 5. What a pocket cannot measure well: hide, cap or relabel

| Output | Recommendation |
|---|---|
| Lean, lean maxima, lean balance, lean usage, braking-timing shares and corner count **from a backpack (BAG)** | **Hide** or show "not available with the phone in a bag". Never use them in insights, rolling profiles or group cards (H6). |
| Lean from a mount (ATTITUDE) against a pocket (KINEMATIC) | **Relabel** ("bike lean, mounted" against "effective lean, bike + rider"). Never mix them in maxima, rolling profiles or group p95 (M1). |
| `leanUsage.p50` | **Drop or redefine** over cornering ticks only; it currently reads the noise floor (M2). |
| Elevation gain/loss without a barometer (POCO X5 Pro) | **Hide**, or show "≈" at LOW, until H3 is fixed or a DEM correction exists. Exclude it from anything comparative. |
| Braking/acceleration smoothness from stretches with an invalid forward axis (long straight cruising, first minute) | **Exclude** from the trait (H4). In the UI, braking smoothness should carry its confidence. |
| Moving-average speed and moving time in dense stop-and-go | **Cap** at MEDIUM (H5). |
| Max lateral g and max lean | **Cap** by plausibility bounds; in a pocket show at most MEDIUM until the selection-bias sd term exists (M3). |
| Live speed, distance and moving state inside tunnels and underpasses with a mounted phone or an EV | **Blocked by H1** until it is fixed: today the live display shows 0 km/h while moving. |
| Cornering smoothness | Keep the "early estimate" wording until M7 is resolved. It currently rewards slower riding on the same road, which contradicts the contract. |

---

## 5b. Field test 1 findings (2026-11-04, core 0.3.2)

The first real rides (docs/research/field-test-1.md) found four accuracy and honesty defects the simulator had not
shown. All four are fixed in 0.3.2 (CONTRACTS v1.9.3):

| ID | Finding | Fix | Test |
|---|---|---|---|
| F1 | Engine vibration (1.2–3.4 m/s² within-tick, a 113 cc single) reached a thigh pocket and voted twice for MOUNTED. A declared BODY ride ran on MOUNTED parameters for 90 % of its time: braking and lean were HIGH from a pocket. | Vibration no longer votes. MOUNTED needs rigidity (median rotation ≤ 0.04 rad/s and spread ≤ 1.5°). A declaration is overturned only by clear evidence. | `FieldTest1RegressionTest.thighPocketWithStrongEngineVibrationStaysBody`, `rigidMountWithChassisMotionIsStillMounted`, `aMountDeclaredAsPocketIsFoundFromClearRigidity`, `aPocketDeclaredAsMountIsFoundFromClearSway` |
| F2 | Pocketing the phone after pressing start was a placement change that dropped the declaration (a short ride never left UNKNOWN). Taking it out at the end counted as a second change. | A change before riding keeps the declaration; `changes` counts only changes between the first and last moving tick. | `phonePocketedAfterPressingStartKeepsTheDeclaration` |
| F3 | Stops were orientation references; a pocket tilts with the leg when a foot goes down (26°): a false change. | References are steady straights only. | field replay (0 changes while riding) |
| F4 | Corner lean was suppressed whenever the corner's slowest tick was < 4 m/s, and lean was LOW below 6 m/s: 8 of 10 city corners had no lean and all were LOW. A bridged body-yaw tick also made corners LOW. | Lean from 3 m/s (LOW < 4, ≤ MEDIUM < 6), roll-acceleration and steering-geometry sd terms, lean judged where measured, interpolation sd with a MEDIUM cap, apex-region sd rule on the mean sd (research core.md §16). | `cityJunctionLeanIsReportedWithHonestConfidence` |

The seed 112 "spurious MOUNTED → BODY → MOUNTED placement change" left open under H7/H8 no longer occurs with 0.3.2.
F1 and F3 changed the detector together; which one caused it was not isolated. `HonestyRegressionTest.sameRoadNeverComparesEffectiveWithChassisLean` now
compares a mounted with a pocket ride of the same road.

Still open: no mounted field ride yet (the mount side of the rigidity threshold is from simulation). The simulator's
thigh model sways more at < 3 Hz than the field pocket and lacks its 5–10 Hz resonance; the regression tests use
`thighSwayScale = 0.5` and `vibrationRmsOverride = 4.0` to match the field levels.

## 6. Appendix: raw probe output

All probes ran in a scratch copy of `core/`; none of this code is in the repository. Seeds are noted per line.

```
P1 open-sky seed 1 altSigma 4.41  truthGain 0.0 gain 160.6(MEDIUM, sd 29.1) loss 150.9(MEDIUM, sd 29.1) src GNSS
P1 open-sky seed 2 altSigma 5.15  truthGain 0.0 gain 141.1(LOW, sd 27.0)    loss 147.0(LOW, sd 27.0)
P1 open-sky seed 3 altSigma 7.45  truthGain 0.0 gain 181.5(LOW, sd 33.4)    loss 189.5(LOW, sd 33.4)
P1 urban    seed 1 altSigma 13.5  truthGain 0.0 gain 366.7(LOW, sd 60.0);  seed 2: 456.6(LOW, sd 75.5);  seed 3: 369.5(LOW, sd 64.0)

P2 MOUNTED seed 1 axisValid(cruise) 0.146 (last 60 s) 0.0 maxBraking 6.221(MEDIUM, sd 0.496) truthPeak 6.0 truthJerk 20 evOnsetJerk 3.73
P2 MOUNTED seed 2 axisValid(cruise) 0.207 (last 60 s) 0.0 maxBraking 6.722(MEDIUM)            evOnsetJerk 3.60
P2 THIGH   seed 1 axisValid(cruise) 0.045 (last 60 s) 0.0 maxBraking 5.922(MEDIUM)            evOnsetJerk 3.15
P2 THIGH   seed 2 axisValid(cruise) 0.065 (last 60 s) 0.0 maxBraking 5.959(MEDIUM)            evOnsetJerk 3.30
P2 JACKET  seeds 1–2 axisValid(cruise) 0.024–0.042, evOnsetJerk 3.15–3.30; speed RMS 0.12–0.24 m/s, distance ≤ 0.03 %

P3 MOUNTED vib=true  seed 1 STILL 0.919 MOVING 0.131 liveSpeedErr min -20.0 dist -34.21% conf HIGH moving 138.9 s (truth ≈ 193 s)
P3 MOUNTED vib=true  seed 2 STILL 0.933 MOVING 0.122 liveSpeedErr min -20.0 dist -34.32% conf HIGH
P3 MOUNTED vib=false seeds 1–2 STILL 0.92–0.93 dist -34.1/-34.3% conf HIGH
P3 THIGH  seeds 1–2 STILL 0.0 MOVING 1.0 liveSpeedErr min -1.24/-0.40 dist +2.67/+3.21% conf MEDIUM
P3 JACKET seeds 1–2 STILL 0.0 MOVING 1.0 dist +2.63/+3.21% conf LOW/MEDIUM

P4 (truth max 15 m/s; distance errors are an artefact of dropping the first 30 s)
P4 bogus +0  THIGH summaryMax 15.26(HIGH)  liveMax 15.31(HIGH) | MOUNTED 15.19(HIGH) / 15.28(HIGH)
P4 bogus +15 THIGH summaryMax 15.26(HIGH)  liveMax 15.31(HIGH) | MOUNTED 24.66(MEDIUM, sd 0.37) / 29.88(HIGH, sd 0.19)
P4 bogus +30 THIGH summaryMax 15.26(HIGH)  liveMax 15.31(HIGH) | MOUNTED 34.43(MEDIUM, sd 0.37) / 44.88(HIGH, sd 0.19)

P5 (truth distance 1697.9 m, truth moving (v ≥ 0.5) 671.6 s, truth moving avg ≈ 2.53 m/s)
P5 clean      seed 1 dist 1702.6(HIGH, sd 5.1) +0.28% moving 715.3 movingAvg 2.380(HIGH, sd 0.007)
P5 clean      seed 2 dist 1696.0(HIGH)         -0.11% moving 709.1 movingAvg 2.392(HIGH)
P5 urban      seed 1 dist 1763.6(HIGH, sd 5.3) +3.87% moving 857.7 stopped 152.4 movingAvg 2.056(HIGH, sd 0.006)
P5 urban      seed 2 dist 1724.8(HIGH)         +1.58% moving 781.1 movingAvg 2.208(HIGH)
P5 urbanMount seed 1 dist 1679.7(HIGH)         -1.07% moving 723.2 ; seed 2 +1.01% moving 765.4

P6 (straight with potholes and speed breakers; truth braking events 7, truth max braking 2.0, max accel 1.5)
P6 MOUNTED seeds 1–2 brakingN 7 maxBraking 2.02/2.07(HIGH) maxAccel 1.97/2.08(MEDIUM) maxLean ≤ 1.2° corners 0 crash 0
P6 THIGH   seeds 1–2 brakingN 7 maxBraking 2.20/1.91(MEDIUM) maxAccel 2.49/2.15(MEDIUM) maxLean ≤ 0.6° corners 0 crash 0

P7 (twisty, live final snapshot vs post-ride; lean truth = effective lean)
P7 MOUNTED seed 1 maxSpeed 27.47/27.55 truth 27.66 | maxLeanR 31.8/31.8 truth(eff) 27.7 | dist 13252.6/13265.0 | corners 36/36/36 | leanUsage p50 0.34° | elev 75.9 (LOW) on a flat road
P7 MOUNTED seed 2 maxLeanR 38.9/39.0 truth(eff) 32.5 | leanUsage p50 0.52° | elev 68.0 (LOW)
P7 THIGH   seeds 1–2 maxLeanR 27.9–31.1 (MEDIUM) truth 27.7–32.5 | leanUsage p50 0.97–1.78° | elev 48.7–60.4 (LOW/MEDIUM)
P7 JACKET  seeds 1–2 maxLeanR 29.7–32.5 truth 27.7–32.5 | leanUsage p50 1.78–2.29°
P7 BAG     seed 1 maxLeanL 18.2 (live) / 12.6 (post) truth 31.8 | corners live 56 post 46 truth 36 | leanUsage p50 4.0°

P8 onset jerk measured/truth (p10 / p50 / p90), axis valid on moving ticks
P8 MOUNTED 0.78–0.91 / 0.96–1.02 / 1.14–1.17   axis 0.96–0.98  brakingSmoothness 50–54 FAIR HIGH
P8 THIGH   0.66–0.76 / 0.94–1.03 / 1.27–1.33   axis 0.96–0.97  54–60
P8 JACKET  0.17–0.39 / 0.99–1.05 / 1.55–2.30   axis 0.85–0.90  66–69 GOOD HIGH

P9 city junctions: found 19/20, radius RMS 2.8–6.8 % (max 20 %), apex speed RMS 0.21–0.37 m/s, lean null for the 3.5 m/s corners,
   corner confidence mostly LOW (speed < 6 m/s), radius HIGH/MEDIUM

P10 BAG    seed 1 maxLat 13.83(LOW) truth 6.08 | maxLeanL 12.6 MEDIUM sd 4.5° truth 31.8 | corners 46 (10 extra)
P10 BAG    seed 3 maxLeanR 20.9 MEDIUM truth 31.3 | maxLeanL 17.8 MEDIUM truth 32.0
P10 JACKET seed 2 maxLat 8.13(MEDIUM, sd 0.36) truth 6.96

P11 BAG seed 1 balance 0.574 insights [SMOOTH_ACCELERATION:MEDIUM, VARIABLE_CORNERS:MEDIUM, LEAN_BALANCE_LEFT_LESS:HIGH]
P11 BAG seed 3 insights [SMOOTH_ACCELERATION:MEDIUM, MID_CORNER_BRAKING_FREQUENT:HIGH] (midCornerShare 0.211)
P11 highway MOUNTED brakingSmoothness 9 DEVELOPING MEDIUM onsetJerkP50 19.6 → ABRUPT_BRAKING_ONSET
P11 highway THIGH   brakingSmoothness 86 EXCELLENT MEDIUM onsetJerkP50 2.59 (truth 20; 7 of 10 hard brakes found) → SMOOTH_BRAKING

P12 MOUNTED anti-alias on/off: lean RMS 0.40–0.43° → 0.50–0.52°, long-accel RMS 0.11–0.16 → 0.20–0.21 m/s², no aliasing note
```
