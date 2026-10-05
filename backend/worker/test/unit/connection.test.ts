import { describe, expect, it } from "vitest";
import { newConnection, nextAbusePenalty, recordFrameForAbuse } from "../../src/group/connection";
import { LIMITS } from "../../src/group/limits";

describe("recordFrameForAbuse (close 4029)", () => {
  it("fires on the first frame over 3× the allowance inside the window, not when the window ends", () => {
    // Regression: 5,000 frames within 59 s used to never trigger a close.
    const conn = newConnection({ u: "x", c: 0, f: 0, h: true, p: null }, 0);
    let closedAt = -1;
    for (let i = 0; i < 5000; i++) {
      if (recordFrameForAbuse(conn, (59_000 * i) / 5000)) {
        closedAt = i;
        break;
      }
    }
    expect(closedAt).toBe(LIMITS.abuseFrameLimit);
  });

  it("tolerates a legitimate client indefinitely (2 pos/s + 20 control/min)", () => {
    const conn = newConnection({ u: "x", c: 0, f: 0, h: true, p: null }, 0);
    for (let t = 0; t < 3600_000; t += 500) expect(recordFrameForAbuse(conn, t)).toBe(false);
  });
});

describe("nextAbusePenalty", () => {
  it("starts at 60 s, doubles for repeats within an hour, caps at 15 min and resets after an hour", () => {
    let level = 0;
    let last: number | null = null;
    const durations: number[] = [];
    for (let i = 0; i < 6; i++) {
      const now = i * 1000;
      const penalty = nextAbusePenalty(level, last, now);
      durations.push(penalty.untilMs - now);
      level = penalty.level;
      last = now;
    }
    expect(durations).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    expect(nextAbusePenalty(level, last, last! + 3600_000)).toEqual({ level: 0, untilMs: last! + 3600_000 + 60_000 });
  });
});
