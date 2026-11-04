import type { Confidence, Corner, CornerTrace, MeasuredValue, Placement, RideResult, RideSummary, RouteGeoJson, StoredRideExtras } from '@/engine/types';
import { minConfidence } from '@/format/confidence';
import { localParts } from '@/format/time';

import type { Db } from '../db';
import { bool, nowIso } from '../db';
import { newId } from '../ids';

export interface RideRecord {
  id: string;
  title: string | null;
  bikeId: string | null;
  isSelfTest: boolean;
  rawState: 'ON_DEVICE' | 'DELETED';
  createdAt: string;
  summary: RideSummary;
  /** Without the corner traces (they live in `ride_corner_traces`, read by the replay only). */
  extras: StoredRideExtras | null;
  routeGeoJson: RouteGeoJson | null;
}

/**
 * Trace retention (migration 3). Traces are the only large local analysis (≈ 2.4 KB per corner, ≤ 1.5 MB per ride,
 * CONTRACTS §5.5). The newest `TRACE_KEEP_RIDES` rides by start time keep them, and the kept total never exceeds
 * `TRACE_KEEP_BYTES` (newest first). The ride just saved or re-analysed always keeps its traces. A pruned trace keeps
 * its row with `trace = NULL`, so the replay can say it is no longer kept (re-analyse brings it back).
 */
export const TRACE_KEEP_RIDES = 50;
export const TRACE_KEEP_BYTES = 32_000_000;

/** One corner's trace as the replay reads it. */
export type CornerTraceLookup =
  | { status: 'ok'; trace: CornerTrace }
  | { status: 'pruned' }
  /** No trace stored: older core, the trace budget ran out (`extras.cornerTracesTruncated`) or the analysis failed. */
  | { status: 'missing' };

export interface CornerTraceSet {
  traces: CornerTrace[];
  prunedCornerIndexes: number[];
}

/** Inputs for `compareSameRoad` (CONTRACTS §5.6), built in SQL from the stored JSON columns without parsing them. */
export interface SameRoadInputs {
  current: string;
  /** Earlier own rides whose route bbox overlaps this one, newest first, at most 50; self-checks excluded. */
  previous: string[];
}

export interface RideListItem {
  id: string;
  title: string | null;
  bikeId: string | null;
  isSelfTest: boolean;
  startedAt: string;
  endedAt: string;
  timezone: string;
  distanceM: MeasuredValue;
  movingTimeS: number;
  elapsedS: number;
  cornerCount: number;
  overallConfidence: Confidence;
  placement: Placement;
  serviceRestarts: number;
  /** Encoded route polyline (precision 5) for the thumbnail, or null without GNSS. */
  polyline: string | null;
}

export interface RideListQuery {
  limit: number;
  /** Keyset cursor from `nextCursor` of the previous page. */
  before?: string | undefined;
  bikeId?: string | undefined;
  includeSelfTests?: boolean | undefined;
}

export interface RidePage {
  items: RideListItem[];
  nextCursor: string | null;
}

export interface RangeQuery {
  from?: string | undefined;
  to?: string | undefined;
  bikeId?: string | undefined;
}

/** Totals over own rides, following `get_personal_stats` (CONTRACTS §10 v1.4). No speed aggregates by design. */
export interface PersonalStats {
  rideCount: number;
  movingTimeS: number;
  elapsedS: number;
  cornerCount: number;
  distanceM: MeasuredValue;
  ridesWithUnknownDistance: number;
  elevationGainM: MeasuredValue;
  ridesWithUnknownElevationGain: number;
  /** Max lean of the record ride (medium+ confidence only), as that ride's own MeasuredValue. */
  maxLeanLeftRad: MeasuredValue;
  maxLeanRightRad: MeasuredValue;
  leanRecordRideIds: { left: string | null; right: string | null };
  /**
   * The record rides' bike lean (CONTRACTS §3.3 v1.8), null for rides from older cores. Records are ranked by
   * effective lean, which every ride has and which does not depend on the bike's tyres, so they stay comparable.
   */
  recordBikeLean: { left: MeasuredValue; right: MeasuredValue };
  leanRecordBasisRideCount: number;
  /** The ride with the longest moving time. */
  longestRide: { rideId: string; movingTimeS: number; distanceM: MeasuredValue } | null;
  /** The ride with the longest distance among rides whose distance is at least medium confidence. */
  longestByDistance: { rideId: string; distanceM: MeasuredValue } | null;
}

export interface TrendBucket {
  /** Local start date of the bucket (YYYY-MM-DD; Monday for weeks, 1st for months). */
  start: string;
  rideCount: number;
  distanceM: MeasuredValue;
  /** Rides in the bucket whose distance is unknown (no GPS); they are not in `distanceM`. */
  ridesWithUnknownDistance: number;
  movingTimeS: number;
  cornerCount: number;
}

export interface RideRepository {
  /**
   * Upserts a ride's result. An existing ride keeps its bike unless `replaceBike` is set (changing a ride's bike: the
   * new bike id and the result re-analysed with its geometry land in one transaction, so a failure leaves neither).
   */
  saveRideResult(r: RideResult, meta: { bikeId: string | null; isSelfTest: boolean; replaceBike?: boolean }): Promise<void>;
  getRide(id: string): Promise<RideRecord | null>;
  listRides(q: RideListQuery): Promise<RidePage>;
  getCorners(id: string): Promise<Corner[]>;
  /** All stored traces of a ride (replay/export tools only; never on the summary path). */
  getCornerTraces(id: string): Promise<CornerTraceSet>;
  /** One corner's trace, for the replay view. */
  getCornerTrace(id: string, cornerIndex: number): Promise<CornerTraceLookup>;
  /** Prunes traces beyond the retention rule; `keepRideId` always keeps its traces. Returns the rides pruned. */
  pruneCornerTraces(keepRideId: string | null): Promise<number>;
  /** null when the ride is unknown, a self-check, or has no route. */
  getSameRoadInputs(id: string, max?: number): Promise<SameRoadInputs | null>;
  setTitle(id: string, title: string | null): Promise<void>;
  setBike(id: string, bikeId: string | null): Promise<void>;
  setRawState(id: string, state: 'ON_DEVICE' | 'DELETED'): Promise<void>;
  deleteRide(id: string): Promise<void>;
  listAllIds(): Promise<string[]>;
  getPersonalStats(range: RangeQuery): Promise<PersonalStats>;
  getTrends(range: { from: string; to: string; bikeId?: string | undefined }, bucket: 'week' | 'month'): Promise<TrendBucket[]>;
}

interface RideRow {
  id: string;
  title: string | null;
  bike_id: string | null;
  is_self_test: number;
  raw_state: 'ON_DEVICE' | 'DELETED';
  created_at: string;
  summary: string;
  extras: string | null;
  route_geojson: string | null;
}

interface ListRow {
  id: string;
  title: string | null;
  bike_id: string | null;
  is_self_test: number;
  started_at: string;
  ended_at: string;
  timezone: string;
  distance_m: number | null;
  distance_conf: Confidence | null;
  distance_sd: number | null;
  moving_time_s: number;
  elapsed_s: number;
  corner_count: number;
  overall_confidence: Confidence;
  placement: Placement;
  service_restarts: number | null;
  polyline: string | null;
}

interface StatsRow {
  id: string;
  started_at: string;
  timezone: string;
  moving_time_s: number;
  elapsed_s: number;
  corner_count: number;
  distance_m: number | null;
  distance_conf: Confidence | null;
  distance_sd: number | null;
  gain_m: number | null;
  gain_conf: Confidence | null;
  gain_sd: number | null;
  left_v: number | null;
  left_conf: Confidence | null;
  left_sd: number | null;
  right_v: number | null;
  right_conf: Confidence | null;
  right_sd: number | null;
  bleft_v: number | null;
  bleft_conf: Confidence | null;
  bleft_sd: number | null;
  bright_v: number | null;
  bright_conf: Confidence | null;
  bright_sd: number | null;
}

const ZERO: MeasuredValue = { value: 0, confidence: 'high', sd: 0 };

/**
 * Σ of known values, minimum confidence, Σ sd (CONTRACTS v1.4 rule). `{0, high, 0}` only when there are no values at
 * all (no rides); when rides exist but none has a known value the total is unknown (`null`), never a confident 0.
 */
export function sumMeasured(values: readonly MeasuredValue[]): { total: MeasuredValue; unknown: number } {
  let sum = 0;
  let sd = 0;
  let sdKnown = true;
  let unknown = 0;
  const confs: Confidence[] = [];
  for (const v of values) {
    if (v.value == null || v.confidence == null) {
      unknown++;
      continue;
    }
    sum += v.value;
    confs.push(v.confidence);
    if (v.sd == null) sdKnown = false;
    else sd += v.sd;
  }
  if (confs.length === 0) return { total: unknown > 0 ? { value: null, confidence: null, sd: null } : { ...ZERO }, unknown };
  return { total: { value: sum, confidence: minConfidence(confs), sd: sdKnown ? sd : null }, unknown };
}

const atLeastMedium = (c: Confidence | null) => c === 'medium' || c === 'high';

function encodeCursor(startedAt: string, id: string): string {
  return `${startedAt}|${id}`;
}

function decodeCursor(c: string): { startedAt: string; id: string } | null {
  const i = c.lastIndexOf('|');
  if (i <= 0) return null;
  return { startedAt: c.slice(0, i), id: c.slice(i + 1) };
}

function rangeWhere(range: RangeQuery): { sql: string; params: (string | number)[] } {
  const parts = ['deleted_at IS NULL', 'is_self_test = 0'];
  const params: (string | number)[] = [];
  if (range.from) {
    parts.push('started_at >= ?');
    params.push(range.from);
  }
  if (range.to) {
    parts.push('started_at < ?');
    params.push(range.to);
  }
  if (range.bikeId) {
    parts.push('bike_id = ?');
    params.push(range.bikeId);
  }
  return { sql: parts.join(' AND '), params };
}

const STATS_COLUMNS = `id, started_at, timezone, moving_time_s, elapsed_s, corner_count,
  distance_m, json_extract(summary,'$.distanceM.confidence') AS distance_conf, json_extract(summary,'$.distanceM.sd') AS distance_sd,
  elevation_gain_m AS gain_m, json_extract(summary,'$.elevation.gainM.confidence') AS gain_conf, json_extract(summary,'$.elevation.gainM.sd') AS gain_sd,
  max_lean_left_rad AS left_v, json_extract(summary,'$.lean.maxLeftRad.confidence') AS left_conf, json_extract(summary,'$.lean.maxLeftRad.sd') AS left_sd,
  max_lean_right_rad AS right_v, json_extract(summary,'$.lean.maxRightRad.confidence') AS right_conf, json_extract(summary,'$.lean.maxRightRad.sd') AS right_sd,
  json_extract(summary,'$.lean.bike.maxLeftRad.value') AS bleft_v, json_extract(summary,'$.lean.bike.maxLeftRad.confidence') AS bleft_conf, json_extract(summary,'$.lean.bike.maxLeftRad.sd') AS bleft_sd,
  json_extract(summary,'$.lean.bike.maxRightRad.value') AS bright_v, json_extract(summary,'$.lean.bike.maxRightRad.confidence') AS bright_conf, json_extract(summary,'$.lean.bike.maxRightRad.sd') AS bright_sd`;

const mv = (value: number | null, confidence: Confidence | null, sd: number | null): MeasuredValue =>
  value == null || confidence == null ? { value: null, confidence: null, sd: null } : { value, confidence, sd };

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local bucket start (YYYY-MM-DD) of an instant in its ride timezone. */
export function bucketStart(iso: string, timeZone: string | null, bucket: 'week' | 'month'): string | null {
  const p = localParts(iso, timeZone);
  if (!p) return null;
  if (bucket === 'month') return `${p.year}-${pad(p.month)}-01`;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const mondayOffset = (p.weekday + 6) % 7;
  d.setUTCDate(d.getUTCDate() - mondayOffset);
  return d.toISOString().slice(0, 10);
}

function nextBucket(start: string, bucket: 'week' | 'month'): string {
  const d = new Date(`${start}T00:00:00Z`);
  if (bucket === 'week') d.setUTCDate(d.getUTCDate() + 7);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

/** `compareSameRoad` keeps the newest 50 previous rides (CONTRACTS §5.6). */
export const SAME_ROAD_MAX_PREVIOUS = 50;
const SAME_ROAD_BBOX_MARGIN_M = 60;
/** `{"summary":…,"corners":[…]}` from the stored JSON text, concatenated by SQLite (no JSON parse in JS). */
const SAME_ROAD_INPUT_SQL = `'{"summary":' || r.summary || ',"corners":' || COALESCE(c.corners, '[]') || '}'`;

/** `rides.extras` without the traces; older results without the v1.9 keys pass through unchanged. */
function storedExtras<T extends { cornerTraces?: unknown }>(e: T): Omit<T, 'cornerTraces'> {
  const { cornerTraces: _omit, ...rest } = e;
  return rest;
}

const TRACE_ROWS_PER_INSERT = 100;

async function insertTraces(t: Db, rideId: string, traces: readonly CornerTrace[], now: string): Promise<void> {
  const seen = new Set<number>();
  const rows: (string | number | null)[][] = [];
  for (const tr of traces) {
    if (seen.has(tr.cornerIndex)) continue; // one trace per corner; core never repeats one
    seen.add(tr.cornerIndex);
    const json = JSON.stringify(tr);
    rows.push([rideId, tr.cornerIndex, json, tr.confidence.length, json.length, now]);
  }
  for (let i = 0; i < rows.length; i += TRACE_ROWS_PER_INSERT) {
    const batch = rows.slice(i, i + TRACE_ROWS_PER_INSERT);
    await t.run(
      `INSERT INTO ride_corner_traces (ride_id, corner_index, schema_version, trace, sample_count, bytes, pruned_at, created_at) VALUES ${batch.map(() => '(?, ?, 1, ?, ?, ?, NULL, ?)').join(', ')}`,
      batch.flat(),
    );
  }
}

/** The retention rule (see `TRACE_KEEP_RIDES`). Returns the number of rides whose traces were pruned. */
async function pruneTraces(t: Db, keepRideId: string | null, now: string, limits: TraceLimits): Promise<number> {
  const victims = await t.all<{ ride_id: string }>(
    `WITH per_ride AS (
       SELECT tr.ride_id, SUM(tr.bytes) AS bytes, r.started_at
       FROM ride_corner_traces tr JOIN rides r ON r.id = tr.ride_id
       WHERE tr.trace IS NOT NULL GROUP BY tr.ride_id),
     ranked AS (
       SELECT ride_id,
         ROW_NUMBER() OVER (ORDER BY started_at DESC, ride_id DESC) AS n,
         SUM(bytes) OVER (ORDER BY started_at DESC, ride_id DESC ROWS UNBOUNDED PRECEDING) AS cum
       FROM per_ride)
     SELECT ride_id FROM ranked WHERE (n > ? OR cum > ?) AND ride_id IS NOT ?`,
    [limits.keepRides, limits.keepBytes, keepRideId],
  );
  for (const v of victims) {
    await t.run('UPDATE ride_corner_traces SET trace = NULL, pruned_at = ? WHERE ride_id = ? AND trace IS NOT NULL', [now, v.ride_id]);
  }
  return victims.length;
}

export interface TraceLimits {
  keepRides: number;
  keepBytes: number;
}

export function createRideRepository(db: Db, opts: { traceLimits?: TraceLimits } = {}): RideRepository {
  const limits = opts.traceLimits ?? { keepRides: TRACE_KEEP_RIDES, keepBytes: TRACE_KEEP_BYTES };
  const repo: RideRepository = {
    async saveRideResult(r, meta) {
      const s = r.summary;
      if (s.rideId !== r.style.rideId && r.style.rideId !== null) throw new Error('style profile belongs to another ride');
      const now = nowIso();
      await db.tx(async (t) => {
        const bikeOk = meta.bikeId ? await t.first<{ id: string }>('SELECT id FROM bikes WHERE id = ?', [meta.bikeId]) : null;
        const bikeId = bikeOk ? meta.bikeId : null;
        await t.run(
          `INSERT INTO rides (id, bike_id, group_ride_id, summary, route_geojson, extras, is_self_test, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, route_geojson = excluded.route_geojson, extras = excluded.extras,
             bike_id = CASE WHEN ? = 1 THEN excluded.bike_id ELSE COALESCE(rides.bike_id, excluded.bike_id) END, updated_at = excluded.updated_at,
             sync_state = CASE WHEN rides.sync_state = 'SYNCED' THEN 'PENDING' ELSE rides.sync_state END`,
          [s.rideId, bikeId, s.groupRideId, JSON.stringify(s), r.routeGeoJson ? JSON.stringify(r.routeGeoJson) : null, JSON.stringify(storedExtras(r.extras)), bool(meta.isSelfTest), now, now, bool(meta.replaceBike === true)],
        );
        // Same transaction: a re-analysis replaces every trace of the ride, and a failed save leaves none behind.
        await t.run('DELETE FROM ride_corner_traces WHERE ride_id = ?', [s.rideId]);
        // Results from engines before v1.9 (tests, an old outbox) have no traces at all.
        await insertTraces(t, s.rideId, (r.extras as Partial<typeof r.extras>).cornerTraces ?? [], now);
        await pruneTraces(t, s.rideId, now, limits);
        await t.run(
          `INSERT INTO ride_corners (ride_id, schema_version, corners, corner_count) VALUES (?, 1, ?, ?)
           ON CONFLICT(ride_id) DO UPDATE SET corners = excluded.corners, corner_count = excluded.corner_count, schema_version = excluded.schema_version`,
          [s.rideId, JSON.stringify(r.corners), r.corners.length],
        );
        await t.run("DELETE FROM riding_style_profiles WHERE ride_id = ? AND scope = 'RIDE'", [s.rideId]);
        await t.run(
          "INSERT INTO riding_style_profiles (id, scope, ride_id, computed_at, core_version, profile) VALUES (?, 'RIDE', ?, ?, ?, ?)",
          [newId(), s.rideId, r.style.computedAt, r.style.coreVersion, JSON.stringify(r.style)],
        );
      });
    },

    async getRide(id) {
      const row = await db.first<RideRow>(
        'SELECT id, title, bike_id, is_self_test, raw_state, created_at, summary, extras, route_geojson FROM rides WHERE id = ? AND deleted_at IS NULL',
        [id],
      );
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        bikeId: row.bike_id,
        isSelfTest: row.is_self_test === 1,
        rawState: row.raw_state,
        createdAt: row.created_at,
        summary: JSON.parse(row.summary) as RideSummary,
        extras: row.extras ? storedExtras(JSON.parse(row.extras) as StoredRideExtras & { cornerTraces?: unknown }) : null,
        routeGeoJson: row.route_geojson ? (JSON.parse(row.route_geojson) as RouteGeoJson) : null,
      };
    },

    async listRides(q) {
      const where = ['deleted_at IS NULL'];
      const params: (string | number)[] = [];
      if (q.includeSelfTests !== true) where.push('is_self_test = 0');
      if (q.bikeId) {
        where.push('bike_id = ?');
        params.push(q.bikeId);
      }
      const cursor = q.before ? decodeCursor(q.before) : null;
      if (cursor) {
        where.push('(started_at < ? OR (started_at = ? AND id < ?))');
        params.push(cursor.startedAt, cursor.startedAt, cursor.id);
      }
      const limit = Math.max(1, Math.min(200, Math.trunc(q.limit)));
      const rows = await db.all<ListRow>(
        `SELECT id, title, bike_id, is_self_test, started_at, ended_at, timezone, distance_m,
           json_extract(summary,'$.distanceM.confidence') AS distance_conf, json_extract(summary,'$.distanceM.sd') AS distance_sd,
           moving_time_s, elapsed_s, corner_count, overall_confidence, placement,
           json_extract(summary,'$.dataQuality.serviceRestarts') AS service_restarts,
           json_extract(summary,'$.route.polyline') AS polyline
         FROM rides WHERE ${where.join(' AND ')} ORDER BY started_at DESC, id DESC LIMIT ?`,
        [...params, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          title: r.title,
          bikeId: r.bike_id,
          isSelfTest: r.is_self_test === 1,
          startedAt: r.started_at,
          endedAt: r.ended_at,
          timezone: r.timezone,
          distanceM: mv(r.distance_m, r.distance_conf, r.distance_sd),
          movingTimeS: r.moving_time_s,
          elapsedS: r.elapsed_s,
          cornerCount: r.corner_count,
          overallConfidence: r.overall_confidence,
          placement: r.placement,
          serviceRestarts: r.service_restarts ?? 0,
          polyline: r.polyline,
        })),
        nextCursor: rows.length > limit && last ? encodeCursor(last.started_at, last.id) : null,
      };
    },

    async getCorners(id) {
      const row = await db.first<{ corners: string }>('SELECT corners FROM ride_corners WHERE ride_id = ?', [id]);
      return row ? (JSON.parse(row.corners) as Corner[]) : [];
    },

    async getCornerTraces(id) {
      const rows = await db.all<{ corner_index: number; trace: string | null }>(
        'SELECT corner_index, trace FROM ride_corner_traces WHERE ride_id = ? ORDER BY corner_index',
        [id],
      );
      const traces: CornerTrace[] = [];
      const pruned: number[] = [];
      for (const row of rows) {
        if (row.trace === null) pruned.push(row.corner_index);
        else traces.push(JSON.parse(row.trace) as CornerTrace);
      }
      return { traces, prunedCornerIndexes: pruned };
    },

    async getCornerTrace(id, cornerIndex) {
      const row = await db.first<{ trace: string | null }>('SELECT trace FROM ride_corner_traces WHERE ride_id = ? AND corner_index = ?', [id, cornerIndex]);
      if (!row) return { status: 'missing' };
      if (row.trace === null) return { status: 'pruned' };
      return { status: 'ok', trace: JSON.parse(row.trace) as CornerTrace };
    },

    pruneCornerTraces(keepRideId) {
      return db.tx((t) => pruneTraces(t, keepRideId, nowIso(), limits));
    },

    async getSameRoadInputs(id, max = SAME_ROAD_MAX_PREVIOUS) {
      const cur = await db.first<{ input: string; started_at: string; is_self_test: number; min_lat: number | null; max_lat: number | null; min_lon: number | null; max_lon: number | null }>(
        `SELECT ${SAME_ROAD_INPUT_SQL} AS input, r.started_at, r.is_self_test,
           json_extract(r.summary,'$.route.bbox.minLat') AS min_lat, json_extract(r.summary,'$.route.bbox.maxLat') AS max_lat,
           json_extract(r.summary,'$.route.bbox.minLon') AS min_lon, json_extract(r.summary,'$.route.bbox.maxLon') AS max_lon
         FROM rides r LEFT JOIN ride_corners c ON c.ride_id = r.id WHERE r.id = ? AND r.deleted_at IS NULL`,
        [id],
      );
      if (!cur || cur.is_self_test === 1 || cur.min_lat == null || cur.max_lat == null || cur.min_lon == null || cur.max_lon == null) return null;
      // Road matching pairs points within 30 m (CONTRACTS §5.6), so a bbox grown by ~60 m loses no candidate.
      const dLat = SAME_ROAD_BBOX_MARGIN_M / 111_320;
      const dLon = dLat / Math.max(0.1, Math.cos((((cur.min_lat + cur.max_lat) / 2) * Math.PI) / 180));
      const limit = Math.max(1, Math.min(SAME_ROAD_MAX_PREVIOUS, Math.trunc(max)));
      const rows = await db.all<{ input: string }>(
        `SELECT ${SAME_ROAD_INPUT_SQL} AS input FROM rides r LEFT JOIN ride_corners c ON c.ride_id = r.id
         WHERE r.deleted_at IS NULL AND r.is_self_test = 0 AND r.id <> ? AND r.started_at < ?
           AND json_extract(r.summary,'$.route.bbox.maxLat') >= ? AND json_extract(r.summary,'$.route.bbox.minLat') <= ?
           AND json_extract(r.summary,'$.route.bbox.maxLon') >= ? AND json_extract(r.summary,'$.route.bbox.minLon') <= ?
         ORDER BY r.started_at DESC, r.id DESC LIMIT ?`,
        [id, cur.started_at, cur.min_lat - dLat, cur.max_lat + dLat, cur.min_lon - dLon, cur.max_lon + dLon, limit],
      );
      return { current: cur.input, previous: rows.map((r) => r.input) };
    },

    async setTitle(id, title) {
      const t = title?.trim() ?? '';
      await db.run('UPDATE rides SET title = ?, updated_at = ? WHERE id = ?', [t === '' ? null : t.slice(0, 80), nowIso(), id]);
    },

    async setBike(id, bikeId) {
      await db.run('UPDATE rides SET bike_id = ?, updated_at = ? WHERE id = ?', [bikeId, nowIso(), id]);
    },

    async setRawState(id, state) {
      await db.run('UPDATE rides SET raw_state = ?, updated_at = ? WHERE id = ?', [state, nowIso(), id]);
    },

    async deleteRide(id) {
      await db.tx(async (t) => {
        const row = await t.first<{ sync_state: string }>('SELECT sync_state FROM rides WHERE id = ?', [id]);
        if (!row) return;
        if (row.sync_state === 'LOCAL') {
          // Never synced: hard delete; corners and the RIDE profile cascade.
          await t.run('DELETE FROM rides WHERE id = ?', [id]);
        } else {
          // Phase 3: a synced ride becomes a tombstone until the remote delete succeeds.
          const now = nowIso();
          await t.run("UPDATE rides SET deleted_at = ?, updated_at = ?, sync_state = 'PENDING' WHERE id = ?", [now, now, id]);
          // Traces are local only and never synced: nothing waits for them.
          await t.run('DELETE FROM ride_corner_traces WHERE ride_id = ?', [id]);
        }
      });
    },

    async listAllIds() {
      const rows = await db.all<{ id: string }>('SELECT id FROM rides');
      return rows.map((r) => r.id);
    },

    async getPersonalStats(range) {
      const w = rangeWhere(range);
      const rows = await db.all<StatsRow>(`SELECT ${STATS_COLUMNS} FROM rides WHERE ${w.sql}`, w.params);
      const dist = sumMeasured(rows.map((r) => mv(r.distance_m, r.distance_conf, r.distance_sd)));
      const gain = sumMeasured(rows.map((r) => mv(r.gain_m, r.gain_conf, r.gain_sd)));
      let left: StatsRow | null = null;
      let right: StatsRow | null = null;
      let leanBasis = 0;
      let longest: StatsRow | null = null;
      let farthest: StatsRow | null = null;
      for (const r of rows) {
        if (r.distance_m != null && atLeastMedium(r.distance_conf) && (farthest === null || r.distance_m > (farthest.distance_m ?? 0))) farthest = r;
        const leftOk = r.left_v != null && atLeastMedium(r.left_conf);
        const rightOk = r.right_v != null && atLeastMedium(r.right_conf);
        if (leftOk || rightOk) leanBasis++;
        if (leftOk && (left === null || (r.left_v ?? 0) > (left.left_v ?? 0))) left = r;
        if (rightOk && (right === null || (r.right_v ?? 0) > (right.right_v ?? 0))) right = r;
        if (longest === null || r.moving_time_s > longest.moving_time_s) longest = r;
      }
      return {
        rideCount: rows.length,
        movingTimeS: rows.reduce((a, r) => a + (r.moving_time_s || 0), 0),
        elapsedS: rows.reduce((a, r) => a + (r.elapsed_s || 0), 0),
        cornerCount: rows.reduce((a, r) => a + (r.corner_count || 0), 0),
        distanceM: dist.total,
        ridesWithUnknownDistance: dist.unknown,
        elevationGainM: gain.total,
        ridesWithUnknownElevationGain: gain.unknown,
        maxLeanLeftRad: left ? mv(left.left_v, left.left_conf, left.left_sd) : mv(null, null, null),
        maxLeanRightRad: right ? mv(right.right_v, right.right_conf, right.right_sd) : mv(null, null, null),
        leanRecordRideIds: { left: left?.id ?? null, right: right?.id ?? null },
        recordBikeLean: {
          left: left ? mv(left.bleft_v, left.bleft_conf, left.bleft_sd) : mv(null, null, null),
          right: right ? mv(right.bright_v, right.bright_conf, right.bright_sd) : mv(null, null, null),
        },
        leanRecordBasisRideCount: leanBasis,
        longestRide: longest
          ? { rideId: longest.id, movingTimeS: longest.moving_time_s, distanceM: mv(longest.distance_m, longest.distance_conf, longest.distance_sd) }
          : null,
        longestByDistance: farthest ? { rideId: farthest.id, distanceM: mv(farthest.distance_m, farthest.distance_conf, farthest.distance_sd) } : null,
      };
    },

    async getTrends(range, bucket) {
      const w = rangeWhere(range);
      const rows = await db.all<StatsRow>(`SELECT ${STATS_COLUMNS} FROM rides WHERE ${w.sql}`, w.params);
      const byBucket = new Map<string, StatsRow[]>();
      for (const r of rows) {
        const k = bucketStart(r.started_at, r.timezone, bucket);
        if (k === null) continue;
        const list = byBucket.get(k) ?? [];
        list.push(r);
        byBucket.set(k, list);
      }
      const first = bucketStart(range.from, null, bucket);
      const lastInstant = new Date(new Date(range.to).getTime() - 1).toISOString();
      const last = bucketStart(lastInstant, null, bucket);
      const keys = new Set(byBucket.keys());
      if (first && last) {
        let k = first;
        for (let guard = 0; k <= last && guard < 1000; guard++) {
          keys.add(k);
          k = nextBucket(k, bucket);
        }
      }
      return [...keys].sort().map((start) => {
        const list = byBucket.get(start) ?? [];
        const dist = sumMeasured(list.map((r) => mv(r.distance_m, r.distance_conf, r.distance_sd)));
        return {
          start,
          rideCount: list.length,
          distanceM: dist.total,
          ridesWithUnknownDistance: dist.unknown,
          movingTimeS: list.reduce((a, r) => a + (r.moving_time_s || 0), 0),
          cornerCount: list.reduce((a, r) => a + (r.corner_count || 0), 0),
        };
      });
    },
  };
  return repo;
}
