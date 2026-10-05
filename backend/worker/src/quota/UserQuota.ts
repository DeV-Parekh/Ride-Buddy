/**
 * UserQuota Durable Object: one per user (`idFromName(userId)`), holding that user's daily
 * usage of the operations that consume account-wide free tiers (amendment A11):
 * - group rides created (each one is a Durable Object with alarms, rows and Supabase rows);
 * - raw segments presigned for upload to R2 (10 GB free storage).
 *
 * The per-isolate HTTP rate limiter is best effort (each isolate counts separately); this
 * object is the single, strongly consistent counter, and it is only consulted on these rare,
 * expensive operations (one request and about one row write each).
 *
 * Days are UTC days, matching when Cloudflare's free-plan limits reset (00:00 UTC). Raw
 * objects are counted by key with the largest size ever presigned for it, so retrying the
 * upload of one segment does not use up the quota: R2 keeps one object per key.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";

export const DAILY_QUOTAS = {
  /** A rider creating more than 20 group rides in a day is not riding them. */
  groupRidesPerDay: 20,
  /** 30-min segments (CONTRACTS §6.5): 150 is 75 h of recording, plus slack. */
  rawObjectsPerDay: 150,
  /** About 8–10 MB per riding hour (CONTRACTS §6.5): 768 MiB is a long riding day several times over. */
  rawBytesPerDay: 768 * 1024 * 1024,
} as const;

export type QuotaLimit = keyof typeof DAILY_QUOTAS;
export type QuotaDecision = { ok: true } | { ok: false; limit: QuotaLimit; retryAfterS: number };

export type QuotaRequest =
  | { kind: "group_ride"; key: string; nowMs: number }
  | { kind: "raw_object"; key: string; bytes: number; nowMs: number };

const DAY_MS = 86_400_000;

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function secondsUntilNextUtcDay(nowMs: number): number {
  return Math.max(1, Math.ceil((Math.floor(nowMs / DAY_MS + 1) * DAY_MS - nowMs) / 1000));
}

export class UserQuota extends DurableObject<Env> {
  /** Records the use if it fits today's quota; otherwise refuses it and records nothing. */
  async consume(request: QuotaRequest): Promise<QuotaDecision> {
    const sql = this.ctx.storage.sql;
    // Created here rather than in the constructor so that erase() really leaves nothing behind.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, bytes INTEGER NOT NULL, " +
        "PRIMARY KEY (day, kind, key)) WITHOUT ROWID",
    );
    const day = utcDay(request.nowMs);
    return this.ctx.storage.transactionSync((): QuotaDecision => {
      sql.exec("DELETE FROM usage WHERE day <> ?", day);
      const existing = sql
        .exec<{ bytes: number }>("SELECT bytes FROM usage WHERE day = ? AND kind = ? AND key = ?", day, request.kind, request.key)
        .toArray()[0];
      const totals = sql
        .exec<{ n: number; b: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM usage WHERE day = ? AND kind = ?", day, request.kind)
        .toArray()[0] ?? { n: 0, b: 0 };
      const refuse = (limit: QuotaLimit): QuotaDecision => ({ ok: false, limit, retryAfterS: secondsUntilNextUtcDay(request.nowMs) });

      if (request.kind === "group_ride") {
        if (existing) return { ok: true };
        if (totals.n >= DAILY_QUOTAS.groupRidesPerDay) return refuse("groupRidesPerDay");
        sql.exec("INSERT INTO usage (day, kind, key, bytes) VALUES (?, ?, ?, 0)", day, request.kind, request.key);
        return { ok: true };
      }

      const previousBytes = existing?.bytes ?? 0;
      const bytes = Math.max(previousBytes, request.bytes);
      if (!existing && totals.n >= DAILY_QUOTAS.rawObjectsPerDay) return refuse("rawObjectsPerDay");
      if (totals.b - previousBytes + bytes > DAILY_QUOTAS.rawBytesPerDay) return refuse("rawBytesPerDay");
      if (!existing || bytes !== previousBytes) {
        sql.exec(
          "INSERT INTO usage (day, kind, key, bytes) VALUES (?, ?, ?, ?) ON CONFLICT (day, kind, key) DO UPDATE SET bytes = excluded.bytes",
          day,
          request.kind,
          request.key,
          bytes,
        );
      }
      return { ok: true };
    });
  }

  /** Account erasure: the usage rows hold object keys under raw/{userId}/. */
  async erase(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
