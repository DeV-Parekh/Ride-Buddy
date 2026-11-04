# Core ride-dynamics research (2026-10-05)

Owner: core researcher. Scope: `/core` (Kotlin Multiplatform, `commonMain` pure Kotlin). Read with [ARCHITECTURE.md](../ARCHITECTURE.md) and [CONTRACTS.md](../CONTRACTS.md). This note recommends algorithms, parameters and a validation plan for everything `RideProcessor` produces.

**How the sources were checked.** Most research sites are **blocked by the proxy** here: MDPI, PMC/NCBI, ResearchGate, arXiv/ar5iv, Google Patents, EPO, IFZ, Taylor & Francis, scispace and readthedocs. Two sources were fetched and read in full:
- the x-io Fusion README (raw.githubusercontent.com);
- the Android `Location` reference (developer.android.com).

Everything else comes from **search-result snippets**, marked **(snippet)**. Some numbers are my own engineering estimates or derivations, marked **(estimate)** or **(derived)**; the derivations are reproducible with the equations given. Each provisional number has to be checked against the full paper or against field data before it is treated as fact.

---

## 0. Recommendations at a glance

| Topic | Recommendation | Expected accuracy (simulated / literature) |
|---|---|---|
| Gravity / attitude | **Error-state Kalman filter (ESKF)**: quaternion with 6 error states (3 tilt/yaw angles + 3 gyro biases). The accelerometer update is **compensated for GNSS-derived longitudinal acceleration and centripetal acceleration (v·ψ̇)** and gated by a χ² test. A **GNSS course-rate** update makes the vertical gyro bias observable. | Tilt error ≤ 1–2° in steady corners (derived). An uncompensated filter can be off by up to the full lean angle. |
| Yaw rate | ψ̇ = (ω − b̂)·d̂, where d̂ is the estimated down unit vector in the phone frame. It does not depend on phone orientation. It is checked against the GNSS course rate. | Bias ≤ 0.1°/s after convergence (derived) |
| Lean (pocket/bag) | **KINEMATIC**: φ_eff = atan(v·ψ̇/g₀), from fused speed and low-passed ψ̇ (1.5 Hz). Reported as "effective lean (bike + rider)". Null below 4 m/s. | Sensor-limited sd 0.4–0.9°. Model error in steady corners ≈ 1–2°. Transients up to several degrees, and literature reports up to 9° (snippet). |
| Lean (mounted) | **ATTITUDE** roll from the compensated ESKF in the vehicle frame. **FUSED is deferred** pending patent review (§8). | ≈ 1–2° RMS (literature ~1.5° state of the art, snippet) |
| Speed | **1-D Kalman filter** [v, b_a]: IMU forward acceleration for prediction, GNSS Doppler speed (R = speedAcc²) for update. χ² gating, latency compensation, zero-velocity updates. | sd 0.1–0.3 m/s with GNSS. About +0.05 m/s per second of GNSS outage (derived). |
| Forward axis | **Joint linear least squares** of horizontal specific force on [a_long(GNSS), a_lat = v·ψ̇(gyro)] → x̂ in the phone frame. It has no 180° ambiguity (PCA does). | ≤ 3° heading of x̂ after ~30 s of normal riding (estimate) |
| Distance | **∫ v̂ dt** (fused Doppler speed) while MOVING. Cross-checked against the step length on the WGS84 ellipsoid using local M/N radii. | ≤ 1% on clean GNSS (literature on Doppler noise + derived) |
| Elevation | Baro if present (ISA formula, low-pass, dynamic-pressure check), otherwise a GNSS-altitude KF. **Hysteresis deadband** of 1 m (baro) or max(3 m, median vAcc) (GNSS). The POCO X5 Pro has **no barometer** (snippet). | GNSS-only: ±10–20% of gain (estimate). Baro: ±5% (estimate). |
| Corners | Hysteresis thresholds on a_lat = v·ψ̇ and ψ̇. Offline refinement of entry/exit at 10% of peak. Apex = maximum curvature κ = ψ̇/v, with a plateau tie-break. GNSS course cross-check. | Timing ≤ 0.5 s in simulation (target from ARCHITECTURE §7) |
| Braking/accel | Events from the speed-KF acceleration (LPF 3 Hz), using the contract thresholds. Onset/release jerk from the 20→80% slope. | sd 0.2–0.3 m/s² |
| Smoothness / consistency / fatigue | Jerk and lean-rate percentiles, and CV within corner classes. Each is mapped to a score with a provisional logistic. Fatigue is tested with a first-vs-last-third rank test, stratified by corner class. | Constants are **provisional**. Calibrate on recorded rides and version them with `coreVersion`. |
| Crash | Multi-stage state machine: armed at speed → impact/tumble/free-fall trigger → GNSS+IMU speed collapse → post-event stillness/no-riding → countdown. Uses **no ML in v1**. | Unvalidated, so the flag stays off. Targets: FP < 1/100 h and no missed falls at ≥ 15 km/h in simulation. |

---

## 1. Processing pipeline (rates and stages)

```
engine samples (unordered across streams)
  └─ ReorderBuffer (per-stream FIFO; release up to watermark = min(last tNs of active streams), GNSS window 2.5 s)
       ├─ IMU path @ native rate (≤200 Hz): gap/rate monitor → ESKF propagate (gyro) → 0.1 s block means
       │     of accel (anti-vibration) → ESKF accel update @10 Hz
       ├─ Feature path @50 Hz: 2nd-order Butterworth anti-alias LPF 20 Hz on accel/gyro → decimate 4:1
       │     → horizontal specific force h, ψ̇, forward accel a_imu, placement features
       ├─ GNSS path @1 Hz: plausibility + χ² gate → speed KF update, course-rate update, altitude KF, distance
       └─ Event layer @10–25 Hz: LiveMetrics snapshot, corner/braking FSMs, crash FSM
finish(): zero-phase (forward-backward) re-filtering of the 25 Hz buffers → refined corners, events,
          style profile (offline results are allowed to differ from live ones; summary uses offline)
```

- **Watermark processing.** GNSS fixes can arrive up to 2 s late (CONTRACTS §2). The IMU path therefore runs at most 2.5 s behind real time. LiveMetrics uses a **predicted head** instead: the ESKF and speed KF propagated to the newest IMU sample. When a late fix arrives, the filters **rewind**: they keep a 3 s ring of state snapshots at 50 Hz, apply the update at the fix's `tNs`, and re-propagate. Replays stay deterministic because the order of operations depends only on `tNs`.
- **Rate monitor.** It tracks the delivered rate over a 5 s window. If a gap exceeds 50 ms, the filters propagate with zero-order hold, the gap is added to `imuGapS`, and the process noise is inflated by the gap length. If the gap exceeds 1 s, the ESKF covariance is reset to its start values. If the rate drops below 50 Hz, IMU-derived metrics are capped at `low` (CONTRACTS §3.2).
- **Determinism.** Use only `Double`. Do not use `Random` without a fixed seed: the fatigue bootstrap uses a seeded xorshift PRNG. Iterate collections in a fixed order.

---

## 2. Gravity / attitude estimation

### 2.1 The coordinated-turn trap (why a naive filter fails)

In a steady turn, the specific force (what an accelerometer measures) points along the **combined bike+rider symmetry plane**. The resultant of gravity and the centrifugal reaction passes through the contact patch, so |f| = g/cos φ. A complementary or Madgwick/Mahony filter that pulls toward the accelerometer therefore converges to "**down = bike's own −z**". This is the classic aviation problem, where an uncompensated vertical gyro slaves to the cabin floor in prolonged turns (snippet: US4038876A, Paparazzi `AHRS_GRAVITY_UPDATE_COORDINATED_TURN`).

What it costs the lean estimate (derived). If the vertical estimate locks onto the bike frame, the projected yaw rate becomes ψ̇·cos φ, so tan φ_est = sin φ_true:

| true lean | 20° | 30° | 40° | 45° | 50° |
|---|---|---|---|---|---|
| estimated | 18.9° | 26.6° | 32.7° | 35.3° | 37.5° |
| error | 1.1° | 3.4° | 7.3° | 9.7° | 12.5° |

The filter time constant (1/gain) is a few seconds, so even a 5 s corner is substantially affected.

The x-io Fusion "acceleration rejection" (fetched) ignores the accelerometer when its tilt disagrees with the estimate by more than 10°. But an "acceleration recovery" re-trusts it after a sustained period (default timeout 5 s). This **does not solve** long corners such as roundabouts and ghat-road hairpin sequences. Rejection only gates, while compensation removes the cause.

### 2.2 Recommended filter: compensated ESKF

Notation: phone frame **p** (Android axes). L is a local-level frame (z down) whose yaw is unreferenced, because there is no magnetometer (§4). q is the rotation p→L. d̂ = R(q)ᵀ e_z is the **down unit vector expressed in the phone frame**. g₀ = 9.80665.

**Nominal state:** q and b_g (gyro bias, rad/s).

**Error state:** δx = [δθ (3), δb (3)], with right perturbation q_true = q ⊗ Exp(δθ) ([Solà 2017](https://arxiv.org/abs/1711.02508)).

**Propagation** (every gyro sample, Δt from `tNs`; Δt > 50 ms is treated as a gap):
- q ← q ⊗ Exp((ω_m − b_g)Δt)
- F = [[−[ω]×, −I], [0, 0]], with Q_d = diag(σ_g²·Δt·I, σ_bw²·Δt·I)

Parameters: σ_g = 2.5e-4 rad/s/√Hz (CDD HiFi gyro noise limit 0.014 °/s/√Hz, snippet). σ_bw = 2e-5 rad/s²/√Hz (estimate; ≈ 4°/h per √h). Yaw error variance is unobservable without heading aiding; clamp it at (π)².

**Accelerometer update** (10 Hz, on 0.1 s block means f̄ of accel and ω̄ of gyro):

```
z = f̄ − a_comp                      (phone frame)
a_comp = a_long·x̂ + a_lat·ŷ           x̂ = forward, ŷ = d̂ × x̂ (right), both ⟂ d̂ (§3)
a_long = speed-KF acceleration estimate (GNSS-anchored, §4)
a_lat  = v̂ · ψ̇,  ψ̇ = (ω̄ − b_g)·d̂
h(x) = −g₀ · d̂,       H = [ −g₀[d̂]× , 0 ]
R = (σ_a,white²/N + σ_vib² + σ_comp²) · I
σ_comp² = (sd_along)² + (|ψ̇|·sd_v + v̂·sd_ψ̇)² + (r_lever·|ω̇|)²    r_lever = 1.0 m (estimate)
```

- σ_vib² is the sample variance within the block divided by N. It is what makes engine vibration lower the weight of the update automatically.
- **Gate:** NIS = νᵀS⁻¹ν > 16.3 (χ²₃ at 99.9%) → reject. After 20 consecutive rejections (2 s), inflate R by ×10 and accept. This avoids lock-out after a placement change.
- **Bootstrap, before x̂ exists:** accept accel updates only when |ψ̇| < 0.05 rad/s **and** |dv/dt|_GNSS < 0.3 m/s² **and** ||f̄| − g₀| < 0.5 m/s² (straight and steady). In that case a_comp ≈ 0 is true.

**GNSS course-rate update.** This makes the vertical bias observable, and it also stops pocket torso-yaw from polluting ψ̇.

```
when v_gnss ≥ 5 m/s on two consecutive fixes and courseAcc known:
z = wrap(course_k − course_{k−1}) / Δt
h = mean over interval of (ω_m − b_g)·d̂
H = [ −(d̂×ω̄)ᵀ , −d̂ᵀ ]
R = (√2·σ_course/Δt)² + σ_bodyyaw²
σ_course = courseAccRad (68% ≈ 1σ)
σ_bodyyaw = 0.01 (mounted) / 0.05 (body) / 0.08 (bag) rad/s   (estimate)
```

**Zero-rate update.** When the bike is stopped (§4.4) and the gyro LPF magnitude stays below 0.03 rad/s for 2 s, apply z = ω̄ with h = b_g and R = (0.005 rad/s)². This helps at Indian traffic lights.

**Initialisation.** d̂ comes from the mean of accel over the first quasi-static 1 s (|ω| < 0.1 rad/s and ||f| − g₀| < 0.3 m/s²). If there is none, use the first bootstrap-eligible window. Initial covariances: P_θ = (5°)², P_b = (0.5°/s)². Android's `TYPE_GYROSCOPE` is already bias-compensated by the OS, so b_g starts at 0. The residual is typically under ±1°/s (LSM6DSO ZRL ±1 dps typical uncompensated, snippet).

**Why the pocket is not a problem for the filter itself.** The gyro measures **all** rotation of the phone relative to inertial space, including the rider's body motion. Propagation of d̂ therefore stays exact whatever the coupling. Pocket placement only corrupts the **accelerometer update**, through lever-arm accelerations and non-rigid motion, and that is handled by σ_comp, block averaging and gating.

### 2.3 Accuracy expectation

- With compensation, tilt error is ≈ (error in a_comp)/g₀. With sd_alat ≈ 0.3 m/s², that is ≈ 1.8°, and the 10 Hz → 0.1 Hz effective low-pass of the filter attenuates it further, to ≤ 1° (derived).
- Without compensation it is up to the full lean (§2.1).
- Literature on Madgwick-type filters reports dynamic RMS < 0.8° in generic motion (snippet, Madgwick report). A smartphone study found **"filters which take external accelerations into account do not yield better precision"** for typical handheld motions (snippet). That is about rejection-style handling of hand motion, not GNSS-based compensation in sustained turns.

---

## 3. Vehicle axes in the phone frame (R_vp) and placement

### 3.1 Forward axis by joint regression (recommended)

Horizontal specific force in the phone frame: h = f − (f·d̂)d̂, low-passed at 1 Hz and decimated to 10 Hz. With the phone rigid to the bike, h ≈ a_long·x̂ + a_lat·(d̂ × x̂). This is **linear in x̂**:

```
M(t) = a_long(t)·I + a_lat(t)·[d̂(t)]×          (3×3)
x̂ = argmin Σ w_t |h_t − M_t x̂|²   →   A = Σ w MᵀM,  y = Σ w Mᵀh,  x̂ = normalize(A⁻¹y) projected ⟂ d̂
```

- **Inputs.** a_long comes from the GNSS Doppler speed derivative (central difference, 1 Hz, low-passed to 0.3 Hz, interpolated). a_lat = v·ψ̇ comes from the gyro and speed. Both are time-aligned and low-passed identically to h, so they share the same filter lag.
- **Recursive form.** Use exponential forgetting with τ = 300 s when MOUNTED and 30 s for BODY/BAG.
- **Quality.** sd(θ_x) ≈ σ_h / √λ_min(A_horizontal). Here λ_min is the smaller eigenvalue of A restricted to the horizontal plane, and σ_h is the residual RMS. x̂ is "valid" when sd(θ_x) ≤ 5°.
- **Why not PCA.** PCA of horizontal acceleration (snippet: PCA-based heading extraction) has a 180° sign ambiguity. It is dominated by lateral acceleration on twisty roads, and corrupted by bumps. The regression uses **signed** GNSS and gyro references for both axes, so it fixes the sign and uses corners as information rather than as contamination.
- On a straight, a_lat ≈ 0, so the estimate is driven by braking and acceleration. In corners, the a_lat term pins x̂ even at constant speed.

**Vehicle frame.** z_v = d̂ when upright on average; x_v = x̂; y_v = z_v × x_v.
- For MOUNTED, the mounting rotation R_vp is constant. The "upright" reference d̂₀ is the mean d̂ over straight, steady segments (|a_lat| < 0.3, |a_long| < 0.3) during the last 60 s, so the tilt of the mount itself is removed.
- For BODY/BAG, R_vp is not constant, so only x̂(t) is used. It projects h onto forward and right for a_imu, and it carries the uncertainty sd(θ_x).

### 3.2 Placement detection (MOUNTED / BODY / BAG / UNKNOWN)

The features are computed over 10 s windows while v ≥ 5 m/s:

| Feature | Definition | MOUNTED | BODY (trouser/jacket) | BAG (backpack/tank bag) |
|---|---|---|---|---|
| F1 HF vibration share | RMS of accel band-passed 15–90 Hz (raw 200 Hz) ÷ RMS of accel 0.3–90 Hz | high; narrow peaks that track rpm | low (soft tissue damps HF) | low–medium |
| F2 residual rotation | RMS (0.3–5 Hz) of ω_res = ω − ψ̇·d̂ − φ̇_kin·x̂ (rotation not explained by bike yaw/roll) | small (suspension pitch, bar-mount steering) | medium (leg/torso motion) | large at 0.3–1.5 Hz (pendulum) |
| F3 roll coupling | slope and correlation of phone tilt about x̂ vs φ_kin over corners | slope 1.05–1.25 (tyre factor, §5.3), r > 0.95 | thigh: r high, slope variable; jacket: r lower | r low |
| F4 orientation stationarity | angular spread of d̂ on straights over 60 s | < 1° | 2–10° | > 5° |
| F5 steps | 1.4–2.5 Hz vertical periodicity, no GNSS motion | none | walking ⇒ not riding | — |

- **Decision.** Use a transparent rule set, or a small logistic model whose coefficients are fitted later on field data. It needs **60 s of moving evidence** before leaving UNKNOWN, and 30 s of contrary evidence to change state (hysteresis).
- **Placement-change detector.** It fires when the integral of |ω_res| exceeds 30° within 2 s, or when |d̂(t) − d̂(t−2 s)| on a straight exceeds 25°. It emits a `placement_changed` event and resets the x̂ regression (keeping the old x̂ as a weak prior). The placement then goes to UNKNOWN until reclassified, which caps confidence at `medium` (CONTRACTS §3.2).
- **Optional user declaration.** A "Phone is mounted / in pocket" option, passed via `RideConfig`, acts as a strong prior. It is a core-internal config, not a wire contract.
- **Expected accuracy.** Unknown until field data exists. Generic smartphone on-body/in-pocket placement recognition reaches 88–93% (snippet). Report `placementConfidence` honestly.

---

## 4. Speed, distance, moving/stopped

### 4.1 GNSS facts that drive the design

- Android `getSpeedAccuracyMetersPerSecond()`, `getAccuracy()`, `getVerticalAccuracyMeters()` and `getBearingAccuracyDegrees()` are all at the **68th percentile** (fetched, developer.android.com).
  - For 1-D quantities (speed, vertical, bearing), 68% ≈ 1σ.
  - `hAccM` is a **horizontal radius**. For a circular 2-D Gaussian, P(r ≤ k·σ) = 0.68 gives k ≈ 1.51, so σ_per-axis ≈ hAccM / 1.51 (derived).
- Smartphone Doppler velocity errors: 0.11–0.38 m/s horizontal (kinematic, device-dependent), and Doppler observations within ±0.2 m/s (snippet: ISPRS 2022 multi-GNSS Doppler study). Position differencing at 1 Hz with 2–10 m position error gives multi-m/s noise. Doppler is **far** better, so it is used and position differencing is not.
- Delivery latency: GNSS messages typically arrive 50–200 ms after the epoch (snippet). Some chipsets also low-pass the reported speed, which adds an effective lag of 0–1 s (estimate; device-specific, so it must be measured, §4.2).
- `Location.getSpeed()` does not say whether speed is horizontal or 3-D. Treat it as horizontal ground speed. On a 10% grade the difference is 0.5% (derived).

### 4.2 Speed Kalman filter (recommended)

State [v, b], where b is the residual forward-acceleration bias, mostly gravity leakage from small tilt/x̂ errors and accelerometer offset.

```
predict @50 Hz:  v ← v + (a_imu − b)Δt ;  b ← b
                 Q = diag((σ_a²)Δt, σ_b²Δt)
                 σ_a = 0.2 (MOUNTED) / 0.5 (BODY) / 0.7 (BAG) m/s²/√Hz
                 σ_b = 0.005 m/s²/√s                                          (estimates; tune in sim)
                 a_imu = h·x̂ (forward horizontal specific force, 50 Hz, LPF 5 Hz)
update @1 Hz:    z = speedMps, R = max(speedAccMps, 0.1)²   (no speedAcc ⇒ 0.5²)
                 applied at fix tNs − τ_lag via the 3 s state ring (§1)
gate:            NIS > 9 ⇒ reject; 3 consecutive rejections ⇒ accept with R×4 and reset b variance
                 (real change after tunnel)
ZUPT:            STOPPED evidence (§4.4) ⇒ z = 0, R = 0.05²
```

- **Bootstrap.** If x̂ is not yet valid, run GNSS-only with state [v, a] (constant acceleration, jerk process noise 1 m/s³/√Hz). Speed sd then equals the GNSS sd, and confidence follows CONTRACTS §3.2.
- **Lag τ_lag estimation.** Cross-correlate GNSS speed with the IMU-integrated speed (high-passed at 0.05 Hz) over 0–1.5 s in 50 ms steps, during windows with |a_long| > 1 m/s². Keep a median of the per-window peaks, and only adopt it when the peak correlation exceeds 0.8.
- **Expected.** sd 0.1–0.2 m/s with good GNSS (high confidence). In a tunnel, sd grows ≈ σ_b·t + residual. Gyro-free dead reckoning error is dominated by the bias b: after a 30 s outage with sd_b 0.05 m/s², the speed sd is ≈ 1.5 m/s (low) and the distance error is ≈ 22 m (derived).

**Max speed.**
- The candidate value at t is min(v̂) over [t−0.5 s, t+0.5 s], so a single spike can't produce a maximum.
- It is eligible only if a GNSS update was accepted within the last 1.5 s, sd(t) ≤ 1.0 m/s, and `isMock` is false.
- Report the sd at the arg-max.
- This rejects the well-known "single errant point" max-speed spikes seen in consumer GNSS apps (snippet: Garmin/Suunto forums). The χ² gate against IMU-predicted speed rejects spikes before they reach v̂.

### 4.3 Distance

- **Primary:** D = ∫ v̂ dt (trapezoid at 10 Hz), accumulated only while MOVING. Doppler-integrated distance does not suffer the "zig-zag" over-count of noisy position polylines.
- **Cross-check / gap bridging:** step length between accepted fixes on the WGS84 ellipsoid:
  - Δn = M(φ)·Δlat and Δe = N(φ)·cos φ·Δlon, where M = a(1−e²)/(1−e²sin²φ)^{3/2} and N = a/√(1−e²sin²φ).
  - Exact to < 1e-6 relative at step lengths < 1 km (the error is of order (L/R)²), so **Vincenty is unnecessary** for steps. Vincenty is accurate to 0.5 mm, while haversine is off by up to ≈0.5% (snippet).
  - **Derived for India:** a mean-radius haversine (R = 6,371,008.8 m) over-states N–S distances by **+0.51% at 13°N** (+0.54% at 8°N, +0.25% at 34°N) and under-states E–W distances by 0.13–0.22%. That is fine for the server's drift thresholds (CONTRACTS §1.4) but not for a 1% distance budget. The device uses M/N, as the contract already says.
- **Tunnel/gap:** if the GNSS gap is ≤ 60 s and the speed KF sd stays ≤ 1.5 m/s, keep integrating v̂. Otherwise, after re-acquisition, add the larger of (a) the chord length between the last and first good fixes and (b) ∫v̂, and add `GNSS_GAP_TUNNEL`.
- **sd model:** sd_D² = (0.003·D)² + Σ_gaps (sd_v,gap·T_gap)². The 0.3% term is a scale-type residual: Doppler bias, latency and grade (estimate, to be validated). If |D_doppler − D_polyline| / D > 3% over a 5 min window, add `DISTANCE_SOURCE_DISAGREE` and cap distance confidence at medium.

### 4.4 Moving / stopped

- Use the contract thresholds: STOPPED when v̂ < 0.5 m/s for ≥ 3 s, MOVING when v̂ ≥ 1.0 m/s.
- **Stillness evidence** for ZUPT and for when GNSS is STALE:
  - gyro LPF(1 Hz) magnitude < 0.05 rad/s for ≥ 2 s;
  - horizontal accel LPF(1 Hz) magnitude < 0.3 m/s²;
  - and no GNSS speed > 1.0 m/s in the last 3 s.
- Engine idle vibration, around 22–25 Hz at 1300–1500 rpm (derived from rpm/60), is outside the 1 Hz low-pass, so an idling bike still counts as "still".
- Doppler speed noise rectifies at walking speeds (speed is a magnitude, so E|v+n| > 0 at v = 0). The ZUPT keeps stop periods from accumulating phantom distance.

---

## 5. Yaw rate and lean

### 5.1 Orientation-independent yaw rate

ψ̇_raw = (ω_m − b̂_g)·d̂ is positive turning right, because d̂ points down and the right-hand rule about the down axis gives clockwise from above. This matches CONTRACTS §1.4.

Projecting the gyro onto the gravity vector gives a "virtual heading-rate gyro". This is established practice for smartphones in vehicles (snippet: Opportunistic Calibration of Smartphone Orientation in a Vehicle; US9253603).

**Fused yaw rate.** ψ̇ = LPF_1.5Hz(ψ̇_raw), plus the GNSS course-rate update in the ESKF (§2.2), which removes the vertical bias. In a pocket, torso yaw such as head checks adds a zero-mean, short-lived rate. Mitigations:
- (a) the 1.5 Hz LPF;
- (b) "max" metrics need a sustained 0.5 s;
- (c) corners need agreement between the gyro heading change and the GNSS course change (§6).

Error from a tilt-estimate error δ is ψ̇(1 − cos δ) + |ω_⊥|·sin δ. That is < 1% of ψ̇ for δ ≤ 2° in steady turns (derived). The ω_⊥ term (roll/pitch rate leakage) matters only in transients.

### 5.2 KINEMATIC lean (default for BODY/BAG; computed always)

φ_eff = atan(v̂ · ψ̇ / g₀) = atan(a_lat / g₀) (CONTRACTS §3.3).

**Physical meaning.** In steady cornering, the resultant of gravity and the centrifugal force passes through the tyre contact line. So φ_eff is the inclination of the line from the contact patch to the **combined bike+rider centre of mass**. Hanging off changes chassis lean but **not** φ_eff for a given v and R (snippet: Cossalter via J.S. Held "Validation of Equations for Motorcycle and Rider Lean on a Curve"; bikesales cornering-technique article). That is why the UI label "effective lean (bike + rider)" is the honest one.

**Sensor-error propagation** (derived; dφ = cos²φ·(ψ̇·dv + v·dψ̇)/g₀):

| v (m/s) | ψ̇ (rad/s) | φ_eff | sd_v 0.15 | sd_v 0.3 | sd_v 1.0 |
|---|---|---|---|---|---|
| 8 | 0.60 | 26.1° | 0.44° | 0.86° | 2.83° |
| 15 | 0.50 | 37.4° | 0.34° | 0.59° | 1.85° |
| 25 | 0.30 | 37.4° | 0.36° | 0.46° | 1.15° |

All columns assume sd_ψ̇ = 0.0035 rad/s (0.2°/s).

**Model-error terms** (add in quadrature into `sd`):
- **Steady-state model error:** 0.5° + 3% of |φ|. This covers gyroscopic and tyre-carcass effects, and the gap between CoM speed and GNSS-antenna speed (estimate. Cossalter-type gyroscopic correction is a few percent, from memory and not verified online).
- **Transient:** 0.15 s·|dφ_eff/dt|. During roll-in and roll-out, the equilibrium relation lags the real lean. Literature: smartphone-based lean typical deviations below 3° in stationary cornering, **maximum 9° in dynamic rolling**, RMSE below 2.2° (snippet: Stanglmayr, Bäumler, Büttner, Prokop, IMC 2020). Placement in that study is unknown to me (snippet only).
- **Low speed:** below 4 m/s the steady-turn assumption fails (counter-steer U-turns, feet down, rider counter-lean). Set `value = null`. Between 4 and 6 m/s, cap confidence at `low`.
- **Torso-yaw contamination (BODY, jacket):** σ_bodyyaw from §2.2 scaled by v/g₀.

**Max lean.** The maximum is over windows where |φ_eff| holds for ≥ 0.5 s (the min over the window), confidence ≥ medium, and v ≥ 6 m/s. Report p95 as in CONTRACTS §5.1.

**Expected:** about ≤ 2° RMS against the effective-lean truth in steady corners (meets the ARCHITECTURE §7 target in simulation). Transient peaks of 3–9° are possible, and the sd grows to reflect them.

### 5.3 Tyre-width correction (chassis lean vs effective lean)

Model the tyre cross-section as a circle of radius r_t, roughly half the tread width. The CoM is at height h, with the rider in line. The contact point shifts laterally by r_t·sin φ (derived from 2-D geometry):

```
tan φ_eff = (h − r_t) sin φ / (r_t + (h − r_t) cos φ)
⇔  φ_chassis = φ_eff + asin(k · sin φ_eff),   k = r_t / (h − r_t)
```

| k | φ_eff 20° | 30° | 40° | 45° |
|---|---|---|---|---|
| 0.10 | 22.0° | 32.9° | 43.7° | 49.1° |
| 0.15 | 22.9° | 34.3° | 45.5° | 51.1° |
| 0.20 | 23.9° | 35.7° | 47.4° | 53.1° |

The literature puts the extra roll from tyre width at "approximately 10% to 20%" of the physically effective roll angle (snippet: US8260505 / Continental patents). This matches k ≈ 0.1–0.2. For a Guerrilla 450 (rear tyre 160/60-17, snippet), r_t ≈ 0.08 m and h ≈ 0.5–0.6 m give k ≈ 0.15–0.19 (estimate).

The KINEMATIC output stays φ_eff, as the contract defines it. Core MAY compute an "estimated chassis lean" for MOUNTED cross-checks only. For MOUNTED rides, k can be **estimated online** as the regression slope between φ_att and φ_eff.

### 5.4 ATTITUDE lean (MOUNTED only)

- φ_att = roll of the vehicle frame: the angle between d̂ and the vehicle z_v about x̂, after removing the mount's static tilt (d̂₀, §3.1). It is taken from the **compensated** ESKF, which is required: an uncompensated filter falls into the §2.1 trap.
- **Handlebar mounts** rotate with steering. At speed the steer angle is a few degrees at most, but at < 5 m/s it is large. Cap attitude lean at `medium` below 8 m/s for handlebar mounts (estimate). Tank mounts don't have this problem.
- **Alternative (cross-check only):** a speed-free estimate from gyro ratios in the vehicle frame, φ = atan(ω_y,v / ω_z,v) in steady turns (Boniolo/Savaresi/Tanelli-type frequency separation, snippet; patent status unknown). It needs a rigid mount and x̂.
- **Literature accuracy:** state of the art across varied scenarios is ≈ 1.5° (snippet: Maceira et al., Sensors 2021, 21(19):6626, Kalman filter on instrumented vehicles).

### 5.5 FUSED (deferred)

A combination of a roll-rate-derived angle with a vehicle-dynamics-derived angle (v, ψ̇, a_y) appears to be **claimed** by Continental's US8155798, and possibly by the later US11414089/EP3423327 (§8). **Recommendation:** do not ship `FUSED` until a patent review is done. For MOUNTED, report ATTITUDE, and keep KINEMATIC in the summary as a diagnostic.

---

## 6. Longitudinal/lateral acceleration, jerk, corners, braking

### 6.1 Accelerations and jerk

- `longAccelMps2` = the speed-KF acceleration a_imu − b̂, LPF 3 Hz. Without valid x̂, it is the GNSS-only KF acceleration, and confidence is ≤ medium.
- `latAccelMps2` = v̂·ψ̇. It is kinematic and orientation-free. Do **not** use the accelerometer's lateral channel in a pocket: it measures the rider's body accelerations.
- **Jerk:** Savitzky–Golay derivative (quadratic, window 0.4 s = 21 samples at 50 Hz) of the 50 Hz longAccel. Raw differencing amplifies sensor noise and vibration by ω, so it is not used.
- **Lean rate:** SG derivative (window 0.4 s) of φ_eff at 25 Hz.
- `maxBraking/maxAccel/maxLat`: extreme of the 0.2 s moving average (CONTRACTS §4).

### 6.2 Corner detection

All signals are at 25 Hz. Offline (`finish()`), filtering is zero-phase.

| Parameter | Value |
|---|---|
| Start (live) | \|a_lat\| ≥ 1.0 m/s² (≈ 5.8° eff. lean) **and** \|ψ̇\| ≥ 0.05 rad/s **and** v̂ ≥ 3 m/s, held for ≥ 0.3 s |
| End (live) | \|a_lat\| < 0.6 m/s² for ≥ 0.3 s, or sign of ψ̇ flips (S-bend ⇒ new corner) |
| Merge | Same-direction segments with gap < 0.5 s and min \|a_lat\| in gap ≥ 0.3 m/s² ⇒ one corner (double apex); apex at global κ max |
| Entry (offline) | Walk back from the start to the last sample with \|a_lat\| ≤ max(0.3 m/s², 0.10·peak\|a_lat\|) — "start of sustained build-up" |
| Exit (offline) | Walk forward from the end to the first sample with \|a_lat\| ≤ same threshold |
| Apex | arg max κ = \|ψ̇\|/max(v̂, 1 m/s) (= min radius, CONTRACTS §5.2). Plateau tie-break: centre of the longest run where κ ≥ 0.97·κ_max. |
| Validity | \|∫ψ̇ dt\| ≥ 0.35 rad (contract). GNSS cross-check when v ≥ 5 m/s: \|Δcourse_GNSS − Δψ\| ≤ max(0.2 rad, 0.25·\|Δψ\|), else corner confidence ≤ medium. |
| Low-speed corners | min speed < 4 m/s ⇒ corner kept, lean fields null/low, excluded from consistency and cornering smoothness |
| radiusM at apex | v/\|ψ̇\| with sd from propagation; cap at 2000 m |

The yaw-rate/lateral-acceleration threshold-with-minimum-duration segmentation is the approach used in industry patents for turn-section detection (snippet: Yamaha/Honda saddle-vehicle patents). The contract fixes entry/apex/exit semantics; the thresholds above belong to core and are documented in `core/README.md`.

### 6.3 Braking and acceleration events, braking pattern

- **Braking event:** longAccel ≤ −1.0 m/s² for ≥ 0.3 s (contract).
  - Its **boundaries** extend to where longAccel crosses −0.3 m/s².
  - **Peak** = min of the 0.2 s moving average.
  - **Hard** = peak ≤ −5.88 m/s².
- **Acceleration event** (for `accelerationSmoothness`): longAccel ≥ +1.0 m/s² for ≥ 0.3 s, mirrored (core-defined).
- **Onset jerk** = 0.6·|peak| / (t₈₀ − t₂₀) on the rising edge. **Release jerk** is computed the same way on the falling edge. This is robust to noise compared with the maximum of the derivative.
- **Pattern:** CONTRACTS §5.2 precedence MID_CORNER > TRAIL_BRAKING > BEFORE_TURN_IN > NONE, evaluated on the offline event list and corner boundaries. `decelAtEntryMps2` is the longAccel at entry, and `brakeReleaseOffsetS` is the event end.
- **g-g context.** Combined |a| = √(a_long² + a_lat²). Trail braking shows as a smooth trade from longitudinal to lateral acceleration on the g-g diagram (snippet: Cycle World trail-braking, g-g diagram sources). Core can export the g-g cloud for the UI. Do **not** show "% of grip used", because grip is unknown and that framing glorifies speed.

### 6.4 Smoothness, consistency, fatigue, style

Inputs follow CONTRACTS §5.3. **Scores never use speed level.** All mappings below are **provisional**: J50 and CV50 must be calibrated on the founder's recorded rides, frozen, and versioned with `coreVersion`.

| Trait | Per-event metric | Ride metric | Score mapping (provisional) |
|---|---|---|---|
| brakingSmoothness | onset and release jerk (m/s³) | P50 of each | s_i = 100/(1 + (J/J50)²), J50 = 6 m/s³ (estimate); geometric mean of onset/release |
| accelerationSmoothness | onset jerk | P50 | same, J50 = 5 m/s³ |
| corneringSmoothness | RMS lean rate (rad/s), RMS lateral jerk over [entry, exit] | P50 | lean-rate L50 = 0.35 rad/s, lat-jerk J50 = 4 m/s³; geometric mean |
| cornerConsistency | per class (direction × radius bucket, n ≥ 3): CV of entry speed, CV of apex φ_eff | count-weighted median CV | 100/(1 + (CV/0.15)²) |
| overallSmoothness | — | basis-weighted mean of the three smoothness scores | — |

For context, car-driving jerk literature classifies |jerk| above ≈1–1.5 m/s³ as aggressive in a 9 s window using CV (snippet: Murphey et al. 2009; naturalistic study thresholds ±0.9 m/s³). Motorcycle braking onsets are sharper, so the J50 values above are deliberately higher. They are estimates, not literature values.

**Fatigue** (CONTRACTS §5.3 rule: first vs last third of moving time, only if moving time ≥ 3600 s):
1. Build per-event score series for corners and braking events. Split them into thirds by moving time, and **stratify by corner class and road type**. Road type is inferred from speed band 0–30/30–60/>60 km/h; speed is used only as a stratifier, never as a score input. This stops "city at the end of the ride" from reading as fatigue.
2. δ% = (median_last − median_first)/median_first, aggregated over strata weighted by min(n_first, n_last).
3. Significance: one-sided Mann–Whitney U, or a seeded bootstrap with 2000 resamples.
   - `medium` when p < 0.05 and n ≥ 8 per third.
   - `high` when p < 0.01 and n ≥ 20.
4. `detected` when δ ≤ −10% with confidence ≥ medium (contract).
5. `onsetOffsetS` is the first CUSUM change point (k = 0.5σ, h = 4σ) on the standardised per-event series that leads to a ≥ 10% mean shift.

Steering-based drowsiness research shows changes in micro- and macro-corrections over time (snippet: Chalmers thesis). Our proxy uses smoothness and consistency drift instead, and the UI must word it as "smoothness dropped late in the ride", not as a medical claim.

---

## 7. Crash / fall detection (flag `crash_detection`, off)

### 7.1 What others do

- **Apple:** a high-g accelerometer (up to 256 g), gyro, barometer (airbag pressure pulse), microphone and GPS speed change, fused with ML trained on more than 1 M hours of driving and crash data (snippet). It is **known to false-alarm on roller coasters and skiing**: Summit County saw 3–5 false calls per day, and Kita-Alps saw 134 false alarms in about 5 weeks (snippet).
- **Google Pixel:** accelerometer + GPS + microphone with ML. Speed at impact is a key inferred input (snippet).
- **Motorcycle research.**
  - Boubezoul et al. (2013): a threshold algorithm using roll rate and yaw rate on a mounted IMU, giving > 200 ms lead before the fall. Threshold methods show significant false positives (snippet).
  - A one-class cepstrum anomaly detector for an automatic motorcycle eCall exists (snippet, arXiv 1907.09453).
  - Polimi (Strada et al., 2024): a **smartphone** finite-state machine using torso orientation, 3-axis acceleration and GPS speed. Results: "acceleration threshold alone insufficient; marked rotation in a short interval is an important predictor", and **no false positives or negatives with the phone in a jacket pocket** in their tests (snippet).
- **Sensor limits:**
  - The Android HiFi spec requires only ±8 g accelerometer range (snippet, CDD). Phone IMUs are configurable ±2/4/8/16 g (snippet). Real impacts **saturate**, and potholes can also reach 8 g at the phone (snippet: ST blog).
  - Use `Sensor.getMaximumRange()` (recorded in the `.rbr` header `maxRange`) to detect saturation. `peakAccelMps2` in `sos.details` is a **lower bound** when saturated.

### 7.2 Recommended state machine (v1, rule-based, every threshold provisional)

```
IDLE ──(v̂ ≥ 4.2 m/s (15 km/h) sustained 5 s)──► ARMED      (re-armed while moving; stays ARMED 10 s after v drops)
ARMED ──trigger──► CANDIDATE  where trigger = any of
   T1 impact:   |f| ≥ 4 g₀ for ≥ 3 samples @200 Hz, or ≥ 0.95·maxRange (saturation)
   T2 tumble:   |ω| ≥ 4 rad/s for ≥ 0.3 s AND gravity direction in phone frame rotates ≥ 60° within 1 s
   T3 freefall: |f| ≤ 0.3 g₀ for ≥ 0.15 s (rider airborne, highside)
CANDIDATE ──confirm within 10 s──► POST_EVENT, requires ALL:
   C1 speed collapse: GNSS speed and v̂ < 1.5 m/s sustained ≥ 4 s, having been ≥ 4.2 m/s within 3 s before trigger
      (if GNSS stale: IMU stillness + no forward accel consistent with riding)
   C2 severity: (T1 with |f| ≥ 6 g₀ or saturated) OR T2 OR (T1 AND orientation change ≥ 45° vs pre-event riding d̂)
CANDIDATE ──otherwise──► ARMED (log `crash_candidate_rejected` with reason)
POST_EVENT ──15 s with no riding motion──► CRASH (LiveMetrics.crashCandidate = true → engine 30 s countdown)
   "no riding motion" = no v > 2 m/s, no sustained forward accel, no ψ̇ consistent with riding
POST_EVENT ──riding resumes──► ARMED (rejected: "recovered")
```

**False-positive sources and how each is rejected:**

| Source (India-typical) | Signature | Rejected by |
|---|---|---|
| Pothole / speed breaker at speed | short vertical spike 1–8 g, small rotation, speed continues | C1 (no speed collapse) |
| Hard emergency stop without fall | decel ≤ ~1.2 g, no impact/tumble | no trigger (T1–T3) |
| Phone dropped/thrown on seat while parked | high g + tumble at v ≈ 0 | IDLE (not armed: needs prior 15 km/h) |
| Phone falls out of pocket while riding | impact + tumble + phone speed → 0 | **Not rejectable** from phone data alone. The countdown alarm helps the rider find the phone, and it is cancellable. Document it. |
| Stop at a light right after a big pothole | T1 then speed → 0 | C2 requires severity, and POST_EVENT requires no riding motion for 15 s. Residual risk: the countdown is cancellable. |
| Rider gets off and drops the phone at a stop | v < 4.2 for > 10 s ⇒ IDLE | not armed |
| Low-speed tip-over in parking (< 15 km/h) | — | **Not detected by design** (documented limitation) |
| Bag (backpack) bouncing | rotation without impact, speed continues | C1 |

**Targets** (ARCHITECTURE §8): fewer than 1 FP per 100 h, and no missed simulated falls at ≥ 15 km/h. These can only be claimed after replaying recorded rides plus drop tests, so the flag stays off.

---

## 8. Patent / freedom-to-operate cautions (not legal advice)

| Patent | Assignee (snippet) | Gist (snippet) | Status / relevance |
|---|---|---|---|
| [US8155798B2](https://patents.google.com/patent/US8155798) | **Continental Teves** (not Bosch) | Roll angle = sum of (a) a variable from the **roll rate** via a high-pass and (b) a variable from vehicle dynamics (speed, yaw rate, acceleration) via a low-pass with **substantially equal cut-off frequencies** | Filed 19 Feb 2007, granted 10 Apr 2012, listed "Active" (snippet). Estimated US expiry around 2027 plus any term adjustment (my inference, unverified). **Risk for a FUSED mode built as a complementary filter.** Pocket KINEMATIC alone does not integrate roll rate. |
| [US11414089B2](https://patents.google.com/patent/US11414089) / EP3423327 / WO2017149158 | Continental Teves | Roll angle as a **combination** of a first and a second roll-angle variable | Filed around 2017 and likely in force into the 2030s (inference). It may read on weighted kinematic+attitude fusion. Get counsel review before shipping FUSED. |
| [US9914461B2](https://patents.google.com/patent/US9914461) / EP2942254 | **Honda** (not Bosch) | Vehicle roll angle estimation device (on-vehicle sensors) for real-time traction control and headlamp control | Device claims for a vehicle-mounted unit. Low relevance to a phone app, but review. |
| [US8260505](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8260505) | (not seen) | Apparatus and method for determining roll angle of a motorcycle; tyre-width "additional roll angle" 10–20% | Review before shipping a "chassis lean" output. |
| [US11312430](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11312430) | (not seen) | Method and system for lean angle estimation of motorcycles | Unknown. Review. |
| WO2006063886A1 | Robert Bosch | "Neigungswinkelermittlung für ein Motorrad" (roll angle for a motorcycle) | Priority 2004–2005, so probably expired (inference). |
| [US4038876A](https://patents.google.com/patent/US4038876A) | — | Acceleration-error-compensated attitude sensing | Filed in the 1970s, **expired**. **Prior art** for centripetal compensation (§2.2). |
| US9253603, US10876859, US9581615 | various | Calibration of smartphone/accelerometer axes to vehicle axes (gravity + acceleration based) | Review the regression method in §3.1 against their claims. |
| US10728378, US10650617, US10096226 | various | Smartphone crash detection | Review before enabling `crash_detection`. |

**Notes:**
- US patents bind only US activity. Indian equivalents were not checked: the Indian Patent Office and InPASS were not tried.
- The physics φ = atan(v²/(Rg)) is textbook (Cossalter) and not patentable as such.
- The brief called US8155798 and US9914461B2 "Bosch-style". Per the snippets they are Continental and Honda.

---

## 9. Alternatives considered and rejected

| Alternative | Why rejected (or deferred) |
|---|---|
| Android `TYPE_GAME_ROTATION_VECTOR` / `ROTATION_VECTOR` as the attitude source | OEM black box with unknown gains and no GNSS centripetal compensation, so it falls into the coordinated-turn trap. Use it only as an initial guess and diagnostic (`AttitudeSample` stays optional). |
| Madgwick / Mahony complementary filters | They can be compensated in the same way, but they give **no covariance**, and core needs a `sd` for every metric. Bias observability from GNSS course is ad hoc. ESKF cost at 200 Hz is negligible. |
| UKF | The nonlinearity is mild. Same accuracy at higher cost and complexity. |
| Full 15-state GNSS/INS (position, velocity, attitude, biases) | It assumes a rigid IMU. Pocket and bag placement violate that, and we don't need IMU-aided position. Possible v2 for MOUNTED only. |
| Speed by position differencing | Multi-m/s noise at 1 Hz and lag. Kept only as a plausibility check. |
| PCA forward axis | 180° ambiguity, corrupted by lateral acceleration and bumps (§3.1) |
| Lean from \|f\|: φ = acos(g/\|f\|) | Unsigned, ill-conditioned near 0, swamped by vertical bumps. At most a sanity check. |
| Attitude lean in a pocket | Measures thigh or torso tilt, not the bike. Rejected for BODY/BAG (contract agrees). |
| ML crash detection / style classification | No labelled data, no explainability, and non-deterministic training. Revisit when recorded rides exist. |
| Vincenty for step distances | Unnecessary at < 1 km steps (§4.3). M/N local radii are exact enough and cheaper. |
| DEM (SRTM) elevation for no-baro phones | Good option (Strava uses DEMs for non-baro devices, snippet), but it needs data or network. Candidate for server-side post-processing later. |
| Magnetometer heading | Engine, frame and phone-in-pocket distortions. Yaw is not needed. Recorded only (`MagSample`). |

---

## 10. Pitfalls (each needs a test)

1. **Coordinated-turn trap** (§2.1). The compensated ESKF is mandatory, and the trap gets a dedicated regression test: a 60 s constant-radius turn at 40° lean.
2. **68% accuracies.** `hAccM` is a 2-D 68% radius, so σ ≈ hAcc/1.51. `speedAcc` and `vAcc` are ≈ 1σ.
3. **Vibration aliasing.** A single cylinder's dominant orders are 1× and 2× crank frequency (rpm/60). At a 200 Hz output rate (derived):

   | rpm | 1× (Hz) → alias | 2× (Hz) → alias |
   |---|---|---|
   | 1400 | 23 → 23 | 47 → 47 |
   | 4500 | 75 → 75 | 150 → 50 |
   | **6000** | 100 → 100 | **200 → 0 (DC!)** |
   | 8000 | 133 → 67 | 267 → 67 |

   If the phone's HAL decimates without an anti-alias filter (device-specific and unknown for the POCO), the 2× order near 6000 rpm, a plausible Guerrilla highway cruise, folds to **near-DC**. That biases accelerations and the gyro. Mitigations:
   - (a) block-mean variance in R (§2.2);
   - (b) a spectral monitor that flags aliased tones sweeping toward 0 Hz, with a `VIBRATION_ALIASING` note;
   - (c) **field-test the POCO**, and consider `HIGH_SAMPLING_RATE_SENSORS` at about 400 Hz with decimation in core (§12).

   MEMS gyro g-sensitivity also turns vibration into bias (vibration rectification). The GNSS course-rate update absorbs it.
4. **Accelerometer saturation** at ±8/16 g during impacts and potholes. Read `maxRange` and treat clipped values as lower bounds.
5. **Barometer dynamic pressure.** q = ½ρv² is 230 Pa at 20 m/s and 518 Pa at 30 m/s, equivalent to 20–46 m of altitude (derived, ρ = 1.15). Mobile pressure data shows a speed-quadratic Bernoulli under-pressure (snippet). Pocket shielding is unknown. Estimate the coefficient by regressing (h_baro − h_gnss) on v² over 10 min windows. If |k| is significant, correct for it, set source `FUSED`, and treat "barometer stable" as false until it converges. Weather drift is about 1 hPa per few hours, so anchor the baro to GNSS with τ = 300 s. Body heat in a pocket gives temperature transients.
6. **GNSS speed lag and smoothing** differ per chipset. Estimate τ_lag (§4.2); a wrong τ shows up as braking-onset timing errors.
7. **Late GNSS fixes (≤ 2 s).** Rewind and re-propagate. Never apply a fix at its arrival time.
8. **Pocket torso yaw and head checks.** Use the GNSS course-rate update and sustained-window maxima.
9. **Placement change mid-ride.** Detect it, reset x̂, and cap confidence (§3.2).
10. **Handlebar mount steering rotation** at low speed (§5.4).
11. **Low speed:** kinematic lean is null below 4 m/s. Doppler course is unreliable at low speed: σ_course ≈ σ_v/v.
12. **Tunnels and urban canyons:** multipath jumps of 20–50 m (estimate), so distance uses ∫v̂, and the χ² gate needs a 3-strike reset.
13. **Mock locations:** everything `low` (contract), and crash detection is disabled while `isMock`.
14. **Haversine with a mean radius is about 0.5% off N–S in South India** (§4.3). The device must use M/N.
15. **HyperOS throttling:** rate drops and gaps go to `dataQuality`. Below 50 Hz, IMU metrics are capped at `low`.
16. **Scores must not depend on speed.** Unit-test that scaling a trajectory's speed profile with a matched radius (same lean and jerk) leaves the scores unchanged within tolerance.
17. **Determinism of replay:** no wall-clock time, seeded PRNG, fixed iteration order.
18. **Temperature:** phone IMU bias drifts with body heat and sun. The ESKF bias random walk and zero-rate updates handle it.

---

## 11. Sensor and environment model for the simulator (realistic figures)

Every figure is a parameter range. The simulator draws each run's values from it (seeded).

| Item | Range | Basis |
|---|---|---|
| Accel white noise density | 70–400 µg/√Hz → σ ≈ 0.007–0.04 m/s² at 100 Hz BW | LSM6DSO 70 µg/√Hz (snippet), CDD HiFi max 400 µg/√Hz (snippet) |
| Accel bias (after OS calibration) | ±0.05–0.15 m/s² per axis, slow drift 0.01 m/s²/10 min | estimate |
| Accel scale / cross-axis | ±0.5–1% / ±0.5% | estimate |
| Accel range / resolution | ±8 g or ±16 g / 0.0024 m/s² | CDD (snippet), contract example |
| Gyro white noise density | 3.8–14 mdps/√Hz → σ ≈ 0.0007–0.0024 rad/s at 100 Hz BW | LSM6DSO 3.8 mdps/√Hz (snippet), CDD HiFi max 0.014 °/s/√Hz (snippet) |
| Gyro residual bias | ±0.1–0.5 °/s, random walk 3–10 °/h per √h, temperature 0.01 °/s/°C | ZRL ±1 dps uncompensated (snippet); rest estimate |
| Gyro scale / range | ±1–2% / ±2000 dps | estimate / CDD ≥ ±1000 dps (snippet) |
| IMU rate and timing | 190–210 Hz delivered, jitter 0.1–1 ms, batching bursts, gaps 50–500 ms (rare 1–5 s) | estimate (HyperOS) |
| GNSS horizontal position | open sky σ 1.5–4 m, urban 5–15 m, Gauss–Markov τ 30–100 s, multipath jumps 20–50 m at 0.5%/fix | 1.75 m DGNSS best case (snippet); rest estimate |
| GNSS Doppler speed | σ 0.1–0.4 m/s white + lag 0–1 s (first-order) | 0.11–0.38 m/s (snippet) |
| GNSS course | σ = atan(σ_v / v) | derived |
| GNSS altitude | σ 1.5–2.5× horizontal, Gauss–Markov τ 60 s | ARCHITECTURE §10 + estimate |
| GNSS delivery / dropouts | 50–2000 ms late; tunnels 10–120 s; urban canyon 3–10 s | snippet (50–200 ms) + contract (≤ 2 s) |
| Baro | noise 1–3 Pa RMS, weather drift ±100 Pa/3 h, dynamic-pressure coefficient k ∈ [0, 0.5]·½ρv² | estimate + Bernoulli (snippet) |
| Engine vibration | orders 1× and 2× of rpm/60, rpm 1300 idle to 8000 (Guerrilla peak power at 8000 rpm, snippet). Amplitude mounted 2–10 m/s² RMS (handlebar HAV 8.28 m/s² on an underbone single, snippet), body 0.2–1 m/s², bag 0.1–0.5 m/s². Optional aliasing at 200 Hz. | snippet + estimate |
| Road: potholes / speed breakers | pothole: half-sine vertical 1–4 g at mount (0.5–2 g pocket), 50–150 ms, pitch-rate spike 1–3 rad/s. Speed breaker at 3–5 m/s: 0.5–1.5 g, 0.3–0.6 s. | estimate (Nericell-type z-threshold detectors, snippet) |
| Rider/pocket motion | thigh: base rotation + sway 0.5–2 Hz ±3–5°; jacket: torso pitch ±10°, head-check yaw ±30° in 0.6 s every 20–60 s; bag: pendulum 0.6–1.2 Hz ±10–15°; placement step change 30–120° | estimate |
| Bike dynamics | φ_eff = atan(v²κ/g); chassis via tyre k ∈ [0.1, 0.2]; roll lag first-order 0.1–0.2 s; rider hang-off ±0–10° | derived + estimate |
| Lever arm (phone ↔ roll axis) | 0.4–1.2 m | estimate |

**Trajectory generator.**
- The path is a sequence of straights, clothoid transitions and constant-radius arcs. S-bends, hairpins, roundabouts, double-apex corners and lane changes (heading < 20°) are included.
- The speed profile has braking before turn-in, trail braking, mid-corner braking and exit acceleration, plus stops, hills (±8% grade) and tunnels.
- Truth comes from closed-form kinematics. Phone specific force is f = R_pe(a + ω̇×r + ω×(ω×r) − g), and phone rate is ω_phone = ω_bike + ω_rel(t).

---

## 12. Validation plan

### 12.1 Unit and property tests (commonTest)

- **Orientation invariance:** apply a random fixed R to all phone-frame streams. Speed, distance, KINEMATIC lean, corners and events must be identical within 0.1° / 0.01 m/s / 1 sample.
- **Mirror symmetry:** a left↔right mirrored trajectory flips the lean/ψ̇/a_lat signs and the corner direction. Magnitudes are equal.
- **Sign convention:** a right turn gives ψ̇ > 0, a_lat > 0 and φ > 0 (CONTRACTS §1.4).
- **Rate degradation:** the same ride at 200/100/50/40 Hz. Bounds hold at ≥ 50 Hz, and confidence is `low` at 40 Hz.
- **Late/out-of-order GNSS** (0–2 s) gives the same RideResult as in-order input, within 1e-9.
- **Determinism:** two runs give byte-identical JSON.
- **Score speed-independence** (§10.16).
- **Mapping functions:** each band boundary and each braking-pattern precedence case from CONTRACTS §5.2.

### 12.2 Simulated-ride scenarios (Monte Carlo, 50 seeds each; report RMS, P95 and max)

| Scenario | Placement | Pass criteria |
|---|---|---|
| Constant-radius 60 s turn, 40° lean, 15 m/s | MOUNTED, BODY | KINEMATIC lean RMS ≤ 2° (high). ATTITUDE (mounted) ≤ 2°. Uncompensated-filter control shows ≥ 5° error, which proves the test bites. |
| Twisty road (60 corners, mixed radii) | all | Corner count exact for heading ≥ 25°; none for lane changes. Entry/apex/exit timing ≤ 0.5 s. Apex speed sd ≤ 0.3 m/s. |
| Braking patterns (each of the 4) | all | Correct pattern in ≥ 95% of seeds. Peak decel error ≤ 0.3 m/s². |
| Clean GNSS 30 min ride | all | Distance error ≤ 1% (high). Speed RMS ≤ 0.3 m/s. Max speed error ≤ 0.5 m/s with no spike leakage (inject 5 spikes of +10 m/s). |
| Tunnel 30 s and 90 s | all | Distance error ≤ 2% overall. Speed sd grows and confidence drops to medium/low. `GNSS_GAP_TUNNEL` present. |
| Placement change at t = 600 s (thigh → jacket) | BODY | Detected within 5 s. Confidence ≤ medium until reconverged. Lean bound restored within 60 s of riding. |
| Engine vibration with 2× order at 6000 rpm ± aliasing | MOUNTED | Speed/lean bounds hold, and `VIBRATION_ALIASING` note present when aliasing is injected. |
| Hills ±8%, no baro / baro with dynamic pressure k = 0.3 | — | Gain error ≤ 20% (GNSS, medium) and ≤ 5% (baro after k estimation, high). |
| 4 h ride with injected smoothness degradation of −15% in the last hour | BODY | Fatigue detected (≥ medium), onset within ±15 min. With no degradation, the false detection rate is ≤ 5% of seeds. |
| Crash set: lowside at 30/60 km/h, highside at 50 km/h, collision stop at 40 km/h | all | All detected within 30 s. |
| Non-crash set: 100 h of synthetic riding with potholes (1 per 2 km), speed breakers, hard stops, phone drops at rest, phone thrown on seat | all | Crash FPs ≤ 1 per 100 h (target). Every rejection reason logged. |
| **sd calibration** (all scenarios) | — | Fraction of \|error\| ≤ sd within 0.60–0.76, and ≤ 2·sd within 0.92–0.98. Metrics labelled `high` violate the high threshold in < 5% of samples. |

### 12.3 Replay and field validation (Phase 2, founder's bike)

1. **Two-phone ride.** POCO on a rigid tank or bar mount plus a second phone in the trouser pocket (or swap across rides). Mounted ATTITUDE lean is the reference for pocket KINEMATIC lean. The mount gives the k (tyre) estimate.
2. **Known geometry.** Roundabouts with radius measured on satellite imagery (R ± 1 m), ridden at steady speeds. The truth is φ_eff = atan(v²/(Rg)).
3. **Distance.** Surveyed routes (map-measured) against ∫v̂. Do not use the bike odometer as truth, because odometers commonly over-read.
4. **Speed.** OBD vehicle speed (when the OBD flag test happens) as a secondary reference, after removing its scale error by regression.
5. **Vibration.** 1 min at idle and at 3000/4500/6000/7000 rpm with the bike stationary (safely, on a stand). Record at 200 Hz and, if allowed, 400 Hz to measure aliasing on the POCO.
6. **Crash FP soak.** All recorded rides (target ≥ 100 h) replayed through the crash FSM. The flag is enabled only if FP < 1/100 h, plus scripted drop tests (pocket fall at rest, throw on seat, phone sliding off a mount at walking pace on grass).
7. **Golden files.** Every validated ride becomes a `ReplayRunner` golden fixture (summary JSON stored next to the `.rbr`).

---

## 13. Flags for the coordinator (contract-level observations)

1. **No contract change is required** for anything above. Core-owned details (thresholds, `dataQuality.notes` keys, score constants) go in `core/README.md`.
   - Proposed new note keys: `VIBRATION_ALIASING`, `IMU_SATURATION`, `DISTANCE_SOURCE_DISAGREE`, `GNSS_SPEED_LAG_ESTIMATED`, `BARO_DYNAMIC_PRESSURE`, `LOW_SPEED_LEAN_SUPPRESSED`.
2. **`leanMethod = FUSED`** should stay unimplemented until a patent review (§8). I recommend the coordinator treat it as reserved.
3. **`sos.details.peakAccelMps2`** is a lower bound when the accelerometer saturates. Suggest documenting that sentence in CONTRACTS §7.3 when it is next revised. This is optional and not blocking.
4. **400 Hz option.** If the POCO field test shows aliasing, the engine may need `HIGH_SAMPLING_RATE_SENSORS`, a normal permission, for 400 Hz capture. Core would then decimate with an anti-alias filter. This changes `.rbr` size (~2×) and the CONTRACTS §2 rate text. Decide after the field test.
5. **The POCO X5 Pro has no barometer** (snippet: mi.com spec lists accelerometer, gyroscope, e-compass, proximity, light, IR). On the founder's phone, elevation will be GNSS-only with `medium`/`low` confidence by contract.
6. The brief's label "Bosch-style" for US8155798 and US9914461B2 appears to be wrong: they are Continental Teves and Honda (snippets).

---

## 14. Sources

Fetched and read in full:
- [x-io Technologies Fusion AHRS README (Madgwick revised AHRS: gain, acceleration rejection/recovery, bias algorithm)](https://raw.githubusercontent.com/xioTechnologies/Fusion/main/README.md)
- [Android `Location` reference: 68th-percentile accuracies, speed, MSL altitude](https://developer.android.com/reference/android/location/Location)

Snippet only (full text blocked by the proxy):
- Stanglmayr, Bäumler, Büttner, Prokop. *Towards Safer Rides: Measuring Motorcycle Dynamics with Smartphones*, IMC 2020, [IFZ PDF](https://www.ifz.de/IMC/Session8/IMC2020-Session8-IFZ_2020_TUD_Paper_Smartphones_MotorcycleDynamics.pdf) and [ResearchGate](https://www.researchgate.net/publication/344809766_Towards_Safer_Rides_Measuring_Motorcycle_Dynamics_with_Smartphones). Snippet: deviations < 3° in stationary cornering, max 9° in dynamic rolling, RMSE < 2.2°. Note: a second snippet in the same result set (RMSE 1.5°; race track RMSE 4°, peaks > 10°) could not be attributed with certainty.
- Maceira, Luaces, Lugrís, Naya, Sanjurjo. *Roll Angle Estimation of a Motorcycle through Inertial Measurements*, Sensors 21(19):6626, 2021, [DOI](https://doi.org/10.3390/s21196626), [PMC](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC8512544/). Snippet: state of the art ≈ 1.5° across scenarios, and the tyre-width additional roll ≈ 10%.
- *Estimating the Roll Angle for a Two-Wheeled Single-Track Vehicle Using a Kalman Filter*, Sensors 2022, [DOI](https://doi.org/10.3390/s22228991)
- *Lean angle estimation for single-track vehicles using inertial drift compensation*, Vehicle System Dynamics 2026, [T&F](https://www.tandfonline.com/doi/full/10.1080/00423114.2026.2682933)
- Boniolo, Savaresi, Tanelli. Motorcycle lean angle estimation with frequency separation and angular rates, [ResearchGate](https://www.researchgate.net/publication/269074916_Motorcycle_Lean_Angle_Estimation_with_Frequency_Separation_Principle_and_Angular_Rates_Measurements), [aisberg.unibg.it](https://aisberg.unibg.it/handle/10446/27729)
- [J.S. Held: Validation of Equations for Motorcycle and Rider Lean on a Curve](https://www.jsheld.com/uploads/Validation-of-Equations-for-Motorcycle-and-Rider-Lean-on-a-Curve.pdf); [bikesales: cornering techniques (effective lean, combined CoG)](https://www.bikesales.com.au/editorial/details/riding-techniques-cornering-techniques-13028/)
- Patents: [US8155798](https://patents.google.com/patent/US8155798) ([USPTO PDF](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8155798)), [US11414089](https://patents.google.com/patent/US11414089) ([EP3423327](https://data.epo.org/gpi/EP3423327B1)), [US9914461](https://patents.google.com/patent/US9914461) ([EP2942254](https://data.epo.org/gpi/EP2942254A1)), [US8260505](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8260505), [US11312430](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/11312430), [WO2006063886A1](https://patents.google.com/patent/WO2006063886A1/de), [US4038876A](https://patents.google.com/patent/US4038876A), [US9253603](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/9253603), [US10876859](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/10876859), [US9581615](https://patents.google.com/patent/US9581615), [US10728378](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/10728378), [US10650617](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/10650617), [US10096226](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/10096226)
- [Paparazzi AHRS: coordinated-turn gravity update](https://docs.paparazziuav.org/v5.18/module__ahrs_float_cmpl_quat.html); [VectorNav AHRS primer](https://vectornav.com/resources/inertial-navigation-primer/theory-of-operation/theory-ahrs); [US9309004 centripetal acceleration determination](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/9309004)
- [Opportunistic Calibration of Smartphone Orientation in a Vehicle](https://www.researchgate.net/publication/276077495_Opportunistic_Calibration_of_Smartphone_Orientation_in_a_Vehicle); [Almazán et al., full auto-calibration of a smartphone on board a vehicle](http://www.robesafe.com/personal/javier.yebes/docs/Almazan13iv.pdf); [Vehicle acceleration estimation using smartphone sensors (PCA)](https://www.researchgate.net/publication/279537785_VEHICLE_ACCELERATION_ESTIMATION_USING_SMARTPHONE-BASED_SENSORS)
- [Efficient Attitude Estimators: A Tutorial and Survey](https://arxiv.org/pdf/2012.04075); [Madgwick internal report](https://courses.cs.washington.edu/courses/cse466/14au/labs/l4/madgwick_internal_report.pdf); [Ludwig, comparison of Madgwick/Mahony/EKF (ICUAS 2018)](https://web.cs.ndsu.nodak.edu/~siludwig/Publish/papers/ICUAS2018.pdf); Solà, *Quaternion kinematics for the error-state Kalman filter*, [arXiv 1711.02508](https://arxiv.org/abs/1711.02508) (standard reference, not fetched)
- GNSS: [Accuracy evaluation of multi-GNSS Doppler velocity on Android smartphones (ISPRS 2022)](https://ui.adsabs.harvard.edu/abs/2022ISPAr46W1...89L/abstract); [TDCP velocity on Android (Sensors 2022)](https://doi.org/10.3390/s22218514); [Inherent limitations of smartphone GNSS (Sensors 2022)](https://dx.doi.org/10.3390/s22249879); [GPS speed latency (Arduino forum)](https://forum.arduino.cc/t/gps-speed-latency/1174151); [Garmin max-speed error thread](https://forums.garmin.com/apps-software/mobile-apps-web/f/garmin-connect-web/52217/max-speed-error/532465)
- Android CDD sensors: [CDD HiFi sensor requirements change](https://android.googlesource.com/platform/compatibility/cdd/+/1c74714%5E%21/); [summary article](https://electronic.partners/news/google-will-now-define-high-fidelity-sensor-support-for-android-devices-has-extensive-list-of-performance-requirements/)
- IMU datasheets: [LSM6DSO (ST)](https://www.st.com/en/mems-and-sensors/lsm6dso.html), [Mouser LSM6DSO](https://www.mouser.in/new/stmicroelectronics/stm-lsm6dso-modules/); [BMI260 (Bosch)](https://www.bosch-sensortec.com/products/motion-sensors/imus/bmi260/)
- Crash detection: [9to5Mac: how Crash Detection works](https://9to5mac.com/2022/10/10/how-crash-detection-works/); [AppleInsider: no single silver bullet](https://appleinsider.com/articles/22/10/10/apple-says-theres-no-single-silver-bullet-behind-crash-detection); [9to5Mac: skiers triggering Crash Detection](https://9to5mac.com/2022/11/30/skiers-accidentally-setting-off-iphone-14-crash-detection/); [PhoneArena: Japan false alarms](https://www.phonearena.com/news/iPhones-crash-detection-feature-is-trolling-the-Japanese-emergency-services_id145240/); [Google Pixel Car Crash Detection](https://store.google.com/magazine/car-crash-detection); [Boubezoul et al., simple fall detection for PTWs](https://www.sciencedirect.com/science/article/abs/pii/S0967066112002304); [PTW fall dataset](https://www.sciencedirect.com/science/article/pii/S2352340919301799); [Automatic eCall for motorcycles, one-class cepstrum (arXiv 1907.09453)](https://arxiv.org/pdf/1907.09453); [Polimi smartphone eCall for PTW](https://re.public.polimi.it/handle/11311/1274928); [ST blog: reliable car crash detection in personal electronics](https://blog.st.com/?p=43606)
- Driving style / fatigue: [Murphey et al., Driver's style classification using jerk analysis](https://www.researchgate.net/publication/224453294_Driver's_style_classification_using_jerk_analysis); [Longitudinal jerk and aggressive drivers](https://www.sciencedirect.com/science/article/abs/pii/S0001457517301409); [Chalmers: steering-behaviour fatigue detection](https://odr.chalmers.se/items/847ad626-b4de-4591-b9ca-3b034e535e5d); [Garmin Catalyst review (consistency coaching)](https://www.hagerty.com/media/motorsports/review-garmin-catalyst/); [Cycle World: trail braking](https://cycleworld.com/sport-rider/riding-skills-series-trail-braking)
- Road and vibration: [Nericell (Microsoft Research, Bangalore)](https://www.microsoft.com/en-us/research/project/nericell/); [IJAV single-cylinder handlebar vibration](https://www.iiav.org/ijav/content/volumes/27_2022_443331648541588/vol_3/1872_fullpaper_239811664189229.pdf); [HBK: measuring motorbike vibrations](https://www.bksv.com/knowledge/blog/vibration/vibrating-motorcycle-seat)
- Elevation / baro: [GPS Visualizer: elevation gain](https://gpsvisualizer.com/tutorials/elevation_gain.php); [PX4: static pressure buildup](https://docs.px4.io/v1.15/en/advanced_config/static_pressure_buildup.html); [Mobile pressure data, Bernoulli effect (MDPI Environ. Sci. Proc.)](https://www2.mdpi.com/2673-4931/8/1/46)
- Distance: [Haversine formula](https://en.wikipedia.org/wiki/Haversine_formula); [Baeldung distance comparison](https://www.baeldung.com/java-find-distance-between-points)
- Devices: [POCO X5 Pro 5G specs (mi.com)](https://www.mi.com/global/product/poco-x5-pro-5g/specs/); [Royal Enfield Guerrilla 450 specs (Cycle News)](https://cyclenews.com/2024/07/article/new-2025-royal-enfield-guerrilla-450-specs)

---

## 15. Ride features v1.9: day/night, climbs, corner traces, same road (2026-11-03)

Features A8, A7, A4 and A3 of `docs/research/features.md` §5, built in core (contract v1.9, CONTRACTS §5.1, §5.5, §5.6).
Every number below is from the seeded simulator (`core/src/commonTest/.../scenario/RideFeaturesTest.kt`,
`SameRoadTest.kt`, `jvmTest/.../perf/FeatureComputeTest.kt`), not from real rides.

### 15.1 Day / civil twilight / night (A8) — `analysis/SunLight.kt`

- **Method.** NOAA Solar Calculator equations ([calculation details](https://gml.noaa.gov/grad/solcalc/calcdetails.html)),
  i.e. the low-precision solar series of Meeus, *Astronomical Algorithms* 2nd ed., ch. 25 (solar coordinates) and ch. 28
  (equation of time); ≈ 0.01° in elevation for 1950–2050 and sunrise/sunset within ≈ 1 min between ±72° latitude (NOAA).
  Thresholds on the unrefracted elevation: −0.833° (sunrise/sunset: 34′ standard refraction + 16′ semi-diameter) and
  −6° (civil twilight), as in [suntools](https://cran.r-project.org/web/packages/suntools/refman/suntools.html) and
  the NOAA calculator. UT is used for TD (ΔT ≈ 69 s moves the Sun < 0.001°).
- **Inputs.** Each 20 Hz tick's UTC (boot clock + the GNSS-derived offset, CONTRACTS §1.2) and the nearest accepted GNSS
  position (≤ 30 min away; the Sun's local time moves 4 min per degree of longitude). The elevation is recomputed once
  per second. Moving time and distance per state use the post-ride motion; the distance is the ride's own `distanceM`
  split by Σ v·dt per state, so the buckets sum exactly to it.
- **Uncertainty.** ±1 min (1σ) on each transition (NOAA accuracy, and refraction varies with temperature and pressure),
  for time; that minute at the speed of the moment, plus the share of the distance sd, for distance. Confidence: HIGH
  with GNSS UTC and positions, MEDIUM beyond ±72° latitude, LOW with mock locations; null without a GNSS position or a
  plausible UTC (< 2020 is a receiver without a time fix).
- **Validation.** Meeus example 25.a (1992-10-13 0h TD, δ = −7.78507°) within 0.01°, example 28.a (E = 13 min 42.6 s)
  within 0.1 min, solstice/equinox 2026 declinations. NOAA/timeanddate sunrise tables could not be fetched from this
  environment (network policy), so a published-table check remains for the field (an evening ride against the local
  sunset time). Simulated 45-min Chennai ride across the 2025-10-05 sunset: both transitions within 1 s of the truth,
  moving time per state within 5 s, distance per state within 2 sd + 0.5 %.

### 15.2 Climbs and gradient (A7) — `analysis/Climbs.kt`, profile from `estimation/Elevation.kt`

- **No second elevation filter.** The climbs use the profile `elevation.gainM` is summed on: GNSS-only the distance-based
  25 m grid with a ±150 m mean (`GnssOnlyElevation`, audit H3); barometer the same corrected ISA altitude
  (offset/drift/v² regression) resampled to the 25 m grid with a ±25 m mean. Segment ends and heights are read on the
  same resampling with a ±25 m mean (GNSS altitude noise is correlated over ≈ 1 min ≈ 700 m, so the narrow mean adds
  little noise, while the wide one flattens a 900 m climb's ends by 150 m each).
- **Segmentation.** Turning points with band max(10 m, 2σ) (GNSS) or 5 m (baro); inside a leg, the run of points whose
  grade over ±W/2 is ≥ 1 % in the leg's direction, merged across plateaus < 600 m; the slope is measured between where
  the profile leaves the low by δ and last comes within δ of the high (δ = max(2σ, 5 % of the climb) GNSS, max(1.5 m, 5 %)
  baro), and the two δ ends are added back at that slope. Without the δ trim a slow drift next to a climb (seed 51 baro:
  500 m of flat before the climb) diluted the grade by 15 %.
- **Thresholds.** GNSS only: ≥ 30 m and ≥ 500 m, and ≥ 3·√2·σ (never a noise-sized climb), steepest grade over 500 m.
  Barometer: ≥ 20 m and ≥ 300 m, steepest over 200 m (features.md §3.9: σ_grade ≈ √2·σ_h/L). Mean grade 2–25 %.
- **Uncertainty.** σ_Δh = √(2σ_h² + (s·Δh)²) with s = 10 % GNSS (same as the gain) and 5 % baro (the ISA scale follows
  the air temperature: a 35 °C day at 900 m reads ≈ 9 % low against ISA, see limits); each end is located to δ/|g|,
  which enters the length and the grade (σ_g² = 2σ_h²/L_inner² + (s·g)² + 2(g·σ_end/L)²). Confidence: the CONTRACTS
  elevation rule (baro stable HIGH; GNSS-only MEDIUM with median vAcc ≤ 5 m, else LOW) capped by the grade rule
  (≤ 0.5 %-points HIGH, ≤ 1.5 MEDIUM).
- **Results (ghat: 6 % × 3.1 km, 1 km flat, 10 % × 0.9 km, −8 % × 1.9 km; truth from the simulator).** Barometer (2 seeds):
  height within 5.5 m (≤ 3.5 %), mean grade within 0.5 %-points, all HIGH. GNSS only (3 seeds): height within 8 m, mean
  grade within 2 sd (largest error 1.9 %-points on a LOW descent), never HIGH. Flat twisty roads (3 seeds, GNSS only): no
  climbs. Every assertion: |error| ≤ 2 sd + a small floor.

### 15.3 Corner trace and g-g (A4) — `RideAnalyzer.cornerTraces`

- 10 Hz decimation of the 20 Hz post-ride series (speed, effective and bike lean, a_long, a_lat = v·ψ̇) from 3 s before entry
  to 3 s after exit; each sample's confidence character is the lowest of its channels' confidences with every per-tick
  cap; lateral samples from a bag or a head check are LOW (as lean, audit H6); longitudinal samples of an event the IMU
  under-read (audit H4) are LOW. Combined acceleration √(a_long² + a_lat²) sustained 0.3 s; it is labelled as the
  acceleration used, never "% of grip" (tyre/road μ is unknown; Bosch MSC uses the same combined budget only with a
  known tyre model).
- **Accuracy (twisty road, inside entry..exit):** mounted a_long RMS 0.13–0.21, a_lat 0.06–0.08, peak combined 0.05 m/s²;
  thigh pocket a_long 0.24–0.27, a_lat 0.36–0.48, peak combined 0.31–0.41 m/s². Trail/mid-corner braking spans in the
  trace match the truth within the ramp + 0.3 s (the event detector starts at −1 m/s², the truth ramp at 0).
- **Size.** 36.7 B per sample, ≈ 2.4–4.8 KB per corner; budget 40,000 samples per ride. Kept local (RideExtras):
  ten times the 0.23 KB a stored corner costs in Postgres and above the 4 KiB per-corner cap.

### 15.4 Same road vs own past runs (A3) — `analysis/SameRoad.kt`

- **Matching.** Strava-style matched activities (features.md §3.5) without times. The discrete Fréchet distance (Eiter &
  Mannila, *Computing discrete Fréchet distance*, TU Wien tech. report CD-TR 94/64, 1994; standard reference, not fetched)
  is O(nm) per stretch; instead each 20 m sample of this route takes the nearest direction-compatible (≤ 60°) point of
  the previous route within 30 m, preferring the continuation of the last pairing. Runs with monotone progress form a
  coupling of the two paths with every pair ≤ 30 m, which bounds their Fréchet distance by 30 m + the step. Grid index
  (60 m cells) on segments; O(points) per previous ride.
- **Corners.** Same direction, same stretch, apexes ≤ 25 m (CONTRACTS §5.3) **or** entry–exit spans overlapping ≥ half
  the shorter. The span rule was needed: on a long constant-radius arc every point is an apex (CONTRACTS §5.2) and two
  runs put it up to 55 m apart (simulation).
- **Change rule.** 2·σ, both values and both corners ≥ MEDIUM (features.md §3.5). Errors of one phone on one road are
  positively correlated, so √(sd₁² + sd₂²) is conservative for random errors, but the first version (v1.9) still
  flagged unchanged riding. Survey of consecutive seed pairs of `twisty(61, 8)` in all four placements (80 pairs,
  683 corners) gave 22 false changes, from five causes, each fixed in v1.9.1:
  1. *Apex placement on a long arc*: apex speed 21.2 vs 23.1 m/s on the same corner (the apex is anywhere on the arc,
     braking moves the speed along it) → compare the corner's slowest speed (`minSpeedMps`).
  2. *Entry/exit timing*: the corner detector's timing is ≈ 0.5 s (1σ); while braking at 3 m/s² that is 1.5 m/s of entry
     speed → 0.5 s × the local speed change added to σ (entry: max of decel at entry, braking peak, slope to apex; exit:
     max of exit accel, slope, 1 m/s²), and a 0.25 m/s per-side speed floor (post-ride speed RMS).
  3. *Ride start*: before the forward axis converges (first ≈ 1–2 min) longitudinal acceleration comes from 1 Hz GNSS and
     under-reads short braking (1.3 vs 2.9 m/s² on the same braking, sd 0.37 claimed — an existing core sd that is too
     small there; reported to the coordinator) → IMU-dependent comparisons skip corners entered before 120 s.
  4. *Mount calibration offset*: one mounted ride read 3.7° less lean on every corner (sd 1° claimed: a mount-reference
     bias in the existing ATTITUDE lean, also reported) → the run's median lean difference (≥ 5 corners) is added to σ:
     a shift shared by every corner is not attributed to single corners.
  5. *Detector-threshold patterns*: braking released 0.6 s after entry flips between TRAIL_BRAKING and BEFORE_TURN_IN;
     a gentle event is detected or not → a pattern change needs a release ≥ 1 s from entry and a peak ≥ 2 m/s²;
     braking peaks add 25 % per side and compare only within the same pattern. Corner score sd raised 6 → 10 (tail 19).
  Two matching weaknesses were also found: a GNSS detour on one route broke the monotone-progress check (a 70 m jump or a
  13 m step back), splitting a 3.1 km road below 2 km → forward skips ≤ 150 m and steps back ≤ 30 m are allowed; and on
  a road that passes the same place twice a corner was paired with the other pass (apexes 116–142 m apart) → corners are
  placed on their own route in time order and mapped through the stretch coupling.
  After: **0 false changes over 160 seed pairs × placements** (`twisty(61, 8)` 80 pairs, 693 corners; `twisty(64, 30)` 40
  pairs, 1,356 corners; `twisty(65, 20)` 40 pairs, 941 corners), and a 10 % slower corner is LOWER in slowest speed on the
  mount and in thigh and jacket pockets (2 seed pairs each). With the default per-seed heading the simulator lays the same
  program on a rotated road (ends 1.36 km apart), so those runs are genuinely different roads: not a matching weakness.
- **Results (v1.9).** The same 4.4 km road ridden by three simulated sensors/riders: 14/14 placeable corners matched (two corners
  had no GNSS position on one run), stretch 4.36 km, max deviation 25 m; 0 changes flagged on unchanged corners (all nine
  metrics); one corner ridden at 80 % speed: entry and apex speed LOWER. A different road and the same road reversed:
  no match.

### 15.5 Isolation and compute

- Each analysis runs in its own try/catch: a failure gives null/empty plus `extras.analysisNotes`, and the rest of the
  result is bit-identical (tested by forcing each to fail). Failures are not written to `dataQuality.notes`, because
  the app validates that closed enum and would reject the whole result.
- Regenerating the cross-module fixture changed no existing value (only `coreVersion` 0.2.0 → 0.3.0).
- **Compute (JVM, simulated 2.8 h ride, 480 corners, GNSS only):** light 47 ms, climbs 6 ms, corner traces 148 ms (≈ 0.2 s
  added to `finish()`; ART on a mid-range phone is typically a few times slower, so ≈ 1 s at most). Same road against 20
  previous 2.8 h rides that all match: 0.45 s from objects, 1.1 s when each is parsed from a 1.9 MB envelope (pass
  `{summary, corners}` instead).

### 15.6 Limits

- Simulation only; the light boundaries are checked against Meeus examples, not against a published sunrise table.
- Barometric climbs use ISA altitude: on a hot day the true height is up to ≈ 9 % more than reported (same sign for
  every climb of the ride), inside the 5 % sd only on mild days; a temperature-aware scale would need an outside-air
  temperature the phone does not have.
- GNSS-only climb ends can absorb a slow altitude wander next to the climb; the length and grade sd include it, and the
  values are LOW whenever the receiver's median vAcc > 5 m.
- Corner traces add ≈ 1.2 MB per 3 h ride to local storage; the app should prune or compress old traces.
- Same-road matching needs apex/entry/exit positions; corners in a GNSS gap cannot be matched.

### 15.7 Honesty fixes v1.9.2 (audit H7, H8)

- **GNSS-sourced braking peaks.** Probe: `twisty(61, 8)`, MOUNTED/THIGH/JACKET/BAG × 4 seeds, each corner's `maxDecelMps2` against the
  programmed peak, with the share of the event's ticks whose a_long came from the IMU. Every badly under-read corner (1.42–1.45 for 2.70
  m/s², −2.8…−3.0σ at MEDIUM) had 0–22 % IMU ticks: the forward axis was not learnt yet and a_long was the RTS-smoothed derivative of 1 Hz
  Doppler, which cannot resolve a 1–2 s peak (a 1 Hz sample sees at most a 1 s average, then smoothing). The GNSS speed change across the
  event is still right, so the true peak is at least the GNSS value and, for these ramps, up to about twice it: LOW, sd + 50 % of the
  value; jerks of such events describe the smoothing and are dropped from the style (as audit H4 already did for attenuated events).
- **Event peak model error.** 121 braking events (mounted and thigh, two seeds of the 30-corner road): measured/true − 1 RMS 12 % (p95
  15–24 %) against per-tick sd of 3–8 %; short trapezoids are rounded off (−10…−17 %), long holds read up to +9 %. A 10 % relative term on
  every event peak brings 119/119 corner peaks within 2 sd (worst 1.88σ, before 5.4σ). The filter itself is unchanged (it would change every
  existing value and is a calibration item for recorded rides).
- **Mount lean.** Probe over 21 mounted seeds: true phone-frame vertical vs `MountReference.down` 0.2–1.3° (RMS 0.7°) against the
  spread-based sd 0.17°. The reference averages the ESKF down vector on steady straights; accelerometer bias (0.02–0.12 m/s² → up to 0.7°)
  and slow tilt drift are correlated over minutes, so averaging N samples does not divide the error by √N. Floor 0.012 rad. The forward
  axis was within 0–1.7° on every seed, so it does not bias the roll. The "3.7° offset" (seed 112) was a method switch: a spurious placement
  change → KINEMATIC lean for the whole ride (correctly labelled, effective lean, MEDIUM; bike lean ESTIMATED within its ±), compared with
  ATTITUDE lean by the same-road comparison, which now compares effective lean only within one method.
- **Remaining:** the spurious MOUNTED → BODY → MOUNTED placement change on seed 112 (with GNSS outliers) is a placement-detector false
  positive; it only lowers that ride's lean to MEDIUM effective lean, so it is left for calibration on recorded mounted rides.

## 16. Field test 1: placement from rigidity, and lean at city speeds (2026-11-04, core 0.3.2)

Context and field numbers: `docs/research/field-test-1.md` (113 cc single, thigh pocket, city riding).

### 16.1 Placement: vibration is not a mount signature

- **Finding.** The within-tick accelerometer RMS in a thigh pocket was 1.15–3.40 m/s² (median 2.0). Almost all of it
  was one engine line at 65–67 Hz. That is as much as research §3.2 assumed for a handlebar mount (2–10 m/s²). How much
  vibration reaches the phone depends on the engine (singles vibrate most), the rpm and how hard the legs grip the tank.
  It cannot separate placements, so it no longer votes.
- **Rigidity.** A rigid mount rotates with the chassis only. A seated body adds its own motion: field rotation energy
  peaked at 5.8 Hz (5–10 Hz band 0.11 rad/s), the seated human's principal vertical resonance. That resonance is at
  ≈ 5 Hz (4–6 Hz) and moves down as vibration magnitude grows (Fairley & Griffin 1989; Zhou & Griffin, University of
  Southampton biodynamics work [S1, S2]). This makes residual rotation a body signature that does not depend on the bike.
- **Statistic.** Medians per 10 s window, not RMS. A "straight" (1 s-averaged yaw < 0.05 rad/s for 2 s) still holds
  the first 0.3–0.5 s of each turn-in, where a mount rolls with the bike at up to 0.5 rad/s. In simulation that put a
  mount's RMS at 0.1–0.4 rad/s on half the windows, while its median stayed at 0.002–0.03 rad/s. A body's sway and
  resonance are present on every tick, so its median stays high (field 0.073–0.241 rad/s).
- **Thresholds and asymmetric cost.** MOUNTED needs median rotation ≤ 0.04 rad/s and spread ≤ 1.5°, a 45 % margin
  below the lowest field pocket window. Reading a pocket as a mount lowers the process noise and raises the confidence
  of acceleration and lean that a pocket cannot support. Reading a mount as a body only widens the error bars and gives
  effective instead of chassis lean. So ambiguity resolves towards BODY, and a declaration is overturned only by clear
  evidence (mount ≤ 0.025 rad/s and ≤ 1.0°, body ≥ 0.08 rad/s or ≥ 3°) for 60 s.
- **Estimated mount side (not yet measured).** Chassis pitch on the suspension and steering corrections on straights
  are estimated at 0.02–0.05 rad/s per axis. That gives a Rayleigh median of |ω_h| ≈ 0.024–0.06 rad/s, so a mount on a
  rough road may read BODY. The first mounted field ride must calibrate this (`FieldRideProbe`).
- **Considered, not adopted.** Vibration spectral coherence (a rigid path keeps a fixed vibration direction in the phone
  frame) is plausible, but the 1× line is at ~65 Hz, close to the 100 Hz Nyquist limit of a 200 Hz phone, and at higher
  rpm it aliases. It needs mount data first.

### 16.2 Is φ = atan(v·ψ̇/g) valid at 10–22 km/h?

**Steady turn.** For a steady turn, the moment balance of bike + rider about the contact line gives
tan φ = a_lat/g exactly, at any speed. Tyre width (§5.3) and the small gyroscopic correction (≈ 2 %, bike-lean.md
§1.5) apply as at higher speed. Low speed does not break the equilibrium relation. Cossalter, Lot & Peretto [S3]
analyse steady turning "over a wide range of forward speeds"; the smartphone study of Stanglmayr et al. [S4] uses the
same relation, with the tyre-width addition, as the "physically effective" roll angle.

What grows at low speed, derived here for a point-mass-plus-inertia model:

1. **Roll acceleration.** In a frame moving with the contact line, Newton–Euler about the CoM gives
   tan φ = (a_track + L·φ̈)/g, with L = h·cos²φ + k²/h. Here h is the CoM height (0.62–0.70 m) and k the roll radius of
   gyration about the CoM (≈ 0.25–0.3 m), so L ≈ 0.75 m. a_track = v·ψ̇ is what the gyro and GNSS give. So
   φ_kin − φ ≈ −L·φ̈·cos φ/g. Junction turns are short and mostly transient: field ride A's 96° turn rolled from 5° to
   12° in ≈ 1.2 s, φ̈ ≈ 0.5 rad/s² at the peak, a 2° error. At the peak (φ̈ < 0) the kinematic value overshoots. The
   0.75 s sustained window for maxima biases the other way by a similar amount, but this is left as an uncertainty, not
   a correction. **sd term:** L·|φ̈|·cos φ/g₀. φ̈ comes from a quadratic Savitzky–Golay fit (±0.5 s) of the lean
   low-passed at 1 Hz. Unfiltered, a pocket's 1–2 Hz yaw wobble dominated φ̈ and inflated the sd to 6°.
2. **Steering geometry.** At large steer angle δ ≈ wheelbase/R the front contact moves sideways by trail·sin δ, and
   the line of support turns by ≈ trail·b/(R·h). With trail 0.09 m, CoM 0.6 m ahead of the rear axle and h 0.68 m this
   is ≈ 0.08 m/R: 0.5° at R = 9 m, < 0.1° above 10 m/s. The CoM path radius differs from the rear-wheel radius by
   √(1 + (b/R)²) − 1 < 0.3 % for R ≥ 7 m (negligible). **sd term:** 0.08 m·|ψ̇|/v.
3. **Speed relative error.** dφ = sin φ·cos φ·dv/v. With a Doppler sd of 0.15–0.3 m/s at 4 m/s this is 0.5–1.0° at
   15°. It is already in the sensor term. Below 3 m/s the relative error passes 10 %, and the Doppler fold near zero
   (audit H5) adds bias.
4. **Yaw-rate noise.** Its lean effect scales as v·σ_ψ̇/g, so it shrinks with speed. It is already in the sensor term.
5. **Balancing regime.** A motorcycle is intrinsically unstable at low speed, where the gyroscopic contribution is
   negligible and the capsize mode dominates [S5, S6]. The rider balances with steering corrections, and below walking
   pace with the feet. A foot on the ground carries part of the weight outside the contact line, which breaks the moment
   balance. This is why lean stays null below 3 m/s (11 km/h).
6. **Posture (bike lean only).** Effective lean is the CoM inclination whatever the rider does. The chassis estimate
   is not. Slow-turn technique teaches "lean the motorcycle, keep the body upright" (counter-weighting), in the
   MSF-based state rider manuals and in riding-school material [S7, S8]. With a 75 kg rider on a ~110 kg commuter, a
   fully upright rider would make the chassis lean ≈ 2× the effective lean. The posture term of the bike-lean sd is
   therefore tripled below 5 m/s (18 % of φ), and ESTIMATED bike lean stays ≤ medium.

**Thresholds adopted.** Lean is null below 3 m/s and `low` at 3–4 m/s. There the balancing regime starts and the
simulator's equilibrium truth cannot test the transient terms. It is at most `medium` at 4–6 m/s, where the sd above
decides (typically 2–3.5° in field junctions). Ride and corner maxima use ticks from 4 m/s.

**Simulation** (`FieldTest1RegressionTest.cityJunctionLeanIsReportedWithHonestConfidence`): 20 × 90° junctions at
3.5–6.5 m/s, R 6–15 m, thigh and jacket pockets, 3 seeds. The corner max effective lean RMS error is 0.37° over 119
corners, 100 % within 2 sd. The simulator's truth is the equilibrium lean with a 50–150 ms lead, so it checks the
sensor part only. The roll-acceleration term is an analytical bound, which is why the sd is conservative there. The
existing steady-corner, twisty and all-moving lean tests (sd calibration, HIGH share) are unchanged.

**Corner semantics.** Lean is judged where it is measured. Before, a corner had no lean when its slowest tick was below
4 m/s, which in the field removed 8 of 10 junction corners measured at 13–16 km/h. Now the apex lean needs the apex
region at ≥ 3 m/s, and `maxLeanRad` is the largest 0.75 s-sustained lean of the corner from 4 m/s. The apex-region
mean applies the sd rule to its mean sd (the model error is systematic) and the caps to every tick. Bridged body-yaw
spans add max(0.03 rad/s, 0.3·|Δψ̇|) to σ_ψ̇ and are capped at `medium`. In this pocket the detector fired on ≈ 10 %
of cornering ticks, so a flat `low` made almost every corner `low`.

**Sources.**
- [S1] Univ. of Southampton, biodynamic responses of the seated body to vertical vibration (principal resonance ≈ 5 Hz,
  falling from ≈ 6 to 4 Hz over 0.25–2.0 m/s² r.m.s.): https://eprints.soton.ac.uk/370518/1/2014_07_20_20final_20thesis_20v5_20ZZ_20July.pdf
- [S2] Zhou & Griffin, response of the seated human body to whole-body vertical vibration — shocks:
  https://eprints.soton.ac.uk/406279/1/14791_ZZ_MJG_2017_Biodynamic_responses_to_vertical_mechanical_shocks.pdf
- [S3] Cossalter, Lot, Peretto, "Steady turning of motorcycles", Proc. IMechE D 2007 (abstract):
  https://research.unipd.it/handle/11577/1774369
- [S4] Stanglmayr, Bäumler, Büttner, Prokop, smartphones for motorcycle dynamics, IMC 2020:
  https://www.ifz.de/IMC/Session8/IMC2020-Session8-IFZ_2020_TUD_Paper_Smartphones_MotorcycleDynamics.pdf
- [S5] Cossalter, wobble and weave (motorcycle intrinsically unstable at low speed):
  https://dynamotion.it/dinamoto/8_on-line_papers/wobble-weave/wobble-weave_eng.html
- [S6] Capsize dominant at low speed (two-wheeler stability study): https://link.springer.com/article/10.1007/s12206-015-0711-z
- [S7] Counter-weighting in slow tight turns: https://www.totalmotorcycle.com/counterweighting-tight-turns-tight-skills
- [S8] Rider Magazine, "Which way do you lean?": https://ridermagazine.com/motor-school-with-quinn-redeker-which-way-do-you-lean/

Only abstracts or excerpts of S1–S3 were read. The resonance figures and the steady-turn statement come from those.

## 17. Braking practice drills: `BrakingDrill` (feature A5, 2026-11-04)

### 17.1 Where the analysis lives, and why

The drill needs the **IMU-rate fused** deceleration and speed of each stop: the onset instant, the rise to full braking,
the held level, and ∫v dt from onset to standstill. The ride's stored `RideResult` only has `extras.brakingEvents`
(start/end/peak/jerk, no speed at onset, no distance, merged events) and `summary.accel` maxima, so it cannot answer
"how far did that stop take" or "how long did the squeeze take". The 20 Hz post-ride series inside core
(`AnalysisSeries`: RTS-smoothed GNSS+IMU speed, zero-phase 3 Hz longitudinal acceleration with its per-tick sd, yaw
rate, `longFromImu`) has all of it, so the analysis is a **pure core function** over that series:
`BrakingDrill.analyze(processor: RideProcessor (finished), BrakingDrillOptions): BrakingDrillResult` (also
`BrakingDrill.analyze(Input, options)` over plain arrays for synthetic tests) and `WireJson.analyzeBrakingDrill`.
The engine calls it after replaying the drill ride's `.rbr` files (engine.md §17), so the stored result stays exactly the
ride result. **No existing output changes**: the ride JSON, fixtures and DB payloads are untouched, so `CORE_VERSION`
stays 0.3.2 (a bump would also split the rolling style profiles by version, StyleAggregator). The drill payload carries its
own `schemaVersion` 1 and the `coreVersion` that produced it.

### 17.2 Method

| Step | Rule | Why |
|---|---|---|
| Stop | speed falls below 1 m/s and stays below it for 1 s, after moving > 2 m/s since the previous stop | the smoothed GNSS speed hovers at 0.2–0.6 m/s for seconds after a real stop (Doppler noise is rectified at standstill; seen in the simulator dump of a jacket-pocket run) — a 0.3 m/s threshold found the stop up to 3 s late and lost reps |
| Braking phase | walk back from the stop while speed is not rising (0.05 m/s tolerance), ≤ 15 s | |
| Peak | max of the 0.2 s moving average of the deceleration | same definition as `LongitudinalEvents` |
| Plateau | median deceleration over the ticks ≥ 50 % of the peak | a pocket wobbles ±0.4 m/s² at 1–2 Hz on the hold; "90 % of the single highest instant" was reached late (build-up read 0.53 s for a true 0.28 s) |
| Onset | last upward crossing of max(20 % of plateau, 0.5 m/s²) before the peak | consistent with the 20→80 % jerk definition; the floor ignores throttle-off engine braking |
| Stop instant | the earlier of speed < 0.15 m/s and the deceleration ending (< 0.3 m/s² at < 1.5 m/s) | the IMU sees the stop itself; GNSS speed lags it |
| Stopping distance | ∫v dt on the fused speed from onset to the stop instant ("GNSS ∫v plus IMU") | |
| Average deceleration | **mean fully developed deceleration** (MFDD, the UN ECE R13/R78 brake-test definition, from v_b = 0.8 v₀ to v_e = 0.1 v₀) computed as ∫a·v dt / ∫v dt over that speed span, which equals (v_b² − v_e²)/(2Δs) for a = −dv/dt | the speed-only form (v_b² − v_e²)/(2Δs) read ≈ 8 % low because the speed smoother stretches Δs; the IMU form has a −0.04…−0.07 m/s² median error |
| Build-up | onset → 90 % of plateau, mapped back through the filter's own response to linear ramps (`RampCalibration`, 40 ramps 0.05–2 s through the same `zeroPhaseLowPass(3 Hz)`); below 0.2 s it is "below resolution" | the 3 Hz zero-phase filter smears short ramps |
| Onset jerk | 0.6·plateau / (t₈₀ − t₂₀) with the same calibration | the summary's jerk definition |
| Exclusions | run-up above cap + 0.3 m/s (≈ 1 km/h); v₀ < 3.5 m/s; peak < 1.5 m/s² (rolled to a stop); \|∫ψ̇ dt\| > 15° above 2 m/s while braking; any NaN or gap in the stop | |
| Session cap | `overSpeedCap` when the smoothed speed ever exceeded cap + 0.3 m/s | the app discards such a session (research A5: "the drill aborts and records nothing above 40 km/h") |
| Consistency | with ≥ 3 reps: mean, min, max, sample sd, the typical **random** per-rep sd (the shared 10 % peak-filter term is left out: it moves every rep the same way), CV, `withinMeasurementNoise` = sd ≤ measurement sd; confidence by rep count (≥ 8 high, ≥ 5 medium) | so "your stops varied" is said only when the phone can tell |

**Uncertainty and confidence.** Peak: √(longSd² + (0.1·peak)²) (audit H7: every event peak adds 10 %); > 20 %
GNSS-sourced ticks → LOW, sd + 50 % of the value, timing hidden (`FORWARD_AXIS_NOT_LEARNT`). Distance:
√((mean speed sd · stop time)² + (v₀ · 0.05 s)²) (0.5 s onset sd when GNSS-sourced, then LOW), confidence by a drill rule
(high ≤ 5 %, medium ≤ 12 % of the distance), capped at medium until the GNSS lag estimate is adopted. MFDD:
√((mean longSd / √(span/0.3 s))² + (0.06·value)²) (0.3 s = correlation time of the 3 Hz signal; 6 % = forward-axis angle,
scale and filter, shared). Build-up: sd 0.06 s; HIGH only mounted (and declared mounted), otherwise MEDIUM, LOW when below
resolution. Jerk: LOW in a pocket, MEDIUM mounted (audit P8: THIGH p10/p90 of onset jerk 0.66–1.33 × truth). Timing is
hidden (`PHONE_POSITION`) when the rider says jacket pocket or bag (audit M9: jacket p10/p90 0.17–2.3 × truth) and
(`PLACEMENT_UNCERTAIN`) when core's placement at the peak is UNKNOWN or BAG.

**No reaction time.** The phone knows no stimulus time; an audio cue's output latency (Bluetooth helmet sets: 100–300 ms [estimate])
is the size of the quantity (features.md §3.7). The distance is from brake onset, and the UI says so.

### 17.3 Simulator survey (`BrakingDrillTest.measuresEveryStopWithinItsStatedUncertainty`)

Session: 90 s warm-up (three pull-aways and stops, then a 20 s straight), then 6 straight stops from 25–35 km/h with
peak 2.5–4.5 m/s² and ramps 0.3–0.6 s; THIGH, MOUNTED, JACKET × seeds 1–3 = 54 drill reps. Truth uses the same
definitions on the simulator's exact 20 Hz along-path deceleration and distance (crossings interpolated).

| Placement | Reps | Peak error, median / max | MFDD error, median / max | Distance error, median / max | Build-up error, median / max |
|---|---|---|---|---|---|
| THIGH | 18 | +0.09 / 0.40 m/s² | −0.07 / 0.19 m/s² | −0.38 / 0.81 m | +0.01 / 0.14 s |
| MOUNTED | 18 | +0.10 / 0.14 m/s² | −0.04 / 0.10 m/s² | −0.21 / 0.88 m | −0.01 / 0.06 s |
| JACKET | 18 | +0.28 / 0.51 m/s² | −0.06 / 0.62 m/s² | −0.44 / 4.02 m (a GNSS-sourced first stop, LOW, sd 4.2 m) | hidden |

Worst |z| over every peak, distance, MFDD and v₀ = 2.28; every build-up within 3 sd. Distances read ≈ 3 % short
(the smoothed speed is ≈ 0.2 m/s low at onset), inside the stated sd. Other tests: a run-up to 46 km/h is
`EXCEEDED_SPEED_CAP` and flags the session; a 0.9 m/s² roll-out is `NO_FIRM_BRAKING`; a stop from 3 m/s is `TOO_SLOW`;
synthetic stops with 0.25 rad/s yaw are `NOT_STRAIGHT`; a speed gap is `DATA_GAP`; an exact synthetic 3 m/s² stop reads
3.0 ± 0.05 with build-up 0.28 s (truth 0.28); GNSS-sourced stops hide timing and are LOW; consistency is null with 2
reps, `withinMeasurementNoise` for 3.0/3.05/2.95/3.0 and not for 2/4/3/5 m/s²; options above 40 km/h are rejected.

### 17.4 Limits

- Simulation only. The simulator's thigh pocket sways more at low frequency than the field pocket and has no 5–10 Hz
  body resonance (field-test-1 §6); the wobble on the hold is therefore a simulator property. Field check: 10 stops
  from 30 km/h in an empty lot, pocket and a mounted second phone, compare reps.
- Stops on a slope: the forward-axis regression removes gravity only through the attitude filter; a 5 % grade adds
  ≈ 0.5 m/s² to the measured deceleration (assumption: drills are on level ground — the safety copy says so).
- A stop that is not separated from the next run-up by ≥ 1 s below 1 m/s is not a stop (rolling restarts are not reps).

Sources: UN ECE Regulation No. 78 (motorcycle braking; MFDD definition, 03 series consolidated text, UNECE WP.29) —
the definition only, regulatory minimum values were not verified here (the UNECE and mirror PDFs are outside this
session's network allowlist); audit-core-accuracy H7, M9, P8; features.md §3.7.
