/**
 * Per-socket state. The durable part lives in the socket attachment (≤ 2 KiB, CONTRACTS
 * §7.1) so it survives hibernation; rate-limit buckets and error throttles are volatile and
 * simply restart after a wake-up (acceptable per research §1.4).
 */
import { TokenBucket } from "../lib/tokenBucket";
import { LIMITS } from "./limits";
import type { LivePosition } from "./types";

/**
 * Compact attachment: u userId, c connectedAtMs, f lastFrameMs, h helloDone, p last position,
 * o clock offset (server − phone clock, from `hello`; absent on older attachments).
 */
export interface Attachment {
  u: string;
  c: number;
  f: number;
  h: boolean;
  p: LivePosition | null;
  o?: number;
}

export interface Connection {
  userId: string;
  connectedAtMs: number;
  lastFrameMs: number;
  helloDone: boolean;
  /** Set when the server has started closing this socket. */
  closing: boolean;
  lastPos: LivePosition | null;
  /** How far the phone's clock is behind the server's (≥ 0), estimated at `hello`. */
  clockOffsetMs: number;
  attachmentDirty: boolean;
  attachmentWrittenAtMs: number;
  posBucket: TokenBucket;
  controlBucket: TokenBucket;
  malformedAtMs: number[];
  abuseWindowStartMs: number;
  abuseFrames: number;
  lastRateLimitErrorMs: number;
  lastStalePositionErrorMs: number;
}

export function newConnection(attachment: Attachment, nowMs: number): Connection {
  return {
    userId: attachment.u,
    connectedAtMs: attachment.c,
    lastFrameMs: attachment.f,
    helloDone: attachment.h,
    closing: false,
    lastPos: attachment.p,
    clockOffsetMs: attachment.o ?? 0,
    attachmentDirty: false,
    attachmentWrittenAtMs: nowMs,
    posBucket: new TokenBucket(LIMITS.posBucketCapacity, LIMITS.posPerSecond, nowMs),
    controlBucket: new TokenBucket(LIMITS.controlBucketCapacity, LIMITS.controlPerMinute / 60, nowMs),
    malformedAtMs: [],
    abuseWindowStartMs: nowMs,
    abuseFrames: 0,
    lastRateLimitErrorMs: -Infinity,
    lastStalePositionErrorMs: -Infinity,
  };
}

export function toAttachment(conn: Connection): Attachment {
  return { u: conn.userId, c: conn.connectedAtMs, f: conn.lastFrameMs, h: conn.helloDone, p: conn.lastPos, o: conn.clockOffsetMs };
}

/** Records a malformed frame; returns true when the 10-in-60 s limit is reached (close 4000). */
export function recordMalformed(conn: Connection, nowMs: number): boolean {
  conn.malformedAtMs = conn.malformedAtMs.filter((t) => nowMs - t < LIMITS.malformedWindowMs);
  conn.malformedAtMs.push(nowMs);
  return conn.malformedAtMs.length >= LIMITS.malformedLimit;
}

/**
 * Counts every incoming frame in fixed 60 s windows; returns true as soon as the current
 * window has seen more than 3× the combined pos + control allowance (close 4029, CONTRACTS
 * §7.7). Checking on every frame, not when the window ends, stops a flood within the window
 * it starts in: each incoming message is a billed Durable Object request.
 */
export function recordFrameForAbuse(conn: Connection, nowMs: number): boolean {
  if (nowMs - conn.abuseWindowStartMs >= LIMITS.abuseWindowMs) {
    conn.abuseWindowStartMs = nowMs;
    conn.abuseFrames = 0;
  }
  conn.abuseFrames++;
  return conn.abuseFrames > LIMITS.abuseFrameLimit;
}

/**
 * Upgrade ban after a 4029 close: 60 s, doubling for each repeat within an hour, at most
 * 15 min. Returns the new level and the time the ban ends.
 */
export function nextAbusePenalty(
  previousLevel: number,
  lastPenaltyMs: number | null,
  nowMs: number,
): { level: number; untilMs: number } {
  const repeat = lastPenaltyMs !== null && nowMs - lastPenaltyMs < LIMITS.abusePenaltyResetMs;
  const level = repeat ? previousLevel + 1 : 0;
  const durationMs = Math.min(LIMITS.abusePenaltyMaxMs, LIMITS.abusePenaltyBaseMs * 2 ** Math.min(level, 10));
  return { level, untilMs: nowMs + durationMs };
}
