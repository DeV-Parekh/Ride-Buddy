import * as SQLite from 'expo-sqlite';

import type { Db, SqlValue } from './db';

type Executor = Pick<SQLite.SQLiteDatabase, 'execAsync' | 'runAsync' | 'getAllAsync' | 'getFirstAsync'>;

function wrap(ex: Executor, inTx: boolean, root: SQLite.SQLiteDatabase): Db {
  const self: Db = {
    exec: (sql) => ex.execAsync(sql),
    run: async (sql, params = []) => {
      const r = await ex.runAsync(sql, params as SqlValue[]);
      return { changes: r.changes };
    },
    all: <T,>(sql: string, params: readonly SqlValue[] = []) => ex.getAllAsync<T>(sql, params as SqlValue[]),
    first: <T,>(sql: string, params: readonly SqlValue[] = []) => ex.getFirstAsync<T>(sql, params as SqlValue[]),
    tx: async <T,>(fn: (db: Db) => Promise<T>): Promise<T> => {
      if (inTx) return fn(self);
      let out: { v: T } | undefined;
      await root.withExclusiveTransactionAsync(async (txn) => {
        out = { v: await fn(wrap(txn, true, root)) };
      });
      if (!out) throw new Error('transaction finished without a result');
      return out.v;
    },
  };
  return self;
}

export const DB_NAME = 'ridebuddy.db';

export async function openExpoDb(): Promise<Db> {
  const db = await SQLite.openDatabaseAsync(DB_NAME);
  return wrap(db, false, db);
}
