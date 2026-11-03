import { cleanTags, type RideTag } from '@/analysis/journal';

import type { Db } from '../db';
import { nowIso } from '../db';
import { newId } from '../ids';

/** A9: rider notes, tags and local photos on a ride (migration 2). */

export interface RideJournal {
  rideId: string;
  notes: string;
  tags: RideTag[];
  updatedAt: string | null;
}

export interface RidePhoto {
  id: string;
  rideId: string;
  fileName: string;
  width: number | null;
  height: number | null;
  takenAt: string | null;
  offsetS: number | null;
}

export const MAX_NOTES = 4000;
export const MAX_PHOTOS_PER_RIDE = 20;

export interface JournalRepository {
  get(rideId: string): Promise<RideJournal>;
  save(rideId: string, notes: string, tags: readonly string[]): Promise<void>;
  listPhotos(rideId: string): Promise<RidePhoto[]>;
  addPhoto(p: Omit<RidePhoto, 'id'> & { id?: string }): Promise<string>;
  removePhoto(id: string): Promise<RidePhoto | null>;
  /** Ride ids that have any photo rows (for orphan-file cleanup). */
  rideIdsWithPhotos(): Promise<string[]>;
}

export function createJournalRepository(db: Db): JournalRepository {
  return {
    async get(rideId) {
      const r = await db.first<{ notes: string; tags: string; updated_at: string }>('SELECT notes, tags, updated_at FROM ride_journal WHERE ride_id = ?', [rideId]);
      if (!r) return { rideId, notes: '', tags: [], updatedAt: null };
      let tags: RideTag[] = [];
      try {
        const t: unknown = JSON.parse(r.tags);
        tags = Array.isArray(t) ? cleanTags(t.filter((x): x is string => typeof x === 'string')) : [];
      } catch {
        tags = [];
      }
      return { rideId, notes: r.notes, tags, updatedAt: r.updated_at };
    },
    async save(rideId, notes, tags) {
      if (notes.length > MAX_NOTES) throw new Error(`Notes are limited to ${MAX_NOTES} characters`);
      const clean = cleanTags(tags);
      await db.run(
        `INSERT INTO ride_journal (ride_id, notes, tags, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(ride_id) DO UPDATE SET notes = excluded.notes, tags = excluded.tags, updated_at = excluded.updated_at`,
        [rideId, notes, JSON.stringify(clean), nowIso()],
      );
    },
    async listPhotos(rideId) {
      const rows = await db.all<{ id: string; ride_id: string; file_name: string; width: number | null; height: number | null; taken_at: string | null; offset_s: number | null }>(
        'SELECT * FROM ride_photos WHERE ride_id = ? ORDER BY COALESCE(offset_s, 1e12), created_at',
        [rideId],
      );
      return rows.map((r) => ({ id: r.id, rideId: r.ride_id, fileName: r.file_name, width: r.width, height: r.height, takenAt: r.taken_at, offsetS: r.offset_s }));
    },
    async addPhoto(p) {
      const n = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM ride_photos WHERE ride_id = ?', [p.rideId]);
      if ((n?.n ?? 0) >= MAX_PHOTOS_PER_RIDE) throw new Error(`At most ${MAX_PHOTOS_PER_RIDE} photos per ride`);
      if (!/^[A-Za-z0-9._-]+$/.test(p.fileName)) throw new Error('Invalid photo file name');
      const id = p.id ?? newId();
      await db.run('INSERT INTO ride_photos (id, ride_id, file_name, width, height, taken_at, offset_s, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        p.rideId,
        p.fileName,
        p.width,
        p.height,
        p.takenAt,
        p.offsetS,
        nowIso(),
      ]);
      return id;
    },
    async removePhoto(id) {
      const r = await db.first<{ id: string; ride_id: string; file_name: string; width: number | null; height: number | null; taken_at: string | null; offset_s: number | null }>(
        'SELECT * FROM ride_photos WHERE id = ?',
        [id],
      );
      if (!r) return null;
      await db.run('DELETE FROM ride_photos WHERE id = ?', [id]);
      return { id: r.id, rideId: r.ride_id, fileName: r.file_name, width: r.width, height: r.height, takenAt: r.taken_at, offsetS: r.offset_s };
    },
    async rideIdsWithPhotos() {
      return (await db.all<{ ride_id: string }>('SELECT DISTINCT ride_id FROM ride_photos')).map((r) => r.ride_id);
    },
  };
}
