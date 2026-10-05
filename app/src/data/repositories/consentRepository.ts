import type { Db } from '../db';
import { bool, nowIso } from '../db';
import { newId } from '../ids';

export type ConsentPurpose = 'ride_recording' | 'group_location_sharing' | 'raw_upload' | 'crash_detection' | 'crash_reporting';
export const CONSENT_PURPOSES: readonly ConsentPurpose[] = ['ride_recording', 'group_location_sharing', 'raw_upload', 'crash_detection', 'crash_reporting'];

export interface ConsentRow {
  id: string;
  purpose: ConsentPurpose;
  granted: boolean;
  noticeVersion: string;
  noticeSha256: string | null;
  appVersion: string | null;
  createdAt: string;
}

interface DbRow {
  id: string;
  purpose: ConsentPurpose;
  granted: number;
  notice_version: string;
  notice_sha256: string | null;
  app_version: string | null;
  created_at: string;
}

const toRow = (r: DbRow): ConsentRow => ({
  id: r.id,
  purpose: r.purpose,
  granted: r.granted === 1,
  noticeVersion: r.notice_version,
  noticeSha256: r.notice_sha256,
  appVersion: r.app_version,
  createdAt: r.created_at,
});

export interface ConsentRepository {
  /** Append-only, like the DB `consents` table: withdrawal is a new row with granted = false. */
  record(purpose: ConsentPurpose, granted: boolean, notice: { version: string; sha256: string }): Promise<void>;
  current(): Promise<Record<ConsentPurpose, ConsentRow | null>>;
  history(): Promise<ConsentRow[]>;
}

export function createConsentRepository(db: Db, ctx: { appVersion: string; installId: () => Promise<string> }): ConsentRepository {
  return {
    async record(purpose, granted, notice) {
      await db.run(
        'INSERT INTO consents (id, user_id, purpose, granted, notice_version, notice_sha256, app_version, install_id, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)',
        [newId(), purpose, bool(granted), notice.version, notice.sha256, ctx.appVersion, await ctx.installId(), nowIso()],
      );
    },
    async current() {
      const out = Object.fromEntries(CONSENT_PURPOSES.map((p) => [p, null])) as Record<ConsentPurpose, ConsentRow | null>;
      // rowid breaks ties between rows written within the same millisecond.
      const rows = await db.all<DbRow>(
        'SELECT c.* FROM consents c WHERE c.rowid = (SELECT c2.rowid FROM consents c2 WHERE c2.purpose = c.purpose ORDER BY c2.created_at DESC, c2.rowid DESC LIMIT 1)',
      );
      for (const r of rows) out[r.purpose] = toRow(r);
      return out;
    },
    async history() {
      const rows = await db.all<DbRow>('SELECT * FROM consents ORDER BY created_at DESC, rowid DESC');
      return rows.map(toRow);
    },
  };
}
