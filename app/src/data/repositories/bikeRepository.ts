import type { Db } from '../db';
import { bool, nowIso } from '../db';
import { newId } from '../ids';

export interface Bike {
  id: string;
  make: string;
  model: string;
  variant: string | null;
  year: number | null;
  nickname: string | null;
  isDefault: boolean;
  catalogId: string | null;
}

export type BikeInput = Omit<Bike, 'id' | 'isDefault'> & { id?: string; isDefault?: boolean };

interface Row {
  id: string;
  make: string;
  model: string;
  variant: string | null;
  year: number | null;
  nickname: string | null;
  is_default: number;
  catalog_id: string | null;
}

const toBike = (r: Row): Bike => ({
  id: r.id,
  make: r.make,
  model: r.model,
  variant: r.variant,
  year: r.year,
  nickname: r.nickname,
  isDefault: r.is_default === 1,
  catalogId: r.catalog_id,
});

export function bikeLabel(b: Pick<Bike, 'make' | 'model' | 'nickname'> | null | undefined): string {
  if (!b) return 'No bike';
  return b.nickname ? `${b.nickname} (${b.make} ${b.model})` : `${b.make} ${b.model}`;
}

export interface BikeRepository {
  list(): Promise<Bike[]>;
  get(id: string): Promise<Bike | null>;
  getDefault(): Promise<Bike | null>;
  /** Creates or updates; the first bike becomes the default. Returns the id. */
  upsert(b: BikeInput): Promise<string>;
  setDefault(id: string): Promise<void>;
  /** Soft delete (rides keep their bike reference); the default moves to the most recent remaining bike. */
  remove(id: string): Promise<void>;
}

function validate(b: BikeInput): void {
  if (b.make.trim() === '' || b.model.trim() === '') throw new Error('Make and model are required');
  const maxYear = new Date().getFullYear() + 1;
  if (b.year !== null && (!Number.isInteger(b.year) || b.year < 1950 || b.year > maxYear)) {
    throw new Error(`Year must be between 1950 and ${maxYear}`);
  }
}

export function createBikeRepository(db: Db): BikeRepository {
  const repo: BikeRepository = {
    async list() {
      const rows = await db.all<Row>('SELECT * FROM bikes WHERE deleted_at IS NULL ORDER BY is_default DESC, created_at ASC');
      return rows.map(toBike);
    },
    async get(id) {
      const r = await db.first<Row>('SELECT * FROM bikes WHERE id = ?', [id]);
      return r ? toBike(r) : null;
    },
    async getDefault() {
      const r = await db.first<Row>('SELECT * FROM bikes WHERE is_default = 1 AND deleted_at IS NULL');
      return r ? toBike(r) : null;
    },
    async upsert(b) {
      validate(b);
      const id = b.id ?? newId();
      const now = nowIso();
      await db.tx(async (t) => {
        const existing = await t.first<{ id: string }>('SELECT id FROM bikes WHERE id = ?', [id]);
        const values = [b.make.trim(), b.model.trim(), b.variant?.trim() || null, b.year, b.nickname?.trim() || null, b.catalogId];
        if (existing) {
          await t.run('UPDATE bikes SET make = ?, model = ?, variant = ?, year = ?, nickname = ?, catalog_id = ?, updated_at = ? WHERE id = ?', [...values, now, id]);
        } else {
          await t.run(
            'INSERT INTO bikes (id, make, model, variant, year, nickname, catalog_id, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
            [id, ...values, now, now],
          );
        }
        const hasDefault = await t.first<{ n: number }>('SELECT COUNT(*) AS n FROM bikes WHERE is_default = 1 AND deleted_at IS NULL');
        if (b.isDefault === true || (hasDefault?.n ?? 0) === 0) {
          await t.run('UPDATE bikes SET is_default = 0 WHERE is_default = 1');
          await t.run('UPDATE bikes SET is_default = 1 WHERE id = ?', [id]);
        }
      });
      return id;
    },
    async setDefault(id) {
      await db.tx(async (t) => {
        const target = await t.first<{ id: string }>('SELECT id FROM bikes WHERE id = ? AND deleted_at IS NULL', [id]);
        if (!target) throw new Error('Bike not found');
        await t.run('UPDATE bikes SET is_default = 0 WHERE is_default = 1');
        await t.run('UPDATE bikes SET is_default = ?, updated_at = ? WHERE id = ?', [bool(true), nowIso(), id]);
      });
    },
    async remove(id) {
      await db.tx(async (t) => {
        const now = nowIso();
        await t.run('UPDATE bikes SET deleted_at = ?, is_default = 0, updated_at = ? WHERE id = ?', [now, now, id]);
        const hasDefault = await t.first<{ n: number }>('SELECT COUNT(*) AS n FROM bikes WHERE is_default = 1 AND deleted_at IS NULL');
        if ((hasDefault?.n ?? 0) === 0) {
          const next = await t.first<{ id: string }>('SELECT id FROM bikes WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 1');
          if (next) await t.run('UPDATE bikes SET is_default = 1 WHERE id = ?', [next.id]);
        }
      });
    },
  };
  return repo;
}
