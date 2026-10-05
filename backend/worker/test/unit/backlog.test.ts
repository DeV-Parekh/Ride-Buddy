import { describe, expect, it } from "vitest";
import { buildBacklogFrames } from "../../src/group/backlog";
import type { StoredEvent } from "../../src/group/types";

function events(from: number, to: number, noteLength = 10): StoredEvent[] {
  return Array.from({ length: to - from + 1 }, (_, i) => ({
    sseq: from + i,
    tsMs: 1000 + i,
    event: { kind: "signal", signalId: "x", userId: "u", code: "OK", lat: null, lon: "n".repeat(noteLength) as unknown as null },
  }));
}

describe("buildBacklogFrames", () => {
  it("pages at most 100 events per frame with gapless ranges and a final more=false", () => {
    const frames = buildBacklogFrames(events(1, 250), 1, 1, 100, 65_536).map((f) => JSON.parse(f));
    expect(frames.map((f) => [f.fromSseq, f.toSseq, f.events.length, f.more])).toEqual([
      [1, 100, 100, true],
      [101, 200, 100, true],
      [201, 250, 50, false],
    ]);
    expect(frames.every((f) => f.type === "backlog" && f.truncated === false)).toBe(true);
  });

  it("keeps every frame within the 64 KiB server frame limit", () => {
    const frames = buildBacklogFrames(events(1, 300, 1500), 1, 1, 100, 65_536);
    expect(frames.length).toBeGreaterThan(3);
    for (const frame of frames) expect(new TextEncoder().encode(frame).length).toBeLessThanOrEqual(65_536);
    const all = frames.flatMap((f) => JSON.parse(f).events.map((e: StoredEvent) => e.sseq));
    expect(all).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
  });

  it("flags truncation when the requested start was pruned", () => {
    const frames = buildBacklogFrames(events(51, 60), 5, 51, 100, 65_536).map((f) => JSON.parse(f));
    expect(frames).toHaveLength(1);
    expect(frames[0].truncated).toBe(true);
    expect(frames[0].fromSseq).toBe(51);
  });

  it("returns no frames when there is nothing to send", () => {
    expect(buildBacklogFrames([], 10, 1, 100, 65_536)).toEqual([]);
  });
});
