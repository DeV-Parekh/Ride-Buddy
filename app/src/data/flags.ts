import type { Db } from './db';
import { bool, nowIso } from './db';

/**
 * Feature flags (CONTRACTS §11, ARCHITECTURE §8, PHASE2_PLAN §2.2). Resolution: `local_override` (developer mode for
 * `OVERRIDABLE`; always for the app-only `RIDER_TOGGLES` and the `EXPERIMENTAL_TOGGLES`) > `remote` (Phase 3) > compiled
 * default. `crash_detection` ignores remote values in Phase 2 (only the rider's own, warned local override turns it on);
 * `group_rides` and `raw_upload` are Phase 3 features and have no effect yet.
 */
export type FlagKey =
  | 'obd_bike_health'
  | 'crash_detection'
  | 'group_rides'
  | 'raw_upload'
  | 'style_insights'
  | 'sentry'
  | 'fuel_log'
  | 'garage_reminders'
  | 'journal_share'
  | 'daylight_stats'
  | 'climbs'
  | 'corner_replay'
  | 'matched_runs'
  | 'braking_drills'
  | 'break_reminder'
  | 'voice_prompts';
export type FlagSource = 'default' | 'local_override' | 'remote';

export const FLAG_DEFAULTS: Record<FlagKey, boolean> = {
  obd_bike_health: false,
  crash_detection: false,
  group_rides: true,
  raw_upload: true,
  style_insights: true,
  sentry: true,
  // A1/A2/A9 (docs/research/features.md §5, CONTRACTS §11.1): local-only features that never touch recording or the
  // live screen; on for the internal APK.
  fuel_log: true,
  garage_reminders: true,
  journal_share: true,
  // A8, A7, A4, A3 (CONTRACTS §11 v1.9, features.md §5): app UI over core 0.3.0 output. On for the internal APK, except
  // the same-road comparison, which waits for a core accuracy fix (long-arc apex values, engine.md §13); the rider can
  // switch each one in Settings → Feature flags.
  daylight_stats: true,
  climbs: true,
  corner_replay: true,
  matched_runs: false,
  // A5, A6 (features.md §5, CONTRACTS §11): braking drills and the break reminder (a notification) are on for the
  // internal APK; spoken prompts stay off until the founder has checked them with YouTube/music on his phone.
  braking_drills: true,
  break_reminder: true,
  voice_prompts: false,
};

export const FLAG_KEYS = Object.keys(FLAG_DEFAULTS) as FlagKey[];

export const FLAG_INFO: Record<FlagKey, { title: string; description: string; phase2: 'active' | 'coming_soon' | 'phase3' | 'experimental' }> = {
  obd_bike_health: { title: 'Bike Health (OBD)', description: 'Engine data and fault codes from a Bluetooth ELM327-style OBD adapter. Experimental: not yet tested on a real bike.', phase2: 'experimental' },
  crash_detection: { title: 'Crash detection & SOS', description: 'After a likely crash: a 30 s alarm, then an SOS SMS with your location to your emergency contacts. Experimental: not yet validated on real rides, false alarms are possible.', phase2: 'experimental' },
  group_rides: { title: 'Group rides', description: 'Live map of your crew, stop requests and regrouping. Needs an account (Phase 3).', phase2: 'phase3' },
  raw_upload: { title: 'Raw data upload', description: 'Upload raw sensor files to the cloud. Needs an account and your consent (Phase 3).', phase2: 'phase3' },
  style_insights: { title: 'Style insights', description: 'Personal coaching insights in the Bike Riding Analysis.', phase2: 'active' },
  sentry: { title: 'Crash reports', description: 'Anonymous app crash reports, only if you consent and the build includes reporting.', phase2: 'active' },
  fuel_log: { title: 'Fuel log & mileage', description: 'Fill-ups, real-world km/L with ±, cost per km and odometer calibration. On this phone only.', phase2: 'active' },
  garage_reminders: { title: 'Service & document reminders', description: 'Maintenance by km and time, insurance/PUC/RC/licence expiry, local notifications.', phase2: 'active' },
  journal_share: { title: 'Ride journal & share card', description: 'Notes, tags and photos on a ride, and a privacy-trimmed share image without speed.', phase2: 'active' },
  daylight_stats: { title: 'Day, twilight & night', description: 'How much of a ride was in daylight, civil twilight and at night, from the Sun’s position. Describes the Sun only, not street lighting.', phase2: 'active' },
  climbs: { title: 'Climbs & gradient', description: 'Sustained climbs and descents on the ride summary with length, height and grade ±.', phase2: 'active' },
  corner_replay: { title: 'Corner replay & g-g view', description: 'Replay of speed, lean and g through each corner, and the acceleration you used (never a grip percentage).', phase2: 'active' },
  braking_drills: { title: 'Braking practice drills', description: 'Guided straight-line stops from up to 40 km/h in an empty, safe place: deceleration, stopping distance and consistency vs your own earlier stops.', phase2: 'active' },
  break_reminder: { title: 'Break reminder', description: 'A notification after the riding time you choose (default 2 h) without a stop of 10 min or more. A time rule, not a fatigue measurement.', phase2: 'active' },
  voice_prompts: { title: 'Voice prompts', description: 'Spoken break reminders and optional ride-time/distance summaries while the phone is in your pocket. Never speed. Check how it mixes with your music or videos.', phase2: 'active' },
  matched_runs: { title: 'Same road, your earlier runs', description: 'Compares corners with your own earlier rides on the same road, only where a change is clear. Early: an accuracy fix is in progress.', phase2: 'active' },
};

/** Developer-mode overrides (engine features). */
export const OVERRIDABLE: readonly FlagKey[] = ['obd_bike_health'];
/**
 * Engine features still under validation that the rider may switch on for testing on this phone, after a warning
 * (Settings → Feature flags). Off by default; never on from a remote value in Phase 2. When off they never touch
 * recording (the engine reads nothing and records nothing for them).
 */
export const EXPERIMENTAL_TOGGLES: readonly FlagKey[] = ['obd_bike_health', 'crash_detection'];
export type ExperimentalToggle = 'obd_bike_health' | 'crash_detection';
export const EXPERIMENTAL_WARNINGS: Record<ExperimentalToggle, string> = {
  crash_detection:
    'Crash detection is experimental and has not been validated on real rides. False alarms are possible (a dropped phone, a hard fall of the phone from a pocket), and a real crash can be missed (for example below 15 km/h). When the 30-second alarm is not cancelled, Ride Buddy texts your emergency contacts with your location. Never rely on it as your only safety measure.',
  obd_bike_health:
    'Bike Health is experimental and has not been tested on a real bike yet. It needs a Bluetooth (BLE) ELM327-style adapter and your bike’s OBD cable. It only reads data; it never clears fault codes or changes anything on the bike.',
};
/** App-only UI flags the rider may switch on this phone without developer mode (they never touch recording). */
export const RIDER_TOGGLES: readonly FlagKey[] = ['daylight_stats', 'climbs', 'corner_replay', 'matched_runs', 'braking_drills', 'break_reminder', 'voice_prompts'];
export type RiderToggle = 'daylight_stats' | 'climbs' | 'corner_replay' | 'matched_runs' | 'braking_drills' | 'break_reminder' | 'voice_prompts';

export interface FlagState {
  key: FlagKey;
  enabled: boolean;
  source: FlagSource;
  defaultValue: boolean;
}

interface Row {
  key: string;
  enabled: number;
  source: FlagSource;
}

/** Pure resolution, exported for tests. */
export function resolveFlags(rows: readonly Row[], developerMode: boolean): FlagState[] {
  return FLAG_KEYS.map((key) => {
    const forKey = rows.filter((r) => r.key === key);
    const override = forKey.find((r) => r.source === 'local_override');
    const remote = forKey.find((r) => r.source === 'remote');
    if (override && ((developerMode && OVERRIDABLE.includes(key)) || RIDER_TOGGLES.includes(key) || EXPERIMENTAL_TOGGLES.includes(key))) {
      return { key, enabled: override.enabled === 1, source: 'local_override', defaultValue: FLAG_DEFAULTS[key] };
    }
    if (remote && key !== 'crash_detection') {
      return { key, enabled: remote.enabled === 1, source: 'remote', defaultValue: FLAG_DEFAULTS[key] };
    }
    return { key, enabled: FLAG_DEFAULTS[key], source: 'default', defaultValue: FLAG_DEFAULTS[key] };
  });
}

export interface FeatureFlagService {
  isOn(k: FlagKey): boolean;
  list(): FlagState[];
  /** Reloads from SQLite; call at start and after developer-mode changes. */
  load(developerMode: boolean): Promise<void>;
  /** An experimental engine feature or a rider toggle; null returns to the default. */
  setLocalOverride(k: ExperimentalToggle | RiderToggle, v: boolean | null): Promise<void>;
}

/**
 * The table keeps one row per key: the compiled default is written with source `default`, an override replaces it
 * with source `local_override`. Remote values (Phase 3) will use source `remote`.
 */
export function createFeatureFlagService(db: Db): FeatureFlagService {
  let states = resolveFlags([], false);
  let devMode = false;
  const service: FeatureFlagService = {
    isOn: (k) => states.find((s) => s.key === k)?.enabled ?? FLAG_DEFAULTS[k],
    list: () => states,
    async load(developerMode) {
      devMode = developerMode;
      const now = nowIso();
      await db.tx(async (t) => {
        for (const key of FLAG_KEYS) {
          await t.run(
            "INSERT INTO feature_flags (key, enabled, source, updated_at) VALUES (?, ?, 'default', ?) ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at WHERE feature_flags.source = 'default' AND feature_flags.enabled <> excluded.enabled",
            [key, bool(FLAG_DEFAULTS[key]), now],
          );
        }
      });
      const rows = await db.all<Row>('SELECT key, enabled, source FROM feature_flags');
      states = resolveFlags(rows, devMode);
    },
    async setLocalOverride(k, v) {
      if (!OVERRIDABLE.includes(k) && !RIDER_TOGGLES.includes(k) && !EXPERIMENTAL_TOGGLES.includes(k)) throw new Error(`${k} cannot be overridden`);
      const now = nowIso();
      if (v === null) {
        await db.run("UPDATE feature_flags SET enabled = ?, source = 'default', updated_at = ? WHERE key = ?", [bool(FLAG_DEFAULTS[k]), now, k]);
      } else {
        await db.run(
          "INSERT INTO feature_flags (key, enabled, source, updated_at) VALUES (?, ?, 'local_override', ?) ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, source = 'local_override', updated_at = excluded.updated_at",
          [k, bool(v), now],
        );
      }
      await service.load(devMode);
    },
  };
  return service;
}
