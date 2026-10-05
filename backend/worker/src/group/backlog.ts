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
