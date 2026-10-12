# Bike (chassis) lean from a pocket or mounted phone (2026-10-12)

Owner: core researcher. Scope: `/core` lean estimation (`LeanModel`, `RidePipeline` §9–§10) and the bike catalog (`app/src/data/bikeCatalog.ts`). Read with [core.md](core.md) §5 and §8 and [CONTRACTS.md](../CONTRACTS.md) §3.3.

The founder wants "real" bike lean: the chassis roll angle that MotoGP graphics, bike IMUs and data loggers show. Today the pocket path reports only effective lean φ_eff = atan(v·ψ̇/g₀). This note works out how to turn φ_eff into chassis lean honestly, what that costs in accuracy, and what the app must say about it.

**How the sources were checked.** Every research host tried was blocked by the egress proxy, including jsheld.com, research.unipd.it and dynamotion.it (`connect_rejected`). WebFetch failed for all of them. As a result:
- Almost every factual claim comes from **search-result snippets**, marked **(snippet)**.
- One primary source was read in full: the TU Munich `motorcycle_model` parameter file, obtained by `git clone` from GitHub (§2.1).
- My own maths is marked **(derived)**.
- Engineering judgements with no source are marked **(estimate)**.

The equations are reproducible from the text, and the numeric tables were generated with the script described in §11.

---

## 0. Summary

| Question | Answer |
|---|---|
| Is `φ_c = φ_eff + asin(k·sin φ_eff)`, k = r_t/(h − r_t), correct? | **Yes**, for a rigid circular tyre crown of radius r_t and a CoM height h above the ground (the height when upright), with the CoM in the wheel plane. It is Cossalter's textbook form (snippet) and I re-derived it (§1). The rider's hang-off adds a separate term, −atan(e/(h − r_t)) (§1.3). |
| Is the nominal k = 0.15 right? | **No, it is too high for Indian bikes.** With the rider included, h ≈ 0.62–0.70 m, and the load-weighted crown radius is ≈ 38–78 mm. That gives **k ≈ 0.06 (100 cc commuters) to 0.13 (Guerrilla 450, 390 Duke class)**, about 0.10 typical (§2, §3). |
| Which tyre matters? | Neither alone. Use the **load-weighted mean of the front and rear crown radii**, r_eff = w_f·r_f + w_r·r_r (derived, §1.4). |
| What does k uncertainty cost? | At φ_eff = 30°: ±0.86° for ±0.03 in k, ±1.15° for ±0.04 (§2.4). |
| Hang-off / body lean | For a street rider: ±1–4° of chassis lean (inward lean lowers it, counter-weighting raises it). On the track: up to ~8–10° (derived, §4). **A thigh-pocket IMU cannot defensibly observe it** (§4.3). |
| Realistic pocket accuracy for bike lean | Steady corners, 1σ: **≈ 1.2° at 10°, 1.8° at 20°, 2.5° at 30°, 3.2° at 40°** (§5.3). Transients are worse. Mounted: ≈ 1.5–3° (§5). |
| Learning k from mounted rides | Sound, with conditions. Estimate an apparent k per bike and rider, which includes habitual posture, then reuse it for pocket rides with inflated σ (§6). |
| Patents | Several patents mention a tyre-width correction of the roll angle: Continental US8155798 and US11414089, and Bosch US10369977 (active per Google, not a legal finding). The arcsin relation itself is textbook (Cossalter). Listed in §7. **Not legal advice.** |
| Sanity bounds | On road tyres, \|φ_eff\| > 50° is physically implausible (μ_peak ≈ 1.2). Chassis lean > 55° is implausible on street tyres. Typical street maxima are 20–35°. Cruisers ground out at ~31–35° (§8). |

---

## 1. Geometry: effective lean vs chassis lean

### 1.1 Model and assumptions

Each assumption is listed with its effect:

1. **Steady turn.** Constant speed, radius and lean, so roll acceleration ≈ 0. Transients are handled by the existing 0.15 s·|dφ/dt| term.
2. **Rigid tyre crown, circular cross-section of radius r_t** (a torus with minor radius r_t), centred in the wheel plane. Real tyres have a crown radius plus a shoulder radius and deflect under load (§2.1). Both effects go into the uncertainty of r_t.
3. **h is the height of the combined bike + rider CoM above the ground when upright**, measured along the wheel plane. The crown-circle centre sits at height r_t, so the distance from the crown centre to the CoM is **h − r_t**.
4. **Rider in line with the bike** (CoM in the wheel plane) for the basic form. §1.3 removes this assumption.
5. **Small steer angle**: at speed the wheel planes nearly coincide. A flat road. §1.5 covers banking.
6. **φ_eff is the angle from vertical of the line joining the contact line to the CoM.** In steady state, tan φ_eff = a_lat/g₀ (CONTRACTS §3.3; Cossalter "ideal roll angle" φ = arctan(V²/(g·R_c)) (snippet, Wiley excerpt)).

### 1.2 Derivation (derived)

The view is from behind, with the bike leaned by the chassis angle φ toward +x and the contact point P at the origin. The lowest point of a circle lies directly below its centre, so the crown centre C is at (0, r_t) for every φ. The CoM G is on the wheel plane at distance (h − r_t) from C:

```
G − P = ( (h − r_t)·sin φ ,  r_t + (h − r_t)·cos φ )

tan φ_eff = (h − r_t)·sin φ / ( r_t + (h − r_t)·cos φ )                         (1)
```

Multiplying out gives r_t·sin φ_eff = (h − r_t)·sin(φ − φ_eff). Therefore:

```
φ_c = φ_eff + asin( k·sin φ_eff ),        k = r_t / (h − r_t)                     (2)
φ_eff = atan2( sin φ_c , k + cos φ_c )     (inverse of (2), same assumptions)      (2')
```

**Verdict.** The current `LeanModel.chassisFromEffective` is the correct closed form under assumptions 1–6. The script in §11 checks the round trip (2) → (2') to 1e-9°.

Cossalter writes the effective roll angle as the ideal roll angle plus Δφ, where Δφ is an arcsin term in the tyre cross-section radius t and the CoG height h. It "increases as the tyre cross-section increases (wide tyre) and the centre of gravity lowers" (snippet, Wiley excerpt of *Motorcycle Dynamics*, §4.1.2). This matches (2) with t = r_t. The typeset formula in the snippets was garbled, so the exact form h − t is my derivation, not a verified quotation.

**Small-angle form:** φ_c ≈ (1 + k)·φ_eff. So "10–20% more lean" corresponds to k ≈ 0.10–0.20. That is the range Continental's patents quote for "customary tyres" (snippet, US8155798/US11414089).

**There is no separate "tan" form.** Equation (1) is the tan relation, and (2) is its exact inverse. A formula that measures the CoM height from the crown centre is the same thing written with H = h − r_t, giving k = r_t/H.

### 1.3 Rider offset (hang-off, inward lean, counter-weighting) (derived)

Let e be the lateral offset of the **combined** CoM from the wheel plane, measured perpendicular to the plane. e is positive toward the inside of the turn. Then G − P = (a·sin φ + e·cos φ, r_t + a·cos φ − e·sin φ), with a = h − r_t, and

```
φ_c = φ_eff + asin( r_t·sin φ_eff / L ) − β,     L = √(a² + e²),  β = atan2(e, a)     (3)
e = (m_rider / m_total) · d_rider        (d_rider = rider-CoM offset from the bike plane)
```

For |e| ≪ a, β ≈ e/(h − r_t). The offset subtracts an almost constant angle that does not depend on φ_eff. φ_eff itself does not change: for a given v and R, the CoM line is fixed by physics. This is why effective lean is invariant to hang-off (core.md §5.2), while chassis lean is not. The SAE work of Carter, Rose and Pentecost found that the basic formulas, which assume "the motorcycle and rider leaning at the same angle" and "tires with no width", "consistently underestimate the lean angle of the motorcycle" (snippet, SAE 2015-01-1422). The follow-up found actual lean "nearly always greater than the theoretical lean angle" on a mountain highway (snippet, SAE 2018-01-0529).

### 1.4 Which tyre: front, rear or average (derived)

The bike rolls about the line through the two contact points. When leaned by φ, the front and rear contact points shift by r_f·sin φ and r_r·sin φ, and the crown-centre heights are r_f and r_r. Let the CoM sit a distance b ahead of the rear contact on a wheelbase p. Interpolating linearly along the contact line at the CoM station gives an effective radius

```
r_eff = (1 − b/p)·r_r + (b/p)·r_f = w_r·r_r + w_f·r_f
```

Here w_f = b/p is the **static front load fraction** with the rider. A typical value is w_f ≈ 0.45 and w_r ≈ 0.55 (estimate). The TU Munich model uses nominal tyre loads of 1100 N front and 1600 N rear (41/59), read from its parameter file (§2.1). The weighting matters little: a ±0.05 change in w_f moves k by < 0.005 for the size pairs in §3.

### 1.5 Second-order effects (derived unless noted)

| Effect | Size | Treatment |
|---|---|---|
| **Gyroscopic moment of the wheels** | The extra roll moment is J·v·ψ̇·cos φ, with J = Σ I_w/R_w. This scales tan φ_eff by (1 + J/(m·h)). With J ≈ 1.9–3.4 kg·m and m·h ≈ 120–170 kg·m (estimate), the factor is ε_g ≈ 0.015–0.020. That is ≈ **+0.5° at 30°**. The engine's gyroscopic moment also raises the equilibrium roll angle (snippet, Massaro et al., "effect of engine spin direction"). | Apply tan φ_eff,true = (1 + ε_g)·v·ψ̇/g₀ with ε_g = 0.02 ± 0.01, in the chassis path only. The sign is known from theory. |
| **Road banking / cross-fall θ** | The tyre geometry holds relative to the road normal, so φ_c(vertical) = φ_eff + asin(k·sin(φ_eff − θ)). The error from ignoring θ is ≈ k·θ·cos φ, which is **≈ 0.15° for θ = 1.5°**. | Ignore it. |
| **Tyre deflection and non-circular profile** | Shifts the effective contact offset by a few mm (estimate). | Absorbed in σ(r_t) (§2.1). |
| **Antenna/phone vs CoM radius** | Already compensated in `attitudeUpdate` (lever arm h·sin φ). | No change. |

---

## 2. Realistic parameters

### 2.1 Tyre crown radius as a fraction of section width

| Evidence | Ratio r_t / width | Source |
|---|---|---|
| TU Munich `motorcycle_model` parameter file (`Data/Data.xlsx`, read in full): front crown radius `rc_FW` = **0.060 m** (r = 0.282 m), rear `rc_RW` = **0.095 m** (r = 0.297 m) | Assuming the model's tyres are 120/70-17 and 190/50-17, the ratio is **0.50** for both. The README says the parameters come from Sharp, Evangelou & Limebeer (2004). The tyre sizes are my assumption: the file does not state them. | [TUM repo](https://github.com/TUMFTM/motorcycle_model), [Sharp et al. 2004](https://www.doi.org/10.1023/B:MUBO.0000049195.60868.A2) |
| Motorcycle tyre patent: crown radius **0.45–0.65 × nominal section width** | 0.45–0.65 | US 12722425 (snippet) |
| Patent: crown radius ≈ 0.5 × axial tread width (range 0.4–0.8); the shoulder radius is larger | 0.4–0.8 of tread width | US 8091598 (snippet) |
| Patent: centre-region radius 0.60–0.75 × tread width | 0.60–0.75 of tread width | EP 2332746 A2 (snippet) |

**Adopted:** r_t = c·W, with W the nominal section width, **c = 0.55 ± 0.07** (1σ; estimate from the above). Crown radius by size:

| Size (W) | c = 0.45 | **c = 0.55** | c = 0.65 |
|---|---|---|---|
| 2.75-17/18 (70 mm) | 31 mm | **38 mm** | 45 mm |
| 80/100-17/18 | 36 | **44** | 52 |
| 90/90-x | 40 | **50** | 58 |
| 100/80-17, 100/90-19 | 45 | **55** | 65 |
| 110/70-17 | 50 | **61** | 72 |
| 120/70-17, 120/80-18 | 54 | **66** | 78 |
| 130/70-17 | 58 | **72** | 84 |
| 140/70-17 | 63 | **77** | 91 |
| 150/60-17 | 68 | **82** | 98 |
| 160/60-17 | 72 | **88** | 104 |

### 2.2 Combined CoM height h (rider ~75 kg)

Measured CoM heights for Indian bikes with a rider were **not found** in any accessible source. ISO 9130 defines the measurement method but publishes no values (snippet). So h is estimated:

```
h = (m_b·h_b + m_r·(s + Δ)) / (m_b + m_r)
```

- m_b = kerb mass, s = seat height, m_r = 75 kg.
- **Δ ≈ 0.20–0.22 m** is the rider CoM above the seat. I derived it from Winter's segment mass fractions (thigh 0.100, leg 0.0465, foot 0.0145, snippet; HAT ≈ 0.678, snippet, attributed to a different study) with assumed segment heights: HAT +0.33 m, thighs +0.08 m, shanks and feet −0.30 m.
- h_b, the bike's own CoM height, is unsourced. I assume 0.45–0.55 m (estimate).

| Bike (sourced mass / seat) | rider fraction | h for h_b = 0.45 / 0.50 / 0.55 m |
|---|---|---|
| Hero Splendor+ (112 kg, 785 mm; snippet, Bikewale/DriveSpark) | 0.40 | 0.67 / **0.70** / 0.73 |
| RE Guerrilla 450 (185 kg, 780 mm; snippet, bikesrepublic/onlinekhabar) | 0.29 | 0.61 / **0.64** / 0.68 |
| RE Himalayan 450 (≈196 kg implied as "Guerrilla is 11 kg lighter"; seat ~825 mm unverified) | 0.28 | 0.61 / **0.65** / 0.68 |
| Hero Karizma XMR (163.5 kg, snippet; seat 810 mm assumed) | 0.31 | 0.63 / **0.66** / 0.70 |

**Adopted class means (estimate), σ_h = 0.06 m:**

| Class | h |
|---|---|
| SCOOTER | 0.62 |
| COMMUTER (100–125 cc, light bikes, high rider fraction) | 0.68 |
| STREET | 0.66 |
| RETRO | 0.65 |
| CRUISER (low seat) | 0.62 |
| ADV (tall seat, 21″/19″ front) | 0.70 |

The rider is 28–40% of the total mass, so the rider's posture and size matter much more than on a 200 kg+ sport bike. Two cases:
- **Pillion.** About 60 kg sitting high raises h by ≈ 0.08 m, which lowers k by only ≈ 0.01 (derived).
- **Rider size.** A 50–100 kg rider moves h by about ±0.02 m (derived).

### 2.3 k by class (derived from §2.1–2.2)

| Class | typical tyres | r_eff | **k** |
|---|---|---|---|
| 100–125 cc commuter (2.75-17/18, 80/100-18) | 70–100 mm | 38–50 mm | **0.06–0.08** |
| Scooter (90/90-12, 90/100-10, 100/80-12) | 90–110 mm | 50–58 mm | **0.09–0.10** |
| 125–200 cc street (90/90-17 + 120–140 rear) | | 59–67 mm | **0.09–0.11** |
| 250–450 cc street (110/70 + 150/60, 120/70 + 160/60) | | 70–78 mm | **0.12–0.13** |
| RE 350/650 retro, H'ness, X440, Jawa | 100/90-18/19 + 120–150 rear | 59–70 mm | **0.10–0.12** |
| Cruiser (Meteor, Super Meteor, Shotgun, Avenger) | | 62–70 mm | **0.11–0.13** |
| ADV (21″/19″ front: Himalayan, Xpulse, 390 Adv, Bear) | | 59–67 mm | **0.09–0.11** |

The geometric σ_k from σ_c = 0.07 and σ_h = 0.06 is **0.010–0.024** (computed per bike in §3). I add model error: tyre deflection, the dual-radius profile, rider size and the w_f assumption. The recommended values are **σ_k = 0.03 for a bike with known tyre sizes** and **σ_k = 0.04 with the class default (k = 0.10)**.

The current nominal **k = 0.15 sits above every catalog bike**. It would over-state chassis lean by ≈ +0.6° (Guerrilla) to +2.6° (Splendor) at φ_eff = 30° (derived from table 2.4).

### 2.4 Sensitivity table (derived; generated by the script in §11)

Chassis lean φ_c from equation (2):

| φ_eff | k = 0.06 | 0.08 | 0.10 | 0.12 | 0.15 | 0.20 | Δφ_c for k ± 0.04 (at k = 0.10) | for k ± 0.03 |
|---|---|---|---|---|---|---|---|---|
| 10° | 10.6° | 10.8° | 11.0° | 11.2° | 11.5° | 12.0° | ±0.40° | ±0.30° |
| 20° | 21.2° | 21.6° | 22.0° | 22.4° | 22.9° | 23.9° | ±0.78° | ±0.59° |
| 30° | 31.7° | 32.3° | 32.9° | 33.4° | 34.3° | 35.7° | ±1.15° | ±0.86° |
| 40° | 42.2° | 42.9° | 43.7° | 44.4° | 45.5° | 47.4° | ±1.48° | ±1.11° |
| 45° | 47.4° | 48.2° | 49.1° | 49.9° | 51.1° | 53.1° | ±1.62° | ±1.22° |

The k uncertainty propagates as σ_φc,k = σ_k·sin φ_eff / √(1 − k²·sin²φ_eff) (derived). This is almost exactly σ_k·sin φ_eff in radians.

---

## 3. Tyre sizes for the catalog bikes (store per `catalog_id`)

Sizes are stock India-spec from spec aggregators, manufacturer pages and tyre-maker guides, all via search snippets (§12, grouped by bike). Each row records whether two or more sources agree, only one source was found, or sources conflict. r_eff and k use c = 0.55, w_f = 0.45 and the class h from §2.2. σ_k(geom) covers only σ_c and σ_h. Use σ_k = 0.03 in the product (§2.3).

| catalog id | front | rear | class | r_eff | k | σ_k (geom) | evidence |
|---|---|---|---|---|---|---|---|
| `re-guerrilla-450` | 120/70-17 | 160/60-17 | STREET | 78 mm | 0.134 | ±0.024 | ≥2 agree |
| `re-himalayan-450` | 90/90-21 | 140/80-17 | ADV | 65 mm | 0.102 | ±0.017 | ≥2 agree; one site lists the old Himalayan's 120/90-17 |
| `re-scram-440` | 100/90-19 | 120/90-17 | ADV | 61 mm | 0.096 | ±0.016 | 1 source (Autocar) |
| `re-hunter-350` | 110/70-17 | 140/70-17 | RETRO | 70 mm | 0.120 | ±0.021 | ≥2 agree |
| `re-classic-350` | 100/90-19 | 120/80-18 | RETRO | 61 mm | 0.104 | ±0.018 | ≥2 agree (J-series); older Classic was 90/90-19 + 110/90-18 or 120/80-18 |
| `re-bullet-350` | 100/90-19 | 120/80-18 | RETRO | 61 mm | 0.104 | ±0.018 | ≥2 agree (2023+) |
| `re-meteor-350` | 100/90-19 | 140/70-17 | CRUISER | 67 mm | 0.121 | ±0.022 | ≥2 agree |
| `re-goan-classic-350` | 100/90-19 | 130/90-16 | RETRO | 64 mm | 0.109 | ±0.019 | conflict: RE page says 140/80R17 (likely copy error); Autocar and Smartprix say 130/90-16 |
| `re-interceptor-650` | 100/90-18 | 130/70-18 | RETRO | 64 mm | 0.109 | ±0.019 | ≥2 agree |
| `re-continental-gt-650` | 100/90-18 | 130/70-18 | RETRO | 64 mm | 0.109 | ±0.019 | ≥2 agree |
| `re-super-meteor-650` | 100/90-19 | 150/80-16 | CRUISER | 70 mm | 0.128 | ±0.023 | ≥2 agree |
| `re-shotgun-650` | 100/90-18 | 150/70-17 | CRUISER | 70 mm | 0.128 | ±0.023 | ≥2 agree |
| `re-bear-650` | 100/90-19 | 140/80-17 | ADV | 67 mm | 0.106 | ±0.018 | 1 source (Autocar) |
| `re-classic-650` | 100/90-19 | 140/70-18 | RETRO | 67 mm | 0.115 | ±0.020 | ≥2 agree |
| `hero-splendor-plus` | 80/100-18 | 80/100-18 | COMMUTER | 44 mm | 0.069 | ±0.011 | ≥2 agree (current); older 2.75-18 both |
| `hero-hf-deluxe` | 2.75-18 | 2.75-18 | COMMUTER | 38 mm | 0.060 | ±0.010 | ≥2 agree (Hero dealer, Autocar) |
| `hero-glamour` | 80/100-18 | 100/80-18 | COMMUTER | 50 mm | 0.079 | ±0.013 | 1 source (Smartprix) |
| `hero-xtreme-125r` | 90/90-17 | 120/80-17 | COMMUTER | 59 mm | 0.094 | ±0.016 | ≥2 agree on rear (Autocar, Hero blog) |
| `hero-xtreme-160r-4v` | 100/80-17 | 130/70-17 | STREET | 64 mm | 0.108 | ±0.019 | Hero official; one Autocar page says 140/70 |
| `hero-xpulse-200-4v` | 90/90-21 | 120/80-18 | ADV | 59 mm | 0.091 | ±0.015 | Hero brochure + 2 more |
| `hero-mavrick-440` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | ≥2 agree |
| `hero-karizma-xmr` | 100/80-17 | 140/70-17 | STREET | 67 mm | 0.113 | ±0.020 | conflict: one Autocar page says 130/70-17 |
| `honda-shine-100` | 2.75-17 | 3.00-17 | COMMUTER | 40 mm | 0.063 | ±0.010 | ≥2 agree (CEAT's 80/100-18 is another Shine) |
| `honda-shine-125` | 80/100-18 | 80/100-18 | COMMUTER | 44 mm | 0.069 | ±0.011 | ≥2 agree |
| `honda-sp-125` | 80/100-18 | 100/80-18 | COMMUTER | 50 mm | 0.079 | ±0.013 | ≥2 agree |
| `honda-unicorn` | 80/100-18 | 100/90-18 | COMMUTER | 50 mm | 0.079 | ±0.013 | ≥2 agree (incl. Honda brochure) |
| `honda-hornet-2` | 110/70-17 | 140/70-17 | STREET | 70 mm | 0.118 | ±0.021 | ≥2 agree |
| `honda-cb350-hness` | 100/90-19 | 130/70-18 | RETRO | 64 mm | 0.109 | ±0.019 | ≥2 agree |
| `honda-cb350rs` | 100/90-19 | 150/70-17 | RETRO | 70 mm | 0.121 | ±0.021 | 1 source (Team-BHP) |
| `honda-activa` | 90/90-12 | 90/100-10 | SCOOTER | 50 mm | 0.087 | ±0.015 | Honda brochure + 2 more |
| `bajaj-platina` | 2.75-17 | 3.00-17 | COMMUTER | 40 mm | 0.063 | ±0.010 | Bajaj official |
| `bajaj-pulsar-125` | 80/100-17 | 100/90-17 | COMMUTER | 50 mm | 0.079 | ±0.013 | 1 source (CEAT) |
| `bajaj-pulsar-n160` | 100/80-17 | 130/70-17 | STREET | 64 mm | 0.108 | ±0.019 | ≥2 agree |
| `bajaj-pulsar-ns200` | 100/80-17 | 130/70-17 | STREET | 64 mm | 0.108 | ±0.019 | conflict: Bajaj MX page says rear 100/70 (likely typo) |
| `bajaj-pulsar-n250` | 110/70-17 | 140/70-17 | STREET | 70 mm | 0.118 | ±0.021 | conflict: Rushlane says 100/80 + 130/70 |
| `bajaj-pulsar-rs200` | 100/80-17 | 130/70-17 | STREET | 64 mm | 0.108 | ±0.019 | Bajaj (MX) official |
| `bajaj-dominar-400` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | ≥2 agree |
| `bajaj-avenger` | 90/90-17 | 130/90-15 | CRUISER | 62 mm | 0.110 | ±0.020 | Bajaj official (Street 160) |
| `tvs-raider-125` | 80/100-17 | 100/90-17 | COMMUTER | 50 mm | 0.079 | ±0.013 | conflict: Autocar says 90/90 + 100/80 |
| `tvs-apache-rtr-160-4v` | 90/90-17 | 130/70-17 | STREET | 62 mm | 0.103 | ±0.018 | disc variants; drum variant has 110/80-17 rear |
| `tvs-apache-rtr-200-4v` | 90/90-17 | 130/70-17 | STREET | 62 mm | 0.103 | ±0.018 | ≥2 agree |
| `tvs-apache-rtr-310` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | 1 source (Autocar) |
| `tvs-apache-rr-310` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | TVS official (LK) |
| `tvs-ronin` | 110/70-17 | 130/70-17 | RETRO | 67 mm | 0.114 | ±0.020 | ≥2 agree; Smartprix says 90/90 front |
| `tvs-jupiter` | 90/90-12 | 90/90-12 | SCOOTER | 50 mm | 0.087 | ±0.015 | TVS blog + Autocar |
| `tvs-ntorq-125` | 100/80-12 | 110/80-12 | SCOOTER | 58 mm | 0.103 | ±0.018 | ≥2 agree |
| `yamaha-fz-s` | 100/80-17 | 140/60-17 | STREET | 67 mm | 0.113 | ±0.020 | ≥2 agree (V4/Hybrid) |
| `yamaha-mt-15` | 100/80-17 | 140/70-17 | STREET | 67 mm | 0.113 | ±0.020 | 1 source (Autocar) |
| `yamaha-r15` | 100/80-17 | 140/70-17 | STREET | 67 mm | 0.113 | ±0.020 | Autocar (V4) |
| `suzuki-gixxer` | 100/80-17 | 140/60-17 | STREET | 67 mm | 0.113 | ±0.020 | ≥2 agree |
| `suzuki-v-strom-sx` | 100/90-19 | 140/70-17 | ADV | 67 mm | 0.106 | ±0.018 | 1 source (Autocar) |
| `suzuki-access-125` | 90/90-12 | 90/100-10 | SCOOTER | 50 mm | 0.087 | ±0.015 | ≥2 agree |
| `ktm-200-duke` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | 1 source (CEAT) |
| `ktm-250-duke` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | 1 source (CEAT) |
| `ktm-390-duke` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | ≥2 agree |
| `ktm-rc-390` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | ≥2 agree (2022+) |
| `ktm-390-adventure` | 90/90-21 | 140/80-17 | ADV | 65 mm | 0.102 | ±0.017 | **variant-dependent**: 2025 spoked 90/90-21 + 140/80-17; Adventure X and older 100/90-19 + 130/80-17 (k ≈ 0.10 either way) |
| `triumph-speed-400` | 110/70-17 | 150/60-17 | STREET | 73 mm | 0.124 | ±0.022 | 1 source (1000PS) |
| `triumph-scrambler-400-x` | 100/90-19 | 140/80-17 | ADV | 67 mm | 0.106 | ±0.018 | 1000PS (multi-year) |
| `hd-x440` | 100/90-18 | 140/70-17 | RETRO | 67 mm | 0.115 | ±0.020 | ≥2 agree |
| `jawa-42` | 90/90-18 | 120/80-17 | RETRO | 59 mm | 0.099 | ±0.017 | ≥2 agree; **42 FJ is 100/90-18 + 140/70-17** (k ≈ 0.115) |
| `yezdi-adventure` | 90/90-21 | 130/80-17 | ADV | 62 mm | 0.096 | ±0.016 | 1 source |

No catalog bike was left without a sourced size. Rows with "1 source" or "conflict" should carry a `tyreSizeVerified = false` flag. Riders should be able to edit the sizes, because tyres get replaced with other sizes.

---

## 4. Hang-off and rider body lean

### 4.1 How much it changes chassis lean (derived from (3))

Example values: r_eff = 65 mm, h = 0.65 m. e is the offset of the combined CoM. Street riders' rider-CoM shifts are ≈ 3–10 cm, which is ≈ 1–3 cm combined at a 0.3–0.4 rider fraction (estimate).

| e (combined CoM offset, + = toward the inside) | β | φ_c at φ_eff = 10° / 20° / 30° / 40° |
|---|---|---|
| −0.04 m (rider sits upright / counter-weights) | −3.9° | 15.0 / 26.1 / 37.1 / 48.0 |
| −0.02 m | −2.0° | 13.1 / 24.1 / 35.1 / 46.1 |
| 0 (in line) | 0 | 11.1 / 22.2 / 33.2 / 44.1 |
| +0.02 m (mild inward lean) | +2.0° | 9.1 / 20.2 / 31.2 / 42.1 |
| +0.04 m | +3.9° | 7.2 / 18.3 / 29.3 / 40.2 |
| +0.08 m (track hang-off, 0.3 m rider shift on a heavy bike) | +7.8° | 3.3 / 14.4 / 25.4 / 36.3 |

- **Street riders:** posture changes chassis lean by about ±1–4°. It is larger on light commuters, where the rider is ~40% of the mass.
- **Low-speed counter-weighting:** the rider stays upright while the bike leans more, which is common in slow turns and U-turns. This makes chassis lean larger than the in-line estimate.
- **Track hang-off:** reduces chassis lean by up to ~8–10°.

### 4.2 Literature

- Rider lean relative to the motorcycle is an active research quantity. A 2026 JSAE paper estimates it by fusing on-board GNSS/IMU data with factor-graph optimisation. Accuracy is not reported in the snippet (snippet, JSAE p202601.306).
- Measuring a rider's centre of mass needs load cells or optical motion capture with a multibody model (snippet, Univ. Padua 2026, *Vehicles* art. 52).
- No street-rider hang-off statistics were found.

### 4.3 Can a thigh-pocket phone observe it?

**Not defensibly.** Reasoning (derived):

1. The pocket phone's attitude, taken from the compensated ESKF relative to the straight-line reference (as the mount reference does), is the **thigh's** roll. Thigh roll = chassis roll + thigh roll relative to the chassis.
   - The inside leg rotates outward when the knee goes out.
   - The outside thigh is pressed on the tank.
   - On scooters the feet are on the floorboard.
   
   Which leg carries the phone is unknown, and it flips between left and right turns.
2. What changes chassis lean is the **lateral translation** e of the combined CoM: hips shifted on the seat and torso lean. The orientation of one thigh does not determine it. Recovering a slow 2–10 cm translation by double-integrating a phone accelerometer during a corner is not feasible: the error grows quadratically, and body sway and vibration dominate (estimate).
3. Equation (3) also confounds k and e: one equation, two unknowns per corner.

**What is defensible:**
- Log the thigh-roll diagnostic, φ_thigh − φ_eff, in the trace for research.
- Validate it on dual-phone rides (one mounted, one in the pocket) before it is used for anything.
- A left/right asymmetry in φ_thigh − φ_eff can say "the leg carrying the phone moves in corners". It cannot say "you hung off by X".

**How to present it honestly:**
- Pocket bike lean is an *estimate assuming you sit in line with the bike*.
- Its sd carries a posture term (σ_posture, §9).
- The UI info line says: *"Leaning your body into the turn lowers the bike's actual lean; sitting upright raises it."*
- Effective lean (bike + rider) is shown alongside it as the physically guaranteed quantity.

---

## 5. State of the art: lean accuracy

### 5.1 Published figures

| System | Placement | Reported accuracy | Source |
|---|---|---|---|
| Smartphone app, offline sensor-to-bike rotation + Kalman filter (TU Dresden; Stanglmayr, Bäumler, Büttner, Prokop, IMC 2020) | phone fixed on the bike (exact mount not visible in the snippets) | ≈ ±3° in steady state (TU Dresden news). Deviations < 3° in stationary cornering, max 9° in dynamic rolling, RMSE < 2.2° (core.md snippet) | snippet |
| IMU Kalman filter on instrumented vehicles (Maceira et al., Sensors 2021) | bike-fixed IMU | state of the art ≈ 1.5° across scenarios. Tyre-width additional roll ≈ 10% | snippet (core.md) |
| EKF roll estimation, racing motorcycle (FME Trans 2020) | bike IMU | surveyed methods with peak errors ≈ 5° | snippet |
| IMU + GNSS two-stage observer, race track (Mimmo & Zanzi, arXiv 2302.06265) | bike IMU + GNSS | covariance-bounded; figures not in snippet | snippet |
| Bosch MSC / lean-angle sensor (SU-MM5.10 named in press) | bike IMU | computes lean and pitch > 100×/s and uses tyre size and shape parameters. **No accuracy figure is published** in the accessible sources | snippet (press) |
| Pocket smartphone | thigh / jacket | **no independent study found**. One vendor advises carrying the phone upright in the pocket "for the most accurate lean" (vendor claim only) | snippet |

### 5.3 Realistic pocket bike-lean accuracy (derived, steady corners, 1σ)

Combining the current `leanSd` model term (0.5° + 3% of φ, plus sensor ≈ 0.5°), σ_k = 0.03 and σ_posture = max(0.5°, 0.06·|φ_eff|):

| φ_eff | sensor + model | k term | posture | **total 1σ** |
|---|---|---|---|---|
| 10° | 0.94° | 0.30° | 0.60° | **1.2°** |
| 20° | 1.21° | 0.59° | 1.20° | **1.8°** |
| 30° | 1.49° | 0.86° | 1.80° | **2.5°** |
| 40° | 1.77° | 1.10° | 2.40° | **3.2°** |

So a pocket "max bike lean" is good to about **±3° (1σ) at 30–40°**. During roll-in and roll-out the transient term adds several degrees, and the literature saw peaks of 9°. Mounted ATTITUDE measures chassis roll directly at ≈ 1.5–3° and needs no k or posture assumption.

---

## 6. Online calibration of k from mounted rides

### 6.1 Is regressing attitude lean on effective lean sound?

Yes, with these conditions (derived):

- **Model.** φ_att − φ_eff ≈ asin(k_app·sin φ_eff) + c₀.
  - c₀ is the residual mount roll offset, the same for left and right turns.
  - **k_app = k_tyre + the rider's habitual posture scaled with lean.**
  - For reuse on the same rider and bike, k_app is the quantity actually wanted.
- **Units.** Use **one point per corner**: the mean over the apex plateau, keeping only samples with |dφ/dt| < 5°/s, v ≥ 8 m/s, |φ_eff| ≥ 8°, no BODY_YAW, and confidence ≥ MEDIUM. Corner means remove the autocorrelation and the transient lag.
- **Fit.** Weighted least squares on [sin φ_eff, 1], plus a left/right indicator for diagnostics.
  - Require ≥ 20 corners, both directions, and a φ_eff span ≥ 15°.
  - Regression dilution from noise in φ_eff is < 1% (σ ≈ 1° against a spread of ≥ 10°).
  - Report k̂ and its sd from the corner residuals.
- **Bias risks:**
  1. **ESKF tilt error proportional to a_lat** (imperfect centripetal compensation) maps straight into k̂. Validate the attitude path against a reference first (core.md §12.3).
  2. **Handlebar mounts** turn with steering. Use tank or rigid mounts only, or v ≥ 8 m/s.
  3. **Circularity.** `attitudeUpdate` uses chassis lean for the phone lever arm. The effect is weak (a few mm/s²), but use the prior k there, not k̂.
- **Independent cross-check.** The gyro-ratio chassis lean φ = atan(ω_y,b/ω_z,b) in the vehicle frame (core.md §5.4) is independent of the accelerometer compensation. Its patent status is unknown (core.md §5.4). Accept k̂ only if both estimates agree within 2σ.
- **Acceptance.** Accept k̂ ∈ [0.02, 0.25]. Combine it with the prior by inverse variance:

```
k = (k_prior/σ_p² + k̂/σ̂²) / (1/σ_p² + 1/σ̂²)
```

### 6.2 Reusing it on later pocket rides

- Store k per (`bike_id`, rider) with n_corners, σ, the date and the tyre sizes it was learned with.
- Apply it to pocket rides with **σ_k,transfer = √(σ̂² + 0.01²)**. The 0.01 allows for the posture and load difference between mounted and pocket rides.
- **Invalidate** it on a tyre-size change. A pillion or heavy luggage changes k by about −0.01, which is within σ.
- **Posture** learned this way is only the rider's *habitual* posture. Per-corner posture variation stays in σ_posture.

---

## 7. Patents (list only, not legal advice)

| Patent | Assignee (per snippet) | Relevant content (snippet) | Status shown (Google Patents, not a legal finding) |
|---|---|---|---|
| [US8155798B2](https://patents.google.com/patent/US8155798) | Continental Teves (current: Aumovio Germany GmbH) | Roll angle from roll rate (high-pass) plus vehicle dynamics (low-pass). Background defines total roll = physically active roll + **"additional roll angle" from tyre width, ≈ 10–20%** | Active (core.md §8) |
| [US11414089B2](https://patents.google.com/patent/US11414089) / [EP3423327](https://data.epo.org/gpi/EP3423327B1) | Continental Teves | Roll angle as a combination of two roll-angle variables. Same tyre-width discussion | likely in force (core.md §8) |
| [US10369977B2](https://patents.google.com/patent/US10369977) | Robert Bosch GmbH | Lean angle = inclination angle (from axle load, speed, curve radius) **+ correction angle depending on tyre width**, because the contact point moves to the tyre side | **Active** per Google (expiry adjusted) |
| [US8260505](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8260505) | not seen | Roll angle from wheel rotation speed and vehicle speed, with an approximation for a 120/60-17 tyre | not seen |
| [US11312430B2](https://patents.google.com/patent/US11312430) | Hitachi, Ltd. | Smartphone lean estimation from a base attitude and a measured attitude, without calibration. No tyre width seen | Active (snippet) |
| [US7822575B2](https://patents.google.com/patent/US7822575) / JP5152778B2 | not seen (inventors Suzuki, Hatanaka, Miyagishi) | Tilt angle from vehicle speed and steering angle. Background notes the contact-point shift on wide tyres | **Expired** (fee non-payment) per Google |
| [US9914461B2](https://patents.google.com/patent/US9914461) | Honda (core.md §8) | Roll rate corrected toward the angle where centrifugal and gravity roll moments balance (yaw rate, speed) | see core.md §8 |

**Indian filings:** none were found that claim tyre-width-corrected lean (InPASS was not reachable). An unrelated Indian Patent 533625, "Systems and Methods for Yaw Estimation", granted 18 Apr 2024, came up (applicant and scope unseen).

The relation (2) is textbook geometry: Cossalter, *Motorcycle Dynamics*, §4.1.2, which predates these filings. Whether any claim reads on a phone app applying (2) to v·ψ̇/g is a question for counsel, as are the open FUSED items in core.md §8.

---

## 8. Plausible lean values (sanity bounds)

| Fact | Value | Source |
|---|---|---|
| Peak tyre–road friction, sports motorcycle tyres, dry asphalt | μ ≈ 1.2 (locked 0.7–0.9) | Lambourn & Wesley, SAE 2010-01-0054 / TRL PPR496 (snippet) |
| So, the maximum steady φ_eff on a dry road | atan(1.2) ≈ **50°** (derived). Wet μ 0.4–0.5 → 22–27° | IfZ via news summary (snippet) + derived |
| Max lean for most motorcycles (geometric limit usually binds first) | **25–50°** | Bartlett 2011, cited by Carter et al. (snippet) |
| Real riders on a highway off-ramp | mean lean "much lower than the previously reported willingness limit" (97 riders) | Bartlett, Baxter, Wright 2011 (snippet) |
| Real-world lean scatter | considerable scatter for a given lateral acceleration | SAE 2019-01-0437 (snippet) |
| Cruisers' footpeg ground-out | H-D Low Rider 31.3° (best of six H-D cruisers tested); Honda Rebel 1100 35°; an Indian cruiser 31° | Rider magazine via webBikeWorld; Kiwi Rider (snippet) |
| MotoGP | 64–65° (slicks, hang-off) | crash.net, MotoAmerica (snippet) |

**Bounds to implement (estimate, flags not clamps):**
- \|φ_eff\| > 50° → physically implausible. Not eligible for max; flag `LEAN_IMPLAUSIBLE`.
- Chassis lean (estimated or attitude) > 55° → implausible on street tyres. Flag it and drop to LOW.
- Class soft limit exceeded → "unusual for this bike, check placement". This caps pocket confidence at LOW but does not hide the value. Soft limits (estimates): CRUISER 35°, SCOOTER 40°, COMMUTER 45°, others 50°.
- For UI context, a typical street ride's max lean is 20–35°. Above 40° is rare on public roads (estimate, consistent with the sources above).

---

## 9. Recommendation (what to implement in core)

1. **Formula.** In `LeanModel`, add a chassis-lean estimate for every tick with v ≥ 4 m/s:
   ```
   φ_eff,g = atan((1 + ε_g)·v·ψ̇/g₀),  ε_g = 0.02            (gyroscopic, §1.5)
   φ_c     = φ_eff,g + asin(k·sin φ_eff,g)                    (eq. 2; keep chassisFromEffective)
   ```
   Keep the plain φ_eff = atan(v·ψ̇/g₀) unchanged as the contract's effective lean.

2. **k per bike.**
   - **k = r_eff/(h_class − r_eff)**, with r_eff = 0.55·(0.45·W_front + 0.55·W_rear) (§1.4, §2.1).
   - h_class (m): SCOOTER 0.62, COMMUTER 0.68, STREET 0.66, RETRO 0.65, CRUISER 0.62, ADV 0.70.
   - Store `tyreFront`, `tyreRear`, `leanClass` and `tyreSizeVerified` per catalog id (table §3). User-entered bikes may enter tyre sizes.
   - **If tyre sizes are unknown: k = 0.10, σ_k = 0.04.**
   - Replace `NOMINAL_TYRE_K = 0.15` in `bikeYawRate` and `attitudeUpdate` with the bike's k (default 0.10).
   - Catalog k ranges from 0.060 (HF Deluxe) to 0.134 (Guerrilla 450).

3. **sd of the chassis estimate.** Add to the existing `leanSd` terms in quadrature:
   ```
   σ_k-term     = σ_k·sin|φ_eff|                σ_k = 0.03 (known tyres), 0.04 (default), learned σ (§6)
   σ_posture    = max(0.5°, 0.06·|φ_eff|);  ×2 when v < 8 m/s (counter-weighting in slow turns)
   σ_gyro       = 0.01·sin φ·cos φ  (negligible, ≤ 0.3°)
   ```
   This gives about 1.2° / 1.8° / 2.5° / 3.2° at φ_eff = 10° / 20° / 30° / 40° in steady corners (§5.3).

4. **Confidence caps.**
   - Pocket/bag chassis estimate: **never above MEDIUM**, because posture is unobservable. LOW below 8 m/s, under BODY_YAW, or past a class soft limit.
   - Effective lean keeps today's rules.
   - Mounted ATTITUDE may reach HIGH (tank or rigid mount, v ≥ 8 m/s, mount reference ready). It is capped at MEDIUM when, for > 2 s in a steady corner, |φ_att − φ_c,est| > max(6°, 3σ) (mount or placement suspect).
   - Keep the existing handlebar < 8 m/s MEDIUM cap.

5. **Labelling.**
   - MOUNTED: **"Bike lean"** (measured).
   - POCKET/BAG: **"Bike lean (est.)"**, with an info line: *"Estimated from speed and turn rate for your bike's tyres, assuming you sit in line with the bike. Leaning your body in lowers the bike's real lean; sitting upright raises it. Effective lean (bike + rider): X°."*
   - The UI must not show pocket bike lean without the "(est.)" marker and its ± value.
   - Effective lean stays stored and visible.

6. **Contract (for the coordinator; I have not edited CONTRACTS.md).** CONTRACTS §3.3 today says pocket lean MUST be labelled effective lean. Showing chassis lean needs a §3.3 change and a changelog entry:
   - add a field such as `leanKind ∈ {EFFECTIVE, CHASSIS_EST, CHASSIS_MEASURED}`, or a separate `chassisLean` MeasuredValue next to `leanKin`;
   - add `tyreK` and its sd to the ride summary so a result can be reproduced and re-processed when k is learned later.

7. **Calibration (phase 2).**
   - Learn k_app from mounted tank/rigid rides per §6.1. Gate it on attitude-path validation and on the gyro-ratio cross-check.
   - Store it per (`bike_id`, rider) and reuse it on pocket rides with σ inflated by 0.01. Invalidate it on a tyre change.
   - Re-process past pocket rides when k changes. The summaries keep φ_eff, so this needs no raw data.

8. **Sanity bounds.**
   - \|φ_eff\| > 50° → implausible: flag, and exclude from max.
   - Chassis lean > 55° → implausible: flag, LOW.
   - Class soft limits (CRUISER 35°, SCOOTER 40°, COMMUTER 45°, others 50°) → flag "unusual", pocket confidence LOW.
   - Never clamp silently.

9. **Do not** attempt hang-off detection from a thigh phone in v1. Log φ_thigh − φ_eff as a trace diagnostic for the dual-phone validation rides.

10. **Tests to add (commonTest):**
    - round trip (2) ↔ (2') for k ∈ [0, 0.3] and φ ∈ [0, 60°];
    - equation (3) reduces to (2) at e = 0;
    - per-bike k values for the catalog match the table above to 0.001;
    - the sd composition reproduces §5.3;
    - the bounds raise their flags at 50° and 55°.

---

## 10. Open items

- Measured CoM heights (with rider) for any Indian bike. An ISO 9130-style tilt or weigh test on the founder's bike would replace the class estimate.
- The full Cossalter §4.1.2 text, to confirm the notation of the Δφ formula.
- The Stanglmayr 2020 full text: placement and per-scenario errors.
- Tyre-profile radii from MRF/CEAT/TVS Eurogrip for 2.75-18 and 80/100-18 commuter tyres. Narrow bias tyres may be rounder than c = 0.55.
- Legal review of US10369977 and the Continental family before shipping a chassis-lean output.

## 11. Reproducibility

The tables in §2.4, §3, §4.1 and §5.3 were produced by a ~60-line Python script. It implements equations (2), (2') and (3) and the r_eff and h model with c = 0.55, w_f = 0.45 and the class h values; widths in inches are converted at 25.4 mm. The script was in the session scratchpad and is not committed. Its round-trip assertion (2) → (2') passed.

## 12. Sources

**Geometry, dynamics, accuracy (snippets unless stated):**
- Cossalter, Lot, Massaro, *Motorcycle Dynamics* (Wiley excerpt; ideal roll angle, Δφ arcsin term with tyre cross-section t and CoG height h): https://catalogimages.wiley.com/images/db/pdf/9781119950189.excerpt.pdf ; table of contents (rider position, front tyre cross-section radius): https://external.dandelon.com/download/attachments/dandelon/ids/DE00425BA39E589EB4AE5C1257960004BAF69.pdf ; Polito thesis (Δφ dependence): https://webthesis.biblio.polito.it/14241/1/tesi.pdf
- Carter, Rose, Pentecost, SAE 2015-01-1422: https://saemobilus.sae.org/content/2015-01-1422 ; https://www.jsheld.com/uploads/Validation-of-Equations-for-Motorcycle-and-Rider-Lean-on-a-Curve.pdf
- Rose, Carter, Smith, SAE 2018-01-0529: https://saemobilus.sae.org/content/2018-01-0529 ; SAE 2019-01-0437: https://saemobilus.sae.org/content/2019-01-0437
- Massaro et al., engine spin direction (gyroscopic effect raises roll angle; crown-radius correction): https://research.unipd.it/bitstream/11577/3243930/2/2018%20-%20The%20effect%20of%20engine%20spin%20direction%20on%20the%20dynamics%20of%20powered%20two%20wheelers%20PP%20-%20MM.pdf
- SWOV, steady turning of single-track vehicles (lean > balance angle from tyre tread radius and low CoM): https://swov.nl/nl/publicatie/fundamental-characteristics-single-track-vehicles-steady-turning
- Cycle World, "MotoGP Extreme Lean" (contact patch shifts outward; wider tyres and lower CoM need more lean): https://cycleworld.com/sport-rider/motogp-extreme-lean
- **TU Munich motorcycle_model (read in full: `Data/Data.xlsx` crown radii 0.060/0.095 m, nominal loads 1100/1600 N):** https://github.com/TUMFTM/motorcycle_model ; Sharp, Evangelou, Limebeer 2004: https://www.doi.org/10.1023/B:MUBO.0000049195.60868.A2
- Tyre crown radius patents: US12722425 https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/12722425 ; US8091598 https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8091598 ; EP2332746A2 https://data.epo.org/gpi/EP2332746A2
- ISO 9130 (CoG measurement method): https://www.iso.org/standard/16726.html ; rider CoM measurement (Padua 2026): https://www.research.unipd.it/handle/11577/3590792
- Winter segment mass fractions: https://brieflands.com/articles/ans-129929/supplementary-materials/ans-129929-Supplementary%20File.pdf ; https://ouhsc.edu/bserdac/dthompso/web/namics/mass.htm
- Stanglmayr et al., IMC 2020: https://www.ifz.de/IMC/Session8/IMC2020-Session8-IFZ_2020_TUD_Paper_Smartphones_MotorcycleDynamics.pdf ; TU Dresden news (±3° steady state): https://tu-dresden.de/bu/verkehr/kft/die-professur/news/schraeglagenmessung-mittels-smartphone-dank-selbst-entwickelter-app-zu-mehr-motorradsicherheit
- Maceira et al., Sensors 2021: https://www.ncbi.nlm.nih.gov/pmc/articles/PMC8512544/ ; FME Trans 2020 EKF roll: https://iris.unimore.it/bitstream/11380/1200349/5/FME-Trans-2020.pdf ; Mimmo & Zanzi: https://arxiv.org/abs/2302.06265 ; Boniolo et al.: https://aisberg.unibg.it/handle/10446/27729
- Bosch MSC press (SU-MM5.10, >100 Hz, tyre size/shape parameters): https://www.bikedekho.com/news/bosch-developed-new-motorcycle-stability-control-msc-system?amp=1 ; https://persfin.co.za/motoring/bikes/bosch-announces-esp-for-motorbikes-1582430 ; https://issues.cycleworld.com/article/2015/4/1/talent-extender
- Rider lean estimation (JSAE 2026): https://tech.jsae.or.jp/paperinfo/en/content/p202601.306/ ; vendor pocket guidance: https://eatsleepride-support.groovehq.com/help/ride-data-lean-angle
- Lean bounds: Bartlett et al. 2011: https://trid.trb.org/View/1101753 ; Lambourn & Wesley friction: https://saemobilus.sae.org/content/2010-01-0054 , https://www.trl.co.uk/uploads/trl/documents/PPR496.pdf ; IfZ friction summary: https://www.motorcycles.news/en/motorcycle-tyre-grip-slip-temperature-lean-angle/ ; cruiser lean: https://www.webbikeworld.com/cruisers-really-turn-corners/ , https://www.kiwirider.co.nz/kiwi-rider-04-2020-vol1/0780872001586237162/p56 ; MotoGP: https://crash.net/motogp/news/196230/1/picture-64-degree-lean , https://www.motoamerica.com/lean-angle-winning-is-a-matter-of-degrees/comment-page-7
- Bike mass and seat: Guerrilla 450 https://bikesrepublic.com/english/royal-enfield-guerilla-450-officially-unveiled , https://english.onlinekhabar.com/2024-royal-enfield-guerrilla-450.html ; Splendor+ https://bikewale.com/m/hero-bikes/splendor-plus , https://www.drivespark.com/bikes/comparison/hero-splendor-plus-vs-honda-livo/ ; Karizma XMR https://www.bikeleague.in/?p=51429

**Patents:** US8155798 https://patents.google.com/patent/US8155798 ; US11414089 https://patents.google.com/patent/US11414089 ; US10369977 https://patents.google.com/patent/US10369977 , https://patents.justia.com/patent/10369977 ; US8260505 https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/8260505 ; US11312430 https://patents.google.com/patent/US11312430 , https://patents.justia.com/patent/20190271543 ; US7822575 https://patents.google.com/patent/US7822575 ; US9914461 https://patents.google.com/patent/US9914461 ; Indian Patent 533625 mention: https://www.amrita.edu/?p=625356

**Tyre sizes (by catalog id):**
- RE Guerrilla/Himalayan/Scram: https://www.autocarindia.com/compare-bikes/royal-enfield-guerrilla-450-vs-royal-enfield-himalayan , https://www.autocarindia.com/compare-bikes/royal-enfield-guerrilla-450-vs-royal-enfield-scram-440 , https://www.justbikes.com.au/news-and-reviews/orders-open-for-royal-enfield-guerrilla-450/1019966 , https://english.onlinekhabar.com/royal-enfield-himalayan-450.html , https://91wheels.com/bikes/royalenfield/himalayan-450/std
- RE Hunter/Meteor/Classic/Bullet: https://www.autocarindia.com/bike-news/1-425306 , https://www.godigit.com/motor-insurance/two-wheeler-insurance/compare/hunter-350-vs-meteor-350 , https://www.1000ps.com/en-gb/comparison/308708/royal-enfield-meteor-350-2024-vs-royal-enfield-classic-350-2024 , https://www.autocarindia.com/compare-bikes/royal-enfield-classic-350-vs-royal-enfield-2023-bullet-350 , https://autocomponentsindia.com/ceat-partners-with-royal-enfield-for-the-launch-of-re-classic-350/ , https://www.team-bhp.com/new-bikes/royal-enfield/bullet-350/specifications/ , https://www.motorcycle.com/specs/royal-enfield/standard/2025/bullet/350/detail.html , https://en.wikipedia.org/wiki/Royal_Enfield_Classic
- RE Goan/Classic 650/Bear: https://www.autocarindia.com/compare-bikes/royal-enfield-classic-650-twin-vs-royal-enfield-goan-classic-350 , https://us.smartprix.com/bikes/royal_enfield_classic_650_vs_royal_enfield_goan_classic_350-cpd1cqczn4iq_pd154kzxgjd.php , https://stagecdn.royalenfield.com/in/en/motorcycles/j1h-new , https://www.autocarindia.com/bikes/royal-enfield/bear-650/specifications
- RE 650 twins: https://ceat.com/blog/bike-tyres/an-easy-guide-to-maintaining-royal-enfield-tyre-pressure-size-and-patterns-for-your-bike.html , https://www.autocarindia.com/compare-bikes/royal-enfield-super-meteor-650-vs-royal-enfield-interceptor-650 , https://www.zigwheels.com/newbikes/faqs/what-is-the-wheel-size-of-royal-enfield-super-meteor-650 , https://smartprix.com/bikes/royal_enfield_shotgun_650_vs_royal_enfield_interceptor_650-cpd1zg7rxsd9_pd1ac53oxsj.php , https://www.autocarindia.com/compare-bikes/royal-enfield-continental-gt-650-vs-royal-enfield-shotgun-650
- Hero: https://www.ceat.com/blog/bike-tyres/your-guide-to-hero-splendor-tyre-size-specifications-and-features.html , https://us.smartprix.com/bikes/hero_hf_deluxe_vs_hero_splendor_plus-cpd1ssf59p20_pd1ss6yu65q.php , https://www.autocarindia.com/bikes/hero-motocorp/hf-deluxe/specifications , https://us.smartprix.com/bikes/hero_hf_deluxe_vs_hero_glamour-cpd1ssf59p20_pd1ghg8i0x9.php , https://www.autocarindia.com/compare-bikes/hero-motocorp-xtreme-125r-vs-hero-motocorp-xtreme-160r , https://heromotocorp.com/en-in/blogs/unmatched-stability-the-hero-xtreme-125r-and-its-segment-leading-wide-rear-tyre.html , https://heromotocorp.com/en-in/motorcycles/xtreme-160r-4v.html , https://www.heromotocorp.com/content/dam/hero-aem-website/in/documents/product-brochures/Xpulse-200-4V-Brochure.pdf , https://www.bikewale.com/hero-bikes/mavrick-440/ , https://english.onlinekhabar.com/hero-mavrick-440-price-nepal.html , https://www.bikeleague.in/?p=51429 , https://www.autocarindia.com/compare-bikes/hero-motocorp-karizma-xmr-vs-hero-motocorp-xtreme-160r-4v
- Honda: https://www.autocarindia.com/bikes/honda-bikes/shine-100/dx , https://91wheels.com/bikes/honda/shine-100/specifications , https://us.smartprix.com/bikes/honda_shine_125_vs_honda_cb125_hornet-cpd1nmahmhp4_pd168rhhj9g.php , https://bikebd.com/blog/new-honda-cb-shine-125-sp-featured-new-look , https://www.team-bhp.com/new-bikes/honda/sp-125/specifications/ , https://english.onlinekhabar.com/honda-sp-125-bs6-price-nepal.html , https://www.team-bhp.com/new-bikes/honda/unicorn/specifications/ , https://duahonda.com/wp-content/themes/rvtheme/bikes/brochure/brochure-10002.pdf , https://www.autocarindia.com/bikes/honda-bikes/hornet-2.0/standard , https://www.torquepedia.com/honda/hornet20 , https://www.autocarindia.com/bikes/honda-bikes/hness-cb350/specifications , https://www.team-bhp.com/new-bikes/honda/cb350rs/specifications/ , https://www.honda2wheelersindia.com/assets/pdf/E-Brochure_Activa.pdf , https://www.autocarindia.com/bikes/honda-bikes/activa-6g/specifications
- Bajaj: https://www.bajajauto.com/bikes/platina/platina-100/specifications , https://www.ceat.com/blog/bajaj-pulsar-tyre-price-guide.html , https://www.autocarindia.com/compare-bikes/bajaj-pulsar-n160-vs-bajaj-pulsar-n250 , https://www.rushlane.com/bajaj-pulsar-n160-vs-pulsar-n250-compared-12441953.html , https://en.wikipedia.org/wiki/Bajaj_Pulsar_NS200 , https://www.bajajauto.com/en-mx/motorcycles/pulsar-ns200 , https://www.bajajauto.com/en-mx/motorcycles/pulsar-rs200 , https://www.autocarindia.com/bikes/bajaj/dominar-400/specifications , https://us.smartprix.com/bikes/bajaj_dominar_250_vs_bajaj_dominar_400-cpd1wcjfhgxo_pd1mtynwtvj.php , https://www.bajajauto.com/motor-bikes/avenger-street-220?id=specs , https://www.91wheels.com/bikes/bajaj/avenger-street-160
- TVS: https://www.bikeleague.in/tvs-bikes/tvs-raider/ , https://www.autocarindia.com/bikes/tvs/raider-125/specifications , https://www.autocarindia.com/bikes/tvs/apache-rtr-160-4v/specifications , https://evoindia.com/tvs-apache-rtr-160-4v-launched/ , https://www.autocarindia.com/compare-bikes/tvs-apache-rtr-160-4v-vs-tvs-apache-rtr-200-4v , https://www.autocarindia.com/bikes/tvs/apache-rtr-310/specifications , https://www.tvsmotor.com/en/lk/our-products/tvs-apache-rr-310 , https://91wheels.com/bikes/tvs/ronin-225/specifications , https://www.team-bhp.com/new-bikes/tvs/ronin/specifications/ , https://www.smartprix.com/bikes/tvs_apache_rtr_310_vs_tvs_ronin-cpd1v1glnf65_pd1ctjz783q.php , https://tvsmotor.com/media/blog/impact-of-tyre-size-on-tvs-jupiter-mileage-handling-and-safety , https://www.autocarindia.com/compare-bikes/tvs-jupiter-vs-tvs-ntorq-125 , https://www.team-bhp.com/new-bikes/tvs/ntorq-125/specifications/
- Yamaha / Suzuki: https://www.smartprix.com/bikes/yamaha_fzs_fi_v4_vs_yamaha_mt_15_v2-cpd1g37pit92_pd1bts2iv0s.php , https://www.autocarindia.com/compare-bikes/yamaha-fzs-fi-v4-dlx-vs-yamaha-mt-15-v2 , https://www.autocarindia.com/bikes/yamaha/yzf-r15-v4/specifications , https://www.autocarindia.com/bikes/suzuki/gixxer/specifications , https://www.ceat.com/bike-tyres/suzuki/gixxer-tyres.html , https://www.autocarindia.com/compare-bikes/suzuki-gixxer-250-vs-suzuki-v-strom-sx , https://auto.shriramfinance.in/suzuki/access-125 , https://motodealers.co.uk/bikes/suzuki/access-125/2017/specs
- KTM / Triumph / H-D / Jawa / Yezdi: https://www.ceat.com/blog/bike-tyres/things-you-need-to-know-about-ktm-duke-tyres.html , https://en.wikipedia.org/wiki/KTM_390_series , https://www.autocarindia.com/compare-bikes/ktm-390-adventure-vs-ktm-390-duke-gen-3 , https://www.autocarindia.com/compare-bikes/ktm-rc-390-2022-vs-tvs-apache-rr310 , https://www.1000ps.com/en-us/model/7578/ktm-rc-390/2022 , https://iamabiker.com/avin/2025/ktm-announces-390-adventure-and-390-adventure-x-for-india-with-different-specifications/ , https://www.autocarindia.com/bikes/ktm/390-adventure-x/specifications , https://www.1000ps.com/en-us/comparison/495646/triumph-scrambler-400-x-2026-vs-triumph-speed-400-2026 , https://mcnews.com.au/?p=434672 , https://www.autocarindia.com/bikes/harley-davidson/x440/specifications , https://en.wikipedia.org/wiki/Harley-Davidson_X440 , https://www.autocarindia.com/compare-bikes/jawa-42-vs-yezdi-roadster , https://us.smartprix.com/bikes/yezdi_roadster_vs_jawa_42_fj-cpd1rnfgkcup_pd13f4mzcj5.php , https://thebikejunction.com/compare-bikes/jawa-42-fj-2024-2026-vs-yezdi-adventure
