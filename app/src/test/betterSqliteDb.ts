import Database from 'better-sqlite3';

import type { Db, SqlValue } from '@/data/db';

/** `Db` over an in-memory better-sqlite3 database: real SQLite in Jest (PHASE2_PLAN D11). */
export function createTestDb(): Db & { raw: Database.Database; close(): void } {
  const raw = new Database(':memory:');
  let depth = 0;
  const db: Db & { raw: Database.Database; close(): void } = {
    raw,
    close: () => raw.close(),
    exec: (sql) => {
      raw.exec(sql);
      return Promise.resolve();
    },
    run: (sql, params: readonly SqlValue[] = []) => {
      const r = raw.prepare(sql).run(...params);
      return Promise.resolve({ changes: r.changes });
    },
    all: <T,>(sql: string, params: readonly SqlValue[] = []) => Promise.resolve(raw.prepare(sql).all(...params) as T[]),
    first: <T,>(sql: string, params: readonly SqlValue[] = []) => Promise.resolve((raw.prepare(sql).get(...params) as T | undefined) ?? null),
    tx: async <T,>(fn: (d: Db) => Promise<T>): Promise<T> => {
      if (depth > 0) return fn(db);
      depth++;
      raw.exec('BEGIN IMMEDIATE');
      try {
        const v = await fn(db);
        raw.exec('COMMIT');
        return v;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      } finally {
        depth--;
      }
    },
  };
  return db;
}
