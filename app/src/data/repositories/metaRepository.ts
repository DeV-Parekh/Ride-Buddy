import type { Db } from '../db';
import { nowIso } from '../db';
import { newId } from '../ids';

/** `app_meta`: install id, first-run time and small app-internal records (pending ride metadata). */
export interface MetaRepository {
  installId(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export function createMetaRepository(db: Db): MetaRepository {
  let cachedInstallId: string | null = null;
  const repo: MetaRepository = {
    async installId() {
      if (cachedInstallId) return cachedInstallId;
      const existing = await repo.get('install_id');
      if (existing) {
        cachedInstallId = existing;
        return existing;
      }
      const id = newId();
      await db.run('INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)', ['install_id', id]);
      await db.run('INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)', ['first_run_at', nowIso()]);
      cachedInstallId = (await repo.get('install_id')) ?? id;
      return cachedInstallId;
    },
    async get(key) {
      const row = await db.first<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', [key]);
      return row?.value ?? null;
    },
    async set(key, value) {
      await db.run('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
    },
    async remove(key) {
      await db.run('DELETE FROM app_meta WHERE key = ?', [key]);
    },
  };
  return repo;
}
