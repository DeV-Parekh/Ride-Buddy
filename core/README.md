# core — Ride Buddy ride-dynamics engine

Kotlin Multiplatform library (only the `jvm()` target is configured; `commonMain` is pure Kotlin with no platform
APIs except DEFLATE, which is an `expect` function). It turns raw phone sensor streams into the live metrics, the
post-ride summary, the corner list and the riding-style profile defined in `docs/CONTRACTS.md` §2–§6. The design
rationale is in `docs/research/core.md`; this README documents what is implemented, the equations and constants,
the measured accuracy, and the limits.

- Package: `app.ridebuddy.core` (see [Contract interpretations](#contract-interpretations)).
- Version: `CORE_VERSION = "0.3.2"` (v1.9.3 contracts). Scores and thresholds are versioned with it.
- Build and test: `./gradlew check` (JDK 17+; the Gradle 8.14.3 wrapper is included). No Android SDK is needed.

---

## 1. Using the engine

```kotlin
val processor = RideProcessor(RideConfig(rideId = uuidV7, bootToUtcOffsetNs = utcNs - elapsedRealtimeNanos))

// Feed every sample as it arrives, in any order across streams (core reorders them). Each call returns a
// SampleStatus: ACCEPTED, or why the sample was dropped (DUPLICATE, LATE, IMPLAUSIBLE_TIME, INVALID).
processor.onAccel(AccelSample(tNs, x, y, z))          // m/s², phone frame, gravity included
processor.onGyro(GyroSample(tNs, x, y, z))            // rad/s
processor.onGnss(GnssFix(tNs, utcMs, lat, lon, …))    // Doppler speed/course and accuracies where available
processor.onBaro(BaroSample(tNs, pressurePa))         // optional
processor.onObd(ObdSample(tNs, signal, value))        // optional
processor.onDtcs(listOf("P0123"))                     // OBD trouble codes → summary.obd.dtcsSeen
processor.onAccuracy(SensorAccuracyEvent(tNs, SensorKind.GYRO, SensorAccuracy.UNRELIABLE))
processor.onMag(…); processor.onAttitude(…)           // accepted, recorded by the engine, not used by core

val live: LiveMetrics = processor.liveMetrics()       // poll at ≈ 10 Hz; cheap
processor.pause(tNs); processor.resume(tNs)           // user pause (excluded from elapsed time)
processor.crashStatus(); processor.cancelCrashAlert() // crash countdown UI
processor.noteSosSent()                               // the engine sent an SOS → summary.events.sosSent
val result: RideResult = processor.finish(endTNs, rawSegmentCount) // summary, corners, style profile, extras
```

- **Recording and replay must agree bit for bit.** The engine writes each sample to the `.rbr` file with
  `RbrWriter.addAccel(s)` and friends, which **return the sample as stored** (quantised to the file's resolution).
  It then passes that returned sample to the processor. Sensor-accuracy changes go through
  `RbrWriter.addAccuracy(e)` in the same way. Pause and resume are written as `user_pause` and `user_resume`
  events, trouble codes with `RbrWriter.addDtcs` (event `obd_dtcs`) and a sent SOS as a `sos_sent` event.
  - **Dropped samples.** When `on…` returns `LATE` or `IMPLAUSIBLE_TIME`, the engine calls
    `RbrWriter.addRejection(stream, storedSample.tNs, status)`. These drops depend on the order the samples
    *arrived* in, which the file does not record; the `sample_rejected` event makes the replay drop the same samples.
  - A replay of the files then gives exactly the same `RideResult` as the device, including late and
    future-stamped samples (tested in `ReplayRunnerTest`).
- Optional `RideConfig` inputs:
  - `declaredPlacement`: a user declaration, used as a strong prior.
  - `accelMaxRangeMps2`: the accelerometer's maximum range, used to detect saturation.
  - `mountIsHandlebar`.
  - `baseline`: the rider's ROLLING_30D profile, used for `vsBaseline`.
  - `gnssSpeedLagPriorS`: `RideExtras.gnssSpeedLagS` from an earlier ride on the same phone.
- `StyleAggregator.rolling30d` and `StyleAggregator.allTime` build the history profiles from per-ride profiles.
- `RouteSimplifier` and `RideExtras.routeGeoJson()` provide the simplified route.
- `RideJson` is the kotlinx-serialization configuration that produces the contract JSON.

### Replay (`.rbr`, CONTRACTS §6)

`rbr/` implements format v1.0:

- **File layout.** Magic, then version, then a JSON header with a CRC32. The header declares every stream and
  column, with its scale and unit.
- **Records.** Append-only DATA records hold one columnar block per column. A column stores a ZigZag LEB128
  first value followed by deltas, with presence bitmaps for nullable columns, compressed with raw DEFLATE.
  EVENTS records are JSON Lines. An END record closes the segment.
- **Flushing.** Records are flushed at least every 5 s or every 4096 samples. On the simulated rides this
  measured **8.2 MB per riding hour** with accelerometer and gyroscope at 200 Hz plus GNSS
  (sensor noise and engine vibration included). The test bound is ≤ 12 MB/h.
- **`RbrReader.read(bytes)`** is tolerant:
  - a truncated or corrupt record (CRC mismatch) ends the read and keeps everything before it;
  - the CRC covers only the payload, so a record header is checked before anything is allocated: payload
    ≤ 32 MiB, ≤ 65 536 samples, a size consistent with its codec (DEFLATE expands at most ≈ 1032:1), and enough
    bytes for the declared rows. A corrupt header reads as truncated instead of exhausting memory;
  - unknown streams, codecs and extra columns are skipped;
  - a foreign file or a different major version throws `RbrFormatException`.
- **Replay entry points:**
  - `RbrReplay.replay(segments, config)` is pure common code;
  - `ReplayRunner.replay(files)` and `ReplayRunner.replayDirectory(dir)` are the JVM wrappers.

  Replay merges every segment in time order. It re-applies `user_pause`, `user_resume`, `service_restarted`,
  `sensor_accuracy`, `obd_dtcs` and `sos_sent` events at their recorded times, drops the samples named by
  `sample_rejected` events, and passes the number of segments as `rawSegmentCount`. Event line forms:
  - `{"t":…,"type":"sensor_accuracy","sensor":"GYRO","accuracy":"UNRELIABLE"}`;
  - `{"t":…,"type":"sample_rejected","stream":"GNSS","sampleT":…,"reason":"LATE"}` (`sampleT` in µs since
    `t0BootNs`);
  - `{"t":…,"type":"obd_dtcs","codes":["P0123"]}` and `{"t":…,"type":"sos_sent"}`.

---

## 2. Live pipeline (`estimation/`, `events/`)

### 2.1 Stream handling — `StreamMerger`, `RideProcessor`

- **Per-stream buffering.** Every stream has its own time-sorted queue.
  - Out-of-order samples within a stream are sorted.
  - Exact duplicates (same `tNs`) are dropped.
- **Watermark.** Samples are released only up to a *watermark*, the latest time for which nothing earlier can
  still arrive:
  - GNSS may lag the IMU by up to `gnssMaxLatenessS` = 2.5 s;
  - other streams may lag by up to 0.2–0.5 s.
- **Determinism.** Ties are broken by a fixed stream priority, so any delivery order produces the same processing
  order. A sample older than what has already been released is dropped. It is counted in `droppedSamples()` and
  reported as `LATE_SAMPLES_DROPPED`.
- **Implausible future timestamps.** The watermark follows the newest time seen, so a single sample stamped far in
  the future (for example a BLE callback stamped with another clock) would make every later on-time sample "late".
  In simulation one OBD sample an hour ahead used to drop 289 GNSS fixes and 68 % of the distance.
  - A sample more than 10 s ahead of everything seen so far, and of the last `resume`, is dropped as
    `IMPLAUSIBLE_TIME` and reported as `IMPLAUSIBLE_TIMESTAMPS_DROPPED`.
  - A genuine discontinuity, such as every stream continuing after the service was stopped, is confirmed by the next
    sample that agrees with the jump. That sample must come from another stream, or from the same stream when
    nothing else arrived in between (a single-stream ride). Only the first sample after the jump is lost.
  - More than an hour without any sample restarts the tick clock instead of iterating the empty ticks.
- **Input hygiene.** `GnssSanitizer` turns non-finite or impossible optional GNSS fields into "not reported": NaN or
  infinite values, altitudes outside −1 to 10 km, and negative accuracies. One bad value can no longer make the
  summary unserialisable. A fix without a valid position is dropped (`INVALID`).
- **Controls.** Pause, resume and sensor-accuracy changes are queued and applied *at their time*: only once every
  stream has passed it. So a GNSS fix taken before a pause but delivered after it still counts, and a replay
  matches the device.
- **Live head prediction.** `liveMetrics()` hides the ≈ 2 s GNSS watermark delay. It propagates attitude (gyro)
  and speed (IMU forward acceleration) over the buffered but uncommitted IMU samples. It works on copies, so the
  committed state, and therefore replays, are unaffected.
- **Robustness:**
  - **Gaps.**
    - Gaps up to 1 s are bridged: the gyro rotation is integrated and tilt variance is added for the unmeasured
      rotation (σ = 0.05 rad/s mounted, 0.2 rad/s on the body).
    - During IMU gaps of up to 1 s the last forward acceleration is held, with 3× noise.
  - **Rate changes.** A `RateMonitor` uses the *median* inter-sample interval over 5 s. Delivery below 50 Hz sets
    `LOW_IMU_RATE` for exactly the affected ticks.
  - **Pauses.** A user pause is not a GNSS gap: paused time is excluded from `gnssGapS`, from `GNSS_GAP_TUNNEL` and
    from the GNSS-gap cap, and the reported IMU rates count only recording time. A ride stopped while paused adds
    the open pause to `userPausedS`, so `endedAt − startedAt = elapsedS + userPausedS`. No distance chord is drawn
    across a pause.

The committed pipeline runs a 20 Hz tick (`liveTickHz`). Each tick it computes block means of the specific force f
and angular rate ω, and the within-tick vibration variance. It then writes one `RideTrace` row (≈ 90 bytes) for
the post-ride analysis.

### 2.2 Attitude: error-state Kalman filter — `AttitudeEskf`

- **State.**
  - Nominal state: the quaternion q (phone frame → a local level frame with z down and unreferenced yaw) and the
    gyro bias b.
  - Error state: δx = [δθ, δb], with q_true = q ⊗ Exp(δθ) (Solà 2017).
- **Propagation.**
  - q ← q ⊗ Exp((ω − b)·Δt).
  - The covariance is propagated in 50 ms batches with:
    - gyro noise density Q_θ;
    - bias random walk Q_b;
    - a gyro scale-factor term (s·|Δθ|)² with s = 1 %.
- **Accelerometer update** at 10 Hz on the tick-mean specific force, compensated for the vehicle's own acceleration
  so that long corners do not drag the vertical toward the bike frame (the coordinated-turn trap):

      z = f̄ − a_comp,   a_comp = a_long·x̂ + a_lat·ŷ_h,   a_lat = v·ψ̇ − ψ̇²·h·sin φ

  - The last term is the lever arm of a phone mounted h metres above the roll axis (`PlacementParams.phoneHeightM`:
    1.0 m mounted, 0.9–1.2 m on the body; uncertainty 0.3 m).
  - The measurement noise combines:
    - white accelerometer noise;
    - the within-tick vibration variance (×4);
    - the propagated uncertainty of a_comp (speed, yaw and lever arm).
  - **χ² gate**: the update is rejected if NIS > 16.27 (3 degrees of freedom, 99.9 %). After 20 consecutive
    rejections one update is forced.
  - **Adaptive R** (covariance matching): R is scaled by mean(NIS)/3, smoothed with time constant τ ≈ 10 s and
    bounded to [1, 10]. This absorbs pocket sway that the vibration term misses.
- **Bootstrap.** Before speed and the forward axis are known, the update runs uncompensated, but only while
  the horizontal force is calm (|h_block − h_slow| < 0.8 m/s², with h_slow a 4 s EMA). This prevents pull-away
  acceleration from tilting the estimate.
- **Initialisation** (`InitWindow`). The filter is initialised from a 1 s quasi-static window
  (|ω̄| < 0.1 rad/s, ||f̄| − g₀| < 0.3 m/s²), giving a tilt sd of 5°. Accelerometer samples are first rotated into
  the window-start frame with the gyro, so a swinging bag averages correctly. If no quiet window appears within
  5 s, the last second is used with a sd of 20°.
- **Other updates:**
  - a GNSS course-rate update on the vertical gyro component (above 5 m/s);
  - a zero-rate update when still;
  - a tilt sd floor of 0.01 rad for residual accelerometer bias.

### 2.3 Forward axis — `ForwardAxisEstimator`

Joint recursive least squares over each GNSS interval:

    h̄ = ā_long·x + (mean a_lat·d̂) × x + c

- ā_long is the GNSS Doppler acceleration over the interval, a_lat = v·ψ̇, d̂ is the down vector, and c is an
  offset (tilt leakage plus accelerometer bias).
- The model is linear in (x, c). The result is x̂ = normalise(x ⟂ d̂).
- Unlike PCA, the signed references remove the 180° ambiguity, and corners add information.
- Exponential forgetting (placement-dependent) follows a phone that shifts in a pocket.
- The axis becomes valid after ≥ 15 effective equations.

### 2.4 Yaw rate, kinematic lean and attitude lean

- **Yaw rate about the gravity vertical**, with roll coupling removed:

      ψ̇ = ω·d̂ − tan φ·(ω·ŷ_h)

  φ is taken from the yaw smoothed over 0.3 s (clamped to 55°) to avoid a feedback loop.
- **Body-motion (head-check) rejection.** A yaw-rate slew faster than 40 m/s³ (in a_lat terms) is flagged
  `BODY_YAW`. The previous yaw rate is held for 0.5 s, and never longer than 1.5 s live or 2.5 s post-ride.
- **Kinematic ("effective") lean** of the bike-plus-rider centre of mass (CONTRACTS §3.3):

      φ = atan(v·ψ̇ / g₀)
      σ_φ² = (cos²φ/g₀)²·((ψ̇·σ_v)² + (v·σ_ψ̇)²) + (0.5° + 3 %·|φ|)² + (0.15 s·|φ̇|)²
             + (0.75 m·|φ̈|·cos φ/g₀)² + (0.08 m·|ψ̇|/v)²

  - The 3rd and 4th terms are the steady-state model error and the transient lag of the equilibrium relation; the
    last two (0.3.2, research §16) the roll acceleration (post-ride, φ̈ from the lean low-passed at 1 Hz) and the
    low-speed steering geometry.
  - σ_ψ̇ comes from a robust yaw-noise estimator: the MAD of the residual yaw rate on straights over the last
    minute.
  - Lean is null below 3 m/s, LOW below 4 m/s and at most MEDIUM below 6 m/s (0.3.2; was null < 4, LOW < 6).
    Ride and corner maxima use ticks from 4 m/s. A corner's lean is judged where it is measured, not by the
    corner's slowest speed. A bridged body-yaw span (≤ 2.5 s) adds max(0.03 rad/s, 0.3·|Δψ̇|) to σ_ψ̇ and caps lean
    at MEDIUM; longer spans stay LOW.
- **Attitude lean** (mounted phones only).
  - The roll of the current down vector relative to a *mount reference* down vector learnt on steady straights:
    φ = atan2(d̂·ŷ₀, d̂·ẑ₀), with ŷ₀ = ẑ₀ × x̂.
  - The sd combines ESKF tilt sd, reference sd and a 0.01 rad mount model error.
  - Post-ride, a phone that stayed MOUNTED is recomputed over the whole ride with the final reference and axis.
  - On a handlebar mount below 8 m/s confidence is capped at MEDIUM, because steering rotates the bar.
- `FUSED` is never emitted (see [Contract interpretations](#contract-interpretations)).

### 2.5 Speed — `SpeedFilter`, `GnssLagEstimator`

**One-dimensional Kalman filter with two modes**

- `IMU_AIDED`, state [v, b]:
  - Predict with v̇ = a_imu − b, where a_imu = f̄·x̂ − (gravity along x̂).
  - b is a slowly varying bias, a random walk with σ_b = 0.005 m/s²/√s.
- `GNSS_ONLY`, state [v, a]: a Singer model with τ = 2 s and jerk PSD 1 m/s³/√Hz. It is used until the axis is
  valid, or without an IMU.

**GNSS updates and gating**

- **Lag-compensated updates.** The Doppler speed is applied at t − τ:
  - IMU mode: z + ΔV = v + bτ, with ΔV = ∫_{t−τ}^{t}(a_imu − b)dt;
  - GNSS-only mode: z = v − aτ.
- **Gate.** NIS > 9 is rejected. After three consecutive rejections one update is forced with 4×R, which recovers
  after tunnels.
- **Speed spikes.** Doppler outliers are rejected by the gate, so they never become the maximum speed.

**Doppler lag estimator**

- For each GNSS interval with |a_long| > 1 m/s², the GNSS Δv is compared with the IMU Δv shifted back by each
  candidate delay d ∈ [0, 1.5 s] in 50 ms steps.
- The squared mismatch is accumulated and minimised, with a parabolic sub-step.
- The estimate is adopted only after ≥ 20 intervals with a clear minimum.
- A prior from an earlier ride (`gnssSpeedLagPriorS`) speeds this up.
- **Reported speed sd** includes the lag uncertainty:

      σ_v' = √(σ_v² + (share·σ_τ·|a|)²)

- **Standstill.** A ZUPT-like hold applies when the IMU is still, or when GNSS has been slow for a while.

**Post-ride (`SpeedSmoother`)**

- The filter is re-run over the stored ticks with the *final* lag for every fix, and, for a rigid mount, the
  final axis from the first tick.
- A Rauch–Tung–Striebel smoother follows:

      C_k = P_k|k F_{k+1}ᵀ P_{k+1|k}⁻¹
      x_k|N = x_k|k + C_k (x_{k+1|N} − x_{k+1|k})

  The chain breaks at mode switches and pauses.
- **Distance** = ∫v dt over moving time. Its sd adds a 0.3 % Doppler scale/latency term.
- **Positions.** GNSS positions pass a plausibility gate (`GnssTracker`): step length compared with the filter
  distance, and direction compared with the Doppler course. Multipath jumps neither inflate distance nor distort
  the route.

### 2.6 Elevation — `Elevation.kt`

- **GNSS only.** Altitudes are smoothed with a constant-velocity Kalman filter (R = vAcc²). Gain and loss are
  summed with a hysteresis dead-band of max(3 m, median vAcc). Confidence is never HIGH.
- **Barometer.** The ISA altitude is low-passed. Its difference to the GNSS altitude is regressed on [1, t, v²],
  which captures:
  - a constant offset;
  - linear weather drift;
  - the dynamic-pressure (Bernoulli) term, under which the barometer reads high at speed.
- The corrected barometric altitude is summed with a 1 m dead-band.
- When the v² term is significant, `BARO_DYNAMIC_PRESSURE` is reported and the source is FUSED.
- The median vAcc uses a streaming histogram (O(1) per fix).

### 2.7 Placement — `PlacementDetector`, `PlacementChangeDetector`

**Classification**

- Uses 10 s windows of riding at ≥ 5 m/s (core 0.3.2, docs/research/field-test-1.md):
  - residual horizontal rotation on straight roads (|yaw| < 0.05 rad/s held 2 s), minus the kinematic roll rate:
    the **median** |ω_h| of the window's straight ticks (turn-in tenths of a second do not dominate it);
  - spread of the down vector on straights: the median angle from the median direction;
  - high-frequency vibration RMS inside each 50 ms tick — diagnostics only, it does **not** vote (a 113 cc single
    gave 1.2–3.4 m/s² through the rider's thigh, as much as a handlebar mount).
- **Rules:**
  - **MOUNTED:** rotation ≤ 0.04 rad/s and spread ≤ 1.5° (rigidity; the field pocket minimum was 0.073 rad/s).
  - **BAG:** rotation ≥ 0.55 rad/s, or spread ≥ 10° together with rotation ≥ 0.4 rad/s.
  - **BODY:** otherwise. A window without straight riding does not vote.
- Leaving UNKNOWN needs 60 s of moving evidence. Changing class needs 30 s of contrary evidence.
- A declaration is overturned only by **clear** windows for 60 s in a row: a mount needs rotation ≤ 0.025 rad/s
  and spread ≤ 1.0°, a body rotation ≥ 0.08 rad/s or spread ≥ 3°; ambiguous windows neither count nor reset.
- A change found before one window of riding (the phone pocketed after pressing start) keeps the declaration.
  `summary.placement.changes` and `PLACEMENT_CHANGED` count only changes between the first and last moving tick.
- `PLACEMENT_UNSETTLED` (UNKNOWN, or within 60 s of a change) caps IMU metrics at MEDIUM.
- Field and simulation features: `FieldRideProbe` (replays a recorded ride, prints window features, no positions)
  and `PlacementSurvey` (simulation), both env-gated development tools in `src/jvmTest`.

**Change detection** — two independent criteria, both averaged over ≈ 1 s so that a swinging bag or a head check
does not count:

- **Rotation criterion.** The phone-relative rotation (horizontal gyro rate minus kinematic roll about x̂) is
  accumulated. A change is declared when the mean of the newest second differs from the mean of the second
  4–5 s earlier by more than 40°, held for 0.5 s, with the bike upright (|φ| < 0.1 rad) in both seconds.
- **Orientation criterion.** The down vector smoothed with τ = 1.5 s, sampled in upright reference states
  (steady straight riding, stable for 2 s; since 0.3.2 no longer stops, where a pocket tilts with the leg),
  differs by more than 25° between two reference states.
- **After a change:**
  - the ESKF tilt variance is inflated by 0.1 rad;
  - the forward axis is reset to a weak prior;
  - the mount reference and the yaw-noise estimator are reset;
  - `PLACEMENT_CHANGED` is reported.

### 2.8 Crash detector — `CrashDetector`

All thresholds are provisional, and the `crash_detection` flag stays off until validated on recorded rides.

**States:** IDLE → ARMED → CANDIDATE → POST_EVENT → COUNTDOWN → ALERT, with cancel from CANDIDATE onward.

| Stage | Rule |
|---|---|
| Arm | ≥ 15 km/h (4.2 m/s) for 5 s; disarm after 10 s below. Mock GNSS disables the detector. |
| Trigger: impact | \|f\| ≥ 4 g₀ for ≥ 3 samples, or ≥ 95 % of the accelerometer range (clipping) |
| Trigger: tumble | ≥ 1.5 rad (86°) of rotation accumulated within 1.5 s at ≥ 2 rad/s |
| Trigger: free fall | \|f\| ≤ 0.3 g₀ for ≥ 0.15 s |
| Confirm (within 10 s) | Speed collapse (< 1.5 m/s for 4 s, having been ≥ 15 km/h within 3 s before) **and** severity: a tumble; or a free fall or strong impact (≥ 6 g₀ or clipped) followed by ≥ 45° between riding and rest orientation; or a strong impact plus a stop harder than any brake (≥ 1.2 g) |
| Rest orientation | Mean down vector while the phone is rotationally quiet (0.5 s low-passed rate < 0.3 rad/s) after settling for 1 s |
| Countdown | No riding motion for 15 s → `crashCandidate = true` and a 30 s countdown, then ALERT |
| Resumed riding | Before the countdown, any riding motion (≥ 2 m/s) cancels. During the countdown or after ALERT, ≥ 15 km/h held for 5 s cancels (`RIDING_RESUMED`) and re-arms detection |

The countdown cancel needs *sustained* riding speed. A rider who picked the bike up and rode off without hearing the
alarm must not trigger an SOS, while a Doppler spike or a bystander jogging with the phone must not silence one.
Cancelling after ALERT does not retract an SOS that was already sent. The engine decides what to tell the contacts:
"the phone is moving again" (it could also be in an ambulance).

**False positives this rejects:**

- potholes and speed breakers: the bike keeps moving;
- emergency stops: there is no trigger;
- a pothole followed by an emergency stop: fails the severity test;
- phones dropped or thrown while parked: the detector is not armed.

### 2.9 Live corners, braking and extremes

- `LiveCornerTracker` and `LiveBrakingTracker` mirror the post-ride rules (§3.1–3.2) with causal hysteresis.
- `LiveExtremes` tracks sustained maxima of eligible values:
  - speed held for 1 s;
  - lean held for 0.5 s;
  - accelerations held for 0.2 s.

  A single-sample spike never becomes a maximum. Each maximum keeps the strictest confidence cap of the window that
  set it, so a maximum recorded while the IMU was unreliable stays LOW after the IMU recovers.
- The live distance sd accumulates the dead-reckoned GNSS gaps exactly as post-ride (§3, contract interpretation 10).

### 2.10 Sensor accuracy

When the OS reports the accelerometer or gyroscope as `UNRELIABLE`, the affected ticks are flagged
`TickFlags.IMU_UNRELIABLE`. Every IMU-derived metric on those ticks is capped at LOW, live and post-ride, until a
better accuracy is reported. Accuracy changes of other sensors are ignored.

---

## 3. Post-ride analysis (`analysis/`)

`RideAnalyzer` works on the 20 Hz `RideTrace` and the GNSS fix log:

1. Re-runs and smooths the speed (§2.5).
2. Filters yaw rate and longitudinal acceleration with zero-phase filters: forward–backward Butterworth and
   Savitzky–Golay derivatives.
3. Interpolates over short body-yaw spans (≤ 2.5 s).
4. Recomputes lean.
5. Builds the outputs below.

Confidence is the minimum of the metric rule (CONTRACTS §3.2, `ConfidenceRules`) and the caps that apply at that
tick (placement unsettled, GNSS gap, low IMU rate, IMU unreliable, mock; `TickFlags.cap`). For a value taken over a
window, such as an apex region or an event, the strictest cap in the window applies.

### 3.1 Corners — `CornerDetector`

- **Seeds.** |a_lat| ≥ 1.0 m/s² and |ψ̇| ≥ 0.05 rad/s at v ≥ 3 m/s, held ≥ 0.3 s.
- **Seed end.** A seed ends when |a_lat| < 0.6 m/s² for 0.3 s, or when ψ̇ changes sign (S-bends become two
  corners).
- **Merging.** Same-direction seeds separated by < 0.5 s, with |a_lat| ≥ 0.3 m/s² throughout the gap, are merged
  (double apex).
- **Entry and exit** are refined outward to |a_lat| ≤ max(0.3 m/s², 10 % of the peak).
- **Apex** is the point of maximum curvature κ = |ψ̇|/v. On a plateau (κ ≥ 0.95·κ_max) it is the centre of the
  longest run.
- **Minimum heading change** is |Δψ| ≥ 0.35 rad (20°), so lane changes are not corners.
- **Apex values are averaged over the apex region.** The region is the contiguous run around the maximum of κ
  computed from the yaw rate low-passed at 0.5 Hz, where κ ≥ 0.8·κ_max.
  - Why: the apex tick is chosen where the measured κ is largest, and kinematic lean comes from the same yaw rate.
    Reading the lean at that tick therefore selected the noise and read about 3° too high in a pocket.
  - **Apex lean** is the mean KINEMATIC lean over the region, with the mean sd and the strictest confidence in it.
    ATTITUDE lean (mounted) is independent of the yaw noise, so the apex tick's value is used.
  - **Radius** = v̄/|ψ̄̇| over the region, with a 2 % model term added to its sd. It is capped at 2000 m with LOW
    confidence.
- **Corner max lean** is the largest lean sustained for 0.75 s inside the corner (the same definition as the ride's
  max lean), and never less than the apex lean. The single-tick maximum was biased by the noise, like the apex.

### 3.2 Braking and acceleration events — `LongitudinalEvents`, `BrakingPatterns`

- **Detection.** An event is longAccel ≤ −1.0 m/s² (braking) or ≥ +1.0 m/s² (acceleration), sustained ≥ 0.3 s.
  Its boundaries extend to where the signal crosses ∓0.3 m/s².
- **Peak** = the extreme of the 0.2 s moving average.
- **Onset jerk** = 0.6·|peak| / (t₈₀ − t₂₀) on the rising edge. Release jerk is the same measure on the falling
  edge.
- **Hard braking** = peak ≤ −0.6 g₀ (5.88 m/s²).
- **Braking pattern per corner** (precedence MID_CORNER > TRAIL_BRAKING > BEFORE_TURN_IN > NONE):

  | Pattern | Rule |
  |---|---|
  | BEFORE_TURN_IN | The event ends before entry, within the 5 s before entry |
  | TRAIL_BRAKING | Starts before entry, continues past entry, and ends by apex + 0.5 s |
  | MID_CORNER | Starts after entry and before exit, or (contract gap, see below) starts before entry and continues beyond apex + 0.5 s |

### 3.3 Scores (CONTRACTS §5.3) — `Scoring`, `StyleProfileBuilder`

**Mapping.** Every trait maps a *dynamics* measure x to 0..100 with

    s(x) = 100 / (1 + (x / x₅₀)²)

where x₅₀ is the value that scores 50. A smaller (smoother) x is better. **Speed is never a score input.**

| Trait | Input | x₅₀ |
|---|---|---|
| brakingSmoothness | P50 onset jerk and P50 release jerk of braking events, geometric mean of the two s() | 6 m/s³ |
| accelerationSmoothness | P50 onset jerk of acceleration events | 5 m/s³ |
| corneringSmoothness | P50 of per-corner RMS lean rate, and P50 of per-corner RMS lateral jerk, geometric mean (corners < 4 m/s excluded) | 0.35 rad/s, 4 m/s³ |
| cornerConsistency | CV of entry speed and CV of apex lean within classes of the same direction and radius bucket (n ≥ 3), count-weighted median, geometric mean | 0.15 |
| overallSmoothness | basis-weighted mean of the three smoothness scores | — |

**Bands and confidence.**

- Bands: EXCELLENT ≥ 80, GOOD ≥ 60, otherwise FAIR or DEVELOPING (`TraitBand.of`).
- Confidence is the basis-count rule (HIGH ≥ 20, MEDIUM ≥ 8, otherwise LOW, shown as an early estimate), capped by
  CONTRACTS §3.2:
  - the data quality of the events behind the trait, taking the cap that at least 75 % of them reach
    (`StyleProfileBuilder.eventCap`; each corner and event carries the strictest tick cap in its span);
  - mock location: LOW;
  - placement: in a bag, lean-based traits (cornering, consistency) are LOW and the others at most MEDIUM;
    a placement never recognised gives at most MEDIUM.

  `overallSmoothness` takes the strictest cap of its parts. Group highlights (CONTRACTS §5.4) need ≥ medium, so a
  mock or broken-IMU ride cannot earn one.
- The x₅₀ constants are **provisional** engineering estimates and must be calibrated on recorded rides.

### 3.4 Fatigue — `FatigueAnalyzer`

- Evaluated only with ≥ 3600 s of moving time.
- **Data.** Per-event smoothness scores (corners and braking events) from the first and last thirds of moving
  time are compared *within strata*:
  - corners: direction × radius bucket × speed band;
  - braking events: speed band.

  Speed is used only as a stratifier, so ending a ride in city traffic does not read as fatigue.
- **Smoothness change:** δ_smooth = Σ w·(median_last − median_first)/median_first, with w = min(n_first, n_last).
- **Its significance:** a one-sided Mann–Whitney U test on the stratum-normalised scores.
- **Consistency change:** δ_consistency compares the entry-speed CV within corner classes that have ≥ 5 corners in
  each third.
- **Its own significance:** a one-sided Mann–Whitney U test on |ln v_entry − class-third median|. This is a scale
  test in the spirit of Brown–Forsythe. A CV from 3 corners has a ≈ 50 % relative standard error, so without its own
  test sampling noise alone could flag fatigue at HIGH confidence.
- **Confidence of each delta:** MEDIUM with p < 0.05 and ≥ 8 observations per third, HIGH with p < 0.01 and ≥ 20.
- **Detected** when a delta ≤ −10 % is itself significant at ≥ MEDIUM; `confidence` is then that delta's
  confidence.
- **Not detected:** `confidence` says how well "steady" is supported. It is MEDIUM with ≥ 8 and HIGH with ≥ 20
  events per third, and LOW when a smaller decline is significant anyway or a ≥ 10 % decline is not significant.
  `STEADY_THROUGHOUT` needs ≥ MEDIUM.
- **Onset** = the first lower-CUSUM alarm (k = 0.5σ, h = 4σ) on the standardised per-event series.
- The UI must word a detection as "smoothness dropped late in the ride", not as a medical statement.

### 3.5 Style profile, history and insights — `StyleProfileBuilder`, `StyleAggregator`, `InsightGenerator`

**Per-ride `RidingStyleProfile`**

- The traits above.
- Braking timing shares from the corner patterns.
- Lean usage: maximum left and right lean, and left–right balance.
- Fatigue.
- Insights.
- `vsBaseline`: per-trait deltas against the ROLLING_30D baseline passed in `RideConfig.baseline`.

**History profiles.** `StyleAggregator` builds ROLLING_30D and ALL_TIME profiles:

- Trait scores are basis-weighted means of the per-ride scores. A ride whose trait was capped for data quality keeps
  that cap: the combined trait takes the cap reached by 75 % of the basis.
- Only rides of the newest `coreVersion` in the window are combined, because the x₅₀ constants are versioned with it.
  To keep older rides after a core upgrade, the engine re-derives their profiles from the `.rbr` files with
  `RbrReplay`. The profile's `coreVersion` is the version whose scores it combines.
- `progress` holds the deltas against the previous 30-day window. For ALL_TIME it holds the deltas against the
  all-time profile as it was 30 days ago.
- `IMPROVED_VS_BASELINE` and `DECLINED_VS_BASELINE` need the trait at ≥ MEDIUM, as for a single ride.
- Everything compares the rider with their own past. **No cross-rider comparison exists anywhere.**

**Insights** come from a closed key set and never mention a speed value or praise going faster or leaning further:

| Key | When |
|---|---|
| EARLY_ESTIMATE | No trait has ≥ MEDIUM confidence |
| SMOOTH_BRAKING / ABRUPT_BRAKING_ONSET | brakingSmoothness band EXCELLENT / DEVELOPING, at ≥ MEDIUM |
| SMOOTH_ACCELERATION / ABRUPT_THROTTLE | accelerationSmoothness EXCELLENT / DEVELOPING |
| SMOOTH_CORNERING | corneringSmoothness EXCELLENT |
| CONSISTENT_CORNERS / VARIABLE_CORNERS | cornerConsistency EXCELLENT / DEVELOPING |
| BRAKING_DONE_BEFORE_TURN_IN | ≥ 8 corners, and ≥ 50 % of braked corners braked before turn-in (`share`) |
| TRAIL_BRAKING_USED | ≥ 8 corners, trail-braking share ≥ 15 % |
| MID_CORNER_BRAKING_FREQUENT | ≥ 8 corners, mid-corner share ≥ 20 % |
| LEAN_BALANCE_LEFT_LESS / _RIGHT_LESS | ≥ 8 corners, \|balance\| ≥ 0.25 |
| FATIGUE_LATE_RIDE / STEADY_THROUGHOUT | Fatigue detected / evaluated and not detected at ≥ MEDIUM (`onsetOffsetS`) |
| IMPROVED_VS_BASELINE / DECLINED_VS_BASELINE | A trait at ≥ MEDIUM moved by ≥ +5 / ≤ −5 points vs baseline (params: trait deltas) |
| HARD_BRAKING_MOMENTS | ≥ 1 hard-braking event (`count`) |

For the corner-count rules, confidence is HIGH with ≥ 20 corners and MEDIUM with 8–19. Default English wording,
which is personal, supportive and never ranks, is in `InsightText`.

### 3.6 Route — `RouteSimplifier`

Douglas–Peucker on a local tangent plane, implemented iteratively. The tolerance is 5 m and grows ×1.5 until the
route fits in ≤ 2000 points. Rejected positions are excluded.

### 3.6b v1.9 ride features (CONTRACTS §5.1, §5.5, §5.6; research core.md §15)

| Output | Code | Method in one line |
|---|---|---|
| `summary.light` | `analysis/SunLight.kt` | NOAA solar elevation per second at the nearest GNSS fix; DAY > −0.833°, CIVIL_TWILIGHT > −6°, NIGHT; ±1 min per transition |
| `summary.climbs` | `analysis/Climbs.kt` | Turning points + ≥ 1 % runs on the gain's own distance profile; GNSS only ≥ 30 m and ≥ 500 m, baro ≥ 20 m and ≥ 300 m; δ-trimmed ends |
| `extras.cornerTraces` | `RideAnalyzer.cornerTraces` | 10 Hz, entry − 3 s … exit + 3 s, ≤ 300 samples per corner, ≤ 40,000 per ride; local only |
| `WireJson.compareSameRoad` | `analysis/SameRoad.kt` | 20 m monotone coupling within 30 m, direction-aware, stretches ≥ 2 km; corners placed in time order, matched by apex ≤ 25 m or span overlap; change only beyond 2σ incl. corner-placement terms (v1.9.1; 0 false changes over 160 simulated seed pairs) |

Each runs isolated (`RideAnalyzer.isolated`): on any exception the output is null/empty and `extras.analysisNotes`
gets `LIGHT_FAILED`, `CLIMBS_FAILED` or `CORNER_TRACES_FAILED` (closed set `AnalysisNote`). They are not
`dataQuality.notes`, which the app validates as a closed enum. Compute on a simulated 2.8 h ride: ≈ 0.2 s in total
(`jvmTest/.../perf/FeatureComputeTest`, `RB_PERF=1`).

### 3.7 Data-quality notes (closed set, `DataQualityNote`)

| Note | Meaning |
|---|---|
| `GNSS_GAP_TUNNEL` | A GNSS gap > 10 s while moving |
| `PLACEMENT_CHANGED` | A placement change was detected between the first and the last moving tick (0.3.2) |
| `LOW_IMU_RATE` | Some ticks had IMU delivery below 50 Hz |
| `SERVICE_RESTART` | The engine service restarted |
| `NO_GYRO`, `NO_ACCEL`, `NO_GNSS` | The stream was absent |
| `IMU_SATURATION` | The accelerometer reached its range |
| `DISTANCE_SOURCE_DISAGREE` | Fused distance and GNSS-polyline or OBD distance differ beyond their uncertainty |
| `GNSS_SPEED_LAG_ESTIMATED` | A Doppler lag ≥ 0.1 s was adopted |
| `BARO_DYNAMIC_PRESSURE` | Airflow pressure was detected in the barometer and removed |
| `LOW_SPEED_LEAN_SUPPRESSED` | A corner has no lean: no tick of it at ≥ 4 m/s and no apex region at ≥ 3 m/s (0.3.2) |
| `LATE_SAMPLES_DROPPED` | Samples arrived later than the lateness bound |
| `GNSS_OUTLIERS_REJECTED` | ≥ 1 % of positions failed the plausibility gate |
| `MOCK_LOCATION` | Mock GNSS: everything is LOW and crash detection is off |
| `BODY_MOTION_YAW_SUPPRESSED` | Head-check yaw transients were held out of the yaw rate |
| `IMPLAUSIBLE_TIMESTAMPS_DROPPED` | Samples stamped implausibly far ahead of every other stream were dropped (§2.1) |

---

## 4. Measured accuracy (simulation)

All numbers come from the seeded `RideSimulator` (`src/commonTest/.../sim`), **not from real rides**.

**What the simulator models**, with per-seed random parameters:

- **Phone sensors:**
  - accelerometer and gyro noise, bias, bias drift and scale-factor errors;
  - engine and road vibration, and IMU rate jitter.
- **GNSS:**
  - position noise and multipath;
  - Doppler noise, lag (0.15–0.6 s) and delivery latency.
- **Rider and bike:**
  - rider motion: thigh and torso sway, head checks and pendulum bags;
  - chassis lean including the rider's offset.
- **Phone:** placement and orientation.

**Scenarios:**

- **Twisty road.** 30 programmed corners (36 including the S-bend halves) of 18–140 m radius, with every braking
  pattern, S-bends and lane changes. Each ride lasts 780–822 s.
- **Steady turn.** 60 s at 15 m/s on a 40 m radius, ≈ 29.8° of lean. Each ride lasts 139 s.

Three seeds each, from `RB_SURVEY=turn,twisty RB_SEEDS=3 ./gradlew jvmTest --tests '*SimSurvey*' -i`.

### 4.1 Twisty road (three seeds; ranges over seeds)

**Lean, RMS in steady corners after 60 s.** These figures cover only *steady* corners: truth |φ| ≥ 8.6° and changing
by < 0.6° over ±0.5 s. BAG carries no tolerance; see §5.

| Placement (lean method) | Post-ride | Live | Test tolerance (post-ride) |
|---|---|---|---|
| MOUNTED (ATTITUDE) | 0.40–0.62° | 0.44–0.54° | ≤ 1.0° |
| THIGH (KINEMATIC) | 0.95–1.97° | 2.3–2.6° | ≤ 2.0° |
| JACKET (KINEMATIC) | 1.54–2.74° | 1.8–3.2° | ≤ 3.0° |
| BAG (KINEMATIC) | 6.9–12.2° | 9.0–13.7° | never HIGH |

**Lean over all moving ticks** (≥ 6 m/s, after 60 s, roll-in, roll-out and straights included; post-ride):
MOUNTED 0.32–0.62°, THIGH 1.74–2.27°, JACKET 1.76–2.56°. The test bounds are 1.0°, 3.0° and 3.5°.

**Per-corner values** (36 corners × 3 seeds per placement, post-ride; `perCornerValuesAreUnbiasedAndHonest`)

| Placement | Apex lean bias / RMS | Max lean bias / RMS | Apex speed RMS | Radius RMS |
|---|---|---|---|---|
| MOUNTED | −0.02° / 0.68° | +0.01° / 0.50° | 0.09 m/s | 1.2 % |
| THIGH | −0.58° / 1.75° | −0.24° / 0.90° | 0.18 m/s | 2.2 % |
| JACKET | −0.08° / 1.97° | +0.52° / 1.58° | 0.21 m/s | 6.3 % |

- Before the apex-region and sustained-maximum fixes, pocket apex and max lean read 2–4° high.
- The tests assert |bias| ≤ 1°, RMS within the placement's lean target, and ≤ 8 % of corners beyond 2 sd. They also
  assert apex speed RMS ≤ 0.3 m/s, radius RMS ≤ 10 %, and ≥ 90 % of radii within 2 sd.

**Speed, distance and longitudinal acceleration**

| Placement | Speed RMS post-ride | Speed RMS live | Distance error | Long. accel RMS |
|---|---|---|---|---|
| MOUNTED | 0.08–0.11 m/s | 0.20–0.26 m/s | ≤ 0.05 % | 0.11–0.16 m/s² |
| THIGH | 0.16–0.18 m/s | 0.35–0.37 m/s | ≤ 0.06 % | 0.18–0.25 m/s² |
| JACKET | 0.18–0.19 m/s | 0.40–0.41 m/s | ≤ 0.06 % | 0.26–0.33 m/s² |
| BAG | 0.18–0.21 m/s | 0.39–0.41 m/s | ≤ 0.08 % | 0.27–0.40 m/s² |

**Corners and Doppler lag**

| Placement | Corners found / missed / extra | Entry, exit timing RMS | Braking pattern correct | Lag estimate vs truth |
|---|---|---|---|---|
| MOUNTED | 108 / 0 / 0 | ≤ 0.23 s, ≤ 0.19 s | 108 / 108 | 0.17–0.35 vs 0.16–0.44 s |
| THIGH | 108 / 0 / 0 | ≤ 0.28 s, ≤ 0.31 s | 107 / 108 | 0.34–0.53 vs 0.33–0.58 s |
| JACKET | 108 / 0 / 0 | ≤ 0.31 s, ≤ 0.32 s | 106 / 108 | 0.33–0.48 vs 0.33–0.58 s |
| BAG | 108 / 0 / 12 | ≤ 2.2 s, ≤ 2.0 s | 103 / 108 | 0.32–0.53 vs 0.33–0.58 s |

- **Apex location.** The detected apex lies on the constant-radius arc for 100 % of matched corners.
- **Uncertainty honesty.**
  - Post-ride lean |error| ≤ 2 sd for 94–100 % of samples on MOUNTED, THIGH and JACKET; BAG is 93–100 %.
  - Lean labelled HIGH but wrong by more than 4° (twice the HIGH limit) occurs in 0–0.4 % of samples post-ride
    and 0–0.6 % live.
  - Post-ride speed labelled HIGH but wrong by more than 0.6 m/s occurs in ≤ 0.4 % of samples (BAG ≤ 0.9 %).
  - Live speed labelled HIGH but wrong by more than 0.6 m/s occurs in ≤ 1.1 % on a mount, up to 5 % in a pocket
    and up to 10 % in a bag. Off a mount, live speed is labelled HIGH for under 10 % of samples.
- **Placement.** MOUNTED was recognised for 92 % of the ride, with the remainder UNKNOWN during the first minute.
  THIGH and JACKET were recognised as BODY, BAG as BAG or UNKNOWN. No spurious placement changes occurred.
- **Crashes.** No crash candidates occurred on any normal ride.

### 4.2 Steady turn (≈ 29.8°, three seeds)

| Placement | Lean RMS post-ride | Speed RMS post-ride | Distance error |
|---|---|---|---|
| MOUNTED | 0.41–0.95° | 0.12–0.28 m/s | ≤ 0.11 % |
| THIGH | 0.57–1.42° | 0.25–0.38 m/s | ≤ 0.13 % |
| JACKET | 0.96–1.54° | 0.27–0.38 m/s | ≤ 0.13 % |
| BAG | 2.8–5.7° | 0.26–0.38 m/s | ≤ 0.14 % |

The maximum left and right lean is within 2.5° of the truth, and signs follow the contract: right is positive.

### 4.3 Other scenarios (asserted in tests)

- **Tunnels.**
  - Distance error is ≤ 1 % with a 30 s outage and ≤ 2 % with a 90 s outage.
  - Live speed inside the tunnel is LOW with status STALE.
  - Dead-reckoned speed error stays ≤ 3 m/s over 30 s.
- **GNSS faults.**
  - Five +10 m/s Doppler spikes leave the maximum speed within 0.5 m/s of the truth.
  - With multipath jumps, distance stays within 1 %.
- **Elevation gain.**
  - GNSS-only: within 20 %, never HIGH.
  - Barometer: within 5 %, HIGH.
  - Barometer with airflow pressure: within 10 % after its removal.
- **Crashes.**
  - Detection: 24 simulated falls (lowside, highside and collision; 30 and 60 km/h; four placements) are all
    detected within 30 s of the fall, in practice 21–25 s, including the 15 s no-motion wait.
  - False alarms: zero across 12 cycles per placement of potholes (3–5 g), emergency stops right after a pothole,
    speed breakers, and phones dropped or thrown while parked.
- **Fatigue.** Detected at HIGH confidence on rides whose last third degrades, and not flagged on steady rides.
  Mirrored roads mirror every signed output, and phone orientation in the pocket does not change results.
- **Stream faults.**
  - Determinism and delivery: replays are deterministic, and late or out-of-order delivery gives the identical
    result.
  - Throttling: IMU rates down to 55 Hz keep the bounds. Below 50 Hz everything IMU-derived is LOW. A throttled
    stretch is flagged only while it lasts.
  - Missing gyro: without a gyro the ride is still measured.
  - Sensor accuracy: an UNRELIABLE gyro caps metrics at LOW only while it lasts.

---

## 5. Limits and known issues

- **Simulation only.** No metric has yet been validated on recorded rides. Every threshold marked provisional or
  estimate in the code must be calibrated on real recordings, in particular:
  - placement features;
  - crash thresholds;
  - score x₅₀;
  - fatigue significance.
- **Bag lean is not accurate** (7–14° RMS): a backpack swings like a pendulum and its yaw is not the bike's. It is
  never labelled HIGH, and its sd is calibrated (93–100 % within 2 sd). Corner timing from a bag is also coarse,
  and a few extra corners appear.
- **Jacket-pocket lean** misses the 2° research target on some seeds (up to 2.7° post-ride, 3.2° live). Torso pitch
  and head checks leak into the yaw rate. The test asserts ≤ 3°.
- **Live vs post-ride.** Live lean and speed are causal and noisier than the post-ride values. In the first minute,
  before the forward axis is learnt, live speed is GNSS-only and lags acceleration.
- **Kinematic lean** is the lean of the combined centre of mass. It assumes zero-width tyres, so the chassis lean
  is typically a few degrees more. It is undefined below 4 m/s.
- **Placement-change blind spot.** A pure twist of the phone about the vertical inside a pocket is not detected as a
  placement change, because it is indistinguishable from the bike yawing. The forward-axis forgetting absorbs it
  over ≈ 30 s.
- **`VIBRATION_ALIASING` detection is not implemented.** It needs a field test on the target phone (POCO), where
  engine vibration may alias into the IMU band.
- **Crash detection:**
  - a phone falling out of a pocket while riding looks like a crash from phone data alone; the countdown is
    cancellable;
  - tip-overs below 15 km/h are not detected, by design;
  - the peak acceleration is a lower bound when the accelerometer clipped.
- **Magnetometer and OS rotation vector** are recorded but not used.
- **Event peaks (v1.9.2).** A braking/acceleration peak whose a_long was > 20 % from 1 Hz GNSS (forward axis not yet
  learnt) is LOW with ±50 % and gives no jerks; every event peak carries 10 % model sd (low-pass rounding). A ride's
  largest pull-away often falls in the first minute, so `maxAccelMps2` is then LOW.
- **Spurious placement change on a mount.** In simulation 1 of 21 mounted seeds detected MOUNTED → BODY → MOUNTED
  (with GNSS outliers) and fell back to KINEMATIC lean for the whole ride (labelled, MEDIUM).
- **Live maxima** use a 0.5 s sustain window (post-ride uses 0.75 s for lean), so a pocket's live max lean can still
  read a little high. The post-ride summary is the reference.
- **Corner repeats are not matched by location.** CONTRACTS §5.3 lets a ROLLING `cornerConsistency` also count
  repeated passes over the same corner (within 25 m of apex). `StyleAggregator` combines per-ride profiles, which
  carry no apex positions, so this is not implemented yet.
- **Cornering smoothness and speed level.** The corner score maps the RMS lean rate and RMS lateral jerk, which
  CONTRACTS §5.3 lists as dynamics. On the *same* road both grow roughly with v³ (lateral jerk = v³·dκ/ds), so a
  slower pass scores smoother. Normalising by each corner's own scale (for example lean-rate RMS × duration / peak
  lean) would remove this. It changes the trait's meaning and its x₅₀ constants, so it is left for the calibration on
  recorded rides.
- **No Android or other non-JVM target** is configured or built in this workspace.

---

## 6. Contract interpretations

These are decisions taken where the brief or the contracts were silent or ambiguous. The only change to
`docs/CONTRACTS.md` is the additive v1.5 (item 11).

1. **Package name.** The package is `app.ridebuddy.core`, the project's application id. The brief's `com.*`
   examples are illustrative.
2. **Sample types.** Accelerometer and gyroscope are separate `AccelSample` and `GyroSample` streams, as in
   CONTRACTS §2, instead of a combined `ImuSample`. Android delivers them as separate sensors at different times,
   and core's merger orders them.
3. **`FUSED` lean is reserved and never emitted.** MOUNTED uses ATTITUDE; every other placement uses KINEMATIC.
   A fused lean method was deliberately not implemented, pending a check of a possible patent risk.
4. **Braking through the apex.** An event that starts before entry and continues beyond apex + 0.5 s matches no
   CONTRACTS §5.2 pattern literally. Core classifies it as `MID_CORNER`, because the rider is still braking in
   the middle of the corner.
5. **Quantisation.** The `.rbr` file stores samples at fixed resolution, so its values differ slightly from the
   raw OS values. Bit-exact replay therefore requires the engine to feed the processor the sample returned by
   `RbrWriter`, as in §1.
6. **`vsBaseline` and `progress`** are omitted from the JSON when absent, rather than written as `null`.
7. **`gnssSpeedLagPriorS`** is an optional `RideConfig` addition, in the range 0..1.5 s. It feeds the previous
   ride's `RideExtras.gnssSpeedLagS` back in.
8. **Meaning of HIGH.** "HIGH" is read as a calibrated sd at or below the CONTRACTS §3.2 limit. The tests check
   that errors beyond twice that limit are rare (§4.1), not that every HIGH value is within the limit.
9. **Sensor accuracy.** An `UNRELIABLE` accelerometer or gyroscope applies an additional cap: IMU metrics are at
   most LOW. Confidence is the minimum over all caps, so a stricter cap stays contract-compliant.
10. **GNSS-gap cap on cumulative metrics.** For distance and average speeds the gap is applied through the
    uncertainty. Each gap adds (Σ σ_v·dt)² to the distance variance, live and post-ride, so the confidence drops
    exactly as far as the gap makes the value uncertain. A literal whole-ride window would cap the distance of a
    3-hour ride at LOW because of one 4 s gap under a flyover, which would misstate a value known to better than
    0.1 %. Instantaneous and windowed metrics (speed, lean, accelerations, corners, maxima) take the cap literally.
11. **Engine-facing additions** (CONTRACTS v1.5):
    - `on…` return a `SampleStatus`;
    - `onDtcs`, `noteSosSent` and `finish(endTNs, rawSegmentCount)`;
    - the `.rbr` event types `sample_rejected`, `obd_dtcs` and `sos_sent`.

---

## 7. Tests

`./gradlew check` runs the whole suite on the JVM in about 1–2 minutes. Test tolerances are explicit in each
assertion message.

| Suite | Covers |
|---|---|
| `math/MathTest` | Quaternions, geodesy, filters, statistics, ISO time, deterministic random |
| `estimation/EstimationTest` | ESKF (static, coordinated-turn trap control with a non-adaptive filter), forward axis, speed filter and lag, merger, placement, elevation |
| `events/CrashDetectorTest` | The state machine on synthetic signals, including riding away during the countdown or after an alert |
| `analysis/AnalysisTest` | Corner detector, braking patterns, longitudinal events, scoring, fatigue, style aggregation, insights, route simplifier |
| `rbr/RbrTest` (`RbrBytesTest`, `RbrRoundTripTest`) | CRC32, varints, DEFLATE, exact round trip, quantisation bound, truncation, corruption, unknown streams, size budget |
| `scenario/*` | End-to-end simulated rides: twisty-road accuracy (steady, all-moving and per-corner), steady turns, GNSS robustness, stream robustness (pauses, unreliable IMU caps), input hygiene (non-finite GNSS fields, future timestamps), crashes, elevation and placement, style |
| `jvmTest/contract/ContractShapeTest` | Parses the JSON examples of CONTRACTS §5.1–5.3 into the models and checks the §4 LiveMetrics fields |
| `jvmTest/contract/CrossModuleFixtureTest` | Regenerates the `submit_ride` / `upsert_style_profile` payloads of four simulated rides and checks that `docs/fixtures/core-payloads.v1.json` still has their JSON shape. The DB suite `160_core_fixture` replays that file through the real RPCs. After an intended output change: `RB_UPDATE_FIXTURES=1 ./gradlew jvmTest --tests '*CrossModuleFixtureTest*'`, then re-run `backend/db/harness/run-tests.sh` |
| `scenario/RideFeaturesTest` | v1.9: solar position vs Meeus examples, a ride across sunset vs truth, ghat climbs with/without barometer vs truth, no climbs on flat roads, corner traces vs truth (accelerations, braking timing, size), bag caps, isolation of each analysis |
| `jvmTest/scenario/HonestyRegressionTest` | v1.9.2 (audit H7, H8): corner and ride braking peaks inside 2 sd in all placements (GNSS-sourced ones LOW), mount reference error inside its sd on 21 seeds, attitude lean calibrated, KINEMATIC fallback's bike lean inside its ±, same-road never compares effective with chassis lean |
| `jvmTest/scenario/SameRoadFalseChangeTest` | v1.9.1: 80 seed pairs × placements of unchanged riding flag nothing (`RB_SAMEROAD_LONG=1`: 80 more on longer roads); the engine-fixture pair; random headings are different roads |
| `scenario/SameRoadTest` | v1.9: a 10 % slower corner detected (mount, thigh, jacket); the same road ridden three times (one slowed corner), a different road, the road reversed, JSON entry point, corner-score repeat spread |
| `jvmTest/perf/FeatureComputeTest` | v1.9 compute and size on a 2.8 h ride (`RB_PERF=1` only) |
| `jvmTest/rbr/ReplayRunnerTest` | Device vs replay from multi-segment files with pause, resume and accuracy events, and with late and future-stamped samples, trouble codes and an SOS: identical result |

`jvmTest/sim/SimSurvey` is a development tool, not an assertion suite. It does nothing unless `RB_SURVEY` is set:

    RB_SURVEY=turn,twisty RB_SEEDS=3 RB_PLACEMENTS=MOUNTED,THIGH ./gradlew jvmTest --tests '*SimSurvey*' -i

Optional flags print more detail: `RB_BRIEF`, `RB_CORNERS`, `RB_SPEEDERR` and `RB_LEANERR`.
