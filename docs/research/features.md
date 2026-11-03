# Feature research: what would most help riders (2026-11-03)

Scope: which features would give Ride Buddy riders the most real value, and which of them can be computed
**correctly** from a phone that is usually in a pocket. Builds on `reports/Ride Buddy market and tech analysis.md`
(competitor matrix, pricing; not repeated here) and checks every proposal against what already exists in
`docs/CONTRACTS.md` §3–§5 (LiveMetrics, RideSummary, Corner, RidingStyleProfile) and the app (`app/src/features`).

Binding filters (PROJECT_STATUS §2): no leaderboards or speed rankings; pocket-first with honest confidence; any bike
in India; OBD later (flag off); no extra hardware for v1; every number correct.

Labels used below: **[src]** = stated by a cited source; **[derived]** = my calculation from physics or cited numbers;
**[estimate]** = engineering judgement that needs a field check. Accuracy claims marked [derived]/[estimate] are
hypotheses to verify with the simulator and real rides, not results.

---

## 0. What Ride Buddy already has (so nothing is proposed twice)

| Area | Already in contracts/app |
|---|---|
| Live | speed, distance, moving/stopped time, effective + bike lean (L/R, max), long/lat g, yaw rate, jerk, corner phase, braking state, elevation gain/loss, data quality, crash candidate (flag off) |
| Post-ride | RideSummary (speed, lean incl. bike lean, accel maxima, hard-braking count, corners, route polyline, data quality), Corner (entry/apex/exit, radius, braking pattern, exit accel, smoothness), RidingStyleProfile (5 traits, braking timing shares, lean usage, fatigue first-vs-last third, vs 30-day baseline, insights) |
| App | Garage (bikes, 62-bike catalog with tyres), Journal/History, Atlas (map, fog of war), Rider/Progress (30-day trait trends), corner list + corner detail, charts (lean histogram, events timeline, corner chart, weekly bars), debug export with notes, 5 themes |
| Group (backend built, UI Phase 3) | live map, stop request, drift alert, style cards without rankings |
| Not present | fuel, maintenance, documents, ride notes/photos, share image, route/corner matching across rides, drills, break reminders, voice prompts, climb list, day/night context, weather |

---

## 1. What strong products offer, and what riders praise or complain about

| Product | Offers (relevant to us) | Praise / complaint (with source) | Lesson for Ride Buddy |
|---|---|---|---|
| Calimoto | Curvy routing, lean angle + acceleration analysis in paid tiers ([support](https://support.calimoto.com/hc/en-us/articles/9036581115164-calimoto-Premium-Product-Overview)) | Wakelock/battery drain, price rises (week €6.99→€9.99, year €49.99→€59.99) ([iphone-ticker](https://www.iphone-ticker.de/calimoto-deutlich-teurer-biker-app-setzt-auf-neues-premium-modell-215844/); [reviews](https://justuseapp.com/en/app/1209129603/calimoto-motorcycle-routes/reviews)) | Battery cost per hour must be measured and shown; analytics behind a paywall is accepted if it is good |
| REVER | Ride log with distance, duration, avg speed, elevation, photos, virtual garage; offline maps + weather radar in Pro ([BMW Motorrad on REVER](https://www.bmw-motorrad.com/en/experience/stories/tour/rever/rever-app.html); [SlashGear](https://www.slashgear.com/1755865/motorcycle-apps-find-routes-track-rides)) | Battery drain mentioned in reviews (same SlashGear roundup) | Riders value a **journal** (photos, bike assignment) as much as numbers |
| Scenic | Route building by road type, post-ride stats page, offline maps in Premium ([SlashGear](https://www.slashgear.com/1755865/motorcycle-apps-find-routes-track-rides)) | High store rating; navigation-first | Navigation is a separate product category; not our core |
| EatSleepRIDE | CrashLight crash detection, 3-minute cancel window; vendor claims 99.1 % self-cancel if you keep riding; says breast pocket or proper cradle works best ([ESR](https://eatsleepride.com/c/151752/how_crashlight_leverages_machine_learning_sensitivity_modes); [help](https://eatsleepride-support.groovehq.com/help/free-crashlight)) | Users report false crash alerts ([reviews](https://justuseapp.com/en/app/541036952/eatsleepride-motorcycle-gps/reviews)) | Our crash flag stays off until field-validated; already the plan |
| Royal Enfield app / Tripper | Navigation pod, ride journal; Wingman: distance, avg/top speed ([BikeWale](https://bikewale.com/news/royal-enfield-introduces-smartphone-app-to-track-bike-rider-data)) | Navigation stops after ~5 min on a Redmi until the screen is tapped ([ZigWheels](https://www.zigwheels.com/newbikes/faqs/my-meteor-350-tripper-navigation-stops-working-after-approximate-five-minutes-and-does-not-work-seamless-and-need-to-tap-the-phone-screen-to-sync-again-battery-optimization-option-selected-for-dont-optimize-as-informed-by-re-showroom-personphone-paired-is-redmi-note-9-pro-is-this-the-phone-issue-or-re-app-issue-otherwise-when-not-connected-through-re-app-phone-navigation-works-perfectly-please-guide/2383502/)); "no replacement for Google Maps" ([Team-BHP](https://www.team-bhp.com/forum/motorbikes/259495-about-tripper-navigation-royal-enfield.html)); Android rating ≈ 3.1 ([AppGoblin](https://appgoblin.info/apps/com.royalenfield.reprime)) | Background reliability on Xiaomi phones is the #1 failure mode in India (already our focus) |
| TVS Connect (SmartXonnect) | Lean Angle Mode from the phone gyro, G-force, gear distribution, race telemetry, tour mode, low-fuel assist, crash alert ([AutocarPro](https://autocarpro.in/news-national/tvs-launches-apache-rtr-200-4v-with-smartxonnect-tech-and-crash-alert-system-44267); [App Store](https://apps.apple.com/in/app/tvs-connect/id1453965748)) | "Disappointed… roll out full features to everyone" (App Store reviews); stats only on some models | Indian riders already see lean/g; **gear distribution** is wanted (needs rpm: OBD, see §3.15) |
| Ather app | Ride Stories per trip (efficiency, range, top speed), monthly Ride Log, **crowd-sourced Pothole Alerts** OTA for Gen 2+ scooters, needs internet ([Ather blog](https://www.atherenergy.com/blog/how-to-use-ather-app-beginners-guide); [AutocarPro](https://www.autocarpro.in/news/ather-energy-begins-rollout-of-pothole-alerts-to-scooter-fleet-133776); [YourStory](https://yourstory.com/2026/07/ather-energy-pothole-alert-feature-gen-2-above-electric-scooters)) | Stats lag or go missing ([Ather forum](https://forum.atherenergy.com/t/introducing-the-ather-ride-log/6043)) | Efficiency/mileage per ride and month is a core Indian metric; pothole maps work only with a crowd + backend |
| BMW Motorrad Connected | Tour recording with lean, acceleration, engine speed from the bike; GPX export; needs TFT bike or cradle ([App Store](https://apps.apple.com/th/app/id1250881375)) | "Connects every time but doesn't record trips"; lost lean data ([UKGSER](https://www.ukgser.com/community/threads/inconsistent-recording-of-rides.324303/)); riders ask to export lean/throttle data | Never lose a ride (engine recovery already built); offer raw export |
| Ducati Link | Per-session speed, lean, power; max/avg after the ride; **map pin of peak lean**; maintenance-interval reminders; riding-mode settings ([Ducati](https://www.ducati.com/gb/en/app-ducati/ducatilink); [RideApart](https://www.rideapart.com/news/252694/ducati-wants-you-to-know-that-theres-an-app-for-that/)) | Connection failures (App Store reviews) | Maintenance reminders are standard in OEM apps; map-located peaks are liked |
| KTM MY RIDE | Phone/music on TFT, turn-by-turn ([KTM FAQ](https://www.ktm.com/ja-jp/my-ride/faq.html)) | — | Connectivity, not analytics |
| Garmin Catalyst | Track coach: audio cues after ~3 laps, post-session "biggest areas to improve"; not for public roads ([Hagerty](https://www.hagerty.com/media/motorsports/review-garmin-catalyst/); [RevZilla](https://www.revzilla.com/motorcycle/garmin-catalyst)) | Praised voice coaching; "cannot teach technique like a human" ([Stuff](https://www.stuff.tv/?p=994)) | Coaching = compare your own repeated passes and speak one actionable cue; that is our "same road" + drills |
| Dragy / RaceBox | 10–25 Hz GNSS boxes for 0–100 and lap timing; vendor claims ±0.01 s ([CarExpert](https://www.carexpert.com.au/car-news/this-cheap-gps-device-lets-you-performance-test-your-car-like-a-pro); [RaceBox](https://www.racebox.pro/mini)); 1 Hz phone GPS is the reason phones are worse ([Team-BHP](https://www.team-bhp.com/forum/modifications-accessories/200052-dragy-gps-performance-meter-vbox-competitor-1-3rd-price.html)) | Rollout definition changes results by ~0.1–0.3 s (same thread) | Acceleration timing from a phone needs IMU fusion and an explicit ±; see §3.17 |
| Bosch MSC (cornering ABS) | IMU lean + pitch > 100 Hz, wheel speeds, brake pressure; reduces brake force to keep cornering force within grip ([Cycle World](https://www.cycleworld.com/2015/02/26/bosch-motorcycle-stability-control-all-in-one-motorcycle-safety-system-explained/); [RevZilla](https://www.revzilla.com/common-tread/testing-boschs-motorcycle-stability-control)) | "No system can rewrite physics" | The grip is shared between braking and cornering (friction circle). We can **show** combined g honestly, never "% of grip" (unknown μ) |
| Strava (cycling) | **Matched Activities**: private, automatic grouping of your repeats of the same route with a trend line; Local Legends by effort count, not speed; "hide from leaderboards" ([Strava help](https://support.strava.com/en-us/articles/15401955-matched-activities); [Cycling Weekly](https://cyclingweekly.com/news/latest-news/strava-unveil-new-segment-feature-that-lets-you-a-top-leaderboards-without-being-fastest-457564)); Strava bans motorcycle activities on segments ([guidelines](https://support.strava.com/hc/en-us/articles/216919507-Segment-Leaderboard-Guidelines)) | Garmin users complain Connect cannot compare same-route activities ([Garmin forum](https://forums.garmin.com/apps-software/mobile-apps-web/f/garmin-connect-web/337647/frustrating-that-gc-can-t-do-basic-things-like-compare-the-same-activities)) | Self-only matched comparison fits the founder's "vs your own past rides only" exactly |

### 1.1 What Indian riders ask for (forums, Indian media)

- **Real-world mileage** is the everyday metric. Owners use tank-to-tank (brim, ride, brim again); Autocar India
  tests the same way and real figures sit below ARAI claims ([Autocar India method](https://www.autocarindia.com/auto-features-amp/honda-cb125-hornet-fuel-economy-tested-and-explained-437569);
  [xBhp owner log](https://www.xbhp.com/talkies/motorcycle-ownership-experiences/6368-hero-honda-karizma-zmr?p=1111157);
  [Drivio Splendor test](https://www.drivio.in/featured-stories/hero-splendor-plus-2026-real-mileage-6070-kmpl-tested-in-city-and-highway-honest-owner-report)).
- **Chain care and monsoon**: clean and lube every 500–700 km and after wet rides; "the chain goes dry after a wet
  ride" ([Team-BHP RE thread](https://www.team-bhp.com/forum/motorbikes/55625-royal-enfield-queries-111.html);
  [Team-BHP Duke 390 thread](https://www.team-bhp.com/forum/motorbikes/138082-ktm-duke-390-ownership-experience-thread-377.html);
  [Autocar India monsoon tips](https://www.autocarindia.com/auto-features/essential-tips-for-riding-during-monsoons-408813)).
  Smooth inputs and progressive braking on wet roads are the standard advice.
- **Maintenance apps for Indian riders already exist** (BikeCare: per-part km intervals + mileage; MotoGarage: km/time
  intervals, rolling 10-fill average) ([BikeCare](https://bikecare.vercel.app); [MotoGarage](https://chrome-stats.com/d/com.clearstackapps.motogarage)).
  Table stakes, not a differentiator, but riders expect it in a "garage".
- **Documents**: insurance (third party mandatory), PUC and RC must be valid; fines are commonly quoted as ₹1,000–2,000
  for PUC and ₹2,000/₹4,000 for insurance, digital copies in DigiLocker/mParivahan are accepted
  ([ICICI Lombard](https://www.icicilombard.com/motor-insurance/two-wheeler-insurance/blogs/list-of-necessary-documents-to-ride-a-bike-in-india);
  [Business Today](https://www.businesstoday.in/india/story/what-is-a-puc-certificate-rules-validity-fees-penalty-bs-vi-rules-and-how-to-get-it-531837-2026-05-16)).
  Secondary sources conflict on fines and PUC validity, so the app must take dates from the rider, never hard-code
  validity or fines.
- **Heat**: riders and delivery workers report dizziness and exhaustion in heatwaves; helmets trap heat
  ([The Week](https://www.theweek.in/news/health/2026/04/28/heatwave-alert-what-you-must-do-to-stay-safe.html);
  [Down To Earth](https://www.downtoearth.org.in/climate-change/riders-in-the-heat-indias-gig-workforce-at-boiling-point)).
- **Potholes**: Ather shipped crowd pothole alerts in 2026 ([YourStory](https://yourstory.com/2026/07/ather-energy-pothole-alert-feature-gen-2-above-electric-scooters)), and most
  smartphone pothole research excludes two-wheelers ([IRJET](https://www.slideshare.net/slideshow/pothole-detection-using-iot-android-and-ios/258353737)).
- I found **no** Reddit/Team-BHP thread that asks for leaderboards; the earlier report reached the same conclusion.
  The r/IndianBikes search returned no usable wish-list thread, so the list above relies on Team-BHP/xBhp and Indian media.

---

## 2. Sensor facts that decide what is measurable

| Fact | Consequence | Source |
|---|---|---|
| Android 12+ caps accel/gyro at **200 Hz** unless the app declares `HIGH_SAMPLING_RATE_SENSORS` (normal permission); with it, `FASTEST` gives whatever the hardware does (Pixel 6a ≈ 440 Hz, Moto G Power ≈ 500 Hz reported) | Engine-order analysis above 100 Hz needs the permission; Nyquist at 200 Hz = 100 Hz | [Android sensors overview](https://developer.android.com/develop/sensors-and-location/sensors/sensors_overview#sensors-rate-limiting); [AOSP commit](https://android.googlesource.com/platform/frameworks/native/+/af91a91c5c); [android-ndk thread](https://groups.google.com/g/android-ndk/c/Iqi0nwLQnzE) |
| Phone Doppler velocity: cm/s on a good phone, dm/s on a Redmi K40 in kinematic tests (Huawei 1.06 dm/s horizontal) | Speed is our best signal; ≈ 0.1–0.3 m/s 1σ on Xiaomi-class phones | [Li et al., ISPRS 2022](https://isprs-archives.copernicus.org/articles/XLVI-3-W1-2022/89/2022/) |
| GNSS 1 Hz | Event timing between fixes must come from the IMU | [Team-BHP Dragy thread](https://www.team-bhp.com/forum/modifications-accessories/200052-dragy-gps-performance-meter-vbox-competitor-1-3rd-price.html) |
| Elevation: GNSS devices under-count gain, barometric devices over-count; post-processing helps all | Gradient only over long windows; show ± | [Comparative wearable study](https://investigadores.anid.cl/es/public_search/work?id=629227); [Singletracks](https://www.singletracks.com/gps/gps-elevation-accuracy-test-smartphone-apps-vs-dedicated-gps/) |
| Barometer at speed reads high by q = ½ρv² (230 Pa ≈ 20 m at 20 m/s) | Already corrected by the [1, t, v²] regression in `core/.../Elevation.kt` | `docs/research/core.md` §10 item 5 |
| The founder's POCO X5 Pro has **no barometer** | Climbs/gradient on the founder's phone are GNSS-only (medium/low) | `docs/research/core.md` |
| Sensor batching (hardware FIFO) lets the application processor sleep | Lower battery cost for 200 Hz IMU | [AOSP batching](https://source.android.com/devices/sensors/batching) |
| TTS marked as speech content may make other apps **pause** instead of duck; ducking needs `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` and behaves differently by app (YouTube sometimes pauses) | Voice prompts need per-device testing with YouTube/music | [AudioFocusRequest](https://developer.android.com/reference/android/media/AudioFocusRequest); [media-samples #116](https://github.com/android/media-samples/issues/116) |
| No ambient temperature, humidity or rain sensor in a pocket (battery temperature tracks the body) | Rain/heat cannot be measured on-device; they need weather data or rider input | [estimate] |

---

## 3. Candidate features: value, measurability, needs

Format per feature: **value** · **method and physics** · **realistic accuracy/confidence** · **needs** · **verdict**.

### 3.1 Fuel log and real-world mileage (km/L)
- **Value:** the most-used number in Indian ownership talk (§1.1). Also cost per km and monthly spend.
- **Method:** tank-to-tank. Rider logs each fill: litres, price, "filled to full?" and optionally the odometer.
  km/L over a span = distance between two full fills ÷ litres added after the first of them (partial fills add litres,
  never close a span). Distance source in order: (a) odometer delta × the bike's calibration factor (§3.3);
  (b) GNSS distance of recorded rides if the span is fully covered (each ride starts where the last ended, ≤ 1 km gap).
- **Accuracy [derived]:** fill-to-cutoff level repeats to about ±0.2–0.3 L [estimate] (side stand vs upright, pump
  cutoff). Only the first and last fill levels of a span matter (the middle ones telescope), so
  σ(km/L)/km/L ≈ √2·0.25 L / litres in span ⊕ distance error. One 10 L tank: ±3.5 %; five tanks (50 L): ±0.7 % ⊕ 1 %.
  Confidence: high when ≥ 3 full-to-full tanks and a calibrated odometer or full GNSS coverage; medium for one tank;
  low/hidden when the span mixes partial fills without a closing full fill.
- **Needs:** phone only (local storage). **Verdict: build (A1).** Riders get "mileage ± x %" and see the ± shrink as
  they log; no competitor states its uncertainty.

### 3.2 Maintenance reminders by odometer and time
- **Value:** chain lube/clean (500–700 km practice, plus after wet rides), oil, air filter, brake pads, tyres, service.
  OEM apps (Ducati Link) and Indian trackers (BikeCare) show riders expect it.
- **Method:** each item has interval km and/or days (defaults from a generic table, labelled "generic, check your
  owner's manual"; rider edits). Current odometer = last entered odometer + GNSS distance of rides recorded since.
  Because unrecorded rides are missing, that is a **lower bound**: UI says "at least 4,120 km"; the app asks for the
  odometer at each fuel log to re-anchor. Wet ride: one-tap "rode in rain?" on the ride summary (later: weather, §3.12)
  pulls the chain item forward.
- **Accuracy:** GNSS distance ±1 % (contract high); the only real error is unrecorded km, which is why it is shown as
  a lower bound with the date of the last odometer anchor.
- **Needs:** phone only; local notifications. **Verdict: build (A2).**

### 3.3 Odometer calibration ("is your trip meter honest?")
- **Value:** bike odometers and speedometers are not exact; speedometers are allowed to over-read but never under-read
  (UN R39 sets the band, roughly 0 ≤ V_shown − V_true ≤ 0.1·V_true + 4 km/h)
  ([UN R39 via EUR-Lex](https://eur-lex.europa.eu/eli/reg/2010/39(2)/oj/eng); India's AIS equivalent not verified).
  An over-reading odometer makes mileage look better than it is.
- **Method:** rider enters the trip meter at ride start and end (the debug-export notes already invite "trip meter
  start/end"). factor c = GNSS distance / odometer delta over ≥ 50 km of fully recorded riding.
- **Accuracy [derived]:** σ_c ≈ √((1 %)² + (0.1 km·√2 / D)²) → ±1.0 % at D = 50 km. Shown when ≥ 2 spans agree.
- **Needs:** phone only. **Verdict: build, as part of A1.**

### 3.4 Document reminders (insurance, PUC, RC, licence)
- **Value:** real fines and renewal friction (§1.1). Valid PUC is needed to renew insurance
  ([Zurich Kotak](https://www.zurichkotak.com/knowledge-center/car-insurance/is-puc-certificate-mandatory-for-vehicle-insurance)).
- **Method:** rider enters expiry dates; local notifications at 30/7/1 days. No validity rules or fines hard-coded
  (sources conflict). Optional local photo of the document, never uploaded in v1.
- **Needs:** phone only. DigiLocker/mParivahan fetch needs partner APIs → later. **Verdict: build, part of A2.**

### 3.5 Same road, your own past runs (matched routes and matched corners)
- **Value:** the Strava Matched Activities idea, self-only, with dynamics instead of times: "on the Nandi Hills
  ghat, your corner consistency went 61 → 72 over 4 runs; you trail-braked in 6 of 14 corners vs 2 last month".
  Garmin users ask for this; no motorcycle app found offers it.
- **Method:** route matching on the stored simplified polylines (`route.polyline`, 5 m DP): a stretch matches when
  the discrete Fréchet distance to a previous ride's stretch is ≤ 30 m over ≥ 2 km and the direction agrees. Corners
  match by apex within 25 m and same direction, the rule CONTRACTS §5.3 already uses for ROLLING consistency. Compare
  per-corner: braking pattern, entry→apex speed drop **as a ratio** (not the speed), apex lean (bike lean with its ±),
  corner smoothness, exit accel.
- **Accuracy:** inherits Corner confidence. Apex location error ≈ GNSS 3–5 m plus apex timing at 12–20 m/s
  [estimate]: 25 m is safe. Show a change only when it exceeds 2·√(sd₁² + sd₂²).
- **No speed ranking:** no run times, no "fastest run"; speeds appear only inside the corner detail the rider already
  sees.
- **Needs:** phone only (local history). **Verdict: build (A3).**

### 3.6 Corner replay and traction-circle (g-g) view
- **Value:** Ducati pins peak lean on a map; track tools show traces. Riders learn from *how* the corner unfolded:
  when braking ended, when lean peaked, whether the throttle came back smoothly. The g-g plot (long g vs lat g) shows
  whether braking and turning are blended (trail braking) or separate. Bosch MSC rests on exactly this shared budget.
- **Method:** the existing Corner has only entry/apex/exit points. Add a per-corner trace at 10 Hz from the post-ride
  pipeline (offset, speed, lean, long g, lat g, braking flag), ±3 s around the corner. lat g = v·ψ̇ (kinematic),
  long g fused. Combined g = √(a_long² + a_lat²).
- **Accuracy:** a_lat and a_long sd ≤ 0.3 m/s² high (contract). **Never** shown as "% of grip": μ (tyre, surface,
  wet) is unknown, so a limit circle would be a made-up number.
- **Needs:** phone only; core adds an optional `trace` to Corner (contract change). **Verdict: build (A4).**

### 3.7 Braking practice drills (guided, measured)
- **Value:** braking is the skill that saves riders; MSF-style quick stops build progressively (squeeze, don't grab;
  10 → 15 → 20 mph) ([quick-stop guide](https://seriousaccidents.com/?p=20099);
  [front-brake skill builder](https://www.dirtaction.com.au/?p=27659); [RideApart](https://www.rideapart.com/features/257069/how-to-use-your-brakes/)).
  Measured feedback turns practice into progress.
- **Method:** a "Drill" session (empty lot, rider confirms a safe place). Rider does N straight-line stops from a
  self-chosen speed ≤ 40 km/h. Per stop: peak sustained decel (≥ 0.2 s, existing rule), **time to peak** (onset
  ramp; progressive squeeze ≈ 0.3–0.6 s [estimate]), onset jerk (existing SG derivative), steadiness (decel CV during
  the hold), equivalent mean decel v₀²/(2s) with s from IMU-integrated speed between GNSS fixes.
- **Accuracy [derived]:** decel high (sd ≤ 0.3 m/s²) when the forward axis has converged; stop distance
  σ ≈ σ_v₀·t_stop ≈ 0.2 m/s × 2 s ≈ 0.4 m plus GNSS lag (estimated by `GnssLagEstimator`). Jacket pocket inflates jerk
  noise (audit M9) → jerk shown only for THIGH/MOUNTED. "Reaction time" from an audio cue is **not** offered: audio
  output latency, especially over Bluetooth helmet sets, is unknown and of the same size as the quantity.
- **Safety framing:** never on public roads (the app asks; speed above 40 km/h ends the drill); progression vs own
  earlier stops only. Copy says "practice smoothness, then firmness".
- **Needs:** phone only. **Verdict: build (A5).**

### 3.8 Break reminder and background voice prompts
- **Value:** the 15-minute-every-2-hours rule is borrowed from driver research; rider evidence is thin and
  performance drops before riders feel tired ([SWOV/UK DfT review](https://swov.nl/en/publicatie/motorcycle-rider-fatigue-review);
  [Adventure Motorcycle](https://adventuremotorcycle.com/tech-tips/physical-mental-fatigue-offroad-riding)).
  Ride Buddy already detects fatigue **post-ride**; riders need it during the ride.
- **Method:** continuous riding time since the last stop ≥ 10 min (motion = STOPPED per contract); default reminder
  at 120 min (rider setting 60–180). It is a **time rule**, labelled as such ("2 h without a break"), not a fatigue
  measurement. Optional second cue only when a live smoothness decline vs the first 30 min reaches ≥ medium
  confidence (same statistics as `FatigueAnalyzer`). Delivery: notification + TTS with
  `USAGE_ASSISTANCE_NAVIGATION_GUIDANCE` and `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`; one prompt, then silence for 20 min.
  The same voice channel later carries group alerts (stop request, drift).
- **Accuracy:** time and stop detection are exact to seconds.
- **Needs:** phone only (engine foreground service already runs). **Verdict: build (A6).**

### 3.9 Climbs and gradient (ghat segments)
- **Value:** Indian touring is ghats and hills; "the climb was 7.4 km at 6 %" is meaningful and checkable.
- **Method:** on the post-ride smoothed altitude (existing `Elevation`/`GnssOnlyElevation`), detect climbs and
  descents with |Δh| ≥ 30 m and length ≥ 500 m; report length, Δh, mean grade, and with a barometer the steepest
  200 m.
- **Accuracy [derived]:** grade = Δh/L, σ_grade ≈ √2·σ_h/L. GNSS-only σ_h ≈ 3–5 m after smoothing [estimate] →
  ±0.4–0.7 %-points at 1 km, ±1.4–2.4 at 300 m (hence the 500 m floor). Barometer σ_h ≈ 0.3–1 m after the v²
  correction → steepest-200 m grade possible. Confidence follows the contract elevation rule.
- **Needs:** phone only. **Verdict: build (A7).**

### 3.10 Day / twilight / night riding stats
- **Value:** awareness ("38 % of this month's km after dark"); context for fatigue and for group planning. Cheap.
- **Method:** solar elevation from the NOAA/Meeus equations at each GNSS fix: DAY above −0.833°, CIVIL TWILIGHT
  −6°…−0.833°, NIGHT below −6° ([NOAA calc details](https://gml.noaa.gov/grad/solcalc/calcdetails.html);
  [suntools](https://cran.r-project.org/web/packages/suntools/refman/suntools.html)). Sum distance and moving time.
- **Accuracy:** sunrise/sunset within ~1 min between ±72° latitude [src] → distance shares exact for practical
  purposes; high confidence. Does not claim visibility, street lighting or headlight use.
- **Needs:** phone only (pure maths in core). **Verdict: build (A8).**

### 3.11 Ride journal (notes, photos, tags) and share card
- **Value:** REVER and the RE app centre on the journal; riders share rides socially. Tags are also **inputs** that
  make other numbers more correct: "pillion", "luggage", "rain", "riding gear: jacket pocket".
- **Method:** notes, tags and photos (picked or taken, kept on device, placed on the route by EXIF time matched to
  the ride timeline). Share card: on-device image with route sketch (first/last 500 m trimmed, the privacy-zone
  idea), distance, ride time, corners, style band, max bike lean with "≈ est. ±" when ESTIMATED. **No speed by
  default** (founder rule against speed glorification); never a rank.
- **Needs:** phone only. **Verdict: build (A9, smallest).**

### 3.12 Rain / wet-road and heat context
- **Measurable on-device?** No. A pocket phone has no rain, humidity or ambient temperature sensor; battery
  temperature follows the body. Detecting wet roads from tyre noise or IMU is not established.
- **Honest route:** (a) rider tag (§3.11); (b) post-ride weather at ride positions/times from a weather API, e.g.
  Open-Meteo hourly precipitation and temperature, no key needed but free only for non-commercial use (licence pages
  conflict, check before Pro) ([Open-Meteo](https://open-meteo.com/)). Heat index from temperature + humidity with a
  "reanalysis estimate" label; the standard index understates extreme humid heat
  ([Down To Earth](https://www.downtoearth.org.in/blog/climate-change/get-the-heat-index-right-an-important-first-step-to-protect-people-from-heatwaves)).
- **"Wet mode"** = rider toggle that changes coaching copy and the break interval, not a measurement.
- **Needs:** network + licence decision. **Verdict: later (B2).**

### 3.13 Road surface / pothole map from the IMU
- **Method:** vertical shock (gravity-axis accel, high-passed) peaks with GNSS position; Nericell-style z-peak and
  dip detectors; road roughness (IRI-like) needs speed correction
  ([Nericell](https://microsoft.com/en-us/research/wp-content/uploads/2016/02/ramjee-nericellkaistmar2009.pdf);
  [CyRoads, <13 % vs profiler](https://cwims.intrans.iastate.edu/wp-content/uploads/2023/12/smartphone-based_road_performance_data_collection_tool_t2.pdf);
  [threshold comparison](https://arxiv.org/pdf/1908.10187)).
- **Accuracy:** published results are for car-mounted phones; precision ≈ 0.6–0.9 [src, mixed]; pocket placement
  changes amplitudes ([Intents](https://electronicsforu.com/resources/cool-stuff-misc/automated-navigation-technology-intent)),
  and a thigh on a seat is damped by the rider's body. Per-rider output would be relative ("rougher than your usual
  roads"), low–medium. A map is only useful with many riders → backend, privacy, moderation.
- **Verdict: later (B1)**, crowd map. A local "rough stretch" marker can be a spike first; the simulator already has
  POTHOLE and SPEED_BREAKER events to measure recall.

### 3.14 Tyre warm-up / cold-tyre warning
- **Physics:** grip depends on tyre temperature, which the phone cannot sense. Street tyres warm in ~10–20 min of
  moderate riding in cold weather [src, weak]; most of India is warm most of the year.
- **Honest version:** after a cold start (weather < 15 °C, or rider toggle in hills/winter), one gentle reminder
  "first 10 minutes: tyres and brakes are cold". No "tyre temperature" number. **Verdict: optional text with B2**;
  never a measurement.

### 3.15 Gear estimation without OBD (engine-order vibration)
- **Physics:** a single-cylinder 4-stroke's dominant vibration orders are 1× and 2× crank rate (rpm/60)
  (`docs/research/core.md` §10 item 3). In a fixed gear, rpm/v is constant, so f₁/v clusters into one value per gear;
  shifts appear as jumps of the fundamental (patent [US 10,650,622](https://image-ppubs.uspto.gov/dirsearch-public/print/downloadPdf/10650622);
  shift detection from accel dips: Händel, IEEE TIM 2009 ([abstract](https://www.bohrium.com/paper-details/discounted-least-squares-gearshift-detection-using-accelerometer-data/811825493677441024-3916))).
  rpm/speed ratio → gear is what OBD-based work does ([Rettore et al., VANET 2016](https://archive.cps-vo.org/node/35374)).
- **Feasibility [derived]:** at 200 Hz, Nyquist is 100 Hz: the 1× order aliases above 6,000 rpm, the 2× above
  3,000 rpm. A Guerrilla 450 cruise at 5,000–7,000 rpm sits right there. With `HIGH_SAMPLING_RATE_SENSORS`
  (400–500 Hz on many phones) the 1× is clean to 12,000 rpm, but the HAL's anti-alias filter is unknown per phone. In
  a pocket the rider's thigh damps high frequencies (body 0.2–1 m/s² vs mounted 2–10 m/s², core.md); other sources
  (wheel, chain, alternator, road) compete ([iTechGuides](https://www.itechguides.com/?p=716793)).
- **Verdict: research spike, later (B4).** Needs OBD rpm as ground truth (the founder's Guerrilla, once OBD is
  enabled) before any gear number is shown. The simulator's `engineRpm(v)` already has a 6-gear model, so the
  algorithm can be prototyped against truth now, but must not reach the UI without field validation.

### 3.16 Engine vibration health trend
- A pocket's amplitude depends on placement, clothing and posture far more than on engine condition; a mount's on
  the mount stiffness. Ride-to-ride trends would mostly measure the phone's attachment. **Rejected for phone;**
  OBD trends (coolant, battery V, fuel trims, DTCs: already in the OBD design) or the future Ride Buddy Box (rigid
  mount) are the honest route (B5).

### 3.17 Acceleration runs (0–60 / 0–100 km/h)
- **Method:** start = IMU onset (|a_long| > 0.5 m/s² sustained) with speed < 1 m/s; end = fused speed crossing the
  target, interpolated with IMU between 1 Hz Doppler fixes; GNSS lag removed by `GnssLagEstimator`.
- **Accuracy [derived]:** σ_t ≈ σ_v/a: 0.3 m/s ÷ 3 m/s² = 0.1 s; plus grade (1 % ≈ 0.1 m/s² bias) and forward-axis
  error in a pocket → ±0.15–0.3 s on a 4–6 s run (≈ 4–6 %); rollout convention changes results by ~0.1–0.3 s
  ([Team-BHP](https://www.team-bhp.com/forum/modifications-accessories/200052-dragy-gps-performance-meter-vbox-competitor-1-3rd-price.html)).
- **Conflict:** this is a speed-performance number and invites public-road launches. **Verdict: later, needs an
  explicit founder decision (B6).** If ever built: personal only, never shared or compared, shown with ±, better
  framed as a roll-on in a known gear (with OBD) for a bike-health trend.

### 3.18 Pillion / load detection
- Load changes sprung mass, CoM height and braking/acceleration capability, but separating that from rider style
  and road from a pocket phone is not established. **Rejected as detection**; offered as a ride tag (§3.11). The tag
  also improves bike lean: CoM height h rises with a pillion, so k = r_eff/(h − r_eff) changes; core should widen
  σ_k when "pillion" or "luggage" is tagged and use a raised h [estimate, see §4].

### 3.19 Offline maps
- Recording already works offline (GNSS only); the summary route sketch needs no map tiles. Map **tiles** offline:
  Google Maps Platform terms restrict caching ([10.5 "No caching"](https://kiwix.lema.org/stackoverflow.com_en_all_2023-11/questions/6109369/how-to-cache-google-map-tiles-for-offline-usage),
  old, re-check), Mapbox offline packs are allowed but capped (750 packs) and not redistributable
  ([Mapbox](https://docs.mapbox.com/android/maps/guides/offline/concepts/)). MapLibre + OSM region files would work but
  need tile hosting. **Later (B3).**

### 3.20 Battery-efficient recording
- Calimoto and REVER are criticised for battery drain (§1). Two concrete, measurable items: use sensor batching
  (`maxReportLatencyUs` ≈ 1 s) so the CPU sleeps between IMU batches ([AOSP](https://source.android.com/devices/sensors/batching));
  and **measure and show** battery %/h per ride in the summary (BatteryManager at start/end, screen-on time noted),
  so the 3 h founder test has a real number. Engine module, phone only. Improvement, §4.

### 3.21 Rejected or flagged (cannot be measured honestly from a pocket phone)

| Idea | Why not | Honest alternative |
|---|---|---|
| "% of grip used" / limit circle | μ unknown (tyre, surface, wet) | Show combined g with ±, no limit (§3.6) |
| Tyre temperature, tyre pressure | No sensor | Reminder text; BLE TPMS hardware later |
| Rain / road-wet detection | No sensor | Rider tag; weather API (B2) |
| Ambient heat from the phone | Phone temp ≈ body temp in a pocket | Weather API (B2) |
| Pillion / load detection | Not separable | Ride tag (§3.11) |
| Engine health from vibration | Dominated by attachment | OBD trends, own hardware |
| Reaction time from audio cue | Unknown audio/BT latency ≈ the quantity | Not offered |
| Safety score mixing speed | Founder rule; speed ≠ safety | Trait bands already exist |
| Segment leaderboards | Founder rule | Self-only matched runs (§3.5) |

---

## 4. Improvements to existing metrics (from this research)

1. **Pillion/luggage tag → bike lean.** CONTRACTS §3.3 fixes h by LeanClass. With a tag, use h + 0.08 m [estimate]
   and σ_k + 0.02, so the ± honestly widens. Core + contract change (v1.9). Test: `BikeLeanTest` with a raised
   truth h in `SimOptions.tyreK`/geometry.
2. **Live time-on-bike** next to the post-ride fatigue (§3.8): today fatigue is only evaluated after ≥ 3600 s at
   `finish()`.
3. **Battery %/h and sensor batching** (§3.20): engine. Gives the "3 h pocket ride" exit criterion a number.
4. **Corner trace** (§3.6) unlocks replay without re-reading the `.rbr` on every screen open.
5. **Odometer calibration factor per bike** (§3.3): can later also convert the rider's speedometer reading into
   "your speedometer reads about +6 % at 60" when the rider logs a reading against GNSS (optional, mounted riders).
6. **Peak-lean map pin** (Ducati does it): Corner already has apex lat/lon; the summary map can mark the corner of
   max bike lean, with its confidence. App only.

---

## 5. Ranked shortlist

### Table A — buildable now, on-device only, no accounts or secrets, behind a feature flag

New flag keys would need a CONTRACTS §11 entry (proposed: `fuel_log`, `garage_reminders`, `matched_runs`,
`corner_replay`, `drills`, `break_reminder`, `climbs`, `daylight_stats`, `journal_share`; all default `false` until
tested).

| Rank | Feature | Rider value | Correct from a pocket? | Where |
|---|---|---|---|---|
| A1 | Fuel log + real-world mileage + odometer calibration | Very high (India's everyday metric) | Yes: ± from fill repeatability and GNSS (±1 %) | app (+ tiny core helper) |
| A2 | Maintenance (odometer/time) + document reminders | High | Yes: odometer shown as a lower bound | app |
| A3 | Same road, your own past runs (matched routes + corners) | High, unique | Yes: inherits Corner confidence; change shown only beyond 2σ | core + app |
| A4 | Corner replay + traction-circle (g-g) view | High for learners | Yes: a_lat/a_long high; no grip % | core (trace) + app |
| A5 | Braking practice drills | High (safety skill) | Yes in THIGH/MOUNTED; jerk hidden for jacket | core + app |
| A6 | Break reminder + background voice prompts | Medium–high (touring) | Yes: time rule, exact | engine + app |
| A7 | Climbs and gradient (ghats) | Medium | Yes with ±; ≥ 500 m climbs only on GNSS | core + app |
| A8 | Day / twilight / night stats | Medium | Yes: astronomy, high | core + app |
| A9 | Journal (notes, tags, photos) + share card | Medium (growth) | n/a (rider input); card shows confidence labels | app |

**A1 — Fuel log, mileage, odometer calibration.** *Inputs:* per fill: date, litres, ₹ total, full-tank flag,
optional odometer; per ride (optional): trip meter start/end. *Method:* tank-to-tank spans between full fills;
distance = odometer delta × calibration c, else GNSS distance when the span is fully covered by recorded rides; c =
GNSS / odometer over ≥ 50 km fully recorded. *Outputs:* km/L ± and ₹/km per span, rolling (last 3 spans) and
lifetime, c ± ("your odometer reads 3.1 % ± 1.0 % high"). *Confidence:* σ = √((√2·0.25 L / litres)² + σ_dist²);
high ≤ 2 %, medium ≤ 5 %, else low; partial-fill-only spans show no number ("needs a full tank to close"). *UI:*
Garage → bike → Fuel; mileage tile on Garage. *Test:* pure-function Jest tests with synthetic fill logs (telescoping,
partials, missing odometer, GNSS coverage gaps); a core simulator ride of known length checks the GNSS-distance
leg; real: founder logs two full tanks on the Guerrilla and compares with the trip meter and pump receipts.

**A2 — Maintenance + documents.** *Inputs:* items (name, interval km and/or days, last done at km/date), document
expiry dates, odometer anchors (A1 or manual), "rode in rain?" tag. *Method:* current odometer ≥ anchor + Σ GNSS
distance of rides since; due when ≥ interval; wet tag moves chain lube to "due now" if ≥ 150 km [estimate] since
last lube. *Outputs:* due list sorted by **due date/km** (not a performance list), local notifications (30/7/1 days
for documents; at ride end for km items). *Confidence:* odometer shown "at least N km" with anchor date; never a
guessed exact km. *UI:* Garage → bike → Care; one card on Home when something is due. *Test:* Jest with fake clock and
ride history; notification scheduling test; real: set chain item at 500 km, confirm it fires after the right rides.

**A3 — Same road, your own past runs.** *Inputs:* local RideSummary polylines and Corner lists. *Method:* candidate
rides by bbox overlap, then discrete Fréchet ≤ 30 m over ≥ 2 km, same direction; corners matched by apex ≤ 25 m +
direction; per matched corner and per stretch compare braking pattern, speed-drop ratio, bike lean ± , smoothness,
consistency. *Outputs:* "Matched road" card on the summary (n previous runs), per-stretch trend of trait bands and a
few per-corner deltas; never run times or speed ranks. *Confidence:* a delta is shown only when
|Δ| > 2·√(sd₁² + sd₂²) and both corners ≥ medium. *UI:* Summary → "You've ridden this road 4×"; Atlas → tap a
stretch. *Test:* simulator: the same `RouteBuilder` route with 5 seeds (different GNSS noise) and one variant with
trail braking added must match 100 % of corners and detect only the injected change; a different route must not
match; real: the founder rides the same 10 km loop twice.

**A4 — Corner replay + g-g.** *Inputs:* post-ride ticks. *Method:* core stores per corner a 10 Hz trace (±3 s
around entry/exit): t, v, bike lean, effective lean, a_long, a_lat, braking flag; capped (e.g. ≤ 150 corners ×
~100 samples). g-g scatter per corner and per ride. *Outputs:* replay scrubber on CornerDetail (lean/brake/throttle
timeline + map dot), g-g plot with a note "combined g you used, not your grip limit". *Confidence:* trace points carry
the corner's confidence; low-confidence corners are drawn faded with the reason. *UI:* Analysis → Corners → corner.
*Test:* simulator `trailBrakeCorner` and `midCornerBrakeCorner` must show braking overlapping/after entry at the
truth times (±0.1 s) and g-g magnitudes within contract sd of truth; real: compare a mounted and a pocket phone on
the same roundabout (field check already planned in §5b).

**A5 — Braking drills.** *Inputs:* IMU + GNSS in a Drill session. *Method:* auto-segment each stop (speed ≥ 4 m/s →
0 with a braking event); compute peak sustained decel, time to 90 % of peak, onset jerk (THIGH/MOUNTED only), decel
CV in the hold, equivalent mean decel v₀²/(2s) with IMU-aided distance. *Outputs:* per stop and per session, trend
vs own previous sessions; one cue ("squeeze took 0.2 s, try a slower squeeze" / "hold was steady"). *Confidence:*
contract accel rules; stop distance medium unless GNSS lag converged; drill aborts and records nothing above 40 km/h.
*UI:* Rider → Practice → Braking drill (safety screen first). *Test:* simulator straight-line stops with known
decel/ramp/jerk at THIGH, JACKET, MOUNTED (the P2/P8 probe setups in the audit) → error tables vs truth; real: 10
stops from 30 km/h in an empty lot, phone in pocket and a second phone mounted.

**A6 — Break reminder + voice.** *Inputs:* motion state, elapsed riding since last stop ≥ 10 min, setting (60–180
min, default 120), optional live fatigue signal. *Method:* time rule; voice via TTS with navigation-guidance
attributes and transient-may-duck focus, fallback notification; one prompt per 20 min. *Outputs:* "2 hours without a
break. Next fuel/tea stop?"; later reused for group alerts. *Confidence:* exact; the optional fatigue line only at ≥
medium. *UI:* Settings → Ride → Breaks; live screen shows "riding 1:42 since last stop". *Test:* simulator long ride
with stops of 5 and 12 min (the 5 min one must not reset); engine JVM test for the timer across a service restart;
real: 2 h ride with YouTube playing in the background on the POCO (does it duck or pause?).

**A7 — Climbs and gradient.** *Inputs:* post-ride smoothed altitude and distance. *Method:* hysteresis segmentation
into climbs/descents with |Δh| ≥ 30 m, L ≥ 500 m; mean grade; steepest 200 m only with barometer. *Outputs:* list on
the summary ("Climb 1: 7.4 km, +440 m, 5.9 % ± 0.5"), elevation profile with climbs shaded. *Confidence:* σ_grade
= √2·σ_h/L with σ_h from the elevation model; contract elevation rule caps it (GNSS-only medium at best). *UI:*
Summary → Elevation. *Test:* simulator `gradeTo` ramps (3 %, 6 %, 10 %, lengths 0.3–5 km) with and without baro and
dynamic pressure → grade error vs truth must sit inside the stated ±; real: a known ghat whose length/height is on a
survey map.

**A8 — Day/twilight/night.** *Inputs:* GNSS fixes (UTC, lat, lon). *Method:* NOAA solar elevation per fix; classify
at −0.833° and −6°; sum distance/time. *Outputs:* per ride and per month: km and time by light condition; "night
km" in Progress. *Confidence:* high (no metric uncertainty beyond ±1 min boundaries). *UI:* Summary chip + Progress
card. *Test:* unit tests against published NOAA sunrise/sunset for Chennai/Leh dates (±1 min); simulator ride with
`bootToUtcNs` spanning sunset; real: an evening ride, check against the local sunset time.

**A9 — Journal + share card.** *Inputs:* rider notes, tags (pillion, luggage, rain, jacket pocket), photos from
camera/gallery. *Method:* photos placed by EXIF time on the ride timeline; share card rendered on device from the
route sketch with ends trimmed by 500 m, distance, time, corners, style band, bike lean with "≈ est. ±"; no speed by
default. *Outputs:* journal entry; PNG share via Android share sheet. *Confidence:* any number on the card carries its
confidence label; low-confidence numbers are left off. *UI:* Summary → "Add note/photo", "Share card". *Test:* Jest
snapshot of the card for MEASURED vs ESTIMATED lean and for a ride without GNSS; check the trimmed polyline never
includes the first/last 500 m; real: share one card to WhatsApp and check legibility.

### Table B — later (needs backend, network, OBD or hardware)

| Rank | Feature | Depends on | Notes |
|---|---|---|---|
| B1 | Crowd pothole / rough-road map and alerts | Supabase + PostGIS, many riders, consent, moderation | Ather proves demand; pocket detection is low–medium per rider, a crowd raises it; spike local detector first with sim POTHOLE events |
| B2 | Weather context: rain flag, heat index, cold-tyre hint, wet-ride chain reminder | Network + weather API licence (Open-Meteo free is non-commercial) | Post-ride lookup; labelled "weather estimate" |
| B3 | Offline maps / navigation | MapLibre + OSM tiles hosting (Google ToS limits caching) | Not core; recording already works offline |
| B4 | Gear estimation from vibration (no OBD) | `HIGH_SAMPLING_RATE_SENSORS`, OBD rpm as ground truth on the Guerrilla | Research spike; aliasing above 6,000 rpm at 200 Hz; never shown before validation |
| B5 | OBD gear, rpm distribution, coolant/battery trends, DTCs, garage report | `obd_bike_health` flag after real-bike validation (Phase 4) | Real "bike health"; replaces vibration-health idea |
| B6 | Acceleration / roll-on timing | Founder decision (speed-performance conflict); OBD for in-gear roll-on | Personal only, ±0.15–0.3 s from a pocket |
| B7 | Group "same road" analysis | Worker/DB group cards | Matched stretches inside a group ride, bands only |
| B8 | DigiLocker / mParivahan document fetch | Partner API access | Replaces manual expiry entry |
| B9 | Tyre pressure/temperature, rigid-mount vibration health, 10–25 Hz GNSS | Own hardware (Ride Buddy Box / BLE TPMS) | Product roadmap item, not v1 |

---

## 6. Open questions for the founder

1. Acceleration timing (B6): allowed at all, given the no-speed-glorification rule?
2. Share card: is ride **distance and time** fine to show by default (no speed)?
3. Weather (B2): accept a network call to a third-party weather API after each ride (privacy: ride coordinates
   leave the phone, rounded to ~1 km)?
4. Generic maintenance defaults: OK to ship a generic table labelled "check your manual", or rider-entered only?
