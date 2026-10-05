import type { StoredEvent } from "./types";

export interface BacklogFrame {
  type: "backlog";
  fromSseq: number;
  toSseq: number;
  events: StoredEvent[];
  more: boolean;
  truncated: boolean;
}

/** Bytes reserved for the frame envelope around the events array. */
const ENVELOPE_BYTES = 160;
const encoder = new TextEncoder();

/**
 * Splits events (ascending sseq) into `backlog` frames of at most `maxEvents` events and
 * `maxBytes` serialized bytes each (CONTRACTS §7.4). Returns serialized frames.
 *
 * `truncated` is true when the client asked for events older than the oldest one retained.
 */
export function buildBacklogFrames(
  events: readonly StoredEvent[],
  requestedFromSseq: number,
  oldestRetainedSseq: number | null,
  maxEvents: number,
  maxBytes: number,
): string[] {
  const truncated = oldestRetainedSseq !== null && requestedFromSseq < oldestRetainedSseq;
  const frames: string[] = [];
  let batch: string[] = [];
  let batchBytes = ENVELOPE_BYTES;
  let first = 0;
  let last = 0;

  const flush = (more: boolean) => {
    if (batch.length === 0) return;
    frames.push(
      `{"type":"backlog","fromSseq":${first},"toSseq":${last},"events":[${batch.join(",")}],` +
        `"more":${more},"truncated":${truncated}}`,
    );
    batch = [];
    batchBytes = ENVELOPE_BYTES;
  };

  events.forEach((event, index) => {
    const json = JSON.stringify(event);
    // Event payloads are bounded (§7.7 string limits), so one event always fits a frame.
    const bytes = encoder.encode(json).length + 1;
    if (batch.length > 0 && (batch.length >= maxEvents || batchBytes + bytes > maxBytes)) flush(true);
    if (batch.length === 0) first = event.sseq;
    batch.push(json);
    batchBytes += bytes;
    last = event.sseq;
    if (index === events.length - 1) flush(false);
  });
  return frames;
}

interface BacklogUserState {
  lastSentMs: number;
  windowStartMs: number;
  rowsInWindow: number;
  /** Smallest `lastSseq` of the resyncs deferred by the cooldown; null when none is waiting. */
  pendingLastSseq: number | null;
}

/**
 * Bounds the SQLite rows a single rider can make the object read through `hello`/`resync`
 * backlogs (rows read are an account-wide daily allowance, research §1.1): at most one backlog
 * per user per cooldown, later requests inside the cooldown are coalesced into one deferred
 * backlog, and a per-user rows budget per window refuses further resyncs. State is per user,
 * not per socket, so reconnecting does not reset it (it does reset on eviction, which is rare).
 */
export class BacklogThrottle {
  private readonly users = new Map<string, BacklogUserState>();

  constructor(
    private readonly cooldownMs: number,
    private readonly rowsPerWindow: number,
    private readonly windowMs: number,
  ) {}

  /** False when the user has spent this window's rows budget. */
  allows(userId: string, nowMs: number): boolean {
    const state = this.users.get(userId);
    if (!state) return true;
    this.rollWindow(state, nowMs);
    return state.rowsInWindow < this.rowsPerWindow;
  }

  /** "send" now, or "deferred" (coalesced into the pending backlog) during the cooldown. */
  request(userId: string, lastSseq: number, nowMs: number): "send" | "deferred" {
    const state = this.users.get(userId);
    if (!state || nowMs - state.lastSentMs >= this.cooldownMs) return "send";
    state.pendingLastSseq = Math.min(state.pendingLastSseq ?? lastSseq, lastSseq);
    return "deferred";
  }

  recordSent(userId: string, rowsRead: number, nowMs: number): void {
    let state = this.users.get(userId);
    if (!state) {
      state = { lastSentMs: nowMs, windowStartMs: nowMs, rowsInWindow: 0, pendingLastSseq: null };
      this.users.set(userId, state);
    }
    this.rollWindow(state, nowMs);
    state.lastSentMs = nowMs;
    state.rowsInWindow += rowsRead;
    state.pendingLastSseq = null;
  }

  /** Deferred backlogs whose cooldown has passed (they stay pending until recordSent). */
  due(nowMs: number): Array<{ userId: string; lastSseq: number }> {
    const out: Array<{ userId: string; lastSseq: number }> = [];
    for (const [userId, state] of this.users) {
      if (state.pendingLastSseq !== null && nowMs - state.lastSentMs >= this.cooldownMs) {
        out.push({ userId, lastSseq: state.pendingLastSseq });
      }
    }
    return out;
  }

  cancelPending(userId: string): void {
    const state = this.users.get(userId);
    if (state) state.pendingLastSseq = null;
  }

  private rollWindow(state: BacklogUserState, nowMs: number): void {
    if (nowMs - state.windowStartMs >= this.windowMs) {
      state.windowStartMs = nowMs;
      state.rowsInWindow = 0;
    }
  }
}
