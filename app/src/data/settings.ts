import type { ThemeId } from '@/design/tokens';

import type { Db } from './db';
import { nowIso } from './db';

/** Typed local settings (PHASE2_PLAN §2.2), stored as JSON in the `settings` table. */
export type DefaultPlacement = 'BODY' | 'MOUNTED' | 'BAG' | 'AUTO';

export interface Settings {
  units: 'metric' | 'imperial';
  /** App colour theme the rider picked (Settings → Theme). Unknown values fall back to the default theme. */
  appTheme: ThemeId;
  defaultPlacement: DefaultPlacement;
  mountIsHandlebar: boolean;
  /**
   * Live screen keep-awake. `byPlacement` (default, research D-B): on for MOUNTED, off for pocket/bag, where a lit
   * screen only drains the battery and invites pocket touches.
   */
  keepScreenOnDuringRide: 'byPlacement' | 'on' | 'off';
  sunlightMode: 'auto' | 'on' | 'off';
  /** Which sunlight scheme to use (research D-C): `dark` = black/white, `light` = dark text on white. */
  sunlightVariant: 'dark' | 'light';
  haptics: boolean;
  liveRateHz: 1 | 2 | 5;
  rawRetentionMaxBytes: number;
  adultConfirmed: boolean;
  /** The onboarding flow version the user finished; null until done. */
  onboardingCompletedVersion: number | null;
  /** Last onboarding step reached, so onboarding resumes where it stopped. */
  onboardingStep: string | null;
  batteryGuideCompletedAt: string | null;
  /** Manual confirmations the app cannot read (autostart, lock in recents, OEM battery saver). */
  batteryManualChecks: Record<string, boolean>;
  /** ROM version at the last battery check; a change re-surfaces the guide. */
  batteryGuideRomVersion: string | null;
  lastSelfTest: { at: string; passed: boolean } | null;
  developerMode: boolean;
  backgroundLocationOptIn: boolean;
  showSelfTestRides: boolean;
}

export type SettingKey = keyof Settings;

export const ONBOARDING_VERSION = 1;

export const SETTING_DEFAULTS: Settings = {
  units: 'metric',
  appTheme: 'ignition',
  defaultPlacement: 'BODY',
  mountIsHandlebar: true,
  keepScreenOnDuringRide: 'byPlacement',
  sunlightMode: 'off',
  sunlightVariant: 'dark',
  haptics: true,
  liveRateHz: 5,
  rawRetentionMaxBytes: 2 * 1024 * 1024 * 1024,
  adultConfirmed: false,
  onboardingCompletedVersion: null,
  onboardingStep: null,
  batteryGuideCompletedAt: null,
  batteryManualChecks: {},
  batteryGuideRomVersion: null,
  lastSelfTest: null,
  developerMode: false,
  backgroundLocationOptIn: false,
  showSelfTestRides: false,
};

export const SETTING_KEYS = Object.keys(SETTING_DEFAULTS) as SettingKey[];

export interface SettingsRepository {
  get<K extends SettingKey>(k: K): Promise<Settings[K]>;
  set<K extends SettingKey>(k: K, v: Settings[K]): Promise<void>;
  getAll(): Promise<Settings>;
}

function parse<K extends SettingKey>(k: K, json: string): Settings[K] {
  try {
    const v = JSON.parse(json) as unknown;
    const d = SETTING_DEFAULTS[k];
    // A value of the wrong JSON type (e.g. from an older build) falls back to the default.
    if (d !== null && v !== null && typeof v !== typeof d) return d;
    return v as Settings[K];
  } catch {
    return SETTING_DEFAULTS[k];
  }
}

export function createSettingsRepository(db: Db): SettingsRepository {
  return {
    async get(k) {
      const row = await db.first<{ value_json: string }>('SELECT value_json FROM settings WHERE key = ?', [k]);
      return row ? parse(k, row.value_json) : SETTING_DEFAULTS[k];
    },
    async set(k, v) {
      await db.run(
        'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
        [k, JSON.stringify(v), nowIso()],
      );
    },
    async getAll() {
      const rows = await db.all<{ key: string; value_json: string }>('SELECT key, value_json FROM settings');
      const out: Settings = { ...SETTING_DEFAULTS };
      for (const r of rows) {
        if ((SETTING_KEYS as string[]).includes(r.key)) {
          const k = r.key as SettingKey;
          (out as unknown as Record<string, unknown>)[k] = parse(k, r.value_json);
        }
      }
      return out;
    },
  };
}
