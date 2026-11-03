import type { Db } from '../db';
import { up as m001 } from './001_initial';
import { up as m002 } from './002_garage_journal';
import { up as m003 } from './003_corner_traces';

export interface Migration {
  version: number;
  name: string;
  up: (db: Db) => Promise<void>;
}

/** Ordered, append-only. `PRAGMA user_version` holds the last applied version. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', up: m001 },
  { version: 2, name: 'garage_journal', up: m002 },
  { version: 3, name: 'corner_traces', up: m003 },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export class DowngradeError extends Error {
  constructor(readonly dbVersion: number, readonly appVersion: number) {
    super(`Database schema v${dbVersion} is newer than this app supports (v${appVersion}). Install the latest Ride Buddy build.`);
    this.name = 'DowngradeError';
  }
}

export async function getUserVersion(db: Db): Promise<number> {
  const row = await db.first<{ user_version: number }>('PRAGMA user_version');
  return row?.user_version ?? 0;
}

/**
 * Applies pending migrations, each together with its `user_version` bump in one exclusive transaction, so a crash
 * mid-migration leaves the previous version intact. Returns the versions applied.
 */
export async function migrate(db: Db, migrations: readonly Migration[] = MIGRATIONS): Promise<number[]> {
  await db.exec('PRAGMA journal_mode = WAL');
  await db.exec('PRAGMA foreign_keys = ON');
  for (let i = 1; i < migrations.length; i++) {
    const prev = migrations[i - 1];
    const cur = migrations[i];
    if (prev && cur && cur.version <= prev.version) throw new Error('migrations must be strictly increasing');
  }
  const latest = migrations[migrations.length - 1]?.version ?? 0;
  const current = await getUserVersion(db);
  if (current > latest) throw new DowngradeError(current, latest);
  const applied: number[] = [];
  for (const m of migrations) {
    if (m.version <= current) continue;
    await db.tx(async (t) => {
      await m.up(t);
      await t.exec(`PRAGMA user_version = ${String(Math.trunc(m.version))}`);
    });
    applied.push(m.version);
  }
  return applied;
}
