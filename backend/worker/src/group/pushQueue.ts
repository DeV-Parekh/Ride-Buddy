/**
 * In-memory queue of FCM deliveries for members whose socket is down (CONTRACTS §7.5 "Push").
 *
 * Delivery is at-least-once per (alert, member): pending recipients are also stored on the
 * alert row, so an evicted Durable Object re-queues them; the notification `tag = alertId`
 * makes a duplicate replace the earlier one on the phone. Retries are driven by ticks/alarms,
 * never by timers (a timer would keep the object from hibernating).
 */
import type { GroupPushKind } from "../push/fcm";

export interface PushJob {
  alertId: string;
  kind: GroupPushKind;
  userId: string;
  attempt: number;
  nextAttemptMs: number;
  /** No delivery after this time (message TTL or the SOS retry window). */
  deadlineMs: number;
}

const SOS_RETRY_INTERVAL_MS = 10_000;
const SOS_RETRY_WINDOW_MS = 10 * 60_000;
const BASE_RETRY_MS = 10_000;
const MAX_RETRY_MS = 80_000;
/** FCM asks for ≥ 1 min before retrying a 429 (FCM error-code guidance, research §1.7). */
const QUOTA_RETRY_MIN_MS = 60_000;
export const MAX_PUSH_ATTEMPTS = 8;

/** Retry window per kind: SOS keeps retrying for 10 min; others until the message TTL. */
export function pushDeadlineMs(kind: GroupPushKind, raisedAtMs: number, ttlS: number): number {
  return kind === "SOS" ? raisedAtMs + SOS_RETRY_WINDOW_MS : raisedAtMs + ttlS * 1000;
}

/**
 * Delay before the next attempt. SOS: every 10 s. Others: 10 s → 20 s → 40 s → 80 s.
 * A server-provided Retry-After always wins when longer; quota errors wait ≥ 60 s.
 */
export function retryDelayMs(kind: GroupPushKind, attempt: number, retryAfterMs: number | null, quotaExceeded: boolean): number {
  const base = kind === "SOS" ? SOS_RETRY_INTERVAL_MS : Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.max(0, attempt - 1));
  const floor = quotaExceeded ? QUOTA_RETRY_MIN_MS : 0;
  return Math.max(base, floor, retryAfterMs ?? 0);
}

export class PushQueue {
  private jobs: PushJob[] = [];

  get size(): number {
    return this.jobs.length;
  }

  enqueue(job: PushJob): void {
    if (this.jobs.some((j) => j.alertId === job.alertId && j.userId === job.userId)) return;
    this.jobs.push(job);
  }

  /** Removes and returns every job due at `nowMs`. */
  takeDue(nowMs: number): PushJob[] {
    const due = this.jobs.filter((j) => j.nextAttemptMs <= nowMs);
    this.jobs = this.jobs.filter((j) => j.nextAttemptMs > nowMs);
    return due;
  }

  /** Drops all jobs for an alert (for example when it is cleared). */
  dropAlert(alertId: string): void {
    this.jobs = this.jobs.filter((j) => j.alertId !== alertId);
  }

  /** Drops all jobs for a member (for example after they left). */
  dropUser(userId: string): void {
    this.jobs = this.jobs.filter((j) => j.userId !== userId);
  }

  hasJob(alertId: string, userId: string): boolean {
    return this.jobs.some((j) => j.alertId === alertId && j.userId === userId);
  }

  nextDueMs(): number | null {
    let next: number | null = null;
    for (const job of this.jobs) if (next === null || job.nextAttemptMs < next) next = job.nextAttemptMs;
    return next;
  }
}
