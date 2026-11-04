import type { BrakingDrillOptions, BrakingDrillResult, DrillVoiceEngineApi, VoiceSettings } from '@ride-engine';

import type { Db } from '@/data/db';
import { newId } from '@/data/ids';
import type { RideEngineApi } from '@/engine/types';

import type { StoredDrillSession } from './drillLogic';

/**
 * Drill sessions live in `app_meta` (keys `drill_session:<id>`), so the data export and "Delete all data" include them
 * with no schema change (docs/research/app.md §16). The underlying recording is a self-check ride (`is_self_test`),
 * kept out of the ride history, the style profiles and same-road comparisons.
 */
const SESSION_PREFIX = 'drill_session:';
const PENDING_KEY = 'drill_pending';

export interface PendingDrill {
  rideId: string;
  bikeId: string | null;
  targetKmh: number;
  options: BrakingDrillOptions;
  startedAt: string;
}

export interface DrillStore {
  list(): Promise<StoredDrillSession[]>;
  get(id: string): Promise<StoredDrillSession | null>;
  save(input: Omit<StoredDrillSession, 'id' | 'createdAt'> & { createdAt?: string }): Promise<StoredDrillSession>;
  remove(id: string): Promise<void>;
  getPending(): Promise<PendingDrill | null>;
  setPending(p: PendingDrill): Promise<void>;
  clearPending(): Promise<void>;
}

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

export function createDrillStore(db: Db): DrillStore {
  const set = (key: string, value: string) =>
    db.run('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
  return {
    async list() {
      const rows = await db.all<{ value: string }>("SELECT value FROM app_meta WHERE key LIKE 'drill_session:%'");
      return rows
        .map((r) => parseJson(r.value) as StoredDrillSession | null)
        .filter((s): s is StoredDrillSession => s !== null && typeof s.id === 'string' && Array.isArray((s.result as Partial<BrakingDrillResult> | undefined)?.reps))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },
    async get(id) {
      const row = await db.first<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', [SESSION_PREFIX + id]);
      return row ? (parseJson(row.value) as StoredDrillSession | null) : null;
    },
    async save(input) {
      const s: StoredDrillSession = { ...input, id: newId(), createdAt: input.createdAt ?? new Date().toISOString() };
      await set(SESSION_PREFIX + s.id, JSON.stringify(s));
      return s;
    },
    async remove(id) {
      await db.run('DELETE FROM app_meta WHERE key = ?', [SESSION_PREFIX + id]);
    },
    async getPending() {
      const row = await db.first<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', [PENDING_KEY]);
      return row ? (parseJson(row.value) as PendingDrill | null) : null;
    },
    async setPending(p) {
      await set(PENDING_KEY, JSON.stringify(p));
    },
    async clearPending() {
      await db.run('DELETE FROM app_meta WHERE key = ?', [PENDING_KEY]);
    },
  };
}

class UnavailableError extends Error {
  readonly code = 'UNSUPPORTED_PLATFORM';
  constructor() {
    super('This build of the ride engine has no braking drills or voice prompts');
  }
}

/**
 * The A5/A6 engine calls (modules/ride-engine `DrillVoice.types.ts`). The app's own `RideEngineApi` mirror does not
 * list them, so they are read structurally; an engine without them rejects `UNSUPPORTED_PLATFORM`.
 */
export function drillVoiceApi(engine: RideEngineApi): DrillVoiceEngineApi {
  const e = engine as unknown as Partial<DrillVoiceEngineApi>;
  const missing = () => Promise.reject(new UnavailableError());
  return {
    analyzeBrakingDrill: (rideId: string, options: BrakingDrillOptions): Promise<BrakingDrillResult> =>
      e.analyzeBrakingDrill ? e.analyzeBrakingDrill(rideId, options) : missing(),
    setVoiceSettings: (s: VoiceSettings) => (e.setVoiceSettings ? e.setVoiceSettings(s) : missing()),
    getVoiceSettings: () => (e.getVoiceSettings ? e.getVoiceSettings() : missing()),
    testVoicePrompt: (s: VoiceSettings) => (e.testVoicePrompt ? e.testVoicePrompt(s) : missing()),
  };
}
