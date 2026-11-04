# Field test 1 — first real rides (2026-11-04)

Two rides recorded by the founder with the internal APK (app 0.2.9, engine 0.2.0, core 0.3.1) and re-analysed with core
0.3.2. This note keeps **summary numbers only**: no coordinates, addresses or times of day. The raw `.rbr` files stay on
the developer machine and are never committed (they contain the route).

## 1. Setup

| | |
|---|---|
| Bike | Hero Passion Pro, 113 cc air-cooled single-cylinder commuter; tyres 80/80 front and rear; `LeanClass.COMMUTER` |
| Phone | POCO X5 Pro (Android 14, HyperOS 2); accel and gyro delivered at 199.5 Hz, GNSS 1 Hz |
| Placement | Trouser thigh pocket, both rides; declared `BODY` in the app. Phone started in the hand and pocketed while standing |
| Riding | City, stop-and-go, junction turns. Ride A: 885.8 s elapsed, 706 s moving, 4.93 km, max 41.4 km/h. Ride B: 73.8 s, 58.7 s moving, 0.48 km |

Ride A replayed bit-exactly to the phone's result with core 0.3.1 (`gradle replay`, "MATCH"), so every finding below
is a core finding, not an engine or recording one.

## 2. Values that were already right

Coordinator's independent checks on ride A (raw CSV of the GNSS and IMU streams):

| Quantity | Core 0.3.1 | Independent | Core 0.3.2 |
|---|---|---|---|
| Distance | 4932.5 m ± 16.8 | Doppler 4934 m, positions 4943 m | 4928.6 m ± 16.9 (−0.08 %) |
| Max speed | 11.51 m/s (41.4 km/h) | Doppler 11.44 m/s | 11.54 m/s ± 0.53 |
| Moving average speed | 6.98 m/s | — | 6.98 m/s |
| Max braking | 2.45 m/s² | GNSS 1 s difference 2.34 | 2.48 m/s² ± 0.39 |
| Max lateral acceleration | 2.78 m/s² | GNSS v·course-rate 2.71 | 2.97 m/s² ± 0.32 (a U-turn pull-away; GNSS 1 s: 3.4 there) |

Ride B: distance 477.1 m and max speed 11.85 m/s are unchanged by 0.3.2.

## 3. Problem 1: a thigh pocket was classified as a handlebar mount

**What happened.** The detector counted the within-tick accelerometer RMS (≥ 1.2 m/s²) as two mount votes. On this
bike that vibration reaches the thigh in every window, so ride A was MOUNTED for 89.6 % of moving time (the rest
UNKNOWN), against the rider's BODY declaration. MOUNTED parameters then made `accel.maxBrakingMps2` HIGH (sd 0.275)
and `lean.maxLeftRad` HIGH, which a pocket cannot support.

**Second cause.** The phone was pocketed within the first ~8 s while standing. The rotation criterion correctly found
that move (≥ 40°) at 5.5 s, but a placement change dropped the declaration, so ride A started UNKNOWN and ride B never
left UNKNOWN (only ~50 s of riding evidence). Both rides also counted the phone being taken out at the end as a change
(`changes = 2`, `PLACEMENT_CHANGED`).

**Third cause (found while fixing).** With BODY parameters the orientation criterion fired once at a traffic stop
(26°): a pocket tilts with the leg when the rider puts a foot down, and stops were used as orientation references.

**What a real thigh pocket looks like** (ride A; 53 windows of 10 s at ≥ 5 m/s, 39–42 with straight riding):

| Feature | Core 0.3.1 definition (RMS), as recorded | Core 0.3.2 definition (median) |
|---|---|---|
| Within-tick accel RMS (vibration) | 1.17 – 3.34 m/s², median 1.98 | 1.15 – 3.40, median 2.02 (no longer votes) |
| Residual horizontal rotation on straights | 0.107 – 0.459 rad/s, median 0.185 | 0.073 – 0.241, median 0.111 |
| Down-vector spread on straights | 0.72 – 2.70°, median 1.35° | 0.58 – 2.70°, median 0.93° |

Ride B (3 straight windows): rotation 0.153–0.266 rad/s (median definition), spread 1.1–4.0°, vibration 1.95–2.28 m/s².

**Spectrum on straights** (ride A, 9 straight runs ≥ 10 s, 166 s; Welch, 1024 points at 199.5 Hz):

| Band | Accel RMS (m/s²) | Horizontal gyro RMS (rad/s) |
|---|---|---|
| 0–3 Hz | 0.40 | 0.057 |
| 3–5 Hz | 0.32 | 0.031 |
| 5–10 Hz | 0.81 | 0.114 |
| 10–20 Hz | 0.50 | 0.063 |
| 20–60 Hz | 0.57 | 0.027 |
| 60–80 Hz | 2.22 | 0.060 |

- The vibration is one engine line at 65–67 Hz (crank 1× at ≈ 3,900–4,000 rpm), sharp and strong through the thigh.
  It cannot tell a pocket from a mount.
- Most of the pocket's rotation is at 5–10 Hz, with a peak at 5.8 Hz. This is the seated human body's principal vertical
  resonance, which is near 5 Hz (4–6 Hz) and falls as vibration magnitude rises (Griffin and co-workers, §16.1 sources).
  Low-frequency sway (< 3 Hz) was only 0.06 rad/s, much less than the simulator's thigh model (0.2–0.45 rad/s).

**Fix (core 0.3.2).** See `PlacementDetector` and CONTRACTS v1.9.3:
- vibration does not vote; MOUNTED needs rigidity (median rotation ≤ 0.04 rad/s **and** spread ≤ 1.5°). The 0.04
  threshold has a 45 % margin below the field minimum 0.073. Spread alone is not specific (pocket median 0.93°);
- medians instead of RMS: on twisty simulated roads a mount's RMS was inflated to 0.1–0.4 rad/s by the first tenths of
  a second of each turn-in; its median stays at 0.002–0.03 rad/s;
- a declaration is overturned only by clear windows (mount ≤ 0.025 rad/s and ≤ 1.0°; body ≥ 0.08 rad/s or ≥ 3°) for
  60 s; ambiguous windows neither count nor reset;
- a change before one window of riding keeps the declaration; `changes` counts only changes between the first and last
  moving tick;
- orientation references are steady straights only (no stops).

**Limit.** No mounted ride exists yet. The mount side of the threshold comes from simulation (0.002 rad/s ideal, ≈ 0.024
with 0.02 rad/s per-axis chassis micro-rotation) and an estimate of real chassis pitch and steering motion (0.02–0.05
rad/s). A mount on rough roads may read above 0.04 and be classified BODY. That error is on the safe side (wider error
bars, effective instead of chassis lean). The first mounted ride must be checked with `FieldRideProbe`.

## 4. Problem 2: no lean in city corners, and every corner `low`

**Ride A with 0.3.1:** 10 corners, 8 with `maxLeanRad = null`, all 10 `low`. Causes:
1. A corner was "low speed" when its **slowest** tick was below 4 m/s. Junction turns start at a stop line or end in a
   pull-away, so this removed lean measured at 4–5 m/s. Example: a 96° left junction turn (R ≈ 7 m), apex 3.7 m/s,
   15–16 km/h before and after. The kinematic lean was 11–12°; the GNSS 1 s course rate there gives 10°.
2. Lean was `low` for any tick below 6 m/s, and ride maxima ignored ticks below 6 m/s.
3. At 8–9 m/s a corner was `low` because a single bridged body-yaw tick in the apex region capped the whole apex
   lean. In this pocket the body-yaw detector fires on ≈ 10 % of cornering ticks.
4. One junction ("16 km/h") was really 13 km/h. MOUNTED parameters over-trusted the IMU between fixes, and the apex
   speed read 4.4 m/s against Doppler 3.5–3.6. BODY parameters read 3.7 m/s.

**Fix (core 0.3.2, research core.md §16).** Lean is reported from 3 m/s, `low` below 4 m/s and at most `medium` below
6 m/s. The sd has new roll-acceleration and steering-geometry terms. Corner lean is judged where it is measured. A
bridged body-yaw span adds an interpolation sd and caps lean at `medium` (not `low`). The apex-region lean takes the sd
rule on its mean sd.

## 5. Before / after (core 0.3.1 → 0.3.2, rides replayed with the 80/80 COMMUTER geometry)

Lean in degrees, ±1 sd; h/m/l = high/medium/low.

| | Ride A 0.3.1 | Ride A 0.3.2 | Ride B 0.3.1 | Ride B 0.3.2 |
|---|---|---|---|---|
| Placement shares | MOUNTED 0.896, UNKNOWN 0.104 | BODY 1.0 | UNKNOWN 1.0 | BODY 1.0 |
| `placement.changes`, PLACEMENT_CHANGED | 2, yes | 0, no | 2, yes | 0, no |
| Effective lean max L | 6.5° ± 2.0 h | 6.7° ± 3.4 m | 1.4° ± 2.5 m | 1.4° ± 2.9 m |
| Effective lean max R | 10.5° ± 2.4 m | 10.4° ± 2.6 m | null | 12.5° ± 2.7 m |
| Bike lean (est., 80/80) max L | 7.1° ± 2.4 m | 7.3° ± 3.9 m | 1.5° ± 2.7 m | 1.5° ± 3.2 m |
| Bike lean (est., 80/80) max R | 11.4° ± 2.8 m | 11.4° ± 2.9 m | null | 13.6° ± 3.3 m |
| Max braking | 2.45 ± 0.28 h | 2.48 ± 0.39 m | 2.16 ± 0.92 l | 2.16 ± 0.92 l |
| Max acceleration | 2.25 ± 0.26 h | 2.24 ± 0.38 m | 3.73 ± 0.99 l | 3.73 ± 0.99 l |
| Max lateral acceleration | 2.78 ± 0.24 h | 2.97 ± 0.32 m | 2.62 ± 0.73 m | 2.62 ± 1.11 l |
| Overall confidence | high | medium | medium | medium |
| Corners | 10 | 9 | 1 | 1 |
| Corners with lean / ≥ medium | 2 / 0 | 8 / 5 | 1 / 0 | 1 / 1 |

Ride B's braking and acceleration stay `low`: the forward axis is not learnt in the first minute (audit H7).

**Per corner, ride A** (heading change, apex speed, corner max effective lean, corner confidence):

| 0.3.1 | 0.3.2 |
|---|---|
| R 39°, 3.8 m/s, null, l | R 39°, 3.8 m/s, 4.7° ± 1.7 l |
| R 33°, 3.5 m/s, null, l | R 33°, 3.5 m/s, 6.2° ± 2.8 l |
| R 41°, 9.2 m/s, 10.5° ± 2.5 l | R 40°, 9.2 m/s, 10.5° ± 2.6 m |
| R 22°, 2.3 m/s, null, l | R 22°, 2.2 m/s, 4.2° ± 2.2 m (from the faster part of the corner) |
| R 23°, 4.4 m/s, null, l | R 23°, 4.3 m/s, 5.7° ± 2.0 m |
| L 29°, 5.8 m/s, 6.5° ± 2.3 l | L 29°, 6.0 m/s, 6.8° ± 2.8 m |
| L 54°, 1.9 m/s, null, l | — (below the 3 m/s corner seed with the BODY speed estimate) |
| L 96°, 4.4 m/s, null, l | L 96°, 3.7 m/s, 11.4° ± 2.3 l |
| L 21°, 2.8 m/s, null, l | L 21°, 3.0 m/s, null, l |
| R 154°, 1.8 m/s, null, l (U-turn) | R 153°, 1.8 m/s, 8.1° ± 3.4 m (the pull-away out of the U-turn at 4.3–4.5 m/s) |

Bike lean of each corner is 1.09–1.15 × the effective value (80/80 tyres, k = 0.069), never above `medium`.
Ride B's single corner (R 72°, 7.0 m/s): 13.5° ± 3.7 `low` → 13.5° ± 4.4 `medium`. Its bike lean is 14.7° ± 5.0,
`low` because the sd is over 5°.

**Why the remaining corners are `low`, as shown to the rider:** those are corners whose lean was measured below
4 m/s (≈ 14 km/h). There a rider may balance with the feet or by counter-weighting, and only part of the turn is
quasi-steady. The UI should say "slow turn — lean is a rough estimate" rather than hide the number.

## 6. Follow-ups

- Record a mounted ride (handlebar, same bike) to calibrate the mount side of the rigidity threshold.
- A ride with a jacket pocket and one with a backpack, to see their real rotation spectra.
- The simulator's thigh model sways 2–4× more at low frequency than the field pocket and has no 5–10 Hz resonance;
  `thighSwayScale` and `vibrationRmsOverride` reproduce the field levels in the regression tests.
- Ride B's lateral-acceleration sd (1.1 m/s²) comes from the large early tilt sd times the pocket rotation in the yaw
  sd (pre-existing). It is honest but conservative; revisit when the yaw-noise model is tuned on more rides.
