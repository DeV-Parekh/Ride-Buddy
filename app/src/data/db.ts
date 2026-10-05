/**
 * The data-access seam (PHASE2_PLAN §2.3, D11). Repositories and migrations take a `Db`, so the same code runs on
 * expo-sqlite in the app and on better-sqlite3 in Jest. Only `src/data` touches SQLite.
 */
export type SqlValue = string | number | null;

export interface Db {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqlValue[]): Promise<{ changes: number }>;
  all<T>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  first<T>(sql: string, params?: readonly SqlValue[]): Promise<T | null>;
  /**
   * Runs `fn` in one exclusive transaction (expo-sqlite `withExclusiveTransactionAsync`, research P7): queries
   * issued elsewhere cannot interleave. `fn` must use the `Db` it is given. Nested calls join the outer transaction.
   */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
}

export const bool = (b: boolean): number => (b ? 1 : 0);

export function nowIso(): string {
  return new Date().toISOString();
}
