/**
 * Bike Health data on this phone (flag `obd_bike_health`; docs/research/app.md §16.5). No new table: per-ride OBD
 * figures already live in each ride's summary (`RideSummary.obd`: signals recorded, coolant max, battery min, codes
 * seen; CONTRACTS §5.1), and the small extras (manual fault-code reads, learned gear ratios) live in `app_meta`, so
 * "Export my data" includes them and "Delete all data" removes them.
 */
import type { Db } from '@/data/db';
import type { MetaRepository } from '@/data/repositories/metaRepository';

import type { LearnedGears } from './gear';

export interface RideObdPoint {
  rideId: string;
  startedAt: string;
  coolantMaxC: number | null;
  batteryMinV: number | null;
  dtcsSeen: string[];
  signalsRecorded: string[];
}

interface Row {
  id: string;
  started_at: string | null;
  obd: string | null;
}

/** Rides of [bikeId] (null = rides without a bike) that recorded OBD data, newest first. */
export async function loadObdTrend(db: Db, bikeId: string | null, limit = 50): Promise<RideObdPoint[]> {
  const rows = await db.all<Row>(
    `SELECT id, started_at, json_extract(summary, '$.obd') AS obd FROM rides
     WHERE deleted_at IS NULL AND is_self_test = 0 AND ${bikeId === null ? 'bike_id IS NULL' : 'bike_id = ?'}
       AND json_type(summary, '$.obd') = 'object'
     ORDER BY started_at DESC LIMIT ?`,
    bikeId === null ? [limit] : [bikeId, limit],
  );
  const out: RideObdPoint[] = [];
  for (const r of rows) {
    try {
      const o = JSON.parse(r.obd ?? 'null') as Partial<{ coolantMaxC: number | null; batteryMinV: number | null; dtcsSeen: string[]; signalsRecorded: string[] }> | null;
      if (!o) continue;
      out.push({
        rideId: r.id,
        startedAt: r.started_at ?? '',
        coolantMaxC: typeof o.coolantMaxC === 'number' && Number.isFinite(o.coolantMaxC) ? o.coolantMaxC : null,
        batteryMinV: typeof o.batteryMinV === 'number' && Number.isFinite(o.batteryMinV) ? o.batteryMinV : null,
        dtcsSeen: Array.isArray(o.dtcsSeen) ? o.dtcsSeen.filter((c) => typeof c === 'string') : [],
        signalsRecorded: Array.isArray(o.signalsRecorded) ? o.signalsRecorded.filter((c) => typeof c === 'string') : [],
      });
    } catch {
      // a malformed summary is skipped, never shown as zero
    }
  }
  return out;
}

export interface TrendNote {
  tone: 'ok' | 'warn' | 'info';
  text: string;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/**
 * Simple, conservative notes against the bike's own history only (no fleet norms: ECU sensors differ by bike). Needs
 * ≥ 5 earlier rides with the value; otherwise it says it is still learning.
 */
export function trendNotes(points: readonly RideObdPoint[]): TrendNote[] {
  const notes: TrendNote[] = [];
  const [latest, ...earlier] = points;
  if (!latest) return [{ tone: 'info', text: 'No ride with engine data yet. Connect the adapter before a ride.' }];
  const coolant = earlier.map((p) => p.coolantMaxC).filter((x): x is number => x !== null);
  if (latest.coolantMaxC !== null) {
    const m = median(coolant);
    if (m === null || coolant.length < 5) notes.push({ tone: 'info', text: `Learning your bike’s usual coolant temperature (${coolant.length} of 5 earlier rides).` });
    else if (latest.coolantMaxC >= m + 8) notes.push({ tone: 'warn', text: `Last ride’s highest coolant temperature (${Math.round(latest.coolantMaxC)} °C) was ${Math.round(latest.coolantMaxC - m)} °C above your usual ${Math.round(m)} °C. Heat, traffic or low coolant can cause this; check the level when the engine is cold.` });
    else notes.push({ tone: 'ok', text: `Coolant temperature was within your usual range (usual highest ${Math.round(m)} °C).` });
  }
  if (latest.batteryMinV !== null) {
    if (latest.batteryMinV < 11.8) notes.push({ tone: 'warn', text: `The ECU saw the voltage drop to ${latest.batteryMinV.toFixed(1)} V during the last ride. A healthy 12 V system with the engine running stays above ≈ 13 V; below ≈ 12 V the battery or charging may need a check.` });
    else notes.push({ tone: 'ok', text: `Lowest ECU voltage last ride: ${latest.batteryMinV.toFixed(1)} V.` });
  }
  const codes = new Set(points.slice(0, 10).flatMap((p) => p.dtcsSeen));
  if (codes.size > 0) notes.push({ tone: 'warn', text: `Fault codes seen in your recent rides: ${[...codes].join(', ')}.` });
  return notes;
}

// ------------------------------------------------------------------------------------------- app_meta records

export interface DtcRead {
  atIso: string;
  stored: string[];
  pending: string[];
}

const key = (prefix: string, bikeId: string | null) => `${prefix}:${bikeId ?? 'none'}`;
const MAX_READS = 30;

export async function loadDtcReads(meta: MetaRepository, bikeId: string | null): Promise<DtcRead[]> {
  try {
    const v = JSON.parse((await meta.get(key('obd_dtc_reads', bikeId))) ?? '[]') as unknown;
    return Array.isArray(v)
      ? (v as unknown[]).filter(
          (r): r is DtcRead => typeof r === 'object' && r !== null && typeof (r as DtcRead).atIso === 'string' && Array.isArray((r as DtcRead).stored) && Array.isArray((r as DtcRead).pending),
        )
      : [];
  } catch {
    return [];
  }
}

export async function addDtcRead(meta: MetaRepository, bikeId: string | null, read: DtcRead): Promise<DtcRead[]> {
  const next = [read, ...(await loadDtcReads(meta, bikeId))].slice(0, MAX_READS);
  await meta.set(key('obd_dtc_reads', bikeId), JSON.stringify(next));
  return next;
}

export async function loadGears(meta: MetaRepository, bikeId: string | null): Promise<LearnedGears | null> {
  try {
    const v = JSON.parse((await meta.get(key('obd_gears', bikeId))) ?? 'null') as LearnedGears | null;
    return v && Array.isArray(v.ratios) && v.ratios.every((r) => typeof r === 'number' && r > 0) ? v : null;
  } catch {
    return null;
  }
}

export async function saveGears(meta: MetaRepository, bikeId: string | null, g: LearnedGears): Promise<void> {
  await meta.set(key('obd_gears', bikeId), JSON.stringify(g));
}

/** ObdSignal ids (CONTRACTS §6.4) → label, for "supported by this bike". */
export const OBD_SIGNAL_LABELS: Record<number, string> = {
  1: 'Engine speed (RPM)',
  2: 'Coolant temperature',
  3: 'Intake air temperature',
  4: 'Throttle position',
  5: 'Engine load',
  6: 'Intake pressure (MAP)',
  7: 'Air flow (MAF)',
  8: 'Oxygen sensor voltage',
  9: 'Short-term fuel trim',
  10: 'Long-term fuel trim',
  11: 'ECU voltage',
  12: 'Vehicle speed',
  13: 'Check-engine light',
  14: 'Fault code count',
  15: 'Ignition timing',
  16: 'Time since engine start',
};
