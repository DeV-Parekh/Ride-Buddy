import { GENERIC_MAINTENANCE, type DocumentKind, type IntervalSource, type MaintenanceKind } from '@/analysis/maintenance';
import type { FuelFill } from '@/analysis/fuel';
import type { Confidence, LatLon } from '@/engine/types';

import type { Db } from '../db';
import { bool, nowIso } from '../db';
import { newId } from '../ids';

/** A1/A2 local data (migration 2). Validation mirrors the table CHECKs so the UI gets a readable error first. */

export interface FuelLogInput {
  id?: string;
  bikeId: string;
  filledAt: string;
  litres: number;
  priceTotal: number | null;
  isFull: boolean;
  odometerKm: number | null;
  odometerResolutionKm: number | null;
  note?: string | null;
}

export interface FuelLog extends FuelFill {
  bikeId: string;
  note: string | null;
}

export type Meter = 'ODOMETER' | 'TRIP';

export interface OdometerReading {
  id: string;
  bikeId: string;
  readAt: string;
  meter: Meter;
  valueKm: number;
  resolutionKm: number;
  rideId: string | null;
  rideRole: 'RIDE_START' | 'RIDE_END' | null;
}

export interface MaintenanceItem {
  id: string;
  bikeId: string;
  kind: MaintenanceKind;
  label: string;
  intervalKm: number | null;
  intervalDays: number | null;
  intervalSource: IntervalSource;
  enabled: boolean;
  notifiedFor: string | null;
}

export interface MaintenanceEvent {
  id: string;
  itemId: string;
  bikeId: string;
  doneAt: string;
  odometerKm: number | null;
  note: string | null;
}

export interface DocumentRecord {
  id: string;
  bikeId: string | null;
  kind: DocumentKind;
  label: string | null;
  expiresOn: string;
}

/** A bike's rides as the fuel/maintenance maths needs them (tags from the journal). */
export interface BikeRide {
  id: string;
  startedAt: string;
  endedAt: string;
  distanceM: { value: number | null; confidence: Confidence | null; sd: number | null };
  start: LatLon | null;
  end: LatLon | null;
  tags: string[];
}

export interface GarageRepository {
  listFuel(bikeId: string): Promise<FuelLog[]>;
  saveFuel(f: FuelLogInput): Promise<string>;
  deleteFuel(id: string): Promise<void>;
  listReadings(bikeId: string): Promise<OdometerReading[]>;
  addReading(r: Omit<OdometerReading, 'id'>): Promise<string>;
  /** Sets (or clears with null) a ride's start/end meter reading. */
  setRideReading(input: { rideId: string; bikeId: string; role: 'RIDE_START' | 'RIDE_END'; readAt: string; meter: Meter; valueKm: number | null; resolutionKm: number }): Promise<void>;
  deleteReading(id: string): Promise<void>;
  /** Items for a bike; seeds the generic defaults on first use (idempotent). */
  listItems(bikeId: string): Promise<MaintenanceItem[]>;
  updateItem(id: string, patch: { intervalKm: number | null; intervalDays: number | null; enabled: boolean; label?: string }): Promise<void>;
  addCustomItem(bikeId: string, label: string, intervalKm: number | null, intervalDays: number | null): Promise<string>;
  deleteItem(id: string): Promise<void>;
  setNotifiedFor(id: string, cycleKey: string): Promise<void>;
  listEvents(bikeId: string): Promise<MaintenanceEvent[]>;
  recordDone(input: { itemId: string; bikeId: string; doneAt: string; odometerKm: number | null; note?: string | null }): Promise<string>;
  deleteEvent(id: string): Promise<void>;
  listDocuments(): Promise<DocumentRecord[]>;
  saveDocument(d: Omit<DocumentRecord, 'id'> & { id?: string }): Promise<string>;
  deleteDocument(id: string): Promise<void>;
  bikeRides(bikeId: string): Promise<BikeRide[]>;
}

const finite = (n: number | null | undefined) => n == null || Number.isFinite(n);

function validateFuel(f: FuelLogInput): void {
  if (!Number.isFinite(f.litres) || f.litres <= 0 || f.litres > 100) throw new Error('Litres must be between 0 and 100');
  if (!finite(f.priceTotal) || (f.priceTotal != null && (f.priceTotal < 0 || f.priceTotal > 1_000_000))) throw new Error('Price must be a positive amount');
  if (!finite(f.odometerKm) || (f.odometerKm != null && (f.odometerKm < 0 || f.odometerKm >= 10_000_000))) throw new Error('Odometer must be a positive number of km');
  if (Number.isNaN(new Date(f.filledAt).getTime())) throw new Error('Invalid fill date');
}

function validateInterval(km: number | null, days: number | null): void {
  if (km != null && (!Number.isFinite(km) || km <= 0 || km > 200_000)) throw new Error('Interval km must be between 1 and 200,000');
  if (days != null && (!Number.isInteger(days) || days <= 0 || days > 3650)) throw new Error('Interval days must be between 1 and 3,650');
  if (km == null && days == null) throw new Error('Set a distance or a time interval (or both)');
}

interface FuelRow {
  id: string;
  bike_id: string;
  filled_at: string;
  litres: number;
  price_total: number | null;
  is_full: number;
  odometer_km: number | null;
  odometer_resolution_km: number | null;
  note: string | null;
}

interface ReadingRow {
  id: string;
  bike_id: string;
  read_at: string;
  meter: Meter;
  value_km: number;
  resolution_km: number;
  ride_id: string | null;
  ride_role: 'RIDE_START' | 'RIDE_END' | null;
}

interface ItemRow {
  id: string;
  bike_id: string;
  kind: MaintenanceKind;
  label: string;
  interval_km: number | null;
  interval_days: number | null;
  interval_source: IntervalSource;
  enabled: number;
  notified_for: string | null;
}

const toItem = (r: ItemRow): MaintenanceItem => ({
  id: r.id,
  bikeId: r.bike_id,
  kind: r.kind,
  label: r.label,
  intervalKm: r.interval_km,
  intervalDays: r.interval_days,
  intervalSource: r.interval_source,
  enabled: r.enabled === 1,
  notifiedFor: r.notified_for,
});

export function createGarageRepository(db: Db): GarageRepository {
  return {
    async listFuel(bikeId) {
      const rows = await db.all<FuelRow>('SELECT * FROM fuel_logs WHERE bike_id = ? AND deleted_at IS NULL ORDER BY filled_at ASC', [bikeId]);
      return rows.map((r) => ({
        id: r.id,
        bikeId: r.bike_id,
        filledAt: r.filled_at,
        litres: r.litres,
        priceTotal: r.price_total,
        isFull: r.is_full === 1,
        odometerKm: r.odometer_km,
        odometerResolutionKm: r.odometer_resolution_km,
        note: r.note,
      }));
    },
    async saveFuel(f) {
      validateFuel(f);
      const id = f.id ?? newId();
      const now = nowIso();
      const res = f.odometerKm == null ? null : f.odometerResolutionKm === 0.1 ? 0.1 : 1;
      await db.run(
        `INSERT INTO fuel_logs (id, bike_id, filled_at, litres, price_total, is_full, odometer_km, odometer_resolution_km, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET filled_at = excluded.filled_at, litres = excluded.litres, price_total = excluded.price_total, is_full = excluded.is_full,
           odometer_km = excluded.odometer_km, odometer_resolution_km = excluded.odometer_resolution_km, note = excluded.note, updated_at = excluded.updated_at`,
        [id, f.bikeId, new Date(f.filledAt).toISOString(), f.litres, f.priceTotal, bool(f.isFull), f.odometerKm, res, f.note?.trim() || null, now, now],
      );
      return id;
    },
    async deleteFuel(id) {
      await db.run('DELETE FROM fuel_logs WHERE id = ?', [id]);
    },
    async listReadings(bikeId) {
      const rows = await db.all<ReadingRow>('SELECT * FROM odometer_readings WHERE bike_id = ? AND deleted_at IS NULL ORDER BY read_at ASC', [bikeId]);
      return rows.map((r) => ({ id: r.id, bikeId: r.bike_id, readAt: r.read_at, meter: r.meter, valueKm: r.value_km, resolutionKm: r.resolution_km, rideId: r.ride_id, rideRole: r.ride_role }));
    },
    async addReading(r) {
      if (!Number.isFinite(r.valueKm) || r.valueKm < 0 || r.valueKm >= 10_000_000) throw new Error('Reading must be a positive number of km');
      const id = newId();
      const now = nowIso();
      await db.run(
        'INSERT INTO odometer_readings (id, bike_id, read_at, meter, value_km, resolution_km, ride_id, ride_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, r.bikeId, r.readAt, r.meter, r.valueKm, r.resolutionKm === 0.1 ? 0.1 : 1, r.rideId, r.rideRole, now, now],
      );
      return id;
    },
    async setRideReading(input) {
      await db.tx(async (t) => {
        await t.run('DELETE FROM odometer_readings WHERE ride_id = ? AND ride_role = ?', [input.rideId, input.role]);
        if (input.valueKm == null) return;
        if (!Number.isFinite(input.valueKm) || input.valueKm < 0 || input.valueKm >= 10_000_000) throw new Error('Reading must be a positive number of km');
        const now = nowIso();
        await t.run(
          'INSERT INTO odometer_readings (id, bike_id, read_at, meter, value_km, resolution_km, ride_id, ride_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [newId(), input.bikeId, input.readAt, input.meter, input.valueKm, input.resolutionKm === 0.1 ? 0.1 : 1, input.rideId, input.role, now, now],
        );
      });
    },
    async deleteReading(id) {
      await db.run('DELETE FROM odometer_readings WHERE id = ?', [id]);
    },
    async listItems(bikeId) {
      await db.tx(async (t) => {
        const seeded = await t.first<{ n: number }>("SELECT COUNT(*) AS n FROM maintenance_items WHERE bike_id = ? AND kind <> 'CUSTOM'", [bikeId]);
        if ((seeded?.n ?? 0) > 0) return;
        const now = nowIso();
        for (const d of GENERIC_MAINTENANCE) {
          await t.run(
            "INSERT INTO maintenance_items (id, bike_id, kind, label, interval_km, interval_days, interval_source, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'GENERIC', ?, ?, ?)",
            [newId(), bikeId, d.kind, d.label, d.intervalKm, d.intervalDays, bool(d.enabled), now, now],
          );
        }
      });
      const rows = await db.all<ItemRow>('SELECT * FROM maintenance_items WHERE bike_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, rowid ASC', [bikeId]);
      return rows.map(toItem);
    },
    async updateItem(id, patch) {
      validateInterval(patch.intervalKm, patch.intervalDays);
      const cur = await db.first<ItemRow>('SELECT * FROM maintenance_items WHERE id = ?', [id]);
      if (!cur) throw new Error('Item not found');
      const changed = cur.interval_km !== patch.intervalKm || cur.interval_days !== patch.intervalDays;
      await db.run('UPDATE maintenance_items SET interval_km = ?, interval_days = ?, enabled = ?, label = ?, interval_source = ?, updated_at = ? WHERE id = ?', [
        patch.intervalKm,
        patch.intervalDays,
        bool(patch.enabled),
        patch.label?.trim() || cur.label,
        changed ? 'RIDER' : cur.interval_source,
        nowIso(),
        id,
      ]);
    },
    async addCustomItem(bikeId, label, intervalKm, intervalDays) {
      if (label.trim() === '') throw new Error('Name the item');
      validateInterval(intervalKm, intervalDays);
      const id = newId();
      const now = nowIso();
      await db.run(
        "INSERT INTO maintenance_items (id, bike_id, kind, label, interval_km, interval_days, interval_source, enabled, created_at, updated_at) VALUES (?, ?, 'CUSTOM', ?, ?, ?, 'RIDER', 1, ?, ?)",
        [id, bikeId, label.trim(), intervalKm, intervalDays, now, now],
      );
      return id;
    },
    async deleteItem(id) {
      await db.run('DELETE FROM maintenance_items WHERE id = ?', [id]);
    },
    async setNotifiedFor(id, cycleKey) {
      await db.run('UPDATE maintenance_items SET notified_for = ? WHERE id = ?', [cycleKey, id]);
    },
    async listEvents(bikeId) {
      const rows = await db.all<{ id: string; item_id: string; bike_id: string; done_at: string; odometer_km: number | null; note: string | null }>(
        'SELECT * FROM maintenance_events WHERE bike_id = ? AND deleted_at IS NULL ORDER BY done_at DESC',
        [bikeId],
      );
      return rows.map((r) => ({ id: r.id, itemId: r.item_id, bikeId: r.bike_id, doneAt: r.done_at, odometerKm: r.odometer_km, note: r.note }));
    },
    async recordDone(input) {
      if (Number.isNaN(new Date(input.doneAt).getTime())) throw new Error('Invalid date');
      if (new Date(input.doneAt).getTime() > Date.now() + 60_000) throw new Error('The date cannot be in the future');
      if (!finite(input.odometerKm) || (input.odometerKm != null && input.odometerKm < 0)) throw new Error('Odometer must be a positive number of km');
      const id = newId();
      await db.run('INSERT INTO maintenance_events (id, item_id, bike_id, done_at, odometer_km, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        id,
        input.itemId,
        input.bikeId,
        new Date(input.doneAt).toISOString(),
        input.odometerKm,
        input.note?.trim() || null,
        nowIso(),
      ]);
      return id;
    },
    async deleteEvent(id) {
      await db.run('DELETE FROM maintenance_events WHERE id = ?', [id]);
    },
    async listDocuments() {
      const rows = await db.all<{ id: string; bike_id: string | null; kind: DocumentKind; label: string | null; expires_on: string }>(
        'SELECT * FROM documents WHERE deleted_at IS NULL ORDER BY expires_on ASC',
      );
      return rows.map((r) => ({ id: r.id, bikeId: r.bike_id, kind: r.kind, label: r.label, expiresOn: r.expires_on }));
    },
    async saveDocument(d) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d.expiresOn)) throw new Error('Expiry date must be YYYY-MM-DD');
      const id = d.id ?? newId();
      const now = nowIso();
      await db.run(
        `INSERT INTO documents (id, bike_id, kind, label, expires_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET bike_id = excluded.bike_id, kind = excluded.kind, label = excluded.label, expires_on = excluded.expires_on, updated_at = excluded.updated_at`,
        [id, d.bikeId, d.kind, d.label?.trim() || null, d.expiresOn, now, now],
      );
      return id;
    },
    async deleteDocument(id) {
      await db.run('DELETE FROM documents WHERE id = ?', [id]);
    },
    async bikeRides(bikeId) {
      const rows = await db.all<{
        id: string;
        started_at: string;
        ended_at: string;
        distance_m: number | null;
        conf: Confidence | null;
        sd: number | null;
        route: string | null;
        tags: string | null;
      }>(
        `SELECT r.id, r.started_at, r.ended_at, r.distance_m,
                json_extract(r.summary, '$.distanceM.confidence') AS conf, json_extract(r.summary, '$.distanceM.sd') AS sd,
                json_extract(r.summary, '$.route') AS route, j.tags AS tags
           FROM rides r LEFT JOIN ride_journal j ON j.ride_id = r.id
          WHERE r.bike_id = ? AND r.deleted_at IS NULL AND r.is_self_test = 0
          ORDER BY r.started_at ASC`,
        [bikeId],
      );
      return rows.map((r) => {
        let start: LatLon | null = null;
        let end: LatLon | null = null;
        if (r.route) {
          try {
            const route = JSON.parse(r.route) as { start?: LatLon; end?: LatLon } | null;
            start = route?.start ?? null;
            end = route?.end ?? null;
          } catch {
            // no usable route
          }
        }
        let tags: string[] = [];
        try {
          const t: unknown = r.tags ? JSON.parse(r.tags) : [];
          if (Array.isArray(t)) tags = t.filter((x): x is string => typeof x === 'string');
        } catch {
          tags = [];
        }
        return { id: r.id, startedAt: r.started_at, endedAt: r.ended_at, distanceM: { value: r.distance_m, confidence: r.conf, sd: r.sd }, start, end, tags };
      });
    },
  };
}
