# Design rounds (UI redesign, 2026-10-12)

The founder installed APK 0.2.3 and did not like the first UI. Design rounds so far (open the HTML files in a browser):

| Round | File | Outcome |
|---|---|---|
| 1 | `directions-round1.html` | Three layout directions (APEX telemetry, Cockpit premium TFT, Tripper heritage). Founder disliked the fonts |
| 2 | `font-study.html` | Six racing-game font pairings on one screen. **Chosen: 4 · Mechanical** (Titillium Web for numbers/text + Michroma for labels, Gran Turismo 7 feel) |
| 3 | `mechanical-ui.html` | Full redesign on a fixed cell grid. Founder rule: **text/value length must never change the layout** (fixed digit cells, fixed side/phase indicators). Founder liked the live-screen details but said the app still looked AI-generated |
| 4 | `garage-round4.html` + `expert-briefs.md` | Game-UI, motorcycle-HMI and retention specialists consulted; Garage/Journal/Atlas/Rider, ride-complete reveal, TFT-style riding screen with Sun mode. Founder asked for more colour, themes and energetic animation |
| 5 | `prototype-round5.html` | Working tap-through prototype: five themes (Ignition orange, Redline red, Nitro blue, Monsoon jade, Ladakh Day light), boot rev sweep, hold-to-ignite Start, speed-line wipe on ride start/finish only, calm animated riding dial, results reveal (route draw, flag, card flip, highlights), rolling drum numbers, Atlas fog burn-through with stamps, tiltable holographic licence card. Reduced-motion respected. **Approved** by the founder, who asked that every rider can pick their own theme → picker added on the Rider tab |

Binding rules from the founder so far: clean, techy, premium "high-end racing game / TFT" look; uniform layout that never shifts with value length; minimal but energetic, game-like motion (round 5). Motion rule: energy lives around the ride (start, finish, Garage, Atlas), never on the riding screen itself.

## In the app (2026-10-12)

- **Rider-selectable themes** are live in `app/`: Settings → Theme (`features/settings/ThemeSettingsScreen.tsx`) shows a
  miniature of each theme and applies the pick instantly app-wide (`appTheme` setting, `AppThemeProvider`). Tokens:
  `app/src/design/tokens.ts` (`THEME_IDS`, `palettes`). Every theme is checked in `tokens.test.ts`: all text colours
  ≥ 4.5:1 on every surface, body text ≥ 7:1, `danger` never equal to the accent (Redline moves safety to yellow).
  Sunlight mode on the riding screen still overrides with its high-contrast schemes.
- **Fonts** switched to Titillium Web + Michroma (Text variant `tag` = Michroma uppercase label).
- Next: rebuild the screens to the round-5 structure and motion (Garage/Journal/Atlas/Rider, hold-to-ignite,
  results reveal, rolling digits).
