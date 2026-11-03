# Morning field test — founder checklist (APK 0.3.x)

Goal of this test: prove that recording is continuous in a pocket on HyperOS, collect the raw data that lets the developer check every
number against physics, and get your feel for the new screens. ~45 min of riding + 10 min at the desk. Install: `docs/INSTALL_ANDROID.md`
(install **over** the old build, never uninstall).

## 0. Before you leave (5 min, at home)

1. Install the new APK. Open it once and finish any new prompt (notifications permission is asked for reminders — allow it).
2. **HyperOS settings** (if not already done): Autostart **on**, Battery saver → **No restrictions**, lock Ride Buddy in Recents,
   Display → Refresh rate → **120 Hz** (HyperOS may otherwise run apps at 60 Hz and the dial looks less smooth).
3. **Self-check (F0):** Settings → Battery → Self-check, lock the screen, wait 3 min. Note the result (accel/gyro Hz, gaps, restarts).
4. Note the bike's **trip meter / odometer** reading and the **fuel level**.
5. Optional, for the fuel feature: if you fill up today, fill **to full** (pump auto cut-off) and log it in Garage → Fuel.

## 1. Ride F1 — 30 to 40 min, phone in the trouser pocket

1. Garage → Start ride → placement **pocket** → put the phone in the trouser (thigh) pocket, screen off.
2. Start YouTube or music in the background, as you normally would.
3. Ride a mixed route: some city stop-and-go, a few known corners/roundabouts, a straight where you can hold a steady speed for
   ~20 s (look at the speedometer then — note speedometer speed and the time), one firm (not panic) stop from ~40 km/h.
4. Optional but very useful: on one stretch, take the phone out at a stop and look at the live screen for 30 s (smoothness, lag).
5. Stop the ride. Note: time from Stop to the summary appearing; trip meter reading at the end.

## 2. Optional extras (only if easy)

- **F3 interruption:** on a short ride, swipe Ride Buddy away from Recents once; open the camera and 2–3 heavy apps. Recording should continue.
- **F5 mounted / lean check:** if you have a handlebar mount and a second phone — ride the same roundabout at a steady speed, one phone
  mounted, one in the pocket. The pocket's bike lean should fall inside its ±.
- **Evening:** a ride across sunset checks the day/twilight/night split.

## 3. After the ride — what to send (5 min)

1. Open the ride → **Export debug recording** → in the notes write: trip meter start/end, phone placement, route description, the
   steady-speed stretch (speedometer reading + approx. time), anything that felt wrong or slow. Share it to the developer (Drive/WhatsApp).
   It contains your precise route — share it only with the developer.
2. Screenshots of anything that looks wrong, unclear or slow (summary, corners, climbs, day/night, corner replay, Garage tiles).
3. Your impressions: did any number look implausible? Did anything lag or stutter?

## 4. New things to look at (no extra riding needed)

| Where | What | Look for |
|---|---|---|
| Ride summary | Day / twilight / night split, Climbs (with ±) | Plausible; "no barometer" note on GNSS-only climbs |
| Corner → replay | Speed, bike lean, braking and cornering g over the corner; g-g plot | Smooth; "acceleration used", never "% of grip" |
| Ride → Journal | Notes, tags, photos, trip-meter readings; Share card | Share card has no speed; route ends near home are cut off |
| Garage → Fuel / Care | Fuel log + mileage (needs two full fills), service items, documents | Mileage shows ± and confidence; odometer as "at least N km" |
| Settings → Flags | `matched_runs` (same road vs your earlier rides) is off by default | Turn on only after a second ride of the same road |

## 5. What the developer does with it

Replays the raw `.rbr` files on a computer (the result must equal the phone's result exactly), checks continuity (gaps, restarts,
sensor rates, latency from `engine.log` `sensor_health` lines), compares distance with the trip meter, speed with GNSS and the
speedometer stretch, braking and lean against physics, and fixes whatever is off.
