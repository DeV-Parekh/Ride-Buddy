import type { VoiceMode, VoiceSettings } from '@ride-engine';

import type { Db } from '@/data/db';
import type { FeatureFlagService } from '@/data/flags';
import type { RideEngineApi } from '@/engine/types';
import type { Units } from '@/format/units';
import { drillVoiceApi } from '@/features/drills/drillStore';

/**
 * Break reminder and voice prompts (feature A6, docs/research/app.md §17): the rider's own choices (stored in
 * `app_meta` key `voice_prefs`), combined with the flags `break_reminder` / `voice_prompts` into the settings the
 * engine acts on. The engine keeps its copy in `engine/voice-settings.json` and re-reads it every 30 s mid-ride.
 */
export interface VoicePrefs {
  breakReminder: boolean;
  breakIntervalMin: number;
  voice: boolean;
  voiceMode: VoiceMode;
  summaryEveryMin: 0 | 15 | 30 | 60;
}

export const DEFAULT_VOICE_PREFS: VoicePrefs = { breakReminder: true, breakIntervalMin: 120, voice: true, voiceMode: 'SPEECH', summaryEveryMin: 0 };
export const BREAK_INTERVALS = [60, 90, 120, 150, 180] as const;
export const SUMMARY_CHOICES = [0, 15, 30, 60] as const;
const KEY = 'voice_prefs';

/** Lenient: an unknown or damaged value falls back field by field to the defaults. */
export function parseVoicePrefs(json: string | null): VoicePrefs {
  if (!json) return { ...DEFAULT_VOICE_PREFS };
  let o: Partial<VoicePrefs>;
  try {
    o = JSON.parse(json) as Partial<VoicePrefs>;
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
  const d = DEFAULT_VOICE_PREFS;
  return {
    breakReminder: typeof o.breakReminder === 'boolean' ? o.breakReminder : d.breakReminder,
    breakIntervalMin: typeof o.breakIntervalMin === 'number' && o.breakIntervalMin >= 60 && o.breakIntervalMin <= 180 ? Math.round(o.breakIntervalMin) : d.breakIntervalMin,
    voice: typeof o.voice === 'boolean' ? o.voice : d.voice,
    voiceMode: o.voiceMode === 'SOUND_ONLY' ? 'SOUND_ONLY' : 'SPEECH',
    summaryEveryMin: (SUMMARY_CHOICES as readonly number[]).includes(o.summaryEveryMin as number) ? (o.summaryEveryMin as VoicePrefs['summaryEveryMin']) : d.summaryEveryMin,
  };
}

export async function loadVoicePrefs(db: Db): Promise<VoicePrefs> {
  const row = await db.first<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', [KEY]);
  return parseVoicePrefs(row?.value ?? null);
}

export async function saveVoicePrefs(db: Db, p: VoicePrefs): Promise<void> {
  await db.run('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [KEY, JSON.stringify(p)]);
}

/** What the engine does: a flag that is off wins over the rider's switch. */
export function effectiveVoiceSettings(p: VoicePrefs, flags: Pick<FeatureFlagService, 'isOn'>, units: Units): VoiceSettings {
  const voiceOn = flags.isOn('voice_prompts') && p.voice;
  return {
    breakReminderEnabled: flags.isOn('break_reminder') && p.breakReminder,
    breakIntervalMin: p.breakIntervalMin,
    voiceEnabled: voiceOn,
    voiceMode: p.voiceMode,
    summaryEveryMin: voiceOn ? p.summaryEveryMin : 0,
    units,
  };
}

/** Pushes the effective settings to the engine; resolves false (and never throws) when the engine cannot take them. */
export async function syncVoiceSettings(deps: { db: Db; flags: Pick<FeatureFlagService, 'isOn'>; engine: () => RideEngineApi; units: Units }): Promise<boolean> {
  try {
    const prefs = await loadVoicePrefs(deps.db);
    await drillVoiceApi(deps.engine()).setVoiceSettings(effectiveVoiceSettings(prefs, deps.flags, deps.units));
    return true;
  } catch {
    return false;
  }
}

export function intervalLabel(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
