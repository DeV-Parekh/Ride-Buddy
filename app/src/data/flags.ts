import type { Db } from './db';
import { bool, nowIso } from './db';

/**
 * Feature flags (CONTRACTS §11, ARCHITECTURE §8, PHASE2_PLAN §2.2). Resolution: `local_override` (developer mode,
 * `obd_bike_health` only) > `remote` (Phase 3) > compiled default. `crash_detection` cannot be overridden in Phase 2;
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
  | 'journal_share';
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
};

export const FLAG_KEYS = Object.keys(FLAG_DEFAULTS) as FlagKey[];

export const FLAG_INFO: Record<FlagKey, { title: string; description: string; phase2: 'active' | 'coming_soon' | 'phase3' }> = {
  obd_bike_health: { title: 'Bike Health (OBD)', description: 'Engine data from a Bluetooth OBD adapter. Off until tested on a real bike.', phase2: 'coming_soon' },
  crash_detection: { title: 'Crash detection', description: 'Detects a likely crash and alerts your group. Off until validated on recorded rides.', phase2: 'coming_soon' },
  group_rides: { title: 'Group rides', description: 'Live map of your crew, stop requests and regrouping. Needs an account (Phase 3).', phase2: 'phase3' },
  raw_upload: { title: 'Raw data upload', description: 'Upload raw sensor files to the cloud. Needs an account and your consent (Phase 3).', phase2: 'phase3' },
  style_insights: { title: 'Style insights', description: 'Personal coaching insights in the Bike Riding Analysis.', phase2: 'active' },
  sentry: { title: 'Crash reports', description: 'Anonymous app crash reports, only if you consent and the build includes reporting.', phase2: 'active' },
  fuel_log: { title: 'Fuel log & mileage', description: 'Fill-ups, real-world km/L with ±, cost per km and odometer calibration. On this phone only.', phase2: 'active' },
  garage_reminders: { title: 'Service & document reminders', description: 'Maintenance by km and time, insurance/PUC/RC/licence expiry, local notifications.', phase2: 'active' },
  journal_share: { title: 'Ride journal & share card', description: 'Notes, tags and photos on a ride, and a privacy-trimmed share image without speed.', phase2: 'active' },
};

export const OVERRIDABLE: readonly FlagKey[] = ['obd_bike_health'];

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
    if (override && developerMode && OVERRIDABLE.includes(key)) {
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
  setLocalOverride(k: 'obd_bike_health', v: boolean | null): Promise<void>;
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
      if (!OVERRIDABLE.includes(k)) throw new Error(`${k} cannot be overridden`);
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
