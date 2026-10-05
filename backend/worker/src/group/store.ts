/**
 * SQLite persistence for one group ride (research §1.4 "SQLite schema").
 *
 * Write-cost rules (Durable Objects bill rows written, including index rows):
 * - TEXT-keyed tables are WITHOUT ROWID, so an insert writes 1 row instead of 2 (table +
 *   hidden autoindex). Verified by a test that reads `cursor.rowsWritten`.
 * - No secondary indexes: every table holds ≤ ~2,000 rows, so scans are cheap and reads are
 *   plentiful (5M/day free) while writes are scarce (100k/day).
 * - Live positions are never written per frame (CONTRACTS §7.5 "Persistence budget").
 *
 * Records are stored as JSON blobs keyed by their natural id: one row write per change.
 */
import type { Alert, LivePosition, RegroupPoint, RideConfig, RideEvent, Role, StoredEvent, StyleCard, EndReason, RideStatus } from "./types";

export interface RideRecord {
  id: string;
  name: string;
  status: RideStatus;
  leaderUserId: string;
  createdBy: string;
  config: RideConfig;
  createdAtMs: number;
  firstConnectAtMs: number | null;
  /** When the last socket disconnected; null while at least one rider is connected. */
  allDisconnectedAtMs: number | null;
  endedAtMs: number | null;
  endReason: EndReason | null;
  endedBy: string | null;
  archivedAtMs: number | null;
  archiveAttempts: number;
  nextArchiveAtMs: number | null;
}

export interface MemberRecord {
  userId: string;
  displayName: string;
  role: Role;
  joinOrder: number;
  joinedAtMs: number;
  leftAtMs: number | null;
  /** Removed by the leader: cannot rejoin through the invite code. */
  removed: boolean;
  /** Erased on account deletion (DPDP): personal fields are scrubbed and it is never archived. */
  erased: boolean;
  pushToken: string | null;
  installId: string | null;
  platform: string | null;
  appVersion: string | null;
  lastPos: LivePosition | null;
  lastSeenMs: number | null;
  /** Set when the member went offline after having been online; cleared on reconnect. */
  offlineSinceMs: number | null;
  /** OFFLINE alert raised for the current offline period (at most one per period). */
  offlineAlertId: string | null;
  drifted: boolean;
  styleCard: StyleCard | null;
  /**
   * Server-side raise budget that survives reconnects (amendment A10): times of recent SOS
   * pushes and stop requests. Absent on records written before it existed.
   */
  raiseLog?: { sos: number[]; stop: number[] };
  /** Abuse penalty after a 4029 close: upgrades are refused until this time. */
  penaltyUntilMs?: number | null;
  /** Consecutive penalties (the next one lasts 60 s × 2^level, ≤ 15 min). */
  penaltyLevel?: number;
  lastPenaltyMs?: number | null;
}

export interface PushState {
  /** Recipients still to be delivered (at-least-once; the notification tag dedups). */
  pending: string[];
}

export interface AlertRecord extends Alert {
  clearedAtMs: number | null;
  clearedBy: string | null;
  clearReason: string | null;
  push: PushState;
}

export interface RegroupRecord extends RegroupPoint {
  active: boolean;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS ride (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS members (user_id TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS events (sseq INTEGER PRIMARY KEY, ts_ms INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS alerts (alert_id TEXT PRIMARY KEY, active INTEGER NOT NULL, push_pending INTEGER NOT NULL, data TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS regroups (regroup_id TEXT PRIMARY KEY, active INTEGER NOT NULL, data TEXT NOT NULL) WITHOUT ROWID",
];

export class RideStore {
  /** Cumulative rows written by this instance (budget meter, research §5). */
  rowsWritten = 0;
  /**
   * The tables are created on the first write, not on construction: a request for an unknown
   * ride id (a typo, a probe) then leaves no SQLite schema behind in an object that, having no
   * ride and no alarm, would never delete it.
   */
  private schemaReady: boolean;

  constructor(private readonly storage: DurableObjectStorage) {
    this.schemaReady = this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ride'").toArray().length > 0;
  }

  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  loadRide(): RideRecord | null {
    const row = this.one<{ data: string }>("SELECT data FROM ride WHERE id = 1");
    return row ? (JSON.parse(row.data) as RideRecord) : null;
  }

  saveRide(ride: RideRecord): void {
    this.run("INSERT INTO ride (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data", JSON.stringify(ride));
  }

  loadMembers(): MemberRecord[] {
    return this.all<{ data: string }>("SELECT data FROM members").map((row) => JSON.parse(row.data) as MemberRecord);
  }

  saveMember(member: MemberRecord): void {
    this.run(
      "INSERT INTO members (user_id, data) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET data = excluded.data",
      member.userId,
      JSON.stringify(member),
    );
  }

  insertEvent(stored: StoredEvent): void {
    this.run(
      "INSERT INTO events (sseq, ts_ms, kind, data) VALUES (?, ?, ?, ?)",
      stored.sseq,
      stored.tsMs,
      stored.event.kind,
      JSON.stringify(stored.event),
    );
  }

  eventBounds(): { oldest: number | null; latest: number } {
    const row = this.one<{ oldest: number | null; latest: number | null }>("SELECT MIN(sseq) AS oldest, MAX(sseq) AS latest FROM events");
    return { oldest: row?.oldest ?? null, latest: row?.latest ?? 0 };
  }

  /** Events with sseq ≥ fromSseq, ascending, at most `limit`. */
  eventsFrom(fromSseq: number, limit: number): StoredEvent[] {
    return this.all<{ sseq: number; ts_ms: number; data: string }>(
      "SELECT sseq, ts_ms, data FROM events WHERE sseq >= ? ORDER BY sseq LIMIT ?",
      fromSseq,
      limit,
    ).map((row) => ({ sseq: row.sseq, tsMs: row.ts_ms, event: JSON.parse(row.data) as RideEvent }));
  }

  /** The newest `limit` events of one kind, newest first. */
  recentEventsOfKind(kind: RideEvent["kind"], limit: number): StoredEvent[] {
    return this.all<{ sseq: number; ts_ms: number; data: string }>(
      "SELECT sseq, ts_ms, data FROM events WHERE kind = ? ORDER BY sseq DESC LIMIT ?",
      kind,
      limit,
    ).map((row) => ({ sseq: row.sseq, tsMs: row.ts_ms, event: JSON.parse(row.data) as RideEvent }));
  }

  deleteEventsUpTo(sseq: number): void {
    this.run("DELETE FROM events WHERE sseq <= ?", sseq);
  }

  /** Events whose payload contains `text` (a user id), ascending. Scans ≤ ~2,100 rows. */
  eventsMentioning(text: string): StoredEvent[] {
    return this.all<{ sseq: number; ts_ms: number; data: string }>(
      "SELECT sseq, ts_ms, data FROM events WHERE instr(data, ?) > 0 ORDER BY sseq",
      text,
    ).map((row) => ({ sseq: row.sseq, tsMs: row.ts_ms, event: JSON.parse(row.data) as RideEvent }));
  }

  /** Rewrites an event's payload in place, keeping its sseq (and so the gapless sequence). */
  replaceEvent(stored: StoredEvent): void {
    this.run("UPDATE events SET kind = ?, data = ? WHERE sseq = ?", stored.event.kind, JSON.stringify(stored.event), stored.sseq);
  }

  alertsMentioning(text: string): AlertRecord[] {
    return this.all<{ data: string }>("SELECT data FROM alerts WHERE instr(data, ?) > 0", text).map((row) => JSON.parse(row.data) as AlertRecord);
  }

  regroupsMentioning(text: string): RegroupRecord[] {
    return this.all<{ data: string }>("SELECT data FROM regroups WHERE instr(data, ?) > 0", text).map(
      (row) => JSON.parse(row.data) as RegroupRecord,
    );
  }

  loadActiveAlerts(): AlertRecord[] {
    return this.all<{ data: string }>("SELECT data FROM alerts WHERE active = 1").map((row) => JSON.parse(row.data) as AlertRecord);
  }

  loadAlertsWithPendingPush(): AlertRecord[] {
    return this.all<{ data: string }>("SELECT data FROM alerts WHERE push_pending = 1").map((row) => JSON.parse(row.data) as AlertRecord);
  }

  getAlert(alertId: string): AlertRecord | null {
    const row = this.one<{ data: string }>("SELECT data FROM alerts WHERE alert_id = ?", alertId);
    return row ? (JSON.parse(row.data) as AlertRecord) : null;
  }

  saveAlert(alert: AlertRecord): void {
    this.run(
      "INSERT INTO alerts (alert_id, active, push_pending, data) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (alert_id) DO UPDATE SET active = excluded.active, push_pending = excluded.push_pending, data = excluded.data",
      alert.alertId,
      alert.active ? 1 : 0,
      alert.push.pending.length > 0 ? 1 : 0,
      JSON.stringify(alert),
    );
  }

  loadActiveRegroups(): RegroupRecord[] {
    return this.all<{ data: string }>("SELECT data FROM regroups WHERE active = 1").map((row) => JSON.parse(row.data) as RegroupRecord);
  }

  getRegroup(regroupId: string): RegroupRecord | null {
    const row = this.one<{ data: string }>("SELECT data FROM regroups WHERE regroup_id = ?", regroupId);
    return row ? (JSON.parse(row.data) as RegroupRecord) : null;
  }

  saveRegroup(regroup: RegroupRecord): void {
    this.run(
      "INSERT INTO regroups (regroup_id, active, data) VALUES (?, ?, ?) ON CONFLICT (regroup_id) DO UPDATE SET active = excluded.active, data = excluded.data",
      regroup.regroupId,
      regroup.active ? 1 : 0,
      JSON.stringify(regroup),
    );
  }

  /** Deletes everything, including the alarm (compat date ≥ 2026-02-24). */
  async deleteAll(): Promise<void> {
    await this.storage.deleteAll();
    this.schemaReady = false;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    for (const statement of SCHEMA) this.storage.sql.exec(statement);
    this.schemaReady = true;
  }

  private run(query: string, ...params: SqlStorageValue[]): void {
    this.ensureSchema();
    const cursor = this.storage.sql.exec(query, ...params);
    cursor.toArray();
    this.rowsWritten += cursor.rowsWritten;
  }

  private all<T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]): T[] {
    if (!this.schemaReady) return [];
    return this.storage.sql.exec<T>(query, ...params).toArray();
  }

  private one<T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]): T | null {
    return this.all<T>(query, ...params)[0] ?? null;
  }
}
