# Redesign: specialist briefs and agreed direction (2026-10-12)

The founder said rounds 1–3 looked "AI-generated": a dark grid of equal stat tiles. He asked for a UI riders feel at home in and
come back to, the way they return to racing games and GTA, and for design specialists to be consulted. Three specialist briefs were
commissioned (game UI, motorcycle HMI/TFT, retention/product for Indian riders). Their agreed points are recorded below. Round 4
(`garage-round4.html`) implements them as an interactive concept.

## Why the earlier rounds felt generated
- Every element had equal weight. There was no hero object (no bike, road or person) and no sense of place or time.
- The labels described the data instead of speaking to the rider.
- Cards, glows, pills and badges are the usual "AI" tells. Real dashes use ticks, an index and numerals instead.

## Agreed direction
1. **One hero per screen.** Garage → your bike. Ride complete → your route. Atlas → your map. Rider → your licence/style card.
2. **Tabs: Garage · Journal · Atlas · Rider.** Group rides (Crew) arrive later as a mode/tab.
3. **Ride complete is a ritual**, inspired by Forza results and GTA "Mission Passed":
   - the route draws itself (≈1.4 s), then the auto-title is typed;
   - the style card flips in with a haptic;
   - then three specific, earned highlights appear. Tap skips the sequence.
4. **Progress without leaderboards.**
   - **Atlas:** GTA-style map reveal. Ridden roads glow; the rest stays under hex fog.
   - **Stamps:** passes and ghats with real altitudes.
   - **Road Books:** curated road collections, like GT7's Café menus.
   - **Licence tests:** GT-style bronze/silver/gold awarded vs your own baseline, only at medium+ confidence (Smooth Stops, Steady Arc, Trail Release, Long Haul).
   - **Style history:** e.g. "Late Hard Braker → Trail-Braking Technician".
   - Weekly "Riding Focus". **No streaks, XP, levels or ranks.**
5. **Riding screen = real TFT behaviour.**
   - Lean is the hero, because the bike's own dash shows speed.
   - Tick-mark dial with a solid wedge index and max L/R markers.
   - Speed secondary (3 fixed cells, changes only after ≥1 km/h held 400 ms). Braking bar. Fixed 4-segment phase strip.
   - No stop control while moving.
   - Separate **chai-stop card** when stationary: distance, this stint, lean range, recording health, plus 1.5 s hold controls.
   - **Sun palette** (light, high contrast) switched by the ambient-light sensor with hysteresis, plus a manual override.
   - Confidence: plain value / "≈" / dashes; a hollow index when low.
   - No red zone on the lean dial. No callouts or chimes while moving.
6. **Visual language.**
   - Warm graphite (#121214) with subtle grain.
   - Amber = you and your progress; steel teal = "past you"; red = safety only; green = confirmations only.
   - Titillium Web numerals in fixed digit cells (odometer drums); Michroma for small engraved labels, used sparingly.
   - Model-accurate bike line drawings (no stock photos or 3D renders).
   - Motion: 150–300 ms, one "ceremony" per session. Haptics on save/reveal/stamp.
7. **Indian context.** Lakh number formatting; ghats, NH numbers, passes; monsoon pauses; pillion; chai stops; WhatsApp/Instagram 9:16 share cards. Never speed on share cards.
8. **Voice.** A calm senior rider / ride marshal: specific, warm, brief. Examples:
   - "Nandi Hills loop saved · 112 km. Your braking was smoother than your last three Sundays."
   - "Monsoon week, no rides logged. The road will wait."

## Sources the briefs cited
- [GT7 Café/Menu Books](https://www.sportskeeda.com/esports/what-cafe-menu-system-gran-turismo-7)
- [GTPlanet GT7 review](https://gtplanet.net/gran-turismo-7-review-return-of-the-king)
- [GT licences](https://gran-turismo.fandom.com/wiki/GT4_Licenses)
- [FH5 roads to discover](https://progameguides.com/forza-horizon-5/how-many-roads-are-there-to-discover-in-forza-horizon-5/)
- [BMW S 1000 RR ride screens](https://support.bmw-motorrad.com/s/article/S-1000-RR-2023-TFT-Display-Core-Ride-Screens-EgOQq)
- [KTM 1390 Super Duke R telemetry](https://ktm.com/en-au/models/naked-bike/2025-ktm-1390-superduker.html)
- [Ducati Panigale V4 2025](https://mototech.ch/en/ducati/panigale-v4-2025)
- [NHTSA glance guidelines](https://nap.nationalacademies.org/read/26550/chapter/4)
- [Android 16 Live Updates](https://androidauthority.com/android-16-live-notifications-3518375)
- [Guerrilla 450](https://en.wikipedia.org/wiki/Royal_Enfield_Guerrilla_450)

Game-screen descriptions (GT7 garage, FH5 results, GTA V, RIDE 5, TT replay) and the retention patterns (Strava, Relive, Whoop)
come from the specialists' own knowledge; they are not sourced.
